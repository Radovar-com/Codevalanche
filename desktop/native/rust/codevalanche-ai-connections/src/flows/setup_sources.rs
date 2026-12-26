//! `lib/desktop/codevalancheDesktopNativeSetupSources.ts`: what the five sources
//! are. Resolution of a source's identity and binding, the preparation that
//! precedes a writer, the official launch, and the observation of the source.
//! Official source observation only; it does not qualify inference or a role.
use super::setup::{Binding, Deps, RepairLogin};
use crate::{
    accounts::{
        claude, codex, codex_home, codex_reconnect, login_launch,
        owned_login::{self, OwnedLoginControl},
        process,
        profiles::{self, Provider},
        zcode,
    },
    configured::{
        authentication::{self, Observer, Target},
        identity::{self, Env},
        managed,
    },
    Context,
};
use std::{
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc},
    time::Duration,
};

/// A row of the CLI qualification report, as native setup reads it.
#[derive(Clone, Debug, Default)]
pub struct Row {
    pub executable_path: Option<String>,
    pub sign_in_executable_path: Option<String>,
    pub state: String,
}
pub use crate::qualification::CliLaunch;
/// `CodevalancheNativeSetupQualificationOwner`: the qualification the sources read.
pub trait Qualifier: Send + Sync + 'static {
    fn row(&self, ctx: &Context, cli_id: &str) -> Result<Option<Row>, ()>;
    /// The Kimi sign-in plan of a qualified row, or `None` when there is none.
    fn kimi_launch(&self, ctx: &Context, row: &Row) -> Option<CliLaunch>;
}
/// The qualification of this process: the CLI report, and the launcher of the user's Kimi CLI.
pub struct NativeQualifier;
impl Qualifier for NativeQualifier {
    fn row(&self, ctx: &Context, cli_id: &str) -> Result<Option<Row>, ()> {
        let report = crate::qualification::discovery::report(ctx).map_err(|_| ())?;
        let text = |v: &serde_json::Value| v.as_str().map(str::to_owned);
        Ok(report["clis"].as_array().and_then(|rows| rows.iter().find(|r| r["cliId"] == cli_id)).map(|r| Row {
            executable_path: text(&r["executablePath"]),
            sign_in_executable_path: text(&r["signInExecutablePath"]),
            state: r["state"].as_str().unwrap_or("").to_owned(),
        }))
    }
    fn kimi_launch(&self, ctx: &Context, row: &Row) -> Option<CliLaunch> {
        // Only a qualified row can be launched; the launcher itself is the qualification owner's.
        row.executable_path.as_ref()?;
        crate::qualification::official_cli_launch(ctx, "kimi")
    }
}

fn cli_id(source: &str) -> &'static str {
    match source {
        "codex-primary" => "codex",
        "claude-primary" => "claude",
        "kimi-primary" => "kimi",
        "zcode-primary" => "zcode",
        _ => "gemini",
    }
}
fn slot_of(source: &str) -> &'static str {
    identity::SLOTS.iter().copied().find(|slot| *slot == source).expect("a native setup source is a slot")
}
fn absolute(path: &str) -> PathBuf {
    let given = Path::new(path);
    codex_home::lexical(&if given.is_absolute() { given.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(given) })
}
/// `process.cwd()` of the server the CLIs are asked from.
fn server_cwd(ctx: &Context) -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| ctx.user_data.clone())
}

fn codex_login_status(ctx: &Context, home: &Path, cwd: &Path) -> Option<serde_json::Value> {
    let executable = process::executable(ctx, Provider::Codex)?;
    let (success, text) = process::run_in(ctx, &executable, Provider::Codex, Some(home), Some(cwd), &["login", "status"], 5_000).ok()?;
    Some(codex::parse(success, &text))
}

fn codex_signed_in(ctx: &Context, home: &Path, cwd: &Path) -> bool {
    codex_login_status(ctx, home, cwd)
        .is_some_and(|status| status["authenticated"] == true && status["authMode"] == "chatgpt")
}
pub(super) fn claude_dir(ctx: &Context) -> Option<PathBuf> {
    match ctx.env("CLAUDE_CONFIG_DIR").map(crate::trim_ecma).filter(|v| !v.is_empty()) {
        Some(dir) => Some(absolute(dir)),
        None => Provider::Claude.inherited_home(ctx),
    }
}

