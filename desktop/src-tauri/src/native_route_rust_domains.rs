//! Routes whose domain already runs in Rust and that only Node's adapter
//! reached: the shell calls the kernel host's own handlers in-process, with
//! the inputs Node's backend sends, and answers what Node builds from the
//! same frame. Every frame Node would turn into a throw, a fallback or an
//! operational 500 relays instead, as does every request Node would not hand
//! to the kernel host (for example, when a standalone legacy harness has no kernel host).
//!
//! POST diagnostic-pack has its own row ([`diagnostic_export`]): the export
//! session registry and the prepare gate live in the shell, and the preview
//! carries no Node version.
//!
//! POST diagnostics/boot-timeline is owned by the native FN-8 row.
//!
//! GET archive/conversations has its own row ([`archive_conversations`]):
//! it exists only while FN-1's composed host answers Projects, and orders
//! names only inside the pinned ICU subset.
use crate::proxy::http_ingress::{
    extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
    storage_paths,
};
use codevalanche_desktop_route_domains::studio_app_ui_state::{self as studio, js_json};
use codevalanche_native_host::{desktop_boot_timeline, terminal_shells};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

#[path = "native_route_archive_conversations.rs"]
pub mod archive_conversations;
#[path = "native_route_diagnostic_export.rs"]
pub mod diagnostic_export;

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_NATIVE_RUST_DOMAINS";
pub const TERMINAL_SHELLS: &str = "/api/codevalanche-desktop/terminal-shells";
pub const DIAGNOSTIC_PACK: &str = "/api/codevalanche-desktop/diagnostic-pack";
pub const BOOT_TIMELINE: &str = "/api/codevalanche-desktop/diagnostics/boot-timeline";
pub const STUDIO_UI_STATE: &str = "/api/codevalanche/studio-ui-state";
/// Twice the domain's document ceiling; a larger body relays to Node.
const STUDIO_MAX_BODY: usize = 8 * 1024 * 1024;
const KERNEL_HOST_PATH: &str = "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH";
const USER_DATA_DIR: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";
const WORKSPACE_ROOT: &str = "CODEVALANCHE_WORKSPACE_ROOT";
/// Next's working directory, which the shell hands the sidecar.
const WORKING_DIRECTORY: &str = "CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY";
/// `terminalShellEnvironment`: the only detector inputs that cross.
const WINDOWS_INPUTS: [&str; 8] = [
    "path", "pathext", "systemroot", "windir", "programfiles", "programfiles(x86)",
    "localappdata", "comspec",
];
const JSON: &str = "application/json";

/// What every row here shares: Node's choice of the kernel host, and the
/// sidecar values its backends read.
#[derive(Clone)]
pub struct Inputs {
    kernel_host: PathBuf,
    working_directory: PathBuf,
    user_data: Option<String>,
    workspace_root: Option<String>,
    /// `CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE`, else its `CREATOR_` spelling,
    /// each trimmed, the way the managed engine's resolver reads it.
    model_store: Option<String>,
    /// `CODEVALANCHE_DESKTOP_SETTINGS_PATH` as set (a diagnostic export reads it).
    settings_path: Option<String>,
    /// `npm_package_version`: the app version a diagnostic export falls back to.
    package_version: Option<String>,
    platform: &'static str,
    shell_environment: Vec<(String, Vec<u16>)>,
}
impl Inputs {
    /// `None` when Node would not hand these routes to the kernel host.
    pub fn from_values(environment: &HashMap<&str, &str>) -> Option<Self> {
        let value = |key: &str| environment.get(key).copied();
        if environment.get(FLAG).copied() != Some("1")
            || !matches!(value("CODEVALANCHE_DESKTOP_API_BACKEND"), None | Some("rust"))
            || value("NODE_ENV") != Some("production")
            || !value("CODEVALANCHE_SERVICE_MODE").unwrap_or("").is_empty()
        {
            return None;
        }
        // Only an absolute override names the same file to Node and the shell.
        let kernel_host = PathBuf::from(js_trim(value(KERNEL_HOST_PATH)?));
        let working_directory = PathBuf::from(value(WORKING_DIRECTORY)?);
        if !kernel_host.is_absolute() || !working_directory.is_absolute() {
            return None;
        }
        let mut shell_environment: Vec<(String, Vec<u16>)> = environment
            .iter()
            .filter(|(key, _)| {
                **key == "SHELL" || WINDOWS_INPUTS.contains(&key.to_lowercase().as_str())
            })
            .map(|(key, value)| ((*key).to_owned(), value.encode_utf16().collect()))
            .collect();
        // The order the sidecar's environment block, built from a sorted map,
        // hands Node.
        shell_environment.sort_by(|a, b| env_order(&a.0).cmp(&env_order(&b.0)));
        Some(Self {
            kernel_host,
            working_directory,
            user_data: value(USER_DATA_DIR).map(|dir| js_trim(dir).to_owned()),
            workspace_root: value(WORKSPACE_ROOT).map(str::to_owned),
            model_store: ["CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE", "CREATOR_MANAGED_ENGINE_MODEL_STORE"]
                .into_iter()
                .filter_map(|key| value(key).map(|text| js_trim(text).to_owned()))
                .find(|text| !text.is_empty()),
            settings_path: value("CODEVALANCHE_DESKTOP_SETTINGS_PATH").map(str::to_owned),
            package_version: value("npm_package_version").map(str::to_owned),
            platform: node_platform()?,
            shell_environment,
        })
    }

