//! The native owner of the permission catalogue's harness facts beyond the
//! Codex and Claude Code leases (`OtherPermissionFacts`): which harness the
//! catalogue follows, Gemini CLI's lease and approval settings, the ZCode
//! installation, and the starting mode Claude Code and Gemini CLI report.
//! Composed into [`super::permissions::NativePermissionFacts`] in place of a
//! relay, so `GET /api/codevalanche-desktop/permissions` has no Node half.
//!
//! Ports, from `app/api/codevalanche-desktop/permissions/route.ts`:
//! - the catalogue harness (`resolveCodevalancheNativePermissionCatalogHarness`
//!   and the explicit-harness door), over `codevalanche-harness-registry`;
//! - `captureGeminiPermissionBinding` (launcher and package stamps,
//!   `binary-only`) and the Gemini vocabulary (`qualifyCodevalancheDesktopCliOs`
//!   for the `gemini` spec: its `--approval-mode` choices);
//! - `readCodevalancheDesktopGeminiCliApprovalSettings` ([`super::gemini_settings`]);
//! - `inspectCodevalancheZCodeSubscriptionInstallation` (FN-2's owner);
//! - `readCodevalancheDesktopClaudeCliHarnessPermissionMode`
//!   (`readClaudeInitializePermissionMode` over the Claude `initialize`
//!   metadata exchange FN-3 already owns).
use super::{
    gemini_settings,
    permissions::{OtherPermissionFacts, PermissionBinding, PermissionLease, PermissionProfile, PermissionSelection},
};
use crate::{fn2_adapter::Fn2AiPort, AgentContext, AgentError, AgentResult};
use codevalanche_ai_connections::{self as fn2, harness};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
    time::Instant,
};

fn unavailable(code: &str) -> AgentError {
    AgentError::new(503, code, code)
}

/// Gemini CLI's executable as its spec selects it, and its `--help`
/// vocabulary. The composition answers it with FN-2's qualification; tests
/// answer it with a synthetic CLI.
pub trait GeminiCli: Send + Sync {
    /// `spec.runtimeAuthority.executablePath`: the launcher, before discovery.
    fn launcher(&self) -> Option<PathBuf>;
    /// The qualified `--approval-mode` choices; `None` when there is no
    /// executable or it declares none.
    fn approval_modes(&self, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Option<Vec<String>>>;
}

/// The facts' environment: the FN-2 context's explicit variables and home.
pub trait PermissionEnvironment: Send + Sync {
    fn var(&self, key: &str) -> Option<String>;
    /// `os.homedir()` for the profile: `USERPROFILE` on Windows, else `HOME`.
    fn home(&self) -> String;
    /// `inspectCodevalancheZCodeSubscriptionInstallation`: `None` when ready,
    /// else the refusal reason.
    fn zcode_installation(&self) -> AgentResult<Option<String>>;
    /// The Claude `initialize` metadata response for this connection and
    /// workspace (the read-only probe), or an error.
    fn claude_initialize(&self, driver: &str, connection: &str, workspace: &str, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Value>;
}

pub struct NativeOtherPermissionFacts {
    pub environment: Arc<dyn PermissionEnvironment>,
    pub gemini: Arc<dyn GeminiCli>,
}

/// The driver a catalogue harness's account is bound by when the request
/// names the harness without a model (Node resolves the profile home from
/// the connection id alone).
fn account_driver(harness_id: &str) -> &'static str {
    match harness_id {
        "codex" => "codex",
        "claude-code" => "anthropic-cli",
        _ => "",
    }
}

fn selection_driver(model: &str, harness_id: &str) -> String {
    harness::classify_selection(model).qualified_driver().map(str::to_owned).unwrap_or_else(|| account_driver(harness_id).to_owned())
}

/// `isCodevalancheHarnessReportedPermissionModeId`.
fn reported_mode_id(value: &Value) -> Option<&str> {
    let id = value.as_str()?;
    let body = id.strip_prefix(':').unwrap_or(id);
    let mut chars = body.chars();
    let first = chars.next()?;
    (first.is_ascii_alphanumeric() && body.len() <= 64 && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))).then_some(id)
}

/// `readClaudeInitializePermissionMode`.
pub fn claude_initialize_mode(response: &Value) -> Option<Value> {
    if !response.is_object() {
        return None;
    }
    reported_mode_id(&response["current_permission_mode"]).map(|mode| json!({"harnessId":"claude-code","modeId":mode}))
}

impl NativeOtherPermissionFacts {
    fn gemini_settings(&self, workspace: &str) -> gemini_settings::GeminiApprovalSettings {
        let environment = Arc::clone(&self.environment);
        gemini_settings::read(&move |key| environment.var(key), &self.environment.home(), workspace, gemini_settings::Platform::current())
    }
}

