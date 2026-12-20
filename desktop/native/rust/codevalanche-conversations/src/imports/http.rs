//! HTTP compatibility boundary. The caller has already admitted the trusted actor.
use super::{sources::js_path, ImportService};
use crate::{
    http::{Request, Response},
    Context, Result,
};
use codevalanche_conversation_import::JsString;
use serde::Serialize;
use serde_json::{json, value::RawValue, Value};
use std::sync::Arc;

pub fn handle(
    ctx: &Context,
    service: &Arc<ImportService>,
    request: &Request<'_>,
) -> Result<Response> {
    let mut current = (**service).clone();
    current.ctx = ctx.clone();
    let service = &current;
    if request.body.len() > 1024 * 1024 {
        return Response::json(
            413,
            &json!({"ok":false,"error":"Request body is too large."}),
        );
    }
    let response = (|| -> Result<Response> {
        match (request.method, request.path) {
            ("GET", "/api/codevalanche-desktop/import/sources") => Response::raw_json(
                200,
                service.settings_detections(request.query.get("apps").map(String::as_str))?,
            ),
            ("GET", "/api/codevalanche-desktop/import/status") => {
                Response::raw_json(200, service.status()?)
            }
            ("POST", "/api/codevalanche-desktop/import/run") => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                let mut issues = object_issues(&body);
                let source = body.field("sourceId");
                let t3 = body.field("t3Preview");
                let preview = t3.as_ref().and_then(|v| v.string())
                    .and_then(|s| String::from_utf16(s.units()).ok());
                if t3.is_some() && (!preview.as_ref().is_some_and(|id| {
                    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit())
                }) || source.as_ref().is_some_and(|v| !v.string().is_some_and(|s| s == "t3-code"))) {
                    return invalid("Invalid import request.", vec![json!({"code":"invalid_value","path":["t3Preview"]})]);
                }
                let include_zcode = body.field("includeZcode");
                if let Some(value) = &include_zcode {
                    if value.kind() != "boolean" {
                        issues.push(type_issue("boolean", Some(value), "includeZcode"));
                    }
                }
                if issues.is_empty() {
                    if let Some(source) = &source {
                        if !source.string().is_some_and(|s| {
                            (s == "t3-code" && preview.is_some()) || ["claude-code", "codex", "cursor", "zcode"]
                                .iter()
                                .any(|v| s == *v)
                        }) {
                            issues.push(json!({"code":"invalid_value","values":["claude-code","codex","cursor","zcode"],"path":["sourceId"],"message":"Invalid option: expected one of \"claude-code\"|\"codex\"|\"cursor\"|\"zcode\""}));
                        }
                    }
                }
                if !issues.is_empty() {
                    return invalid("Invalid import request.", issues);
                }
                let source = source
                    .and_then(|s| s.string())
                    .and_then(|s| String::from_utf16(s.units()).ok());
                let verified = if let Some(id) = preview {
                    service.check_live()?;
                    let Some(rows) = service.t3_verified(&id) else {
                        return Response::json(409, &json!({"ok":false,"error":"Preview unavailable."}));
                    };
                    Some(rows)
                } else {
                    None
                };
                Response::raw_json(
                    200,
                    service.manual_response(
                        source.as_deref(),
                        include_zcode.is_some_and(|s| s.raw.get() == "true"),
                        verified,
                    )?,
                )
            }
            ("POST", "/api/codevalanche-desktop/import/autosync") => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                let mut issues = object_issues(&body);
                let enabled = body.field("enabled");
                if issues.is_empty() && !enabled.as_ref().is_some_and(|s| s.kind() == "boolean") {
                    issues.push(type_issue("boolean", enabled.as_ref(), "enabled"));
                }
                if !issues.is_empty() {
                    return invalid("Invalid autosync request.", issues);
                }
                Response::raw_json(
                    200,
                    service.set_autosync(enabled.is_some_and(|s| s.raw.get() == "true"))?,
                )
            }
            ("POST", "/api/codevalanche-desktop/import/conversation/sync") => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                let mut issues = object_issues(&body);
                let wid = body.field("workspaceId");
                let cid = body.field("conversationId");
                if issues.is_empty() {
                    string_issues(wid.as_ref(), "workspaceId", 1, 160, false, &mut issues);
                    string_issues(cid.as_ref(), "conversationId", 1, 160, false, &mut issues);
                }
                if !issues.is_empty() {
                    return invalid("Invalid conversation sync request.", issues);
                }
                let wid = wid.and_then(|v| v.string()).expect("validated string");
                let cid = cid.and_then(|v| v.string()).expect("validated string");
                match (
                    String::from_utf16(wid.units()),
                    String::from_utf16(cid.units()),
                ) {
                    (Ok(wid), Ok(cid)) => {
                        let result = service.sync(&wid, &cid)?;
                        #[derive(Serialize)]
                        #[serde(rename_all = "camelCase")]
                        struct Sync<'a> {
                            outcome: &'a str,
                            messages_imported: usize,
                            tracking_conversation_id: &'a str,
                            forked_conversation_id: &'a Option<String>,
                            forked_title: &'a Option<JsString>,
                            error: &'a Option<JsString>,
                        }
                        #[derive(Serialize)]
                        struct Envelope<'a> {
                            ok: bool,
                            result: Sync<'a>,
                        }
                        Response::json(
                            200,
                            &Envelope {
                                ok: true,
                                result: Sync {
                                    outcome: &result.outcome,
                                    messages_imported: result.messages_imported,
                                    tracking_conversation_id: &result.tracking_conversation_id,
                                    forked_conversation_id: &result.forked_conversation_id,
                                    forked_title: &result.forked_title,
                                    error: &result.error,
                                },
                            },
                        )
                    }
                    _ => {
                        // Native workspace/conversation identities are Unicode scalar strings;
                        // an isolated UTF-16 unit cannot name any tracked native identity.
                        #[derive(Serialize)]
                        #[serde(rename_all = "camelCase")]
                        struct Refusal {
                            outcome: &'static str,
                            messages_imported: usize,
                            tracking_conversation_id: JsString,
                            forked_conversation_id: Option<String>,
                            forked_title: Option<JsString>,
                            error: &'static str,
                        }
                        #[derive(Serialize)]
                        struct Envelope {
                            ok: bool,
                            result: Refusal,
                        }
                        Response::json(
                            200,
                            &Envelope {
                                ok: true,
                                result: Refusal {
                                    outcome: "not_imported",
                                    messages_imported: 0,
                                    tracking_conversation_id: cid,
                                    forked_conversation_id: None,
                                    forked_title: None,
                                    error: "This conversation was not imported from another app.",
                                },
                            },
                        )
                    }
                }
            }
            ("GET", "/api/codevalanche-desktop/import/conversation") => {
                let mut issues = Vec::new();
                for (key, max) in [
                    ("workspaceId", 512),
                    ("conversationId", 512),
                    ("checkUpstream", 8),
                ] {
                    if let Some(value) = request.query.get(key) {
                        if value.chars().count() > max {
                            issues.push(bounded_size_issue(key, max));
                        }
                    }
                }
                if !issues.is_empty() {
                    return invalid("workspaceId and conversationId are required.", issues);
                }
                let wid = JsString::from(
                    request
                        .query
                        .get("workspaceId")
                        .map(String::as_str)
                        .unwrap_or(""),
                )
                .trim();
                let cid = JsString::from(
                    request
                        .query
                        .get("conversationId")
                        .map(String::as_str)
                        .unwrap_or(""),
                )
                .trim();
                if wid.is_empty() || cid.is_empty() {
                    return Response::json(
                        400,
                        &json!({"ok":false,"error":"workspaceId and conversationId are required."}),
                    );
                }
                Response::raw_json(
                    200,
                    service.provenance_response(
                        &String::from_utf16(wid.units()).expect("query scalar strings"),
                        &String::from_utf16(cid.units()).expect("query scalar strings"),
                        request.query.get("checkUpstream").is_some_and(|s| s == "1"),
                    )?,
                )
            }
            ("POST", "/api/codevalanche-desktop/import/chatgpt-export") => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                let mut issues = object_issues(&body);
                let file = body.field("filePath");
                if issues.is_empty() {
                    string_issues(file.as_ref(), "filePath", 1, 2048, false, &mut issues);
                }
                if !issues.is_empty() {
                    return invalid("Invalid ChatGPT export request.", issues);
                }
                let file = file
                    .and_then(|v| v.string())
                    .expect("validated string")
                    .trim();
                let Some(path) = js_path(&file) else {
                    return Response::json(
                        400,
                        &json!({"ok":false,"error":"Provide an absolute path to the export file."}),
                    );
                };
                #[cfg(windows)]
                let path = if path.has_root() && !path.is_absolute() {
                    std::path::absolute(&path)?
                } else {
                    path
                };
                match service.file_response(&path) {
                    Ok(json) => Response::raw_json(200, json),
                    Err(error) => Response::json(
                        if matches!(error.status, 400 | 404) {
                            error.status
                        } else {
                            500
                        },
                        &json!({"ok":false,"error":error.message}),
                    ),
                }
            }
            _ => Response::json(405, &json!({"ok":false,"error":"Method not allowed"})),
        }
    })();
    match response {
        Ok(response) => Ok(response),
        Err(error) => Response::json(500, &json!({"ok":false,"error":error.message})),
    }
}

