//! FN-3's `workspace.computer` owner: the Activity panel's Computer Use card
//! (`activity/computer-use`), ported from
//! `app/api/codevalanche/workspaces/[workspaceId]/activity/computer-use/route.ts`
//! over `lib/codevalanche/workspace/workspaceComputerUseSessionRegistry.ts`.
//!
//! - GET reads the session registry (one row per workspace, ten minutes
//!   after its last change, never while a question waits for the person).
//! - POST needs the Computer Use authority exactly as Node's
//!   `getCodevalancheDesktopComputerUseRuntimeFromEnv`: the host executable
//!   resolved and (packaged) verified against its manifest, and an absolute
//!   profile. Without it: `computer_use_authority_unavailable` (503).
//! - L4b: when this process owns Computer Use (`agents_tools_computer`), the
//!   authority is that one runtime: a decision settles its pending question
//!   (`decideAppAccess`) and a Stop its session or waiting question
//!   (`stopWorkspaceSession`), with the route's 409 for any refusal.
//! - Otherwise a decision or a Stop answers only a question or a session this
//!   process's runs opened, and native runs then offer no Computer Use, so
//!   none is ever pending or active here: `decide` refuses
//!   `computer_use_decision_stale` and `stop` `computer_use_session_stale`
//!   (409), Node's answers when its runtime holds no such question or
//!   session. Nothing is granted or stopped on a guess, and the host process
//!   is never spawned for a refusal.
use codevalanche_agent_runtime::workspace::ports::{ComputerDecision, ComputerUseOwner};
use codevalanche_projects::{ProjectsContext, ProjectsError, ProjectsResult};
#[path = "activity_session_display.rs"]
mod activity_session_display;
use activity_session_display::{BrowserActivity, DisplayTarget, NativeActivity};
use codevalanche_agent_runtime::workspace::http::activity_display::ActivityDisplay;
use codevalanche_desktop_host_domain::accounts::ApplicationLabel;
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

/// `CODEVALANCHE_WORKSPACE_COMPUTER_USE_SESSION_TTL_MS`.
pub const SESSION_TTL_MS: i64 = 10 * 60_000;
pub const HOST_ENV: &str = "CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_EXE";

/// `CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS`.
pub const ACTION_KEYS: &[&str] = &[
    "studio.core.computerUseActionClick",
    "studio.core.computerUseActionDoubleClick",
    "studio.core.computerUseActionDrag",
    "studio.core.computerUseActionInvoke",
    "studio.core.computerUseActionMiddleClick",
    "studio.core.computerUseActionOpenApplication",
    "studio.core.computerUseActionPress",
    "studio.core.computerUseActionRightClick",
    "studio.core.computerUseActionScreenshot",
    "studio.core.computerUseActionScroll",
    "studio.core.computerUseActionSetValue",
    "studio.core.computerUseActionStopControl",
    "studio.core.computerUseActionTakeControl",
    "studio.core.computerUseActionTripleClick",
    "studio.core.computerUseActionType",
    "studio.core.computerUseActionUseApplication",
];

/// `new Date(ms).toISOString()`.
pub fn iso(ms: i64) -> String {
    let t = time::OffsetDateTime::from_unix_timestamp_nanos(ms as i128 * 1_000_000)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.year(), u8::from(t.month()), t.day(), t.hour(), t.minute(), t.second(), t.millisecond()
    )
}
fn parse_ms(text: &str) -> Option<i64> {
    time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|t| (t.unix_timestamp_nanos() / 1_000_000) as i64)
}
pub fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}
/// JavaScript's `String.prototype.trim` whitespace, then `.slice(0, n)` in UTF-16 units.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}
fn js_slice(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}
/// `boundedIdentifier`.
fn bounded(value: &str, max: usize, error: &'static str) -> Result<String, &'static str> {
    let trimmed = js_trim(value);
    let ok = !trimmed.is_empty()
        && trimmed.encode_utf16().count() <= max
        && trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b));
    if ok { Ok(trimmed.into()) } else { Err(error) }
}