    /// Node resolves the override on every request and, without it, finds
    /// another host or answers itself: either way not this answer.
    fn host_present(&self) -> Result<(), &'static str> {
        self.kernel_host.is_file().then_some(()).ok_or("rust_domain_host_absent")
    }
}

use codevalanche_platform::paths::env_order;

/// `process.platform` for the platforms the shell ships on.
fn node_platform() -> Option<&'static str> {
    match std::env::consts::OS {
        "windows" => Some("win32"),
        "macos" => Some("darwin"),
        "linux" => Some("linux"),
        _ => None,
    }
}

/// `String.prototype.trim`.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|ch: char| {
        matches!(ch, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
            | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}'
            | '\u{3000}' | '\u{feff}')
    })
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    Inputs::from_values(environment).map(|inputs| Arc::new(SmallTools { inputs }) as _)
}

pub fn build_studio_write(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    Inputs::from_values(environment)
        .filter(|inputs| inputs.workspace_root.is_some())
        .map(|inputs| Arc::new(StudioUiStateWrite { inputs }) as _)
}

fn answer(status: u16, headers: &[(&str, &str)], body: Vec<u8>) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
        body,
    }
}

/// `JSON.stringify(JSON.parse(text))` where `text` is a kernel host frame:
/// its objects come out with sorted keys (the host's map), its numbers in
/// JavaScript's spelling.
pub fn node_json(value: &Value) -> Option<String> {
    fn sorted(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let ordered: BTreeMap<&String, Value> =
                    map.iter().map(|(k, v)| (k, sorted(v))).collect();
                Value::Object(ordered.into_iter().map(|(k, v)| (k.clone(), v)).collect())
            }
            Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
            other => other.clone(),
        }
    }
    let text = serde_json::to_string(&sorted(value)).ok()?;
    let parsed = js_json::JsValueGuard::new(js_json::parse(&text).ok()?);
    Some(js_json::stringify(&parsed, false))
}

/// GET terminal-shells and diagnostics/boot-timeline.
pub struct SmallTools {
    pub inputs: Inputs,
}
impl ExtensionHandler for SmallTools {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "desktop.settings_read")]
    }
    fn matches(&self, path: &str) -> bool {
        matches!(path, TERMINAL_SHELLS | BOOT_TIMELINE)
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        match request.uri.path() {
            TERMINAL_SHELLS => self.terminal_shells(),
            BOOT_TIMELINE => self.boot_timeline(),
            _ => Err("rust_domain_route"),
        }
    }
}

