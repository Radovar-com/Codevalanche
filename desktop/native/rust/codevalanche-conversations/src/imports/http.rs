//! HTTP compatibility boundary. The caller has already admitted the trusted actor.
use super::{sources::js_path, wire::{self, Writer}, ImportService};
use crate::{
    http::{Request, Response},
    Context, Result,
};
use codevalanche_conversation_import::JsString;
use serde_json::{json, value::RawValue, Value};
use std::sync::Arc;

mod selection;
const INVALID_IMPORT: &str = "Invalid import request.";

fn missing_preview() -> Result<Response> {
    wire::reject(409, "Preview unavailable.")
}

pub fn handle(
    ctx: &Context,
    service: &Arc<ImportService>,
    request: &Request<'_>,
) -> Result<Response> {
    let mut current = (**service).clone();
    current.ctx = ctx.clone();
    let service = &current;
    if request.body.len() > wire::MAX_BODY {
        return wire::reject(413, "Request body is too large.");
    }
    let response = (|| -> Result<Response> {
        match (request.method, request.path) {
            (wire::ImportSources::METHOD, wire::ImportSources::PATH) => match request.query.get("apps").map(String::as_str) {
                Some(wire::CONVERSATIONS_VIEW) => Writer::<wire::ImportSources>::send(selection::catalog(service)?),
                view => Writer::<wire::ImportSources>::send(service.settings_detections(view)?),
            },
            (wire::ImportStatus::METHOD, wire::ImportStatus::PATH) => {
                Writer::<wire::ImportStatus>::send(service.status_wire()?)
            }
            (wire::ImportRunPost::METHOD, wire::ImportRunPost::PATH) => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                // A broken selection must never fall through to Import all.
                if request.query.contains_key("single") || body.field("selection").is_some() {
                    return selection::run(service, &body);
                }
                let mut issues = object_issues(&body);
                let source = body.field("sourceId");
                let t3 = body.field("t3Preview");
                let preview = t3.as_ref().and_then(|v| v.string())
                    .and_then(|s| String::from_utf16(s.units()).ok());
                if t3.is_some() && (!preview.as_ref().is_some_and(|id| {
                    id.len() == wire::PREVIEW_HEX && id.bytes().all(|b| b.is_ascii_hexdigit())
                }) || source.as_ref().is_some_and(|v| !v.string().is_some_and(|s| s == "t3-code"))) {
                    return wire::invalid(INVALID_IMPORT, vec![json!({"code":"invalid_value","path":["t3Preview"]})]);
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
                            (s == "t3-code" && preview.is_some()) || wire::SOURCES
                                .iter()
                                .any(|v| s == *v)
                        }) {
                            issues.push(json!({"code":"invalid_value","values":wire::SOURCES,"path":["sourceId"],"message":"Invalid option: expected one of \"claude-code\"|\"codex\"|\"cursor\"|\"zcode\""}));
                        }
                    }
                }
                if !issues.is_empty() {
                    return wire::invalid(INVALID_IMPORT, issues);
                }
                let source = source
                    .and_then(|s| s.string())
                    .and_then(|s| String::from_utf16(s.units()).ok());
                let verified = if let Some(id) = preview {
                    service.check_live()?;
                    let Some(rows) = service.t3_verified(&id) else {
                        return missing_preview();
                    };
                    Some(rows)
                } else {
                    None
                };
                Writer::<wire::ImportRunPost>::send(
                    service.manual_response(
                        source.as_deref(),
                        include_zcode.is_some_and(|s| s.raw.get() == "true"),
                        verified,
                    )?,
                )
            }
            (wire::ImportAutosync::METHOD, wire::ImportAutosync::PATH) => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                let mut issues = object_issues(&body);
                let enabled = body.field("enabled");
                if issues.is_empty() && !enabled.as_ref().is_some_and(|s| s.kind() == "boolean") {
                    issues.push(type_issue("boolean", enabled.as_ref(), "enabled"));
                }
                if !issues.is_empty() {
                    return wire::invalid("Invalid autosync request.", issues);
                }
                Writer::<wire::ImportAutosync>::send(
                    service.set_autosync_wire(enabled.is_some_and(|s| s.raw.get() == "true"))?,
                )
            }
            (wire::ImportSync::METHOD, wire::ImportSync::PATH) => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                let mut issues = object_issues(&body);
                let wid = body.field("workspaceId");
                let cid = body.field("conversationId");
                if issues.is_empty() {
                    string_issues(wid.as_ref(), "workspaceId", 1, wire::SYNC_MAX, false, &mut issues);
                    string_issues(cid.as_ref(), "conversationId", 1, wire::SYNC_MAX, false, &mut issues);
                }
                if !issues.is_empty() {
                    return wire::invalid("Invalid conversation sync request.", issues);
                }
                let wid = wid.and_then(|v| v.string()).expect("validated string");
                let cid = cid.and_then(|v| v.string()).expect("validated string");
                let result = match (
                    String::from_utf16(wid.units()),
                    String::from_utf16(cid.units()),
                ) {
                    (Ok(wid), Ok(cid)) => {
                        let row = service.sync(&wid, &cid)?;
                        wire::SyncRow {
                            outcome: row.outcome,
                            messages_imported: row.messages_imported,
                            tracking_conversation_id: row.tracking_conversation_id.into(),
                            forked_conversation_id: row.forked_conversation_id,
                            forked_title: row.forked_title,
                            error: row.error,
                        }
                    }
                    // Keep the isolated UTF-16 unit on the historical 200 refusal.
                    _ => wire::SyncRow {
                        outcome: "not_imported".into(),
                        messages_imported: 0,
                        tracking_conversation_id: cid,
                        forked_conversation_id: None,
                        forked_title: None,
                        error: Some("This conversation was not imported from another app.".into()),
                    },
                };
                Writer::<wire::ImportSync>::send(wire::ImportSync::encode(wire::Sync {
                    ok: wire::Success, result,
                })?)
            }
            (wire::ImportConversation::METHOD, wire::ImportConversation::PATH) => {
                let mut issues = Vec::new();
                for (key, max) in [
                    ("workspaceId", wire::ID_QUERY),
                    ("conversationId", wire::ID_QUERY),
                    ("checkUpstream", wire::FLAG_QUERY),
                ] {
                    if let Some(value) = request.query.get(key) {
                        if value.chars().count() > max {
                            issues.push(bounded_size_issue(key, max));
                        }
                    }
                }
                if !issues.is_empty() {
                    return wire::invalid("workspaceId and conversationId are required.", issues);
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
                    return wire::reject(400, "workspaceId and conversationId are required.");
                }
                Writer::<wire::ImportConversation>::send(
                    service.provenance_response_wire(
                        &String::from_utf16(wid.units()).expect("query scalar strings"),
                        &String::from_utf16(cid.units()).expect("query scalar strings"),
                        request.query.get("checkUpstream").is_some_and(|s| s == "1"),
                    )?,
                )
            }
            (wire::ImportFile::METHOD, wire::ImportFile::PATH) => {
                let body = Body::parse(request.body).unwrap_or_else(Body::empty);
                let mut issues = object_issues(&body);
                let file = body.field("filePath");
                if issues.is_empty() {
                    string_issues(file.as_ref(), "filePath", wire::PATH_MIN, wire::PATH_MAX, false, &mut issues);
                }
                if !issues.is_empty() {
                    return wire::invalid("Invalid ChatGPT export request.", issues);
                }
                let file = file
                    .and_then(|v| v.string())
                    .expect("validated string")
                    .trim();
                let Some(path) = js_path(&file) else {
                    return wire::reject(400, "Provide an absolute path to the export file.");
                };
                #[cfg(windows)]
                let path = if path.has_root() && !path.is_absolute() {
                    std::path::absolute(&path)?
                } else {
                    path
                };
                match service.file_response_wire(&path) {
                    Ok(json) => Writer::<wire::ImportFile>::send(json),
                    Err(error) => wire::reject(
                        if matches!(error.status, 400 | 404) {
                            error.status
                        } else {
                            500
                        },
                        error.message,
                    ),
                }
            }
            _ => wire::reject(405, "Method not allowed"),
        }
    })();
    match response {
        Ok(response) => Ok(response),
        Err(error) => wire::reject(500, error.message),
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