pub(crate) struct Body {
    pub(crate) raw: Box<RawValue>,
}
impl Body {
    pub(crate) fn parse(bytes: &[u8]) -> Option<Self> {
        let text = String::from_utf8_lossy(bytes);
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        serde_json::from_str(text).ok().map(|raw| Self { raw })
    }
    pub(crate) fn empty() -> Self {
        Self {
            raw: RawValue::from_string("{}".into()).expect("constant object"),
        }
    }
    pub(crate) fn kind(&self) -> &'static str {
        match self.raw.get().as_bytes()[0] {
            b'{' => "object",
            b'[' => "array",
            b'"' => "string",
            b't' | b'f' => "boolean",
            b'n' => "null",
            _ => "number",
        }
    }
    pub(crate) fn string(&self) -> Option<JsString> {
        if self.kind() == "string" {
            serde_json::from_str(self.raw.get()).ok()
        } else {
            None
        }
    }
    fn received(&self) -> &'static str {
        if self.kind() == "number" {
            if let Ok(value) = self.raw.get().parse::<f64>() {
                if value.is_infinite() {
                    return if value.is_sign_negative() {
                        "-Infinity"
                    } else {
                        "Infinity"
                    };
                }
            }
        }
        self.kind()
    }
    pub(crate) fn field(&self, name: &str) -> Option<Self> {
        if self.kind() != "object" {
            return None;
        }
        let mut input = &self.raw.get()[1..];
        let mut found = None;
        loop {
            input = input.trim_start();
            if input.starts_with('}') {
                return found;
            }
            let mut keys = serde_json::Deserializer::from_str(input).into_iter::<Box<RawValue>>();
            let key = keys.next()?.ok()?;
            let name_key: JsString = serde_json::from_str(key.get()).ok()?;
            input = input
                .get(keys.byte_offset()..)?
                .trim_start()
                .strip_prefix(':')?
                .trim_start();
            let mut values = serde_json::Deserializer::from_str(input).into_iter::<Box<RawValue>>();
            let value = values.next()?.ok()?;
            input = input.get(values.byte_offset()..)?.trim_start();
            if name_key == name {
                found = Some(Self { raw: value });
            }
            if input.starts_with('}') {
                return found;
            }
            input = input.strip_prefix(',')?;
        }
    }
    pub(crate) fn array(&self) -> Option<Vec<Self>> {
        if self.kind() != "array" {
            return None;
        }
        serde_json::from_str::<Vec<Box<RawValue>>>(self.raw.get())
            .ok()
            .map(|items| items.into_iter().map(|raw| Self { raw }).collect())
    }
    pub(crate) fn keys(&self) -> Option<Vec<JsString>> {
        if self.kind() != "object" {
            return None;
        }
        let mut input = &self.raw.get()[1..];
        let mut out = Vec::new();
        loop {
            input = input.trim_start();
            if input.starts_with('}') {
                return Some(out);
            }
            let mut keys = serde_json::Deserializer::from_str(input).into_iter::<Box<RawValue>>();
            let key = keys.next()?.ok()?;
            out.push(serde_json::from_str(key.get()).ok()?);
            input = input
                .get(keys.byte_offset()..)?
                .trim_start()
                .strip_prefix(':')?
                .trim_start();
            let mut values = serde_json::Deserializer::from_str(input).into_iter::<Box<RawValue>>();
            values.next()?.ok()?;
            input = input.get(values.byte_offset()..)?.trim_start();
            if input.starts_with('}') {
                return Some(out);
            }
            input = input.strip_prefix(',')?;
        }
    }
}
pub(crate) fn object_issues(body: &Body) -> Vec<Value> {
    if body.kind() == "object" {
        Vec::new()
    } else {
        vec![
            json!({"expected":"object","code":"invalid_type","path":[],"message":format!("Invalid input: expected object, received {}",body.received())}),
        ]
    }
}
pub(crate) fn type_issue(expected: &str, body: Option<&Body>, field: &str) -> Value {
    json!({"expected":expected,"code":"invalid_type","path":[field],"message":format!("Invalid input: expected {expected}, received {}",body.map_or("undefined",Body::received))})
}
pub(crate) fn string_issues(
    body: Option<&Body>,
    field: &str,
    min: usize,
    max: usize,
    optional: bool,
    issues: &mut Vec<Value>,
) {
    if optional && body.is_none() {
        return;
    }
    let Some(value) = body.and_then(Body::string) else {
        issues.push(type_issue("string", body, field));
        return;
    };
    if value.len() < min {
        issues.push(json!({"origin":"string","code":"too_small","minimum":min,"inclusive":true,"path":[field],"message":format!("Too small: expected string to have >={min} characters")}));
    }
    if value.len() > max {
        issues.push(json!({"origin":"string","code":"too_big","maximum":max,"inclusive":true,"path":[field],"message":format!("Too big: expected string to have <={max} characters")}));
    }
}
pub(crate) fn bounded_size_issue(field: &str, max: usize) -> Value {
    json!({"code":"too_big","path":[field],"message":format!("Too big: expected string to have <={max} characters")})
}
pub(crate) fn invalid(error: &str, issues: Vec<Value>) -> Result<Response> {
    Response::json(400, &json!({"ok":false,"error":error,"issues":issues}))
}