pub struct SetupSources {
    base: Context,
    env: Env,
    observer: Observer,
    qualifier: Arc<dyn Qualifier>,
    /// `process.cwd()`: where the CLIs are asked from.
    cwd: PathBuf,
}
impl SetupSources {
    pub fn new(base: Context, observer: Observer, qualifier: Arc<dyn Qualifier>, cwd: Option<PathBuf>) -> Self {
        let env = Env::new(base.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
        let cwd = cwd.unwrap_or_else(|| server_cwd(&base));
        Self { base, env, observer, qualifier, cwd }
    }
    /// `scopedEnvironment`: this source's own home, and a production mode unless started as test or development.
    fn scoped(&self, source: &str) -> Context {
        let mut ctx = self.base.clone();
        ctx.now_ms = crate::configured::fsx::now_ms() as i64;
        let mode = match self.base.env("NODE_ENV") {
            Some(mode @ ("development" | "test")) => mode.to_owned(),
            _ => "production".to_owned(),
        };
        ctx.env.insert("NODE_ENV".into(), mode);
        match source {
            "codex-primary" => {
                let home = process::codex_account_home(&self.base, None);
                if codex_home::set_write_home(&mut ctx.env, &home).is_err() {
                    ctx.env.retain(|key, _| !["CODEX_HOME", "CODEVALANCHE_DESKTOP_CODEX_HOME", codex_home::RUN_AUTH_SOURCE_HOME]
                        .iter().any(|name| key.eq_ignore_ascii_case(name)));
                }
            }
            "claude-primary" => {
                ctx.env.retain(|k, _| k.to_uppercase() != "CLAUDE_CONFIG_DIR");
                if let Some(home) = claude_dir(&self.base) {
                    ctx.env.insert("CLAUDE_CONFIG_DIR".into(), home.to_string_lossy().into_owned());
                }
            }
            "kimi-primary" => {
                let home = self
                    .base
                    .env("KIMI_CODE_HOME")
                    .map(crate::trim_ecma)
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| std::env::home_dir().unwrap_or_default().join(".kimi-code").to_string_lossy().into_owned());
                ctx.env.insert("KIMI_CODE_HOME".into(), home);
            }
            _ => {}
        }
        ctx
    }
    fn exact_source(&self, binding: &Binding) -> bool {
        self.base.secret_authority_current() && identity::read_slot(&self.env, binding.source).as_deref() == Some(binding.connection_id.as_str())
    }
    fn writer_env(&self, source: &str) -> std::collections::BTreeMap<String, String> {
        self.scoped(source).env
    }

    /// `readCodevalancheDesktopNativeSetupObservation`.
    fn observation(&self, binding: &Binding, abort: &Arc<AtomicBool>) -> &'static str {
        if abort.load(Ordering::Acquire) || !self.exact_source(binding) {
            return "unknown";
        }
        let scoped = self.scoped(binding.source);
        let mut observation = "unknown";
        match binding.source {
            "codex-primary" | "claude-primary" => {
                let slot = slot_of(binding.source);
                let target = Target::Slot { slot, connection_id: binding.connection_id.clone() };
                let (this, held, flag) = (self.clone_view(), binding.clone(), abort.clone());
                let (codex_ctx, cwd) = (scoped.clone(), self.cwd.clone());
                let probe: authentication::StatusProbe = Arc::new(move |current| {
                    if flag.load(Ordering::Acquire) || !this.exact_source(&held) {
                        return None;
                    }
                    // Node asks Codex from the server's own working directory.
                    let answer = if current.source.provider_id == "codex" {
                        authentication::codex_status(&codex_ctx, &current.home, &cwd)?
                    } else {
                        claude::probe_for_run_in(&codex_ctx, &current.home, &cwd).0.signed_in()
                    };
                    (!flag.load(Ordering::Acquire) && this.exact_source(&held)).then_some(answer)
                });
                if self.observer.observe_checked(&scoped, &target, None, Some(abort.clone()), probe) {
                    observation = "authenticated";
                }
            }
            "zcode-primary" => {
                if zcode::installation(&scoped)["ready"] == true {
                    observation = "credential_present";
                }
            }
            _ => {
                let id = cli_id(binding.source);
                let Ok(Some(row)) = self.qualifier.row(&scoped, id) else { return "unknown" };
                if row.sign_in_executable_path.is_some() && row.executable_path == row.sign_in_executable_path {
                    let home = std::env::home_dir().unwrap_or_default();
                    let evidence = crate::qualification::official_auth::evidence(&scoped, id, &home);
                    if evidence["kind"] == "credential_present" {
                        if binding.source == "kimi-primary" {
                            observation = "credential_present";
                        } else if crate::qualification::official_auth::gemini_api_key_selected(&scoped, &home) {
                            observation = "api_key_configured";
                        }
                        // A personal OAuth/Vertex marker does not prove current Gemini
                        // consumer/Enterprise service availability. No login is started here.
                    }
                }
            }
        }
        if !abort.load(Ordering::Acquire) && self.exact_source(binding) { observation } else { "unknown" }
    }
    fn clone_view(&self) -> Arc<View> {
        Arc::new(View { base: self.base.clone(), env: self.env.clone() })
    }
}
/// The part of the sources a probe closure needs.
struct View {
    base: Context,
    env: Env,
}
impl View {
    fn exact_source(&self, binding: &Binding) -> bool {
        self.base.secret_authority_current() && identity::read_slot(&self.env, binding.source).as_deref() == Some(binding.connection_id.as_str())
    }
}