impl OtherPermissionFacts for NativeOtherPermissionFacts {
    fn select(&self, _: &AgentContext, model: &str, harness_id: &str) -> AgentResult<Option<PermissionSelection>> {
        let model = harness::trim_ecma(model);
        let harness_id = harness::trim_ecma(harness_id);
        Ok(harness::permission_route_harness(model, harness_id).map(|selected| PermissionSelection {
            harness_id: selected.to_owned(),
            driver_id: selection_driver(model, selected),
        }))
    }
    fn lease(
        &self,
        _: &AgentContext,
        harness_id: &str,
        _: &str,
        _: &str,
        _: &str,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Arc<dyn PermissionLease>> {
        if harness_id != "gemini-cli" {
            return Err(unavailable("permission_discovery_unavailable"));
        }
        if cancelled.load(std::sync::atomic::Ordering::SeqCst) || Instant::now() >= deadline {
            return Err(unavailable("permission_discovery_cancelled"));
        }
        let gemini = Arc::clone(&self.gemini);
        let binding = gemini_binding(gemini.as_ref())?;
        Ok(Arc::new(GeminiLease { binding, gemini }))
    }
    fn gemini_plan_enabled(&self, _: &AgentContext, workspace: &str) -> AgentResult<bool> {
        Ok(self.gemini_settings(workspace).plan_enabled)
    }
    fn zcode_installation(&self, _: &AgentContext) -> AgentResult<Option<String>> {
        self.environment.zcode_installation()
    }
    fn mode(
        &self,
        _: &AgentContext,
        model: &str,
        harness_id: &str,
        connection: &str,
        workspace: &str,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> AgentResult<Option<Value>> {
        match harness_id {
            "gemini-cli" => Ok(self.gemini_settings(workspace).start_mode.map(|mode| json!({"harnessId":"gemini-cli","modeId":mode}))),
            // The observation is keyed by the connection: none named, none read.
            "claude-code" if !connection.is_empty() => {
                let driver = selection_driver(harness::trim_ecma(model), harness_id);
                let response = self.environment.claude_initialize(&driver, connection, workspace, cancelled, deadline)?;
                Ok(claude_initialize_mode(&response))
            }
            _ => Ok(None),
        }
    }
}

/// `describePermissionMetadata(path, "file")`: metadata only, never contents.
fn file_stamp(path: &Path) -> AgentResult<String> {
    match std::fs::metadata(path) {
        Ok(info) if info.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let birth = info.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
                Ok(format!(
                    "{}:{}:{birth}:{}:{}:{}:{}",
                    info.dev(),
                    info.ino(),
                    info.mode(),
                    info.mtime() as i128 * 1_000_000_000 + info.mtime_nsec() as i128,
                    info.ctime() as i128 * 1_000_000_000 + info.ctime_nsec() as i128,
                    info.size()
                ))
            }
            #[cfg(not(unix))]
            {
                let nanos = |t: std::io::Result<std::time::SystemTime>| {
                    t.ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos())
                };
                Ok(format!("{}:{}:{}:{}", nanos(info.created()), nanos(info.modified()), info.len(), info.permissions().readonly()))
            }
        }
        Ok(_) => Err(unavailable("permission_binding_unavailable")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok("absent".into()),
        Err(_) => Err(unavailable("permission_binding_unavailable")),
    }
}

/// `captureGeminiPermissionBinding`: the launcher and the package an `npm`
/// update replaces; `--help` is the binary's alone, so the generation is
/// `binary-only` and nothing is workspace-scoped.
fn gemini_binding(gemini: &dyn GeminiCli) -> AgentResult<PermissionBinding> {
    use sha2::Digest;
    let launcher = gemini.launcher();
    let (binary, package) = match launcher.as_deref() {
        Some(launcher) => {
            let package = launcher.parent().unwrap_or(launcher).join("node_modules").join("@google").join("gemini-cli").join("package.json");
            (file_stamp(launcher)?, file_stamp(&package)?)
        }
        None => ("absent".into(), "absent".into()),
    };
    let identity = json!({"launcher": launcher.as_deref().map(|p| p.to_string_lossy().into_owned()), "binaryStamp": binary, "packageStamp": package});
    let digest = sha2::Sha256::digest(identity.to_string().as_bytes());
    Ok(PermissionBinding {
        harness: "gemini-cli".into(),
        binary_identity: digest.iter().map(|b| format!("{b:02x}")).collect(),
        credential_generation: "binary-only".into(),
        workspace_scope: None,
        policy_revision: None,
    })
}