/// `sanitizeComputerUseAction`: a declared key with at most eight bounded params.
pub fn sanitize_action(action: Option<&Value>) -> Value {
    let Some(action) = action.filter(|a| a.is_object()) else { return Value::Null };
    let Some(key) = action["key"].as_str().filter(|k| ACTION_KEYS.contains(k)) else { return Value::Null };
    let Some(params) = action.get("params").and_then(Value::as_object) else {
        return json!({ "key": key });
    };
    let params: Map<String, Value> = params
        .iter()
        .take(8)
        .map(|(name, value)| {
            let value = match value {
                Value::Number(n) => n.as_f64().filter(|f| f.is_finite()).map_or(json!(0), |_| value.clone()),
                Value::String(s) => json!(js_slice(s, 120)),
                // `String(value)` of what the TS type does not admit.
                Value::Bool(b) => json!(b.to_string()),
                Value::Null => json!("null"),
                Value::Array(_) | Value::Object(_) => json!("[object Object]"),
            };
            (name.clone(), value)
        })
        .collect();
    json!({ "key": key, "params": params })
}

/// What a native session row is recorded from (`recordCodevalancheWorkspaceNativeComputerUseSession`).
pub struct NativeSessionInput<'a> {
    pub workspace_id: &'a str,
    pub session_id: &'a str,
    pub status: &'a str,
    pub app_id: &'a str,
    pub app_display_name: &'a str,
    pub control_tier: &'a str,
    pub target_id: Option<&'a str>,
    pub target_title: Option<&'a str>,
    pub action: Option<&'a Value>,
    /// `(kind, nonce, answer_in_conversation)`.
    pub pending_decision: Option<(&'a str, &'a str, bool)>,
    pub failure: Option<&'a str>,
    pub now_ms: i64,
}

/// `workspaceComputerUseSessionRegistry.ts`: one row per workspace.
#[derive(Default)]
pub struct SessionRegistry {
    sessions: Mutex<BTreeMap<String, Value>>,
}
impl SessionRegistry {
    fn rows(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Value>> {
        self.sessions.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `recordCodevalancheWorkspaceComputerUseSession`: the browser preview row.
    pub fn record_browser(
        &self,
        workspace_id: &str,
        tool: &str,
        url: &str,
        title: Option<&str>,
        screenshot_path: Option<&str>,
        now_ms: i64,
    ) -> Result<Value, &'static str> {
        let workspace_id = js_trim(workspace_id);
        if workspace_id.is_empty() || workspace_id.encode_utf16().count() > 160 {
            return Err("computer_use_workspace_invalid");
        }
        let parsed = url::Url::parse(url).map_err(|_| "computer_use_preview_url_invalid")?;
        if parsed.scheme() != "http" || !matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")) {
            return Err("computer_use_preview_url_invalid");
        }
        let now = iso(now_ms);
        let mut rows = self.rows();
        let previous = rows.get(workspace_id).filter(|row| row.get("source").is_none()).cloned();
        let old = |key: &str| previous.as_ref().and_then(|row| row[key].as_str()).map(str::to_owned);
        let title = title.map(|t| js_slice(js_trim(t), 240)).filter(|t| !t.is_empty());
        let session = json!(BrowserActivity {
            session_id: old("sessionId").unwrap_or_else(|| format!("computer-use:{workspace_id}")),
            workspace_id: workspace_id.into(),
            status: "active".into(),
            url: parsed.to_string(),
            title: title.or_else(|| old("title").filter(|t| !t.is_empty())).unwrap_or_else(|| "Computer Use".into()),
            screenshot_path: screenshot_path.filter(|p| !p.is_empty()).map(str::to_owned).or_else(|| old("screenshotPath")),
            last_tool: tool.into(),
            started_at: old("startedAt").unwrap_or_else(|| now.clone()),
            updated_at: now,
        });
        rows.insert(workspace_id.into(), session.clone());
        Ok(session)
    }