struct CodexReconnect {
    base: Context,
    scoped: Context,
    target: Target,
    original: authentication::Current,
    subject: String,
    candidate: codex_reconnect::Candidate,
    observer: Observer,
    cwd: PathBuf,
}

impl CodexReconnect {
    fn still_current(&self) -> bool {
        self.base.secret_authority_current()
            && authentication::resolve_source(&self.base, &self.target).is_some_and(|current| {
                let prior = &self.original.source;
                !current.source.detached
                    && current.home == self.original.home
                    && current.source.fingerprint == prior.fingerprint
                    && current.source.subject == prior.subject
                    && current.source.managed_revision == prior.managed_revision
                    && current.source.policy_revision == prior.policy_revision
            })
    }

    fn candidate_fingerprint(&self) -> Option<String> {
        let current = authentication::resolve_source(&self.scoped, &self.target)?;
        if current.home != self.candidate.home || current.source.subject.as_deref() != Some(self.subject.as_str()) {
            return None;
        }
        current.source.fingerprint
    }
}

impl RepairLogin for CodexReconnect {
    fn reuses_login(&self) -> bool {
        self.candidate.reuses_login()
    }

    fn launch(&self, hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>) -> bool {
        if !self.still_current() {
            return false;
        }
        let launch = login_launch::codex(&self.scoped, &self.cwd, hook);
        launch.ok && launch.launched
    }

    fn verify(&self, abort: &Arc<AtomicBool>) -> Option<String> {
        if abort.load(Ordering::Acquire) || !self.still_current() {
            return None;
        }
        if self.reuses_login() && !owned_login::wait_writers(owned_login::Source::Codex, &self.scoped.env) {
            return None;
        }
        let fingerprint = self.candidate_fingerprint()?;
        (codex_signed_in(&self.scoped, &self.candidate.home, &self.cwd)
            && self.candidate_fingerprint().as_deref() == Some(fingerprint.as_str()))
            .then_some(fingerprint)
    }

    fn publish(&self, verified_fingerprint: &str) -> bool {
        if process::validate_codex_auxiliary_home(&self.base.user_data, &self.candidate.home).is_err()
            || self.candidate_fingerprint().as_deref() != Some(verified_fingerprint)
            || !self.still_current()
            || !self.candidate.publish(&self.base, self.target.connection_id(), &self.subject)
        {
            return false;
        }
        // Publish ordinary authentication evidence for the new active session.
        let home = self.candidate.home.clone();
        let fingerprint = verified_fingerprint.to_owned();
        let proof = Arc::new(move |current: &authentication::Current| {
            current.home == home && current.source.fingerprint.as_deref() == Some(&fingerprint)
        });
        self.observer.observe_with(&self.base, &self.target, None, None, proof)
            && self.candidate_fingerprint().as_deref() == Some(verified_fingerprint)
            && self.candidate.confirm_inventory(&self.base)
    }
}