struct GeminiLease {
    binding: PermissionBinding,
    gemini: Arc<dyn GeminiCli>,
}
impl PermissionLease for GeminiLease {
    fn binding(&self) -> &PermissionBinding {
        &self.binding
    }
    /// `assertPermissionBindingCurrent`: a launcher or package replaced while
    /// the probe ran supersedes it.
    fn assert_current(&self) -> AgentResult<()> {
        if gemini_binding(self.gemini.as_ref())? != self.binding {
            return Err(unavailable("permission_discovery_superseded"));
        }
        Ok(())
    }
    fn codex_profiles(&self, _: &AtomicBool, _: Instant) -> AgentResult<(Vec<PermissionProfile>, usize)> {
        Err(unavailable("codex_permissions_unavailable"))
    }
    fn codex_start_mode(&self, _: &AtomicBool, _: Instant) -> AgentResult<Option<Value>> {
        Err(unavailable("codex_permissions_unavailable"))
    }
    fn claude_modes(&self, _: &AtomicBool, _: Instant) -> AgentResult<Vec<String>> {
        Err(unavailable("claude_permission_discovery_unavailable"))
    }
    /// The declared choices, or none (no executable, or a binary that declares
    /// none): the catalogue is then `providerSupported: false`.
    fn gemini_modes(&self, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Vec<String>> {
        Ok(self.gemini.approval_modes(cancelled, deadline)?.filter(|modes| !modes.is_empty()).unwrap_or_default())
    }
}

/// The Claude `initialize` metadata exchange: (driver, connection, workspace).
pub type ClaudeInitialize = dyn Fn(&str, &str, &str, &AtomicBool, Instant) -> AgentResult<Value> + Send + Sync;

/// [`GeminiCli`] and [`PermissionEnvironment`] over FN-2: the qualification
/// row for `gemini`, the profile's environment, FN-2's ZCode installation and
/// the Claude metadata program. `context` is the admitted FN-2 context of the
/// current credential snapshot.
pub struct Fn2PermissionFacts {
    pub context: Arc<dyn Fn() -> AgentResult<fn2::Context> + Send + Sync>,
    pub claude: Arc<ClaudeInitialize>,
}
impl GeminiCli for Fn2PermissionFacts {
    fn launcher(&self) -> Option<PathBuf> {
        fn2::qualification::runtime_executable(&(self.context)().ok()?, "gemini")
    }
    fn approval_modes(&self, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Option<Vec<String>>> {
        let context = (self.context)()?;
        let row = fn2::qualification::qualify_cli(&context, "gemini", cancelled, deadline).map_err(|_| unavailable("gemini_permission_discovery_unavailable"))?;
        let row = fn2::json_compat::to_host(&row);
        if row["executablePath"].as_str().is_none_or(str::is_empty) {
            return Ok(None);
        }
        Ok(row["permissionProfiles"].as_array().map(|ids| ids.iter().filter_map(Value::as_str).map(str::to_owned).collect()))
    }
}
impl PermissionEnvironment for Fn2PermissionFacts {
    fn var(&self, key: &str) -> Option<String> {
        (self.context)().ok()?.env(key).map(str::to_owned)
    }
    fn home(&self) -> String {
        let key = codevalanche_platform::HOME_KEY;
        self.var(key).unwrap_or_default()
    }
    fn zcode_installation(&self) -> AgentResult<Option<String>> {
        Ok(zcode_reason(&(self.context)()?))
    }
    fn claude_initialize(&self, driver: &str, connection: &str, workspace: &str, cancelled: &AtomicBool, deadline: Instant) -> AgentResult<Value> {
        (self.claude)(driver, connection, workspace, cancelled, deadline)
    }
}

/// `inspectCodevalancheZCodeSubscriptionInstallation` as the catalogue reads
/// it: `None` when ready, else the refusal reason (FN-2's installation owner).
pub fn zcode_reason(context: &fn2::Context) -> Option<String> {
    let installation = fn2::json_compat::to_host(&fn2::accounts::zcode::installation(context));
    if installation["ready"] == true {
        None
    } else {
        Some(installation["reason"].as_str().unwrap_or("bundle_missing").to_owned())
    }
}

/// The facts over an FN-2 context source and a Claude probe.
pub fn over(facts: Fn2PermissionFacts) -> NativeOtherPermissionFacts {
    let facts = Arc::new(facts);
    NativeOtherPermissionFacts { environment: facts.clone(), gemini: facts }
}

/// The composed facts over FN-2's live owner and the agent process helper.
pub fn native(port: Arc<Fn2AiPort>, supervisor_helper: PathBuf) -> NativeOtherPermissionFacts {
    let context = Arc::clone(&port);
    over(Fn2PermissionFacts {
        context: Arc::new(move || context.context_snapshot()),
        claude: Arc::new(move |driver, connection, workspace, cancelled, deadline| {
            let program = port.metadata_program(&crate::fn2_adapter::ProgramMetadataQuery {
                connection_id: connection.into(),
                driver_id: driver.into(),
                harness_id: "claude-code".into(),
                workspace: PathBuf::from(workspace),
                native_account_ref: None,
            })?;
            program.claude_initialize_metadata(supervisor_helper.clone(), cancelled, deadline)
        }),
    })
}