    /// `recordCodevalancheWorkspaceNativeComputerUseSession`.
    pub fn record_native(&self, input: NativeSessionInput<'_>) -> Result<Value, &'static str> {
        let workspace_id = bounded(input.workspace_id, 160, "computer_use_workspace_invalid")?;
        let session_id = bounded(input.session_id, 240, "computer_use_session_invalid")?;
        let app_id = bounded(input.app_id, 256, "computer_use_app_invalid")?;
        let target_id = input.target_id.filter(|t| !t.is_empty()).map(|t| bounded(t, 256, "computer_use_target_invalid")).transpose()?;
        let pending = match input.pending_decision {
            Some((kind, nonce, in_conversation)) => {
                let mut decision = json!({
                    "kind": kind,
                    "nonce": bounded(nonce, 256, "computer_use_nonce_invalid")?,
                    "decision": null,
                    "decidedAt": null,
                });
                if in_conversation {
                    decision["answerIn"] = json!("conversation");
                }
                decision
            }
            None => Value::Null,
        };
        let now = iso(input.now_ms);
        let mut rows = self.rows();
        let started = rows
            .get(&workspace_id)
            .filter(|row| row["source"] == "native" && row["sessionId"] == session_id.as_str())
            .map(|row| row["startedAt"].clone());
        let display = js_slice(js_trim(input.app_display_name), 240);
        let target_title = input.target_title.map(|t| js_slice(js_trim(t), 240)).filter(|t| !t.is_empty());
        let session = json!(NativeActivity {
            session_id,
            workspace_id: workspace_id.clone(),
            source: "native".into(),
            status: input.status.into(),
            url: "http://127.0.0.1/studio/computer-use-pip".into(),
            title: target_title.clone().or_else(|| (!display.is_empty()).then(|| display.clone())).unwrap_or_else(|| "Computer Use".into()),
            last_tool: "computer_use_native".into(),
            app: ApplicationLabel {
                id: app_id,
                display_name: if display.is_empty() { "Approved application".to_owned() } else { display },
            },
            control_tier: input.control_tier.into(),
            target: target_id.map(|id| DisplayTarget { id, title: target_title }),
            action: sanitize_action(input.action),
            pending_decision: pending,
            failure: input.failure.map(|f| js_slice(js_trim(f), 240)).filter(|f| !f.is_empty()),
            started_at: started.unwrap_or_else(|| json!(now)),
            updated_at: now,
        });
        rows.insert(workspace_id, session.clone());
        Ok(session)
    }

    /// `settleCodevalancheWorkspaceComputerUseDecision`.
    pub fn settle(&self, workspace_id: &str, nonce: &str, decision: ComputerDecision, now_ms: i64) -> Result<Value, &'static str> {
        let mut rows = self.rows();
        let Some(session) = rows.get(js_trim(workspace_id)).filter(|row| row["source"] == "native").cloned() else {
            return Err("computer_use_decision_stale");
        };
        let pending = &session["pendingDecision"];
        if !pending.is_object() || pending["nonce"] != nonce || !pending["decision"].is_null() {
            return Err("computer_use_decision_stale");
        }
        let (name, status) = match decision {
            ComputerDecision::Deny => ("deny", "stopped"),
            _ if pending["kind"] == "app_access" => (decision_name(decision), "observing"),
            _ => (decision_name(decision), "acting"),
        };
        let now = iso(now_ms);
        let mut next = session.clone();
        next["status"] = json!(status);
        next["pendingDecision"]["decision"] = json!(name);
        next["pendingDecision"]["decidedAt"] = json!(now);
        next["updatedAt"] = json!(now);
        let workspace = session["workspaceId"].as_str().unwrap_or_default().to_owned();
        rows.insert(workspace, next.clone());
        Ok(next)
    }

    /// `readCodevalancheWorkspaceComputerUseSession`: a question still
    /// waiting for the person never ages out.
    pub fn read(&self, workspace_id: &str, now_ms: i64) -> Option<Value> {
        let mut rows = self.rows();
        let session = rows.get(workspace_id)?.clone();
        let waiting = session["source"] == "native"
            && session["pendingDecision"].is_object()
            && session["pendingDecision"]["decision"].is_null();
        if waiting {
            return Some(session);
        }
        // `Date.parse` of an unreadable stamp is NaN: the comparison is false, the row stays.
        if parse_ms(session["updatedAt"].as_str().unwrap_or_default()).is_some_and(|at| now_ms - at > SESSION_TTL_MS) {
            rows.remove(workspace_id);
            return None;
        }
        Some(session)
    }

