use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{Duration, Instant};
pub const READ_TIMEOUT: Duration = Duration::from_secs(30);
pub const SETUP_TIMEOUT: Duration = Duration::from_secs(900);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Readiness {
    Ready,
    NotConfigured,
    UpdateRequired,
}
#[derive(Debug, Clone, Serialize)]
pub struct SandboxStatus {
    pub mode: Option<String>,
    pub readiness: Option<Readiness>,
    pub state: &'static str,
}
pub fn project_status(mode: Option<String>, readiness: Option<Readiness>) -> SandboxStatus {
    let state = match (mode.as_deref(), readiness) {
        (Some("elevated"), Some(Readiness::Ready)) => "ready",
        (Some("elevated"), Some(Readiness::UpdateRequired)) => "updateNeeded",
        _ => "setupNeeded",
    };
    SandboxStatus {
        mode,
        readiness,
        state,
    }
}
/// A binding prepared and verified by the native Codex runtime authority.
/// CODEX_HOME is the exact home the metadata operation is for.
#[derive(Debug, Clone)]
pub struct MetadataBinding {
    pub executable: PathBuf,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}
#[derive(Debug, PartialEq, Eq)]
pub enum SessionPurpose {
    Metadata,
}
#[derive(Debug)]
pub struct SessionOptions {
    pub purpose: SessionPurpose,
    pub install_apply_patch_shim: bool,
    pub binding: MetadataBinding,
    pub deadline: Instant,
}
pub struct Notification {
    pub method: String,
    pub params: Value,
}
/// The existing native app-server adapter implements this metadata protocol.
/// Requests use absolute deadlines, including writes and response settlement.
/// Notifications MUST queue from process creation, including a setupCompleted
/// notification received before the setupStart response. `next_notification`
/// returns queued frames in order and enforces the passed absolute deadline.
/// `dispose` is idempotent and joins readers and terminates the owned process
/// tree, even on request failure, deadline expiry, or an early setup refusal.
pub trait MetadataSession {
    fn request(
        &mut self,
        method: &str,
        params: Option<Value>,
        deadline: Instant,
    ) -> Result<Value, String>;
    fn notify(&mut self, method: &str, params: Option<Value>) -> Result<(), String>;
    fn next_notification(&mut self, deadline: Instant) -> Result<Notification, String>;
    fn dispose(&mut self);
}
/// Open an UNINITIALIZED, hidden-window, contained native `app-server --stdio`
/// session. The adapter verifies the supplied runtime, enforces the absolute
/// whole-session deadline and cancellation, and owns all threads/child cleanup.
/// Failed `open` must release every resource it acquired. This interface is
/// in-process Rust and does not introduce a Node transport or a second adapter.
pub trait MetadataSessionFactory: Sync {
    fn open(&self, options: SessionOptions) -> Result<Box<dyn MetadataSession>, String>;
}
/// Resolve the current personal home and safe environment through the native
/// Codex runtime owner. None means unsupported OS or unavailable trusted CLI.
pub trait PersonalCodexBinding: Sync {
    fn bind(&self) -> Result<Option<MetadataBinding>, String>;

    fn bind_api_key(&self, _connection_id: &str, _prepare: bool) -> Result<Option<MetadataBinding>, String> {
        Err("codex_home_unavailable".into())
    }
}
pub trait SandboxCacheInvalidator: Sync {
    fn invalidate(&self);
}
pub struct SandboxDomain<'a> {
    pub binding: &'a dyn PersonalCodexBinding,
    pub factory: &'a dyn MetadataSessionFactory,
    pub cache: &'a dyn SandboxCacheInvalidator,
    pub client_version: &'a str,
}
struct SessionGuard(Box<dyn MetadataSession>);
impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.0.dispose();
    }
}

fn request(
    session: &mut dyn MetadataSession,
    method: &str,
    params: Option<Value>,
    whole: Instant,
) -> Result<Value, String> {
    let now = Instant::now();
    if now >= whole {
        return Err("metadata_timeout".into());
    }
    session.request(method, params, (now + READ_TIMEOUT).min(whole))
}

