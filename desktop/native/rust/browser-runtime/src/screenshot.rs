use crate::{BrowserAnswer, BrowserAuthority, BrowserCancellation, BrowserRequest};
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_browser_cdp::{Browser, LaunchOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const SCREENSHOT_WIDTH: u32 = 1440;
const SCREENSHOT_HEIGHT: u32 = 960;
const SCREENSHOT_TYPE: &str = "image/png";

pub(crate) fn normalize_local_url(value: &str) -> Option<url::Url> {
    let mut url = url::Url::parse(value).ok()?;
    if url.scheme() != "http"
        || !matches!(
            url.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
        )
    {
        return None;
    }
    if url.host_str() == Some("localhost") {
        url.set_host(Some("127.0.0.1")).ok()?;
    }
    url.set_fragment(None);
    Some(url)
}
pub fn screenshot_policy(input: &Value) -> Value {
    screenshot_policy_raw(input, None)
}
fn screenshot_policy_raw(
    input: &Value,
    workspace_raw: Option<&codevalanche_browser_data::Utf16String>,
) -> Value {
    // The shell ingress owns this optional origin. HTTP payloads never supply it.
    let app_origin = trusted_app_origin(input["appOrigin"].as_str().unwrap_or(""));
    let url = normalize_local_url(input["url"].as_str().unwrap_or("")).or_else(|| {
        let mut url = url::Url::parse(input["url"].as_str()?).ok()?;
        if app_origin
            .as_ref()
            .is_none_or(|origin| url.origin().ascii_serialization() != *origin)
            || !studio_path(&url)
        {
            return None;
        }
        url.set_fragment(None);
        Some(url)
    });
    let normalized = url.as_ref().map(|u| {
        if u.path() == "/" {
            u.as_str().trim_end_matches('/').to_owned()
        } else {
            u.to_string()
        }
    });
    let app_port = input["appPort"]
        .as_u64()
        .filter(|p| *p > 0 && *p <= 65535)
        .unwrap_or(3000) as u16;
    let preview = normalize_local_url(input["previewUrl"].as_str().unwrap_or(""));
    let is_preview = url
        .as_ref()
        .zip(preview.as_ref())
        .is_some_and(|(a, b)| a.origin() == b.origin());
    let allowed = is_preview
        || url.as_ref().is_some_and(|url| {
            studio_path(url)
                && app_origin
                    .as_ref()
                    .is_some_and(|origin| url.origin().ascii_serialization() == *origin)
        })
        || url.as_ref().is_some_and(|u| {
            u.port_or_known_default() == Some(app_port)
                && (u.path() == "/studio" || u.path().starts_with("/studio/"))
        });
    let kind = if !allowed {
        "blocked"
    } else if is_preview {
        "preview"
    } else {
        "studio"
    };
    let risk = if let Some(url) = url {
        format!("{kind}:{}", url.origin().ascii_serialization())
    } else {
        "blocked:non-local-or-invalid".into()
    };
    let workspace = input["workspaceId"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or("workspace:unknown");
    let mut hash = 0x811c9dc5u32;
    let workspace = workspace_raw
        .map(|value| value.trimmed())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| codevalanche_browser_data::Utf16String::from_unicode(workspace));
    for c in workspace.as_units() {
        hash = (hash ^ *c as u32).wrapping_mul(0x01000193)
    }
    let workspace_hash = format!("w_{hash:08x}");
    let status = if allowed {
        "allowed"
    } else {
        "blockedByPolicy"
    };
    let reason_code = if allowed {
        "permission_mode_allowed"
    } else {
        "environment_policy_blocked"
    };
    json!({"allowed":allowed,"normalizedUrl":normalized,"targetKind":kind,"descriptorToolId":"browser.screenshot","decision":{
        "status":status,"toolGrantKey":{"toolId":"screenshot","riskKey":risk,"workspaceHash":workspace_hash,"actorId":"local-user","boundary":"run"},"boundary":"run",
        "reason":if allowed{"Local screenshot capture is allowed for a trusted Studio or preview target."}else{"Only Codevalanche Studio or the active workspace preview can be captured."},"reasonCode":reason_code,
        "redactionPolicy":{"level":"sensitive","redactInputs":true,"redactOutputs":true,"evidence":"metadata_only"},
        "evidence":{"event":"tool.policy.decision","decision":status,"reasonCode":reason_code,"toolId":"screenshot","riskKey":risk,"boundary":"run","actorId":"local-user","actorKind":"local_user","workspaceHash":workspace_hash,"permissionMode":"edit","environment":{"available":true,"requiresSecret":false,"policyBlocked":!allowed}}
    }})
}
fn studio_path(url: &url::Url) -> bool {
    url.path() == "/studio" || url.path().starts_with("/studio/")
}
fn trusted_app_origin(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "http"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    match url.host()? {
        url::Host::Ipv4(ip) if ip.is_loopback() => Some(url.origin().ascii_serialization()),
        _ => None,
    }
}
fn studio_client_cookies(request: &BrowserRequest) -> Vec<(String, String)> {
    let cookies = request
        .headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("cookie"))
        .flat_map(|(_, value)| value.split(';'))
        .filter_map(|part| {
            let (name, value) = part.trim().split_once('=')?;
            (name == "codevalanche_proxy_client" && !value.is_empty())
                .then(|| (name.to_owned(), value.to_owned()))
        })
        .collect::<Vec<_>>();
    if cookies.len() == 1 {
        cookies
    } else {
        vec![]
    }
}