    /// `clearCodevalancheWorkspaceComputerUseSession`.
    pub fn clear(&self, workspace_id: &str) {
        self.rows().remove(workspace_id);
    }
}
fn decision_name(decision: ComputerDecision) -> &'static str {
    match decision {
        ComputerDecision::AllowOnce => "allow_once",
        ComputerDecision::AllowAlways => "allow_always",
        ComputerDecision::Deny => "deny",
    }
}

/// The process's one registry.
pub fn registry() -> Arc<SessionRegistry> {
    static REGISTRY: OnceLock<Arc<SessionRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(Arc::default).clone()
}

/// `CodevalancheDesktopComputerUseRuntimeConfig`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostConfig {
    pub executable_path: PathBuf,
    pub state_dir: PathBuf,
}

/// `resolveCodevalancheDesktopComputerUseRuntimeConfig`: the declared host
/// executable (or, in a checkout with `CODEVALANCHE_DESKTOP_COMPUTER_USE_DEV=1`,
/// the built one under `cwd`), verified against its package manifest when
/// the app runs packaged, and an absolute profile.
pub fn resolve_host(values: &BTreeMap<String, String>, cwd: &Path, windows: bool) -> Option<HostConfig> {
    let name = if windows { "codevalanche-computer-use-host.exe" } else { "codevalanche-computer-use-host" };
    let get = |key: &str| values.get(key).map(|v| js_trim(v)).filter(|v| !v.is_empty());
    let declared = get(HOST_ENV).map(PathBuf::from).filter(|p| p.is_absolute());
    let dev = values.get("CODEVALANCHE_DESKTOP_COMPUTER_USE_DEV").map(String::as_str) == Some("1");
    let checkout = cwd.join("desktop").join("native").join("rust").join("computer-use").join("target");
    let candidates = declared
        .into_iter()
        .chain(dev.then(|| checkout.join("release").join(name)))
        .chain(dev.then(|| checkout.join("debug").join(name)));
    let packaged = get("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH").map(PathBuf::from);
    let executable_path = candidates
        .into_iter()
        .find(|candidate| candidate.exists() && packaged.as_deref().is_none_or(|root| verify_packaged(candidate, root)))?;
    let user_data = get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(PathBuf::from).filter(|p| p.is_absolute())?;
    Some(HostConfig { executable_path, state_dir: user_data.join("computer-use") })
}

/// `verifyPackagedComputerUseBinary`: a regular file inside the resources,
/// whose `computer-use-manifest.json` names it and its sha256.
fn verify_packaged(executable_path: &Path, resources: &Path) -> bool {
    let check = || -> Option<bool> {
        if !resources.is_absolute() {
            return Some(false);
        }
        let root = std::fs::canonicalize(resources).ok()?;
        let before = std::fs::symlink_metadata(executable_path).ok()?;
        if !before.is_file() {
            return Some(false);
        }
        let executable = std::fs::canonicalize(executable_path).ok()?;
        let relative = executable.strip_prefix(&root).ok()?;
        if relative.as_os_str().is_empty() {
            return Some(false);
        }
        let manifest_path = executable.parent()?.join("computer-use-manifest.json");
        if !std::fs::symlink_metadata(&manifest_path).ok()?.is_file() {
            return Some(false);
        }
        let manifest: Value = serde_json::from_slice(&std::fs::read(&manifest_path).ok()?).ok()?;
        let digest = manifest["sha256"].as_str()?;
        if manifest["format"] != "codevalanche-computer-use-package/v1"
            || manifest["binary"].as_str() != executable.file_name()?.to_str()
            || digest.len() != 64
            || !digest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Some(false);
        }
        Some(format!("{:x}", Sha256::digest(std::fs::read(&executable).ok()?)) == digest)
    };
    check().unwrap_or(false)
}

