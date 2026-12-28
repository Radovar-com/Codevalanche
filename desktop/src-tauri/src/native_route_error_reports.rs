//! `POST /api/codevalanche-desktop/error-reports`: the opt-in error reports
//! (Settings › Send feedback › "Help improve the app", off by default; Maintainer,
//! 8 Nov 2026) leave the computer through this route only. The page may not
//! reach the internet itself (`connect-src`), so it hands the shell a batch
//! and the shell:
//!
//! - re-checks every report against the same closed lists the page used
//!   (`lib/codevalanche/errorReports/codevalancheErrorReportCatalog.ts`): exactly
//!   six fields, each a known value, never free text; one bad report refuses
//!   the whole batch, so a page bug cannot leak anything;
//! - stamps the app version it was built as (the page does not choose it);
//! - sends `{appVersion, reports}` to the project's Supabase function
//!   `codevalanche-error-reports` with the publishable key only: no account
//!   token, no cookie, no installation id, over the governed HTTPS door
//!   (public addresses only, no redirect, a deadline).
//!
//! Without the Supabase configuration the row is absent and nothing is sent.
use crate::commands::shell_reply::Refused;
use crate::fn7_auth::custody::{AccountService, ServiceDoor, ServiceRequest};
use crate::proxy::http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::{collections::HashMap, sync::Arc};

pub const PATH: &str = "/api/codevalanche-desktop/error-reports";
/// The same switch as the other routes whose domain runs in Rust.
pub const FLAG: &str = super::rust_domains::FLAG;
pub const MAX_BODY: usize = 16 * 1024;
pub const MAX_BATCH: usize = 20;
const FUNCTION_PATH: &str = "/functions/v1/codevalanche-error-reports";
const TIMEOUT_MS: u64 = 10_000;

pub const CODES: &[&str] = &[
    "AGENT_START_FAILED",
    "AGENT_RUN_FAILED",
    "PROVIDER_CONNECTION_LOST",
    "PROVIDER_SIGN_IN_REQUIRED",
    "PROVIDER_USAGE_LIMIT",
    "LOCAL_MODEL_UNREACHABLE",
    "UPDATE_CHECK_FAILED",
    "UPDATE_INSTALL_FAILED",
    "UPDATE_ROLLED_BACK",
    "MISSION_FAILED",
    "SCREEN_CRASHED",
    "APP_SCRIPT_ERROR",
    "APP_UNHANDLED_REJECTION",
    "UNKNOWN",
];
pub const SCREENS: &[&str] = &[
    "home", "new_task", "conversation", "projects", "missions", "tasks", "settings", "settings_ais", "updates", "sign_in",
    "other",
];
pub const STEPS: &[&str] = &[
    "start_app",
    "load_screen",
    "start_agent",
    "send_message",
    "receive_answer",
    "connect_ai",
    "sign_in",
    "check_update",
    "install_update",
    "run_mission",
    "other",
];
pub const AI_KINDS: &[&str] = &["codex", "claude_code", "gemini", "local_model", "api_key", "none"];
const FIELDS: [&str; 6] = ["os", "code", "screen", "step", "ai", "hour"];

/// `windows`, `windows 11`, `macos 15`, `linux`.
fn os_label(value: &str) -> bool {
    let (family, major) = match value.split_once(' ') {
        Some((family, major)) => (family, Some(major)),
        None => (value, None),
    };
    matches!(family, "windows" | "macos" | "linux")
        && major.is_none_or(|major| (1..=2).contains(&major.len()) && major.bytes().all(|b| b.is_ascii_digit()))
}

/// `YYYY-MM-DDTHH:00:00Z`: a whole hour, nothing finer.
fn whole_hour(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 20
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            4 | 7 => *byte == b'-',
            10 => *byte == b'T',
            13 | 16 => *byte == b':',
            14 | 15 | 17 | 18 => *byte == b'0',
            19 => *byte == b'Z',
            _ => byte.is_ascii_digit(),
        })
}

/// One report, exactly as the lists allow, or `None`.
pub fn checked_report(value: &Value) -> Option<Value> {
    let record = value.as_object()?;
    if record.len() != FIELDS.len() || !FIELDS.iter().all(|field| record.contains_key(*field)) {
        return None;
    }
    let text = |field: &str| record.get(field).and_then(Value::as_str);
    let (os, code, screen, step, ai, hour) =
        (text("os")?, text("code")?, text("screen")?, text("step")?, text("ai")?, text("hour")?);
    let known = os_label(os)
        && CODES.contains(&code)
        && SCREENS.contains(&screen)
        && STEPS.contains(&step)
        && AI_KINDS.contains(&ai)
        && whole_hour(hour);
    known.then(|| json!({"os": os, "code": code, "screen": screen, "step": step, "ai": ai, "hour": hour}))
}