impl Deps for SetupSources {
    fn resolve(&self, source: &'static str, create: bool, explicit_add: Option<&str>) -> Result<Option<Binding>, ()> {
        let mut id = identity::read_slot(&self.env, source);
        let mut available = id.is_some();
        if create {
            let row = self.qualifier.row(&self.scoped(source), cli_id(source))?;
            available = row.is_some_and(|row| {
                // Claude's first live observation has no verification marker yet,
                // so discovery calls it installed. Allow setup to perform that
                // observation; only its successful probe can authenticate it.
                row.executable_path.is_some() && (source == "zcode-primary" || source == "gemini-primary" || row.state == "ready" || row.state == "auth_required" || (source == "claude-primary" && row.state == "installed"))
            });
            if !available {
                return Ok(None);
            }
            if id.is_none() {
                id = identity::ensure_slot(&self.env, source);
            }
        }
        if let (Some(connection_id), true, Some(request_id)) = (&id, create, explicit_add) {
            if managed::is_detached(&self.env, connection_id) {
                managed::reattach_native_source(&self.env, source, connection_id, request_id).map_err(|_| ())?;
            }
        }
        let Some(id) = id.filter(|id| !managed::is_detached(&self.env, id)) else { return Ok(None) };
        let repair_only = source == "codex-primary"
            && process::validate_codex_auxiliary_home(
                &self.base.user_data,
                &process::codex_account_home(&self.base, None),
            ).is_err();
        Ok(Some(Binding { source, connection_id: id, available, repair_only }))
    }
    fn is_current(&self, binding: &Binding) -> bool {
        self.exact_source(binding)
    }
    fn check_previous(&self, binding: &Binding) -> bool {
        if !self.exact_source(binding) || binding.source == "zcode-primary" || binding.source == "gemini-primary" {
            return false;
        }
        match owned_login::Source::parse(binding.source) {
            Some(source) => owned_login::stop_writers(source, &self.writer_env(binding.source)),
            None => false,
        }
    }
    fn prepare(&self, binding: &Binding, intent: &str) -> bool {
        if binding.repair_only || !self.check_previous(binding) || !self.exact_source(binding) {
            return false;
        }
        let scoped = self.scoped(binding.source);
        match binding.source {
            "codex-primary" => {
                if intent == "switch_account" && !codex::signed_out(&scoped, &self.cwd) {
                    return false;
                }
                self.exact_source(binding)
            }
            "claude-primary" => {
                let Some(home) = claude_dir(&scoped) else { return false };
                let invalidate = |state: &str| {
                    let status = claude::detect(&scoped, &home);
                    if !scoped.secret_authority_current() || !self.exact_source(binding) {
                        return false;
                    }
                    claude::record(&scoped, &status, state, status.plan.as_deref());
                    true
                };
                if intent == "switch_account" {
                    if !invalidate("invalid") {
                        return false;
                    }
                    let Some(command) = process::executable(&scoped, Provider::Claude) else { return false };
                    let logged_out = matches!(process::run_in(&scoped, &command, Provider::Claude, Some(&home), Some(&self.cwd), &["auth", "logout"], 30_000), Ok((true, _)));
                    profiles::withdrawn();
                    if !logged_out || !self.exact_source(binding) {
                        return false;
                    }
                    let (signed_out, _) = claude::probe_for_run_in(&scoped, &home, &self.cwd);
                    let refused = signed_out.marker.as_ref().is_some_and(|m| m["refusedByRun"] == true);
                    if !self.exact_source(binding)
                        || signed_out.signed_in()
                        || !((signed_out.state == "invalid" && !refused) || (signed_out.state == "missing" && !signed_out.present))
                    {
                        return false;
                    }
                }
                invalidate("unverified") && self.exact_source(binding)
            }
            "kimi-primary" => self.exact_source(binding),
            _ => false,
        }
    }
    fn launch(&self, binding: &Binding, hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>) -> bool {
        if !self.exact_source(binding) || binding.repair_only || managed::is_detached(&self.env, &binding.connection_id) {
            return false;
        }
        let scoped = self.scoped(binding.source);
        match binding.source {
            "codex-primary" => {
                let launch = login_launch::codex(&scoped, &self.cwd, hook);
                launch.ok && launch.launched
            }
            "claude-primary" => {
                let Some(command) = process::executable(&scoped, Provider::Claude) else { return false };
                login_launch::claude_from(&scoped, &command, true, &self.cwd, hook).is_ok()
            }
            "kimi-primary" => {
                let Ok(Some(row)) = self.qualifier.row(&scoped, "kimi") else { return false };
                let Some(plan) = self.qualifier.kimi_launch(&scoped, &row) else { return false };
                if !self.exact_source(binding) {
                    return false;
                }
                login_launch::kimi_from(&scoped, &plan.program, &plan.prefix_args, &["login".to_owned()], &self.cwd, hook).is_ok()
            }
            _ => false,
        }
    }
    fn observe(&self, binding: &Binding, abort: &Arc<AtomicBool>) -> &'static str {
        self.observation(binding, abort)
    }
    fn repair_login(&self, binding: &Binding) -> Result<Option<Arc<dyn RepairLogin>>, ()> {
        let active = process::codex_account_home(&self.base, None);
        let selected = codex_reconnect::Candidate::for_selected_reconnect(&self.base, &active)?;
        if !binding.repair_only && selected.is_none() {
            return Ok(None);
        }
        if !self.exact_source(binding) || (selected.is_none() && !self.check_previous(binding)) {
            return Err(());
        }
        let target = Target::Slot { slot: "codex-primary", connection_id: binding.connection_id.clone() };
        let original = authentication::resolve_source(&self.base, &target).ok_or(())?;
        if original.source.detached || original.home != active {
            return Err(());
        }
        let subject = original.source.subject.clone().ok_or(())?;
        let mut candidate = match selected {
            Some(candidate) => candidate,
            None if active == process::historical_codex_subscription_home(&self.base) => {
                codex_reconnect::Candidate::select(&self.base, &original.home, &subject).ok_or(())?
            }
            None => return Err(()),
        };
        let mut scoped = self.scoped(binding.source);
        codex_home::set_write_home(&mut scoped.env, &candidate.home).map_err(|_| ())?;
        // A reused session may have been rejected by the CLI. The explicit request
        // can then log in separately and prove the same account before publishing.
        if candidate.reuses_login()
            && owned_login::wait_writers(owned_login::Source::Codex, &scoped.env)
            && codex_login_status(&scoped, &candidate.home, &self.cwd)
                .is_some_and(|status| status["status"] == "not_signed_in")
        {
            candidate = codex_reconnect::Candidate::fresh(&self.base).ok_or(())?;
            codex_home::set_write_home(&mut scoped.env, &candidate.home).map_err(|_| ())?;
        }
        Ok(Some(Arc::new(CodexReconnect {
            base: self.base.clone(), scoped, target, original, subject, candidate,
            observer: self.observer.clone(), cwd: self.cwd.clone(),
        })))
    }
    fn stop_wait_ms(&self) -> u64 {
        100
    }
}
#[allow(dead_code)]
const _: Duration = Duration::from_millis(0);

