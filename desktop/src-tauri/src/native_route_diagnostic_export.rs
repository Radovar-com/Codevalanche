//! POST diagnostic-pack: the diagnostic export's session registry, in the
//! shell. Node kept it (`diagnosticExportSessions`, the prepare gate in
//! `codevalancheDiagnosticExportRoute.ts`) and called the kernel host for the
//! domain work; the shell now holds both and calls the same domain handlers
//! in-process, so a payload without Node answers the whole route.
//!
//! * The registry keeps at most four redacted snapshots, each for five
//!   minutes, under the owner (`JSON.stringify([tenantId, userId])`) that
//!   prepared it. A download never collects again: it zips the snapshot the
//!   person reviewed.
//! * One prepare runs at a time in the process; a second finds the gate held
//!   and is answered 409.
//! * The preview's `versions.json` has no Node version: there is no Node to
//!   name. The collector writes the `node` key only when a caller sends one.
//!
//! This is the one "Export logs" door: prepare, download and discard. There
//! is no GET (no list of saved packs, no remote switch): the file is saved
//! where the person picks, through the native save dialog.
use super::{Inputs, JSON};
use crate::proxy::http_ingress::extensions::{
    ExtensionHandler, ExtensionRequest, ExtensionResponse, BODY_CEILING,
};
use codevalanche_desktop_route_domains::studio_app_ui_state::js_json::{self, JsValue, JsValueGuard};
use codevalanche_native_host::desktop_diagnostic_pack;
use http::Method;
use serde_json::json;
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};

const NO_STORE: &str = "no-store";
/// `DiagnosticExportSessions`: four snapshots, five minutes each.
const MAX_ENTRIES: usize = 4;
const LIFETIME_MS: u64 = 5 * 60 * 1000;

/// Short-lived redacted snapshots (`DiagnosticExportSessions`).
pub struct Sessions {
    entries: Mutex<Vec<Entry>>,
    now: Box<dyn Fn() -> u64 + Send + Sync>,
    token: Box<dyn Fn() -> String + Send + Sync>,
}
struct Entry {
    token: String,
    owner: String,
    expires: u64,
    preview_json: String,
}
impl Sessions {
    pub fn new(
        now: impl Fn() -> u64 + Send + Sync + 'static,
        token: impl Fn() -> String + Send + Sync + 'static,
    ) -> Self {
        Self { entries: Mutex::new(Vec::new()), now: Box::new(now), token: Box::new(token) }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
    /// `prepare`: expired entries go first, then the oldest while four are held.
    pub fn prepare(&self, owner: &str, preview_json: String) -> String {
        let mut entries = self.lock();
        let now = (self.now)();
        entries.retain(|entry| entry.expires > now);
        while entries.len() >= MAX_ENTRIES {
            entries.remove(0);
        }
        let token = (self.token)();
        entries.push(Entry { token: token.clone(), owner: owner.to_owned(), expires: (self.now)() + LIFETIME_MS, preview_json });
        token
    }
    /// `snapshot`: the preview, only for its owner and before it expires.
    pub fn snapshot(&self, owner: &str, token: &str) -> Option<String> {
        let now = (self.now)();
        self.lock()
            .iter()
            .find(|entry| entry.token == token && entry.owner == owner && entry.expires > now)
            .map(|entry| entry.preview_json.clone())
    }
    /// `discard`: only the owner's entry goes.
    pub fn discard(&self, owner: &str, token: &str) {
        self.lock().retain(|entry| !(entry.token == token && entry.owner == owner));
    }
}

fn random_token() -> String {
    let bytes: [u8; 24] = rand::random();
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn system_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// The process-wide prepare gate (`beginDiagnosticExportPreparation`).
#[derive(Default)]
pub struct Gate(AtomicBool);
pub struct Held<'a>(&'a Gate);
impl Gate {
    pub fn begin(&self) -> Option<Held<'_>> {
        self.0.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).ok().map(|_| Held(self))
    }
}
impl Drop for Held<'_> {
    fn drop(&mut self) {
        self.0 .0.store(false, Ordering::SeqCst);
    }
}