impl SmallTools {
    /// `tryReadNativeTerminalShells`.
    pub fn terminal_shells(&self) -> Result<ExtensionResponse, &'static str> {
        self.inputs.host_present()?;
        let frame = terminal_shells::read(
            self.inputs.platform,
            &self.inputs.working_directory,
            &self.inputs.shell_environment,
        );
        let body = frame["bodyJson"].as_str().ok_or("rust_domain_frame")?;
        if frame["status"] != terminal_shells::STATUS || frame["noStore"] != true {
            return Err("rust_domain_frame");
        }
        Ok(answer(terminal_shells::STATUS, &[("content-type", JSON), ("cache-control", "no-store")], body.into()))
    }

    /// `tryReadNativeBootTimeline`.
    pub fn boot_timeline(&self) -> Result<ExtensionResponse, &'static str> {
        self.inputs.host_present()?;
        let mut read = json!({"operation": "read"});
        if let Some(root) = &self.inputs.user_data {
            read["userDataRoot"] = json!(root);
        }
        let raw = desktop_boot_timeline::handle(&read);
        let dedicated = normalize_dates(&raw["dedicated"])?;
        let events = if dedicated.is_empty() { normalize_dates(&raw["recovered"])? } else { dedicated };
        timeline_response(&events)
    }
}

fn timeline_response(events: &[Value]) -> Result<ExtensionResponse, &'static str> {
    let (status, result) = desktop_boot_timeline::timeline(events);
    let body = node_json(&result).ok_or("rust_domain_frame")?;
    Ok(answer(status, &[("content-type", JSON)], body.into_bytes()))
}

#[test]
fn information_boot_read_route() {
    for events in [vec![], vec![json!({"event":"main.start","elapsedMs":0.0})]] {
        let reply = timeline_response(&events).unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.headers, vec![("content-type".to_owned(), JSON.to_owned())]);
        let frame = desktop_boot_timeline::handle(&json!({"operation":"summarize","events":events}));
        assert_eq!(reply.body, node_json(&frame).unwrap().as_bytes());
    }
}

/// `path` when Node's `path.join` would keep it unchanged: absolute, no
/// `.`/`..` segment and no repeated or trailing separator.
fn normalized(path: &Path) -> Option<PathBuf> {
    let rebuilt: PathBuf = path.components().collect();
    let clean = path.is_absolute()
        && path.components().all(|part| !matches!(part, Component::CurDir | Component::ParentDir))
        && rebuilt.as_os_str() == path.as_os_str();
    clean.then_some(rebuilt)
}

/// `normalizeDates`: each event's `utcUnits` becomes `utc`, as
/// `new Date(utc).toISOString()`. Only the form `toISOString` itself writes
/// is decided here; any other spelling is `Date.parse`'s and relays.
fn normalize_dates(events: &Value) -> Result<Vec<Value>, &'static str> {
    let events = events.as_array().ok_or("rust_domain_frame")?;
    events
        .iter()
        .map(|event| {
            let units: Vec<u16> = event["utcUnits"]
                .as_array()
                .ok_or("rust_domain_frame")?
                .iter()
                .map(|unit| unit.as_u64().and_then(|u| u16::try_from(u).ok()))
                .collect::<Option<_>>()
                .ok_or("rust_domain_frame")?;
            let utc = String::from_utf16(&units).map_err(|_| "boot_timeline_date_form")?;
            if !iso_instant(&utc) {
                return Err("boot_timeline_date_form");
            }
            let mut normalized = event.as_object().ok_or("rust_domain_frame")?.clone();
            normalized.remove("utcUnits");
            normalized.insert("utc".into(), Value::String(utc));
            Ok(Value::Object(normalized))
        })
        .collect()
}

/// `YYYY-MM-DDTHH:mm:ss.sssZ` naming a real instant: `Date.parse` reads it
/// exactly and `toISOString` writes it back unchanged.
pub fn iso_instant(text: &str) -> bool {
    let b = text.as_bytes();
    let digits = |range: std::ops::Range<usize>| b[range.clone()].iter().all(u8::is_ascii_digit);
    let number = |range: std::ops::Range<usize>| -> u32 { text[range].parse().unwrap_or(u32::MAX) };
    if b.len() != 24
        || [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':'), (19, b'.'), (23, b'Z')]
            .iter()
            .any(|(at, ch)| b[*at] != *ch)
        || ![0..4, 5..7, 8..10, 11..13, 14..16, 17..19, 20..23].into_iter().all(digits)
    {
        return false;
    }
    let (year, month, day) = (number(0..4), number(5..7), number(8..10));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day) && number(11..13) < 24 && number(14..16) < 60 && number(17..19) < 60
}