/// The route owner.
pub struct NativeComputerUseOwner {
    pub host: Option<HostConfig>,
    pub registry: Arc<SessionRegistry>,
}
fn refuse(code: &str) -> ProjectsError {
    ProjectsError::new(409, code, code)
}
impl NativeComputerUseOwner {
    fn authority(&self) -> ProjectsResult<()> {
        if super::agents_tools_computer::owned() {
            return super::agents_tools_computer::runtime()
                .map(|_| ())
                .ok_or_else(|| ProjectsError::new(503, "computer_use_authority_unavailable", "computer_use_authority_unavailable"));
        }
        match self.host {
            Some(_) => Ok(()),
            None => Err(ProjectsError::new(503, "computer_use_authority_unavailable", "computer_use_authority_unavailable")),
        }
    }
}
/// The route's catch: a `computer_use_*` code as it is, anything else
/// `computer_use_decision_failed`, both 409.
fn runtime_refusal(error: codevalanche_desktop_domain_api::computer_use::protocol::ComputerUseError) -> ProjectsError {
    let message = error.message;
    let code = match message.strip_prefix("computer_use_") {
        Some(rest) if !rest.is_empty() && rest.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_')) => message.as_str(),
        _ => "computer_use_decision_failed",
    };
    refuse(code)
}
fn workspace_id(manifest: &Value) -> ProjectsResult<&str> {
    manifest["id"].as_str().filter(|id| !id.is_empty()).ok_or_else(|| refuse("computer_use_workspace_invalid"))
}
impl ComputerUseOwner for NativeComputerUseOwner {
    fn session(&self, _: &ProjectsContext, manifest: &Value) -> ProjectsResult<Option<Value>> {
        Ok(self.registry.read(workspace_id(manifest)?, now_ms()))
    }
    /// `stopWorkspaceSession`: neither a waiting question (`pending-<runId>`)
    /// nor an active session belongs to a native run.
    fn stop(&self, _: &ProjectsContext, manifest: &Value, session: &str) -> ProjectsResult<Value> {
        self.authority()?;
        let workspace = workspace_id(manifest)?;
        let Some(runtime) = super::agents_tools_computer::runtime() else {
            return Err(refuse("computer_use_session_stale"));
        };
        runtime.stop_workspace_session(js_trim(workspace), js_trim(session)).map_err(runtime_refusal)?;
        Ok(json!(StopDisplay { ok: true }))
    }
    /// `decideAppAccess`: no native run holds an app-access question.
    fn decide(&self, _: &ProjectsContext, manifest: &Value, nonce: &str, decision: ComputerDecision) -> ProjectsResult<Value> {
        use codevalanche_desktop_domain_api::computer_use::ApprovalDecision;
        self.authority()?;
        let workspace = workspace_id(manifest)?;
        let Some(runtime) = super::agents_tools_computer::runtime() else {
            return Err(refuse("computer_use_decision_stale"));
        };
        let decision = match decision {
            ComputerDecision::AllowOnce => ApprovalDecision::AllowOnce,
            ComputerDecision::AllowAlways => ApprovalDecision::AllowAlways,
            ComputerDecision::Deny => ApprovalDecision::Deny,
        };
        runtime.decide_app_access(workspace, nonce, decision).map_err(runtime_refusal)?;
        Ok(json!(ActivityDisplay { ok: true, session: self.registry.read(workspace, now_ms()) }))
    }
}

/// The `workspace.computer` slot, from the sidecar's launch values.
#[derive(Serialize)]
pub struct StopDisplay {
    pub ok: bool,
}

pub fn computer_owner(values: &BTreeMap<String, String>) -> Arc<dyn ComputerUseOwner> {
    let cwd = std::env::current_dir().unwrap_or_default();
    Arc::new(NativeComputerUseOwner { host: resolve_host(values, &cwd, cfg!(windows)), registry: registry() })
}

#[cfg(test)]
#[path = "agents_owners_computer_tests.rs"]
mod tests;