/// What `os.platform()`, `os.release()` and `os.arch()` answer.
#[derive(Clone, Debug, PartialEq)]
pub struct HostFacts {
    pub platform: String,
    pub release: String,
    pub arch: String,
}
impl HostFacts {
    pub fn current() -> Self {
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            "x86" => "ia32",
            other => other,
        };
        Self {
            platform: super::node_platform().unwrap_or("").to_owned(),
            release: os_release(),
            arch: arch.to_owned(),
        }
    }
}
#[cfg(unix)]
fn os_release() -> String {
    // SAFETY: `uname` fills the zeroed struct it is given; the release is a
    // NUL-terminated string inside it.
    unsafe {
        let mut name: libc::utsname = std::mem::zeroed();
        if libc::uname(&mut name) != 0 {
            return String::new();
        }
        std::ffi::CStr::from_ptr(name.release.as_ptr()).to_string_lossy().into_owned()
    }
}
#[cfg(windows)]
fn os_release() -> String {
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(information: *mut OSVERSIONINFOW) -> i32;
    }
    // SAFETY: the structure is zeroed and sized as `RtlGetVersion` requires.
    unsafe {
        let mut info: OSVERSIONINFOW = std::mem::zeroed();
        info.dwOSVersionInfoSize = std::mem::size_of::<OSVERSIONINFOW>() as u32;
        if RtlGetVersion(&mut info) != 0 {
            return String::new();
        }
        format!("{}.{}.{}", info.dwMajorVersion, info.dwMinorVersion, info.dwBuildNumber)
    }
}
#[cfg(not(any(unix, windows)))]
fn os_release() -> String {
    String::new()
}