#[cfg(test)]
mod cold_setup_tests {
    use super::*;
    use crate::{configured::observation::Catalog, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> { Err(TransportError::Upstream) }
    }
    impl SecretCustody for Offline {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("offline".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("offline".into()) }
    }
    struct Qualified(Row);
    impl Qualifier for Qualified {
        fn row(&self, _: &Context, _: &str) -> Result<Option<Row>, ()> { Ok(Some(self.0.clone())) }
        fn kimi_launch(&self, _: &Context, _: &Row) -> Option<CliLaunch> { None }
    }
    fn fixture(state: &str, executable: bool) -> (tempfile::TempDir, SetupSources) {
        let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
        let temp = tempfile::tempdir_in(root).unwrap();
        let env = std::collections::BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), temp.path().display().to_string())]);
        let ctx = Context::new(temp.path().to_owned(), env, 1_700_000_000_000, Arc::new(Offline), Arc::new(Offline)).unwrap();
        let observer = Observer::new(Catalog::new(60_000, 3_000, Arc::new(|| 1_700_000_000_000)));
        let qualifier = Qualified(Row { state: state.into(), executable_path: executable.then(|| temp.path().join("claude.exe").display().to_string()), ..Row::default() });
        let sources = SetupSources::new(ctx, observer, Arc::new(qualifier), Some(temp.path().to_owned()));
        (temp, sources)
    }
    #[test]
    fn cold_claude_setup_can_observe_installed_cli_without_granting_authentication() {
        // A fresh/rotated Claude credential has no recorded live verification:
        // qualification says installed, and setup must allow its first probe.
        let (_temp, sources) = fixture("installed", true);
        let binding = sources.resolve("claude-primary", true, None).unwrap().expect("installed CLI must be observable before authentication is recorded");
        assert!(binding.available);
        let target = Target::Slot { slot: "claude-primary", connection_id: binding.connection_id };
        assert!(sources.observer.evidence(&sources.base, &target).is_none(), "resolution must not manufacture authenticated evidence");
    }
    #[test]
    fn cold_setup_still_refuses_unqualified_or_missing_executable() {
        for (state, executable) in [("error", true), ("unsupported", true), ("missing", false), ("installed", false)] {
            let (_temp, sources) = fixture(state, executable);
            assert!(sources.resolve("claude-primary", true, None).unwrap().is_none(), "{state}/{executable}");
        }
    }
}