/// PATCH studio-ui-state: `tryExecuteNativeStudioAppUiState` for a write.
/// The domain's own lock serializes the shell's writes; while this row is on
/// Node reaches the file only through a request this row relayed unwritten.
pub struct StudioUiStateWrite {
    pub inputs: Inputs,
}
impl ExtensionHandler for StudioUiStateWrite {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("PATCH", "workspace.edit")]
    }
    fn matches(&self, path: &str) -> bool {
        path == STUDIO_UI_STATE
    }
    fn max_body(&self, _method: &http::Method, _action: &'static str) -> usize {
        STUDIO_MAX_BODY
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        self.write(&request.session.tenant_id, &request.session.user_id, request.body, iso_now()?)
    }
}

const NO_STORE: (&str, &str) = ("cache-control", "no-store, max-age=0");
/// The route's catch for the backend's "invalid response" throw.
pub const INVALID_FRAME: &[u8] =
    br#"{"ok":false,"error":"Native Studio UI state returned an invalid response."}"#;

impl StudioUiStateWrite {
    pub fn write(
        &self,
        tenant_id: &str,
        user_id: &str,
        body: &[u8],
        now: String,
    ) -> Result<ExtensionResponse, &'static str> {
        self.inputs.host_present()?;
        // `getTenantStorageRoot(tenantId.trim())`; a root Node would refuse
        // relays, so Node writes its own message after validating the body.
        let tenant_root = storage_paths::tenant_storage_root(
            self.inputs.workspace_root.as_deref(),
            &self.inputs.working_directory,
            js_trim(tenant_id),
        )?;
        tenant_root.to_str().ok_or("rust_domain_profile")?;
        // `request.text()`: UTF-8 with replacement, a leading BOM dropped.
        let body = String::from_utf8_lossy(body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(body));
        let tenant: Vec<u16> = tenant_id.encode_utf16().collect();
        let user: Vec<u16> = user_id.encode_utf16().collect();
        let frame = studio::handle(&tenant_root, &tenant, &user, "PATCH", &body, &now, Default::default());
        studio_answer(&frame)
    }
}

/// What Node's backend and route make of a write frame. A schema exception
/// relays: Node rethrows it, and it is raised before anything is written.
pub fn studio_answer(frame: &Value) -> Result<ExtensionResponse, &'static str> {
    let invalid = || answer(500, &[("content-type", JSON), NO_STORE], INVALID_FRAME.to_vec());
    let status = frame["status"].as_u64().filter(|status| [200, 400, 500].contains(status));
    let (Some(status), Some(no_store), Some(body)) =
        (status, frame["noStore"].as_bool(), frame["bodyJson"].as_str())
    else {
        return Ok(invalid());
    };
    let mut headers = vec![("content-type", JSON)];
    if no_store {
        headers.push(NO_STORE);
    }
    if status == 200 && body.starts_with("{\"ok\":true,") {
        return Ok(answer(200, &headers, body.as_bytes().to_vec()));
    }
    let Some(parsed) = js_json::parse(body).ok().map(js_json::JsValueGuard::new) else {
        return Ok(invalid());
    };
    if !matches!(parsed.get("ok"), Some(js_json::JsValue::Bool(_)))
        || !matches!(*parsed, js_json::JsValue::Object(_))
    {
        return Ok(invalid());
    }
    if status == 500 && frame["schemaException"] == "type_error" {
        return Err("studio_ui_state_schema_exception");
    }
    let body = js_json::stringify(&parsed, false);
    Ok(answer(status as u16, &headers, body.into_bytes()))
}

/// `new Date().toISOString()`.
fn iso_now() -> Result<String, &'static str> {
    let at = time::OffsetDateTime::now_utc();
    if at.year() > 9999 || at.year() < 0 {
        return Err("rust_domain_clock");
    }
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.millisecond()
    ))
}

#[cfg(test)]
#[path = "native_route_rust_domains_tests.rs"]
mod tests;