fn reply(status: u16, headers: &[(&str, &str)], body: Vec<u8>) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
        body,
    }
}
fn no_store(status: u16, body: &str) -> ExtensionResponse {
    reply(status, &[("content-type", JSON), ("cache-control", NO_STORE)], body.as_bytes().to_vec())
}
/// `readCodevalancheRouteJsonObjectBody`'s refusals (no `cache-control`).
fn invalid_request(with_issue: bool) -> ExtensionResponse {
    let body = if with_issue {
        r#"{"ok":false,"error":"diagnostic_request_invalid","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]}"#
    } else {
        r#"{"ok":false,"error":"diagnostic_request_invalid"}"#
    };
    reply(400, &[("content-type", JSON)], body.as_bytes().to_vec())
}
fn failed() -> ExtensionResponse {
    no_store(400, r#"{"ok":false,"error":"diagnostic_export_failed"}"#)
}

fn text_of(value: Option<&JsValue>) -> Option<&[u16]> {
    match value {
        Some(JsValue::String(units)) => Some(units),
        _ => None,
    }
}
fn is(value: Option<&JsValue>, expected: &str) -> bool {
    text_of(value).is_some_and(|units| units == js_json::utf16(expected).as_slice())
}

/// `path.resolve(base, path)`: the lexical result, with no filesystem access.
fn resolve(base: &Path, path: &Path) -> PathBuf {
    let joined = if path.is_absolute() { path.to_path_buf() } else { base.join(path) };
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub struct DiagnosticPack {
    inputs: Inputs,
    sessions: Arc<Sessions>,
    gate: Arc<Gate>,
    facts: HostFacts,
}

/// The registry and the gate belong to the process, not to a table build.
fn process_state() -> (Arc<Sessions>, Arc<Gate>) {
    static STATE: OnceLock<(Arc<Sessions>, Arc<Gate>)> = OnceLock::new();
    STATE
        .get_or_init(|| (Arc::new(Sessions::new(system_now_ms, random_token)), Arc::new(Gate::default())))
        .clone()
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let inputs = Inputs::from_values(environment)?;
    let (sessions, gate) = process_state();
    Some(Arc::new(DiagnosticPack { inputs, sessions, gate, facts: HostFacts::current() }))
}

impl DiagnosticPack {
    pub fn with_ports(inputs: Inputs, sessions: Arc<Sessions>, gate: Arc<Gate>, facts: HostFacts) -> Self {
        Self { inputs, sessions, gate, facts }
    }

    /// The managed engine's roots as `resolveCodevalancheManagedLocalEnginePaths`
    /// reads them, and the settings file the collector reads.
    fn roots(&self) -> Result<(PathBuf, PathBuf, PathBuf), &'static str> {
        let inputs = &self.inputs;
        let user_data = inputs.user_data.as_deref().filter(|dir| !dir.is_empty()).ok_or("rust_domain_profile")?;
        let cwd = &inputs.working_directory;
        let user_data = resolve(cwd, Path::new(user_data));
        let model_store = match &inputs.model_store {
            Some(store) => resolve(cwd, Path::new(store)),
            None => user_data.join("codevalanche-models"),
        };
        let settings = match inputs.settings_path.as_deref().filter(|path| !path.is_empty()) {
            Some(path) => PathBuf::from(path),
            None => user_data.join("settings.json"),
        };
        Ok((user_data, model_store, settings))
    }

    fn default_version_json(&self) -> String {
        let version = self.inputs.package_version.as_deref().filter(|v| !v.is_empty()).unwrap_or("unknown");
        serde_json::to_string(version).unwrap_or_else(|_| "\"unknown\"".into())
    }

    /// `collectDiagnosticExport` through the domain's collector: no Node version.
    fn collect(&self, app_version_json: &str) -> Option<String> {
        let (user_data, model_store, settings) = self.roots().ok()?;
        let frame = desktop_diagnostic_pack::execute(&json!({
            "operation": "collect",
            "userDataRoot": user_data.to_str()?,
            "modelStoreRoot": model_store.to_str()?,
            "settingsPath": settings.to_str()?,
            "appVersionJson": app_version_json,
            "platform": self.facts.platform,
            "release": self.facts.release,
            "arch": self.facts.arch,
        }));
        if frame["ok"] != true {
            return None;
        }
        frame["previewJson"].as_str().map(str::to_owned)
    }

    fn zip(&self, snapshot: &str, selected_json: &str) -> Option<Vec<u8>> {
        use base64::Engine;
        let frame = desktop_diagnostic_pack::execute(&json!({
            "operation": "zip", "previewJson": snapshot, "selectedJson": selected_json,
        }));
        if frame["ok"] != true {
            return None;
        }
        base64::engine::general_purpose::STANDARD.decode(frame["bodyBase64"].as_str()?).ok()
    }

    /// `POST` as Node's route answers it, or the reason Node answers instead.
    pub fn post(&self, owner: &str, body: &[u8]) -> Result<ExtensionResponse, &'static str> {
        // `Request.text()`: UTF-8 with replacement, one leading BOM dropped.
        let text = String::from_utf8_lossy(body);
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        let Ok(parsed) = js_json::parse(text) else {
            return Ok(invalid_request(true));
        };
        let parsed = JsValueGuard::new(parsed);
        if !matches!(*parsed, JsValue::Object(_)) {
            return Ok(invalid_request(false));
        }
        // Without a profile there are no roots to read.
        self.roots()?;
        self.inputs.host_present()?;
        let (body, action) = (&*parsed, parsed.get("action"));
        let preparing = is(action, "prepare");
        let _held = if preparing {
            match self.gate.begin() {
                Some(held) => Some(held),
                None => return Ok(no_store(409, r#"{"ok":false}"#)),
            }
        } else {
            None
        };
        // The registry admits or revokes the snapshot before any other work.
        let mut captured = None;
        if let Some(token) = text_of(body.get("token")) {
            let token = String::from_utf16_lossy(token);
            if is(action, "download") {
                match self.sessions.snapshot(owner, &token) {
                    Some(snapshot) => captured = Some(snapshot),
                    None => return Ok(failed()),
                }
            } else if is(action, "discard") {
                self.sessions.discard(owner, &token);
            }
        }
        let default_version = self.default_version_json();
        let validation = desktop_diagnostic_pack::execute(&json!({
            "operation": "validate",
            "bodyJson": js_json::stringify(body, false),
            "defaultAppVersionJson": default_version,
        }));
        if validation["ok"] != true {
            return Ok(failed());
        }
        match validation["action"].as_str() {
            Some("prepare") => {
                let version = validation["appVersionJson"].as_str().unwrap_or(&default_version).to_owned();
                let Some(preview) = self.collect(&version) else { return Ok(failed()) };
                let token = self.sessions.prepare(owner, preview.clone());
                let body = format!(r#"{{"ok":true,"token":"{token}","preview":{preview}}}"#);
                Ok(reply(200, &[("content-type", JSON), ("cache-control", NO_STORE)], body.into_bytes()))
            }
            Some("discard") if validation["token"].is_string() => Ok(no_store(200, r#"{"ok":true}"#)),
            Some("download") => {
                let (Some(_), Some(selected)) = (validation["token"].as_str(), validation["selectedJson"].as_str()) else {
                    return Ok(failed());
                };
                let Some(snapshot) = captured else { return Ok(failed()) };
                let Some(zip) = self.zip(&snapshot, selected) else { return Ok(failed()) };
                Ok(reply(
                    200,
                    &[
                        ("cache-control", NO_STORE),
                        ("content-type", "application/zip"),
                        ("content-disposition", r#"attachment; filename="codevalanche-diagnostics.zip""#),
                    ],
                    zip,
                ))
            }
            _ => Ok(failed()),
        }
    }
}

impl ExtensionHandler for DiagnosticPack {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "desktop.settings_write")]
    }
    fn matches(&self, path: &str) -> bool {
        path == super::DIAGNOSTIC_PACK
    }
    fn max_body(&self, _method: &Method, _action: &'static str) -> usize {
        BODY_CEILING
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let owner = serde_json::to_string(&[&request.session.tenant_id, &request.session.user_id])
            .map_err(|_| "rust_domain_owner")?;
        self.post(&owner, request.body)
    }
}

#[cfg(test)]
#[path = "native_route_diagnostic_export_tests.rs"]
mod tests;