/// The batch the page sent, re-built from checked reports only, or `None`
/// when anything in it is off the lists (the whole batch is refused).
pub fn checked_batch(body: &[u8]) -> Option<Vec<Value>> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let object: &Map<String, Value> = value.as_object()?;
    if object.len() != 1 {
        return None;
    }
    let reports = object.get("reports")?.as_array()?;
    if reports.is_empty() || reports.len() > MAX_BATCH {
        return None;
    }
    reports.iter().map(checked_report).collect()
}

pub struct ErrorReportsRoute {
    pub service: Arc<dyn AccountService>,
    pub url: String,
    pub publishable_key: String,
    pub app_version: &'static str,
}

const ACCEPTED: u16 = 200;
const REJECTED: u16 = 400;
const THROTTLED: u16 = 429;
const OFFLINE: u16 = 503;
const INVALID_REPORTS: &str = "invalid_reports";
const REFUSED: &str = "refused";
const RATE_LIMITED: &str = "rate_limited";
const UNAVAILABLE: &str = "unavailable";

#[derive(Serialize)]
pub struct ReportAccepted {
    pub ok: bool,
    pub accepted: usize,
}

fn rejection(status: u16, error: &str) -> ExtensionResponse {
    json_answer(status, Refused::new(error))
}

fn json_answer(status: u16, body: impl Serialize) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ],
        body: serde_json::to_vec(&body).expect("JSON value"),
    }
}

impl ErrorReportsRoute {
    pub fn post(&self, body: &[u8]) -> ExtensionResponse {
        let Some(reports) = checked_batch(body) else {
            return rejection(REJECTED, INVALID_REPORTS);
        };
        let count = reports.len();
        let outgoing = serde_json::to_vec(&json!({"appVersion": self.app_version, "reports": reports})).expect("JSON value");
        let request = ServiceRequest {
            method: "POST",
            url: &self.url,
            // The function runs with `verify_jwt=false`; the publishable key
            // is the only credential and it is public by design.
            bearer: &self.publishable_key,
            apikey: &self.publishable_key,
            content_type: Some("application/json"),
            body: &outgoing,
            timeout_ms: TIMEOUT_MS,
            max_response_bytes: 0,
        };
        match self.service.send(&request) {
            Ok(response) if (200..300).contains(&response.status) => json_answer(ACCEPTED, ReportAccepted { ok: true, accepted: count }),
            Ok(response) if response.status == 429 => rejection(THROTTLED, RATE_LIMITED),
            Ok(response) if (400..500).contains(&response.status) => rejection(REJECTED, REFUSED),
            _ => rejection(OFFLINE, UNAVAILABLE),
        }
    }
}

/// The three numbers of the app's version, `1.1.37`: the only shape the function
/// takes, so an internal build (`1.1.37+2`) reports as the version it grew from.
fn service_version(version: &'static str) -> &'static str {
    version.split(['+', '-']).next().unwrap_or(version)
}

pub fn function_url(supabase_url: &str) -> Option<String> {
    let base = url::Url::parse(supabase_url.trim()).ok()?;
    if base.scheme() != "https" || base.host_str().is_none() || !base.username().is_empty() || base.password().is_some() {
        return None;
    }
    if base.query().is_some() || base.fragment().is_some() || !matches!(base.path(), "" | "/") {
        return None;
    }
    let mut url = base;
    url.set_path(FUNCTION_PATH);
    Some(url.to_string())
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    let url = function_url(environment.get("CODEVALANCHE_SUPABASE_URL").copied()?)?;
    let publishable_key = environment.get("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY").map(|key| key.trim().to_owned())?;
    if publishable_key.is_empty() {
        return None;
    }
    let service: Arc<dyn AccountService> = Arc::new(ServiceDoor::system()?);
    Some(Arc::new(ErrorReportsRoute { service, url, publishable_key, app_version: service_version(env!("CARGO_PKG_VERSION")) }))
}

impl ExtensionHandler for ErrorReportsRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "desktop.settings_write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn max_body(&self, method: &http::Method, _: &'static str) -> usize {
        if *method == http::Method::POST { MAX_BODY } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        match *request.method {
            http::Method::POST => Ok(self.post(request.body)),
            _ => Err("error_reports_method"),
        }
    }
}

#[cfg(test)]
#[path = "native_route_error_reports_tests.rs"]
mod tests;