fn read_status(session: &mut dyn MetadataSession, whole: Instant) -> Result<SandboxStatus, String> {
    let config = request(session, "config/read", Some(serde_json::json!({})), whole)?;
    let readiness = request(session, "windowsSandbox/readiness", None, whole)?;
    let mode = config
        .get("config")
        .and_then(|c| c.get("windows"))
        .and_then(|w| w.get("sandbox"))
        .and_then(Value::as_str)
        .map(crate::js_trim)
        .filter(|m| !m.is_empty())
        .map(str::to_owned);
    let readiness = match readiness.get("status").and_then(Value::as_str) {
        Some("ready") => Some(Readiness::Ready),
        Some("notConfigured") => Some(Readiness::NotConfigured),
        Some("updateRequired") => Some(Readiness::UpdateRequired),
        _ => None,
    };
    Ok(project_status(mode, readiness))
}

impl SandboxDomain<'_> {
    fn session(&self, binding: MetadataBinding, whole: Instant) -> Result<SessionGuard, String> {
        if binding
            .env
            .get("CODEX_HOME")
            .is_none_or(|home| crate::js_trim(home).is_empty())
        {
            return Err("codex_home_unavailable".into());
        }
        let mut session = SessionGuard(self.factory.open(SessionOptions {
            purpose: SessionPurpose::Metadata,
            install_apply_patch_shim: false,
            binding,
            deadline: whole,
        })?);
        request(
            session.0.as_mut(),
            "initialize",
            Some(
                serde_json::json!({"clientInfo":{"name":"codevalanche","title":"Codevalanche","version":self.client_version},"capabilities":{"experimentalApi":true,"requestAttestation":false}}),
            ),
            whole,
        )?;
        session.0.notify("initialized", None)?;
        Ok(session)
    }

    pub fn get(&self) -> crate::HttpReply {
        use serde_json::json;
        let binding = match self.binding.bind() {
            Ok(Some(binding)) => binding,
            Ok(None) => return crate::HttpReply::json(200, json!({"ok":true,"supported":false})),
            Err(_) => {
                return crate::HttpReply::json(
                    200,
                    json!({"ok":false,"supported":true,"error":"status_unavailable"}),
                );
            }
        };
        let whole = Instant::now() + READ_TIMEOUT;
        let result = self
            .session(binding, whole)
            .and_then(|mut session| read_status(session.0.as_mut(), whole));
        crate::HttpReply::json(
            200,
            match result {
                Ok(status) => json!({"ok":true,"supported":true,"status":status}),
                Err(_) => json!({"ok":false,"supported":true,"error":"status_unavailable"}),
            },
        )
    }

    fn setup(&self, binding: MetadataBinding) -> Result<Value, String> {
        use serde_json::json;
        let whole = Instant::now() + SETUP_TIMEOUT;
        let mut session = self.session(binding, whole)?;
        let started = request(
            session.0.as_mut(),
            "windowsSandbox/setupStart",
            Some(json!({"mode":"elevated"})),
            whole,
        )?;
        if started.get("started").and_then(Value::as_bool) != Some(true) {
            return Ok(json!({"ok":false,"error":"setup_not_started"}));
        }
        loop {
            if Instant::now() >= whole {
                return Err("metadata_timeout".into());
            }
            let notification = session.0.next_notification(whole)?;
            if notification.method != "windowsSandbox/setupCompleted" {
                continue;
            }
            if notification.params.get("success").and_then(Value::as_bool) != Some(true) {
                let error = notification
                    .params
                    .get("error")
                    .and_then(Value::as_str)
                    .map(crate::js_trim)
                    .filter(|e| !e.is_empty())
                    .unwrap_or("setup_failed");
                return Ok(json!({"ok":false,"error":error}));
            }
            return Ok(json!({"ok":true,"status":read_status(session.0.as_mut(),whole)?}));
        }
    }

    pub fn post(&self, body: &[u8]) -> crate::HttpReply {
        use serde_json::json;
        let body = serde_json::from_slice::<Value>(body).unwrap_or(Value::Null);
        if body.get("action").and_then(Value::as_str) != Some("setup") {
            return crate::HttpReply::json(400, json!({"ok":false,"error":"unsupported_action"}));
        }
        let binding = match self.binding.bind() {
            Ok(Some(binding)) => binding,
            Ok(None) => {
                return crate::HttpReply::json(
                    409,
                    json!({"ok":false,"error":"unsupported_platform"}),
                );
            }
            Err(_) => {
                return crate::HttpReply::json(200, json!({"ok":false,"error":"setup_failed"}));
            }
        };
        let result = match self.setup(binding) {
            Ok(result) => {
                self.cache.invalidate();
                result
            }
            Err(_) => json!({"ok":false,"error":"setup_failed"}),
        };
        crate::HttpReply::json(200, result)
    }
}