pub(crate) fn receipt(input: &Value) -> Value {
    let mut receipt = json!({"version":2,"receiptSha256":"","previousReceiptSha256":input["previousReceiptSha256"],"tenantId":input["tenantId"],"workspaceId":input["workspaceId"],"runKey":input["runKey"],"launchId":input["launchId"],"sessionGeneration":input["sessionGeneration"],"navigationGeneration":input["navigationGeneration"],"evidenceSequence":input["evidenceSequence"],"kind":input["kind"],"url":input["url"],"allowedOrigin":input["allowedOrigin"],"viewport":{"width":input["viewport"]["width"],"height":input["viewport"]["height"]},"capturedAt":input["capturedAt"],"contentSha256":input["contentSha256"]});
    receipt["receiptSha256"] = json!(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&receipt).expect("JSON value"))
    ));
    receipt
}
#[allow(clippy::too_many_arguments)]
pub fn screenshot_receipt(
    launch_id: &str,
    tenant: &str,
    workspace: &str,
    url: &str,
    width: u32,
    height: u32,
    sha256: &str,
    captured_at: &str,
) -> Value {
    let mut url = url::Url::parse(url).expect("validated screenshot URL");
    url.set_fragment(None);
    let receipt = receipt(
        &json!({"previousReceiptSha256":null,"tenantId":tenant,"workspaceId":workspace,"runKey":null,"launchId":launch_id,"sessionGeneration":1,"navigationGeneration":1,"evidenceSequence":1,"kind":"screenshot","url":url.as_str(),"allowedOrigin":url.origin().ascii_serialization(),"viewport":{"width":width,"height":height},"capturedAt":captured_at,"contentSha256":sha256}),
    );
    let header = STANDARD.encode(serde_json::to_vec(&receipt).expect("JSON value"));
    json!({"ok":true,"receipt":receipt,"headerValue":header})
}

impl BrowserAuthority {
    pub(crate) fn screenshot(
        &self,
        request: &BrowserRequest,
        cancel: &BrowserCancellation,
    ) -> BrowserAnswer {
        if request.method == "OPTIONS" {
            let mut a = BrowserAnswer::empty(204);
            a.headers.push(("Allow".into(), "OPTIONS, POST".into()));
            return a;
        }
        if request.method != "POST" {
            return BrowserAnswer::empty(405);
        }
        let input = match parse_body(&request.body) {
            Ok(v) => v,
            Err(a) => return a,
        };
        let value = &input.value;
        let workspace = value["workspaceId"].as_str().unwrap_or("").trim();
        let launch = self.read_launch(&request.subject, workspace);
        let app_port = url::Url::parse(&request.app_origin)
            .ok()
            .and_then(|u| u.port_or_known_default())
            .unwrap_or(3000);
        let policy = screenshot_policy_raw(
            &json!({"url":value["url"].as_str().unwrap_or(""),"appPort":app_port,"appOrigin":request.app_origin,"previewUrl":launch.as_ref().map(|l|l.url.as_str()),"workspaceId":workspace}),
            crate::field_utf(&input.fields, "workspaceId").as_ref(),
        );
        if policy["allowed"] != true {
            return BrowserAnswer::json(
                400,
                json!({"error":"Only Codevalanche Studio or the active workspace preview can be captured.","policy":{"status":policy["decision"]["status"],"reasonCode":policy["decision"]["reasonCode"],"evidence":policy["decision"]["evidence"]}}),
            );
        }
        let bind = policy["targetKind"] == "preview";
        if bind && launch.as_ref().is_none_or(|l| l.launch_id.is_empty()) {
            return BrowserAnswer::json(
                409,
                json!({"error":"Workspace preview evidence requires an active launch identity.","refusal":{"code":"evidence_without_launch"}}),
            );
        }
        let context = self.workspace_context(request);
        if bind && codevalanche_browser_bootstrap::read_workspace(&context, workspace).is_err() {
            return BrowserAnswer::json(500, json!({"error":"Workspace not found."}));
        }
        let retirement = self
            .retirement_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let scope = crate::OperationScope::new(request, &json!({"workspaceId":workspace}));
        let _operation = self.begin_operation(
            scope,
            launch
                .as_ref()
                .map(|launch| launch.launch_id.clone())
                .unwrap_or_default(),
            cancel,
            Self::producer_generation(request).ok().flatten(),
            retirement,
        );
        if bind
            && self
                .read_launch(&request.subject, workspace)
                .as_ref()
                .is_none_or(|after| {
                    after.status != "running"
                        || launch.as_ref().is_none_or(|before| {
                            after.launch_id != before.launch_id || after.url != before.url
                        })
                })
        {
            return BrowserAnswer::json(
                409,
                json!({"error":"The preview launch changed while the screenshot was captured; refusing stale evidence.","refusal":{"code":"stale_launch"}}),
            );
        }
        let width = dimension_raw(input.fields.get("width").map(Box::as_ref), SCREENSHOT_WIDTH);
        let height = dimension_raw(input.fields.get("height").map(Box::as_ref), SCREENSHOT_HEIGHT);
        let Some(executable) = self.executable(true) else {
            return BrowserAnswer::json(500, json!({"error":"Local browser screenshot failed."}));
        };
        let profile = self.temporary_profile();
        let _cleanup = crate::preview::ProfileCleanup {
            path: profile.clone(),
            armed: true,
        };
        let result = (|| {
            cancel.cdp.check()?;
            if self
                .retirement_epoch
                .load(std::sync::atomic::Ordering::Acquire)
                != retirement
            {
                return Err(codevalanche_browser_cdp::Error::new(
                    "BrowserActionCancelled",
                ));
            }
            let url = policy["normalizedUrl"].as_str().unwrap_or("");
            let origin = url::Url::parse(url)
                .map_err(|_| codevalanche_browser_cdp::Error::new("browser_url_invalid"))?
                .origin()
                .ascii_serialization();
            let mut browser = Browser::launch_with_cancel(
                LaunchOptions {
                    executable,
                    profile_dir: profile.clone(),
                    headless: true,
                    width,
                    height,
                    allowed_origin: Some(origin.clone()),
                    download_dir: None,
                },
                &cancel.cdp,
            )?;
            if policy["targetKind"] == "studio"
                && trusted_app_origin(&request.app_origin).as_deref() == Some(origin.as_str())
            {
                let cookies = studio_client_cookies(request);
                if !cookies.is_empty() {
                    browser.set_origin_cookies(&origin, &cookies, &cancel.cdp)?;
                }
            }
            browser.navigate(url, &cancel.cdp)?;
            browser.wait_network_idle(&cancel.cdp)?;
            let png = browser.screenshot(value["capture"] != "viewport", &cancel.cdp)?;
            browser.close()?;
            Ok::<_, codevalanche_browser_cdp::Error>(png)
        })();
        if bind
            && self
                .read_launch(&request.subject, workspace)
                .as_ref()
                .is_none_or(|after| {
                    after.status != "running"
                        || launch.as_ref().is_none_or(|before| {
                            after.launch_id != before.launch_id || after.url != before.url
                        })
                })
        {
            return BrowserAnswer::json(
                409,
                json!({"error":"The preview launch changed while the screenshot was captured; refusing stale evidence.","refusal":{"code":"stale_launch"}}),
            );
        }
        let png = match result {
            Ok(png) => png,
            Err(_) => {
                return BrowserAnswer::json(
                    500,
                    json!({"error":"Local browser screenshot failed."}),
                )
            }
        };
        if cancel.cdp.check().is_err()
            || self
                .retirement_epoch
                .load(std::sync::atomic::Ordering::Acquire)
                != retirement
        {
            return BrowserAnswer::json(500, json!({"error":"Local browser screenshot failed."}));
        }
        if bind && codevalanche_browser_bootstrap::read_workspace(&context, workspace).is_err() {
            return BrowserAnswer::json(500, json!({"error":"Workspace not found."}));
        }
        let mut headers = vec![
            ("Cache-Control".into(), "no-store".into()),
            ("Content-Length".into(), png.len().to_string()),
            ("Content-Type".into(), SCREENSHOT_TYPE.into()),
        ];
        if bind {
            let after = self.read_launch(&request.subject, workspace);
            if after.as_ref().is_none_or(|a| {
                a.status != "running" || Some(&a.launch_id) != launch.as_ref().map(|l| &l.launch_id)
            }) {
                return BrowserAnswer::json(
                    409,
                    json!({"error":"The preview launch changed while the screenshot was captured; refusing stale evidence.","refusal":{"code":"stale_launch"}}),
                );
            }
            let sha = format!("{:x}", Sha256::digest(&png));
            let evidence = screenshot_receipt(
                &launch.as_ref().unwrap().launch_id,
                &request.subject.tenant_id,
                workspace,
                policy["normalizedUrl"].as_str().unwrap(),
                width,
                height,
                &sha,
                &chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            );
            headers.push((
                "X-Codevalanche-Preview-Evidence-Receipt".into(),
                evidence["headerValue"].as_str().unwrap().into(),
            ));
            headers.push(("X-Codevalanche-Preview-Evidence-Sha256".into(), sha));
        }
        BrowserAnswer {
            status: 200,
            headers,
            body: png,
        }
    }
}
struct ScreenshotInput {
    value: Value,
    fields: crate::RawFields,
}
fn parse_body(bytes: &[u8]) -> Result<ScreenshotInput, BrowserAnswer> {
    let text = String::from_utf8_lossy(bytes);
    let bytes = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let fields = if bytes.trim_matches(js_whitespace).is_empty() {
        crate::RawFields::new()
    } else {
        let raw=serde_json::from_str::<Box<serde_json::value::RawValue>>(bytes).map_err(|_|BrowserAnswer::json(400,json!({"ok":false,"error":"Invalid screenshot request","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]})))?;
        crate::parse_fields(raw.get()).ok_or_else(|| {
            BrowserAnswer::json(
                400,
                json!({"ok":false,"error":"Invalid screenshot request"}),
            )
        })?
    };
    let mut value = serde_json::Map::new();
    let mut issues = Vec::new();
    for (field, max, nullable, number) in [
        ("url", 16384, false, false),
        ("workspaceId", 512, false, false),
        ("width", 16, true, true),
        ("height", 16, true, true),
        ("capture", 32, true, false),
    ] {
        if let Some(v) = fields.get(field) {
            if nullable && v.get() == "null" {
                value.insert(field.into(), Value::Null);
                continue;
            }
            if let Some(text) = crate::field_utf(&fields, field) {
                if text.len() > max {
                    issues.push(json!({"code":"too_big","path":[field],"message":format!("Too big: expected string to have <={max} characters")}));
                }
                if field == "url" {
                    value.insert(field.into(), Value::String(text.to_url_input()));
                } else if let Some(text) = text.to_unicode() {
                    value.insert(field.into(), Value::String(text));
                }
            } else if number
                && serde_json::from_str::<Value>(v.get()).is_ok_and(|value| value.is_number())
            {
                value.insert(
                    field.into(),
                    serde_json::from_str(v.get()).expect("checked number"),
                );
            } else {
                issues.push(json!({"code":if number{"invalid_union"}else{"invalid_type"},"path":[field],"message":"Invalid input"}));
            }
        }
    }
    if !issues.is_empty() {
        return Err(BrowserAnswer::json(
            400,
            json!({"ok":false,"error":"Invalid screenshot request","issues":issues}),
        ));
    }
    Ok(ScreenshotInput {
        value: Value::Object(value),
        fields,
    })
}
fn dimension_raw(value: Option<&serde_json::value::RawValue>, fallback: u32) -> u32 {
    let Some(value) = value else { return fallback };
    if let Some(text) = codevalanche_browser_data::Utf16String::from_json(value.get()) {
        return text
            .to_unicode()
            .map(|text| dimension(Some(&Value::String(text)), fallback))
            .unwrap_or(fallback);
    }
    serde_json::from_str(value.get())
        .ok()
        .map(|value| dimension(Some(&value), fallback))
        .unwrap_or(fallback)
}
fn js_whitespace(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}
fn dimension(value: Option<&Value>, fallback: u32) -> u32 {
    let Some(value) = value else { return fallback };
    let numeric = match value {
        Value::Null => Some(0.0),
        Value::String(s) => {
            let s = s.trim_matches(js_whitespace);
            if s.is_empty() {
                Some(0.0)
            } else if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                u64::from_str_radix(hex, 16).ok().map(|v| v as f64)
            } else if let Some(binary) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
                u64::from_str_radix(binary, 2).ok().map(|v| v as f64)
            } else if let Some(octal) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
                u64::from_str_radix(octal, 8).ok().map(|v| v as f64)
            } else {
                s.parse::<f64>().ok()
            }
        }
        Value::Number(n) => n.as_f64(),
        _ => None,
    };
    numeric
        .filter(|v| v.is_finite())
        .map(|v| (v + 0.5).floor().clamp(320.0, 2400.0) as u32)
        .unwrap_or(fallback)
}
