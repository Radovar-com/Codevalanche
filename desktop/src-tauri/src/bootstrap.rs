//! Native runtime startup and the authenticated static Studio proxy.
//!
//! Bootstrap validates the native export, composes the profile's authorities,
//! and binds the proxy before the window learns an origin. It never starts or
//! registers the retired Node backend. Payload prewarm runs on its own bounded
//! worker and stays owned by the runtime's ordered cleanup.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use codevalanche_fs_journal::atomic::{create_new_handle, link_new, move_entry};

use crate::platform::process_tree::ContainedChild;
use crate::proxy::cookies::{now_ms, SessionAuthority, SessionCookieJar};
use crate::proxy::{AuthenticatedProxy, ProxyConfig};
use crate::sidecar::{
    build_sidecar_environment, overlay_app_provided_credentials, random_secret_hex,
    resolve_codevalanche_user_data_path, ReadinessPlan, SidecarConfig,
};
use crate::window::BootStage;

mod preparation;
pub mod startup_verification;
pub mod verified_effects;
pub mod payload;
pub use preparation::BootPreparationScope;

/// A Windows per-drive current-directory record (`=C:`, and the `=::` every
/// process started from Explorer carries). They are not variables anyone set:
/// Node hides them, and no child needs them handed over.
pub(crate) fn is_hidden_drive_record(name: &std::ffi::OsStr) -> bool {
    name.as_encoded_bytes().first() == Some(&b'=')
}

/// The process environment as the app hands it on: every variable the person
/// or the shell set, without the hidden drive records.
pub(crate) fn inherited_environment() -> BTreeMap<String, String> {
    env::vars_os()
        .filter(|(name, _)| !is_hidden_drive_record(name))
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect()
}

/// Override the directory that holds `.next/standalone/server.js`.
pub const APP_ROOT_ENV: &str = "CODEVALANCHE_DESKTOP_TAURI_APP_ROOT";
/// Override the Node executable the sidecar runs under.
pub const NODE_ENV: &str = "CODEVALANCHE_DESKTOP_TAURI_NODE";
/// Override the user-data directory, for an isolated test profile.
pub const USER_DATA_ENV: &str = "CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR";
/// Points the shell at a staged packaged payload without an installer.
pub const RESOURCES_ENV: &str = "CODEVALANCHE_DESKTOP_TAURI_RESOURCES";
/// `accounts` when the install is Accounts-configured, `local-owner` otherwise.
///
/// The account-auth surface owns this decision, not the shell: the shell reads
/// the env var and defaults to the local-owner identity.
pub const AUTH_MODE_ENV: &str = "CODEVALANCHE_DESKTOP_TAURI_AUTH_MODE";

/// The Node the packaged sidecar is pinned to.
const REQUIRED_NODE_VERSION: &str = "v24.24.0";

const READINESS_TIMEOUT: Duration = Duration::from_secs(60);

/// How often the readiness probe runs.
///
/// WAS 500ms, inherited from the Electron contract. That interval is pure
/// latency added AFTER the sidecar is already answering: on average half of it,
/// worst case all of it, every single launch. The probe it gates is a loopback
/// TCP connect that fails in microseconds while the server is still coming up
/// (`probe_health` never gets past `connect_timeout`), so the interval was
/// buying nothing — it was not protecting the sidecar from load, it was just
/// sampling coarsely.
///
/// 50ms cuts the expected waste from ~250ms to ~25ms. The cost is ~200 refused
/// loopback connects across a 10s cold boot, which is not measurable against a
/// boot that spends those 10s reading 122MB off disk.
const READINESS_INTERVAL: Duration = Duration::from_millis(50);

/// How long one probe may spend trying to OPEN the connection.
///
/// WAS 750ms, shared with the read timeout below. Measured on Windows 11
/// (2026-09-03, this file's own tests): a loopback connect to a port nothing is
/// listening on NEVER observes the refusal — `TcpStream::connect_timeout` sets
/// the socket non-blocking and selects, and the refusal does not wake that
/// select, so the call burns the ENTIRE timeout and returns `TimedOut`. (A
/// blocking `connect` is worse still: it takes 2.03s to surface the
/// `ConnectionRefused`.) The 50ms `READINESS_INTERVAL` was therefore not the
/// sampling rate at all — the real cadence was 750 + 50 ≈ 800ms, which is why
/// the 2026-09-03 field measurement showed a 2,040-2,281ms cold wait spread
/// over only 2-3 probes.
///
/// So this constant is a pure SAMPLING QUANTUM: it is what a "not up yet"
/// answer costs, and nothing else. Cutting it cannot harm the success path,
/// because a connect that is going to succeed never approaches it — the same
/// measurement puts a successful loopback connect at 259µs, some 385x under the
/// new value. A probe that does time out early simply retries 50ms later
/// against the same unchanged 60s deadline.
const READINESS_CONNECT_TIMEOUT: Duration = Duration::from_millis(100);

/// How long one probe may wait for the ANSWER once connected.
///
/// Deliberately NOT cut with the connect timeout above. This one is a real
/// deadline rather than a sampling quantum: a Node server binds its port before
/// its routes can serve, so a probe in this window is holding a request the
/// sidecar genuinely intends to answer, and abandoning it early would discard a
/// reply that was on its way. Shortening it trades a boot that reports ready
/// sooner for one that can miss a slow but real `/api/health`.
const READINESS_READ_TIMEOUT: Duration = Duration::from_millis(750);

/// How often the WAIT IS REPORTED, as opposed to how often it is sampled.
///
/// Decoupled from `READINESS_INTERVAL` because a report used to be an `eval`
/// into the splash webview, and at a 50ms probe that would have been 20 of them
/// a second to move a bar by half a pixel. The splash is gone and the reports go
/// to the log, where the shell collapses them by phase name anyway — so this now
/// bounds how often the callback is entered, not how often anything is written.
/// Left at 125ms: it costs nothing and it keeps the sampling rate free to change
/// without changing the reporting rate.
const READINESS_REPORT_INTERVAL: Duration = Duration::from_millis(125);

struct OrderedRuntimeResources<P, S, C> {
    prewarm: Option<C>,
    proxy: Option<P>,
    sidecar: Option<S>,
}

impl<P, S, C> OrderedRuntimeResources<P, S, C> {
    #[cfg(test)]
    fn new(proxy: P, sidecar: S, prewarm: C) -> Self {
        Self {
            prewarm: Some(prewarm),
            proxy: Some(proxy),
            sidecar: Some(sidecar),
        }
    }

    fn pending(sidecar: Option<S>, prewarm: C) -> Self {
        Self {
            prewarm: Some(prewarm),
            proxy: None,
            sidecar,
        }
    }

    fn map_cleanup<D>(mut self, map: impl FnOnce(C) -> D) -> OrderedRuntimeResources<P, S, D> {
        let cleanup = map(self.prewarm.take().expect("cleanup owned"));
        OrderedRuntimeResources {
            proxy: self.proxy.take(),
            sidecar: self.sidecar.take(),
            prewarm: Some(cleanup),
        }
    }
}

impl<P, S, C> Drop for OrderedRuntimeResources<P, S, C> {
    fn drop(&mut self) {
        // Product containment is established before a cleanup worker is ever
        // joined. The latter may wait on a failing storage device; Node and the
        // authenticated proxy must already be gone when that happens.
        drop(self.proxy.take());
        drop(self.sidecar.take());
        drop(self.prewarm.take());
    }
}

#[cfg(test)]
fn complete_ordered_runtime_resources<P, S, C>(
    sidecar: S,
    prewarm: C,
    readiness_outcome: Result<(), String>,
    start_proxy: impl FnOnce() -> Result<P, String>,
) -> Result<OrderedRuntimeResources<P, S, C>, String> {
    let mut resources = OrderedRuntimeResources::pending(Some(sidecar), prewarm);
    readiness_outcome?;
    resources.proxy = Some(start_proxy()?);
    Ok(resources)
}

/// Everything the shell holds for one launch. Dropping it stops the proxy and
/// kills the contained sidecar tree.
pub struct BootstrapRuntime {
    pub allowed_origin: String,
    pub(crate) journal_verification: Arc<crate::desktop_integration::studio_inbox::JournalVerificationWake>,
    /// One-time host-authored URL consumed by the proxy before any renderer
    /// document exists. The final Studio URL contains no capability query.
    pub startup_url: String,
    pub sidecar_origin: String,
    pub user_data_path: PathBuf,
    /// The application root the sidecar was started from, and the Node it was
    /// started with — both already resolved and, for Node, version-checked.
    /// Authorities that need a Node child read THESE rather than resolving
    /// again: a second resolver is a second answer waiting to disagree, and the
    /// disagreement would be a helper running on a runtime the shell rejected.
    pub app_root: PathBuf,
    /// `None` when the installation carries no Node backend (FN-8 native payload).
    pub node_executable: Option<PathBuf>,
    /// Where this launch's workspaces are actually stored, resolved ONCE by
    /// [`crate::sidecar::resolve_workspace_storage_root`] and handed to the
    /// sidecar in the same breath. Safe Reset targets it and the PTY admits
    /// workspace roots against it, so all three agree by construction.
    pub workspace_storage_root: PathBuf,
    /// The settings file this profile actually reads, including the legacy
    /// compatibility location. Same resolution the sidecar was given.
    pub settings_path: PathBuf,
    /// The pid of the sidecar this launch STARTED with.
    ///
    /// Kept for the boot log only. A supervised restart replaces the process,
    /// so anything that needs the pid of the sidecar running right now asks
    /// [`BootstrapRuntime::sidecar_pid`] instead of caching this.
    pub initial_sidecar_pid: u32,
    pub session_mode: &'static str,
    pub jar: Arc<SessionCookieJar>,
    /// This launch's shell↔sidecar shared secret, sent as
    /// `x-codevalanche-desktop-launch-token`. Held so the authorities that must
    /// sign a capability the sidecar will verify use THIS launch's token rather
    /// than deriving a second one.
    pub launch_token: String,
    _terminal_session: Option<crate::proxy::terminal_session::TerminalSession>,
    /// Renderer-inaccessible second factor for private account broker routes.
    pub admission_secret: String,
    /// The per-install session secret, handed to the LAN companion bridge so it
    /// can present a real session upstream instead of the launch token alone.
    ///
    /// `Some` only on the local-owner branch. Under Accounts the identity is a
    /// real person's, backed by the account store, and minting a local-owner
    /// session for the bridge would be forging a user session — the same
    /// refusal `codevalancheDesktopSchedulerIdentity.ts` makes for the
    /// background beat. `None` reaches the bridge as "no session", and the
    /// gated agent routes then refuse it visibly.
    pub bridge_session_secret: Option<String>,
    pub update_publisher_pins: Option<crate::update_publisher::PublisherPins>,
    _resources: OrderedRuntimeResources<
        AuthenticatedProxy,
        crate::sidecar_supervisor::SidecarSupervisor,
        crate::prewarm::PrewarmCleanup,
    >,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeRuntimeDiagnosticState {
    pub proxy_state: &'static str,
    pub identity_mode: &'static str,
    pub session_state: &'static str,
}

impl BootstrapRuntime {
    pub(crate) fn engine_link(&self) -> Option<crate::proxy::engine_link::EngineLink> {
        self._resources.proxy.as_ref().map(|proxy| proxy.engine_link.clone())
    }

    pub fn node_demand(&self) -> Option<Arc<crate::sidecar_supervisor::demand::NodeDemand>> {
        self._resources
            .sidecar
            .as_ref()
            .and_then(|supervisor| supervisor.node_demand())
    }

    pub(crate) fn attach_backend_lifecycle_observer(
        &self,
        observer: crate::sidecar_supervisor::NativeSidecarLifecycleObserver,
    ) -> bool {
        self._resources
            .sidecar
            .as_ref()
            .is_some_and(|supervisor| supervisor.status().set_native_lifecycle_observer(observer))
    }

    /// The sidecar's exit code, or `None` while one is running.
    ///
    /// Read-only view of the supervisor the shell already owns. The
    /// `sidecar.getState` authority reports liveness from this and nothing else
    /// — probing a PID would be a second source, and a recycled PID would read
    /// as a healthy sidecar.
    pub fn sidecar_exit_code(&self) -> Option<u32> {
        self._resources
            .sidecar
            .as_ref()
            .and_then(crate::sidecar_supervisor::SidecarSupervisor::exit_code)
    }

    /// The pid of the sidecar running RIGHT NOW, which changes across a
    /// supervised restart. `0` once there is none.
    pub fn sidecar_pid(&self) -> u32 {
        self._resources
            .sidecar
            .as_ref()
            .map(crate::sidecar_supervisor::SidecarSupervisor::pid)
            .unwrap_or_default()
    }

    /// The supervisor's lock-free phase, for `sidecar.getState` and
    /// `sidecar.onEvent`.
    pub fn sidecar_status(&self) -> Option<crate::sidecar_supervisor::SidecarStatusSnapshot> {
        self._resources
            .sidecar
            .as_ref()
            .map(crate::sidecar_supervisor::SidecarSupervisor::snapshot)
    }

    /// Ask the supervisor for one more sidecar after it has given up.
    ///
    /// The restart budget is a sliding window, so a healthy stretch gives it
    /// back without anyone asking; this is the case the window cannot cover —
    /// the supervisor is already `dead`, and the user knows something changed.
    ///
    /// Returns [`crate::sidecar_supervisor::ManualRestartOutcome::Stopped`]
    /// when there is no supervisor at all: a launch with no sidecar has none to
    /// recover.
    ///
    /// Does NOT block. See `SidecarSupervisor::request_manual_restart` — the
    /// caller holds `ShellState`'s runtime mutex, which `sidecar.getState` also
    /// takes, so a launch waited out under it would put a UI read behind a
    /// background worker.
    pub fn request_sidecar_restart(&self) -> crate::sidecar_supervisor::ManualRestartOutcome {
        match self._resources.sidecar.as_ref() {
            Some(supervisor) => supervisor.request_manual_restart(),
            None => crate::sidecar_supervisor::ManualRestartOutcome::Stopped,
        }
    }

    /// Restart a sidecar that is running normally, because the person
    /// confirmed it (L2-E). See `SidecarSupervisor::request_restart_while_healthy`.
    ///
    /// Non-blocking for the same reason as the request above: it ends the child
    /// through its job and returns, and the supervisor's monitor does the rest.
    pub fn request_sidecar_restart_while_healthy(
        &self,
    ) -> crate::sidecar_supervisor::ManualRestartOutcome {
        match self._resources.sidecar.as_ref() {
            Some(supervisor) => supervisor.request_restart_while_healthy(),
            None => crate::sidecar_supervisor::ManualRestartOutcome::Stopped,
        }
    }

    /// Wire the declared `sidecar.onEvent` subscription, once the Studio window
    /// that receives it exists.
    pub fn attach_sidecar_event_sink(
        &self,
        sink: crate::sidecar_supervisor::SidecarEventSink,
    ) -> bool {
        match self._resources.sidecar.as_ref() {
            Some(supervisor) => {
                supervisor.set_event_sink(sink);
                true
            }
            None => false,
        }
    }

    /// Wire what the shell does when the sidecar supervisor gives up (F-11).
    ///
    /// `WORKER2-ACCEPTANCE-E2E-20260903.md` Case 4a: a fourth kill left the
    /// window open over an application with no sidecar at all, every request
    /// refused, and nothing but a log line to say so. The shell hands the
    /// supervisor its bounded fatal teardown here, so the ending is stated.
    ///
    /// Returns whether there was a supervisor to wire — a launch with no
    /// supervisor has no sidecar to lose.
    pub fn attach_sidecar_terminal_handler(
        &self,
        handler: crate::sidecar_supervisor::SidecarTerminalHandler,
    ) -> bool {
        match self._resources.sidecar.as_ref() {
            Some(supervisor) => {
                supervisor.set_terminal_handler(handler);
                true
            }
            None => false,
        }
    }

    /// The only native proxy/session projection diagnostics may read. Values
    /// are closed enums; origins, capabilities, cookie bytes and expiry times
    /// stay inside their owners.
    pub fn diagnostic_state(&self) -> NativeRuntimeDiagnosticState {
        NativeRuntimeDiagnosticState {
            proxy_state: self
                ._resources
                .proxy
                .as_ref()
                .map(AuthenticatedProxy::diagnostic_state)
                .unwrap_or("stopped"),
            identity_mode: match self.jar.mode() {
                "local-owner" => "local_owner",
                "accounts" => "accounts",
                _ => "unknown",
            },
            session_state: self.jar.diagnostic_state(now_ms()),
        }
    }
}

/// Resolve the user-data directory without starting anything.
///
/// The menu is built from the persisted keymap before the sidecar exists, so this
/// has to be answerable on its own.
pub fn resolve_user_data_path() -> Result<PathBuf, String> {
    if let Some(mode) = crate::playlist_mode::current() { return Ok(mode.profile.clone()); }
    if let Some(explicit) = env::var_os(USER_DATA_ENV) {
        let path = PathBuf::from(explicit);
        if !path.is_absolute() {
            return Err("user_data_path_not_absolute".into());
        }
        return Ok(path);
    }
    let platform = std::env::consts::OS;
    let app_data = env::var("APPDATA").ok();
    let home = env::var("HOME")
        .ok()
        .or_else(|| env::var("USERPROFILE").ok());
    resolve_codevalanche_user_data_path(platform, app_data.as_deref(), home.as_deref())
        .map_err(|error| format!("user_data_path_failed:{error}"))
}

/// The canonical prewarm owner transfers its pending starter into the runtime.
/// Both before and after handoff, containment precedes optional cleanup joins.
fn complete_prepared_runtime_resources<P, S>(
    sidecar: Option<S>,
    prewarm: crate::prewarm::PrewarmStarter,
    readiness_outcome: Result<(), String>,
    scope: &BootPreparationScope,
    start_proxy: impl FnOnce() -> Result<P, String>,
) -> Result<OrderedRuntimeResources<P, S, crate::prewarm::PrewarmCleanup>, String> {
    let pending = OrderedRuntimeResources::pending(sidecar, prewarm);
    readiness_outcome?;
    let mut resources = pending.map_cleanup(|starter| {
        let (report, cleanup) = starter.handoff(true);
        if let Some(report) = report {
            crate::logging::boot_event(
                "payload.prewarm",
                "ok",
                Some(report.event_details()),
            );
        } else {
            crate::logging::boot_event("payload.prewarm", "pending", None);
        }
        cleanup
    });
    scope.remaining("proxy_attach")?;
    resources.proxy = Some(start_proxy()?);
    Ok(resources)
}

/// Start native authorities and the proxy, reporting each phase to the caller.
///
/// The caller was the splash and is now `main.log`: the shell logs a `BootStage`
/// whenever its name changes. The readiness wait reports every ~200 ms, which is
/// why the dedupe is on the caller's side rather than here.
pub fn start(
    progress: &dyn Fn(BootStage),
    scope: &BootPreparationScope,
) -> Result<BootstrapRuntime, String> {
    start_for_studio(progress, scope, None)
}

pub(crate) fn start_for_studio(
    progress: &dyn Fn(BootStage),
    scope: &BootPreparationScope,
    studio: Option<crate::desktop_integration::studio_inbox::JournalVerificationPublisher>,
) -> Result<BootstrapRuntime, String> {
    let http_ingress_flag = env::var(crate::proxy::http_ingress::FLAG).ok();
    let native_routes_flag = env::var(crate::proxy::http_ingress::NATIVE_ROUTES_FLAG).ok();
    scope.remaining("resolve_app_root")?;
    let app_root = resolve_app_root()?;
    // The product serves the static Studio and native owners. A legacy backend
    // payload must never silently reintroduce a Node process at startup.
    let backend_payload = payload::BackendPayload::from_app_root(app_root.clone());
    if backend_payload.carries_node_backend() {
        return Err("node_backend_retired".into());
    }
    // Native handlers resolve bundled data relative to the application root.
    let working_directory = backend_payload.working_directory();
    crate::logging::boot_event(
        "payload.backend",
        "ok",
        Some(serde_json::json!({ "nodeBackend": false })),
    );
    let directory = backend_payload
        .static_studio_dir(env::var_os(payload::STATIC_STUDIO_DIR_ENV).map(PathBuf::from));
    let user_data_path = resolve_user_data_path()?;
    // Keep the same settings source as the other native authorities.
    let settings_path = crate::commands::authorities::power::resolve_settings_path(
        &user_data_path,
        &env::vars().collect(),
    );
    let language = crate::commands::authorities::app_shell::read_ui_locale(&settings_path)
        .unwrap_or_else(|| crate::window::fatal_page::system_language().tag().to_owned());
    let locale = crate::commands::authorities::app_shell::copy::bundle_of(&language);
    let copy: serde_json::Value = serde_json::from_str(include_str!(
        "../../../lib/localization/codevalancheStudioMessageContractCopy.json"
    ))
    .map_err(|error| format!("studio_message_contract_copy_invalid:{error}"))?;
    let refusal = copy[locale].as_str().ok_or("studio_message_contract_copy_missing")?;
    let generation = random_secret_hex();
    let contract = codevalanche_static_pages::StudioMessageContract::new(
        codevalanche_agent_runtime::http::routes::MESSAGE_CONTRACT_REVISION,
        &generation,
        refusal,
    );
    let static_studio = Some(Arc::new(
        crate::proxy::studio_static::StaticStudio::load_for_shell(&directory, contract)
            .map_err(|error| format!("studio_static_unavailable:{error}"))?,
    ));
    // Keep payload discovery and prewarm off the preparation thread while
    // profile authorities are composed. Cleanup retains the bounded worker.
    scope.remaining("prewarm_start")?;
    let prewarm = crate::prewarm::PrewarmStarter::spawn(
        app_root.clone(),
        scope.cancel.clone(),
        scope.deadline(),
    );

    fs::create_dir_all(&user_data_path)
        .map_err(|error| format!("user_data_create_failed:{error}"))?;
    // FN-8: the shell's own failures go to the server error journal Node's
    // `instrumentation.ts` wrote; in a native payload the shell is the server.
    crate::server_error_journal::install(&user_data_path, crate::server_error_journal::crash_box::start(&user_data_path));

    let session_secret = read_or_create_session_secret(&user_data_path)?;
    let authority = resolve_session_authority(&session_secret);
    let session_mode = authority.mode();
    // Resolved HERE, from the authority the jar is built on, so "which identity
    // mode is this" is answered once. A second reader of AUTH_MODE_ENV would be
    // a second answer waiting to disagree with the jar's.
    let bridge_session_secret =
        matches!(authority, SessionAuthority::LocalOwner { .. }).then(|| session_secret.clone());
    let jar = Arc::new(
        SessionCookieJar::new(authority).with_verified_mutation_renewals(session_secret.clone()),
    );
    let launch_token = random_secret_hex();
    let admission_secret = random_secret_hex();
    let port = reserve_port()?;

    // The sidecar's own copy of the session cookie exists only so the identity
    // adapter has something to validate against on the very first request; the
    // authority for every later one is the jar.
    let session_cookie = jar
        .current(crate::proxy::cookies::now_ms())
        .unwrap_or_default();

    let update_publisher_pins = crate::update_publisher::embedded_publisher_pins()
        .map_err(|error| format!("sidecar_env_invalid:{error}"))?;
    let mut config = SidecarConfig {
        app_root: app_root.clone(),
        user_data_path: user_data_path.clone(),
        port,
        launch_token: launch_token.clone(),
        admission_secret: admission_secret.clone(),
        session_secret,
        session_cookie,
        // Every packaged native authority the sidecar resolves hangs off this
        // one root. Without it the installed sidecar looks for checkout paths
        // and reports its Rust authorities as unavailable.
        packaged_resources: packaged_resources_dir(),
        // Packaged builds read ONLY an explicit operator override; they never
        // scan the launch directory or any ancestor, so an installed app cannot
        // pick up a stray `.env` from wherever it was started.
        env_file_overlay: read_runtime_env_file_overlay(),
        // The settings file the shipped app reads, including the legacy
        // location a profile may still keep it at. Reading the wrong one makes
        // a rich profile look brand new and fires onboarding.
        // Mirrors the `.cjs`, which sets the variable only when the
        // COMPATIBILITY path resolved — a profile using its own
        // `settings.json` needs no override. Authorities receive the same resolved path.
        settings_path: (codevalanche_desktop_domain_api::settings::SettingsEnvironment::user_data(&user_data_path)
            .settings_path().as_deref() != Some(settings_path.as_path()))
            .then(|| settings_path.clone()),
        session_mode,
        update_publisher_pins: update_publisher_pins.clone(),
        app_provided_credentials: Vec::new(),
    };
    let mut ambient = inherited_environment();
    crate::playlist_mode::project_agent_user_profile(&mut ambient);
    // Boot-time secret injection, `main.cjs:2274` ported with its precedence:
    // stored provider keys sit UNDER the ambient process env, so a dev shell
    // can override a stored key without deleting it, and UNDER the shell pins
    // build_sidecar_environment adds afterwards. Without this the store was
    // write-only from the sidecar's point of view - a saved key never reached
    // a provider, on reload OR on restart (Agent B measured it; this is the
    // smallest change that makes saved keys real). The names it supplied are
    // declared app-owned (R05). Failures are logged and the boot proceeds, as
    // Electron did: one undecryptable entry must not turn into a bricked app.
    config.app_provided_credentials = overlay_app_provided_credentials(
        &mut ambient,
        resolve_boot_secret_environment(&user_data_path),
    );
    let mut sidecar_env = build_sidecar_environment(&config, ambient)
        .map_err(|error| format!("sidecar_env_invalid:{error}"))?;
    // Node learns from the shell, not from the flags, whether the shell reads
    // the revocation mirror; the ingress below is built from the same values.
    crate::proxy::http_ingress::declare_mirror_reader(
        &mut sidecar_env,
        http_ingress_flag.as_deref(),
        native_routes_flag.as_deref(),
    );
    let _ = codevalanche_ai_connections::usage::startup::prepare_environment(
        &user_data_path,
        &app_root,
        &mut sidecar_env,
        crate::proxy::cookies::now_ms().min(i64::MAX as u64) as i64,
    );
    sidecar_env.insert("CODEVALANCHE_NATIVE_FN4_WORKING_DIRECTORY".into(),working_directory.to_string_lossy().into_owned());
    // Native lots' live owners (FN-6 mount, FN-4/FN-2/FN-7 bindings) compose
    // before any route table is built (FN-1's factory reads FN-6's mount) and
    // before Node is spawned, so the sidecar learns what moved.
    // Even a cache miss/recovery must not put the full journal walk before
    // the independently-created Studio skeleton has actually been shown.
    if crate::playlist_mode::enabled() {
        sidecar_env.remove("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL");
        sidecar_env.remove("CODEVALANCHE_DESKTOP_UPDATE_FEED_AUTHORIZATION");
    }
    startup_verification::wait_for_first_frame_briefly(&scope.cancel, scope.deadline())?;
    // Opening the agents' journal cannot be cut short (231 s cold on a slow disk); its time is not taken
    // from the phases after it, or the boot would die right after (`boot_preparation_timed_out:native_runtime_start`).
    let journal_started = Instant::now();
    crate::native_composition::compose_at_boot(&mut sidecar_env, &jar);
    // FN-1 Projects: its host factory, before any native route table is built
    // (FN-4's check below already builds one). The factory runs as each table
    // is built: FN-3's owners and FN-6's mount must exist before the ingress
    // below; until they do, the Projects row stays absent and Node answers.
    // FN-3: the agent runtime and the seams it fills (PROJ's runtime owners
    // among them), before the Projects factory and any route table; it also
    // tells the sidecar which runtime holds the run journal.
    let journal_verification = Arc::new(crate::desktop_integration::studio_inbox::JournalVerificationWake::new(scope.cancel.clone()));
    let wake = journal_verification.clone();
    crate::native_composition::agents::compose_at_boot(&mut sidecar_env, Some(&jar), Arc::new(move |revision| {
        if wake.record_revision(revision) {
            if let Some(publish) = &studio { publish(wake.clone()); }
        }
    }));
    crate::native_composition::projects::install_at_startup();
    scope.extended_by(journal_started.elapsed());
    let fn4_boot_owned=crate::native_route_extensions::fn4_boot_available(&sidecar_env,jar.current(crate::proxy::cookies::now_ms()).as_deref(),http_ingress_flag.as_deref(),native_routes_flag.as_deref(),Some(working_directory.as_path()));
    sidecar_env.insert("CODEVALANCHE_NATIVE_IMPORT_SYNC_OWNER".into(),if fn4_boot_owned{"rust"}else{"node"}.into());
    // Read back from the environment the sidecar is actually started with, so
    // this is the root the running product uses rather than a second
    // computation of it (item 15).
    let workspace_storage_root = sidecar_env
        .get("CODEVALANCHE_WORKSPACE_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| user_data_path.join(".creator-workspaces"));
    let state_notifications =
        crate::native_composition::browser_announcements::for_profile(&sidecar_env, &settings_path);

    // This generation is shared by the metadata endpoint and run ingress only.
    let message_contract_environment = BTreeMap::from([
        (crate::native_route_extensions::agents::MESSAGE_GENERATION.to_owned(), generation),
        (crate::native_route_extensions::agents::MESSAGE_REFUSAL.to_owned(), refusal.to_owned()),
    ]);
    // The Web remote service (Rust phone bridge) is installed before the
    // native routes are built. No socket or worker starts at registration.
    if crate::feature_flags::web_remote_enabled_for(Some(user_data_path.as_path())) {
        crate::commands::authorities::mobile_bridge::rust_host::install_web_remote_service(&user_data_path);
    }
    let http_ingress = crate::proxy::http_ingress::HttpIngress::from_values(
        http_ingress_flag.as_deref(),
        &sidecar_env,
    )
    .map(|ingress| {
        // Next standalone changes cwd to .next/standalone before handlers run.
        ingress.with_native_routes(crate::proxy::http_ingress::NativeRoutesConfig::from_values(
            native_routes_flag.as_deref(),
            sidecar_env.iter().chain(&message_contract_environment),
            Some(working_directory.as_path()),
        ))
    });


    scope.remaining("native_runtime_start")?;
    progress(BootStage::StartingRuntime);
    debug_assert_eq!(
        http_ingress
            .as_ref()
            .is_some_and(|ingress| ingress.native_routes().is_some()),
        sidecar_env.contains_key(crate::proxy::http_ingress::MIRROR_READER_ENV),
    );
    let mut browser_environment = sidecar_env.iter().map(|(key,value)|(key.clone(),value.clone())).collect::<std::collections::HashMap<_,_>>();
    browser_environment.insert(codevalanche_browser_runtime::BROWSER_WORKING_DIRECTORY_ENV.into(),working_directory.to_string_lossy().into_owned());
    let browser = codevalanche_browser_runtime::BrowserAuthority::from_values(&browser_environment)
        .map(|authority|{crate::native_composition::browser_announcements::of_consent(state_notifications.as_ref(),&authority);crate::native_composition::web::attach_browser(&authority);crate::proxy::browser::BrowserIngress::new(authority,&browser_environment)});
    if let Err(code)=crate::native_route_extensions::schedule_fn4_at_boot(&sidecar_env,jar.current(crate::proxy::cookies::now_ms()).as_deref()){
        crate::logging::boot_event("import.native-autosync","failed",Some(serde_json::json!({"errorCode":code})));
    }
    let resources = complete_prepared_runtime_resources(
        None::<crate::sidecar_supervisor::SidecarSupervisor>, prewarm, Ok(()), scope, || {
            progress(BootStage::OpeningWorkspace);
            AuthenticatedProxy::start(
                ProxyConfig::new(format!("http://127.0.0.1:{port}"), launch_token.clone())
                    .with_static_studio(static_studio)
                    .with_http_ingress(http_ingress)
                    .with_browser(browser)
                    .with_state_notifications(state_notifications)
                    .with_origin_record(crate::proxy::origin::studio_origin_record(
                        &user_data_path,
                    )),
                jar.clone(),
            )
            .map_err(|error| format!("proxy_start_failed:{error}"))
        },
    )?;
    let proxy = resources
        .proxy
        .as_ref()
        .ok_or_else(|| "proxy_start_failed".to_owned())?;
    let sidecar_origin = format!("http://127.0.0.1:{port}");
    let allowed_origin = proxy.origin().to_owned();
    // FN-8: a payload without Node has no other publisher of the live state
    // the 131 routes read (health, feature-flags, release-history, Profile,
    // AI usage, models); the shell publishes it from the same sources.
    crate::native_live_state::start_at_boot(proxy.origin(), &sidecar_env, &working_directory, false);
    let startup_url = proxy.bootstrap_url("/studio");
    // The shell's own milestone (the proxy has no Electron counterpart): which
    // origin the Studio is bound to, and whether it is the installation's one.
    crate::logging::boot_event(
        "proxy.ready",
        "ok",
        Some(
            serde_json::json!({ "origin": allowed_origin, "originSource": proxy.origin_source().as_str() }),
        ),
    );

    let terminal_session = crate::proxy::terminal_session::TerminalSession::publish(
        &user_data_path,
        &sidecar_origin,
        &allowed_origin,
        &launch_token,
    )
    .ok();
    Ok(BootstrapRuntime {
        _terminal_session: terminal_session,
        allowed_origin,
        journal_verification,
        startup_url,
        sidecar_origin,
        user_data_path,
        app_root,
        node_executable: None,
        // Read back from the environment the sidecar was actually started with,
        // so this is the root the running product is using rather than a second
        // computation of it.
        workspace_storage_root,
        settings_path,
        initial_sidecar_pid: 0,
        session_mode,
        jar,
        launch_token,
        admission_secret,
        bridge_session_secret,
        update_publisher_pins,
        _resources: resources,
    })
}

/// Which identity authority this launch runs under.
pub fn resolve_session_authority(session_secret: &str) -> SessionAuthority {
    match env::var(AUTH_MODE_ENV).ok().as_deref() {
        Some("accounts") => SessionAuthority::Accounts,
        _ => SessionAuthority::local_owner(session_secret),
    }
}

/// Find the directory that holds the built Next standalone server.
///
/// The crate lives at `desktop/src-tauri`, so the app root is two levels up from
/// the manifest during development and the resource root once packaged. Walking
/// up looking for the artefact itself is the one rule that is true in both.
/// The layout the installer writes: the Next app root and the pinned Node
/// runtime land BESIDE the executable, under `resources/`. The launch
/// rehearsal proved the original resolvers never looked there — the app-root
/// search only walked UPWARD from the exe (nothing to find in an installed
/// tree), and the node search went env → PATH, finding the HOST's Node, which
/// the version pin then rightly refuses. Packaged paths are probed right after
/// the env seams; the dev fallbacks stay for source-tree runs.
/// `<exe>/resources` in a packaged install, `None` from a source run.
///
/// THE one anchor for the packaged payload. `packaged_app_root`,
/// `packaged_node_executable` and every native authority hang off this, so the
/// bundle layout is described in exactly one place — a second resolver is a
/// second answer waiting to disagree.
pub fn packaged_resources_dir() -> Option<PathBuf> {
    // Same override shape as APP_ROOT_ENV / NODE_ENV / USER_DATA_ENV: a test or
    // a dev run points the shell at a staged payload without an installer.
    if let Some(explicit) = env::var_os(RESOURCES_ENV) {
        let candidate = PathBuf::from(explicit);
        return candidate.is_dir().then_some(candidate);
    }
    let executable = env::current_exe().ok()?;
    let candidate = packaged_payload_root(executable.parent()?);
    candidate.is_dir().then_some(candidate)
}

/// Where this build's `bundle.resources` map actually lands, per platform.
///
/// The map in `scripts/codevalanche-desktop-tauri-payload.mjs` writes every
/// destination under its own `resources/` prefix, relative to whatever the
/// bundler calls the resource directory. Those are NOT the same directory:
///
/// * Windows and Linux — the bundler copies resources beside the executable, so
///   the map lands at `<exe_dir>/resources`.
/// * macOS — the executable is `Codevalanche.app/Contents/MacOS/Codevalanche`
///   and resources go to `Contents/Resources`. Tauri's own resolver is
///   `exe_dir.join("../Resources")` (tauri-utils-2.9.3/src/platform.rs:328-334),
///   so the same map lands at `<exe_dir>/../Resources/resources`.
///
/// Before this existed every packaged probe joined `resources` to `exe_dir`
/// unconditionally. On a Mac that is `Contents/MacOS/resources`, which the
/// bundler never writes: `packaged_resources_dir`, `packaged_app_root` and
/// `packaged_node_executable` all returned `None`, so a packaged .app found no
/// Next payload and no Node and could only boot through the dev env seams.
pub(crate) fn packaged_payload_root(exe_dir: &Path) -> PathBuf {
    packaged_payload_root_for(exe_dir, cfg!(target_os = "macos"))
}

/// The layout decision as a pure function, so the macOS answer is assertable
/// from a Windows host — which is the only host this project is developed on.
fn packaged_payload_root_for(exe_dir: &Path, macos_bundle: bool) -> PathBuf {
    if macos_bundle {
        exe_dir.join("..").join("Resources").join("resources")
    } else {
        exe_dir.join("resources")
    }
}

fn packaged_app_root(exe_dir: &Path) -> Option<PathBuf> {
    payload::packaged_app_root_in(&packaged_payload_root(exe_dir))
}

fn packaged_node_executable(exe_dir: &Path) -> Option<PathBuf> {
    use crate::platform::{DesktopPlatform, PlatformAdapter};
    let executable = DesktopPlatform::current().executable_name("node");
    let candidate = packaged_payload_root(exe_dir)
        .join("runtime")
        .join("node")
        .join(executable);
    candidate.is_file().then_some(candidate)
}

/// Decrypts the stored provider keys for the sidecar's spawn environment.
///
/// A missing store, an empty store, and custody that will not open (a fresh
/// profile before the first save; a non-Windows host) all resolve to no
/// injection — there is nothing to inject, and the sidecar boots exactly as it
/// did before secrets existed. Per-entry failures are logged with the same
/// wording the Electron main log uses and the successfully decrypted rest
/// still boards: one stale entry must not cost every other provider its key,
/// and refusing to boot over it would turn a stale key into a bricked app.
fn resolve_boot_secret_environment(user_data_path: &Path) -> BTreeMap<String, String> {
    use crate::commands::authorities::secrets_custody::OsCryptCustody;
    use crate::commands::authorities::secrets_store::{read_store, resolve_secret_environment};

    let stored = match read_store(user_data_path) {
        Ok(stored) if !stored.is_empty() => stored,
        Ok(_) => return BTreeMap::new(),
        Err(error) => {
            crate::shell_log!(Error, "secret store unreadable at boot: {error:?}");
            return BTreeMap::new();
        }
    };
    let custody = match OsCryptCustody::open(user_data_path) {
        Ok(custody) => custody,
        Err(error) => {
            crate::shell_log!(
                Error,
                "secret custody unavailable at boot: {}",
                error.code()
            );
            return BTreeMap::new();
        }
    };
    let resolved = resolve_secret_environment(&stored, &custody);
    if !resolved.providers.is_empty() {
        // Message and shape as `logElectronMain('loaded encrypted provider
        // keys for sidecar', { providers })` writes them.
        crate::logging::info(
            "loaded encrypted provider keys for sidecar",
            Some(serde_json::json!({ "providers": &resolved.providers })),
        );
    }
    if !resolved.errors.is_empty() {
        crate::logging::info(
            "some provider secrets could not be decrypted",
            Some(serde_json::json!({ "errors": &resolved.errors })),
        );
    }
    resolved.env
}

fn resolve_app_root() -> Result<PathBuf, String> {
    if let Some(explicit) = env::var_os(APP_ROOT_ENV) {
        return dunce::canonicalize(PathBuf::from(explicit))
            .map_err(|error| format!("app_root_invalid:{error}"));
    }
    if let Ok(executable) = env::current_exe() {
        if let Some(packaged) = executable.parent().and_then(packaged_app_root) {
            return dunce::canonicalize(packaged)
                .map_err(|error| format!("app_root_invalid:{error}"));
        }
    }
    let mut candidates = Vec::new();
    if let Ok(current) = env::current_dir() {
        candidates.push(current);
    }
    if let Ok(executable) = env::current_exe() {
        if let Some(parent) = executable.parent() {
            candidates.push(parent.to_path_buf());
        }
    }
    for candidate in candidates {
        let mut cursor = Some(candidate.as_path());
        while let Some(directory) = cursor {
            if directory
                .join(".next")
                .join("standalone")
                .join("server.js")
                .is_file()
            {
                return dunce::canonicalize(directory)
                    .map_err(|error| format!("app_root_invalid:{error}"));
            }
            cursor = directory.parent();
        }
    }
    Err("app_root_not_found".into())
}

fn reserve_port() -> Result<u16, String> {
    let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .map_err(|error| format!("port_bind_failed:{error}"))?;
    listener
        .local_addr()
        .map(|address| address.port())
        .map_err(|error| format!("port_resolve_failed:{error}"))
}

/// WHERE the Node the sidecar will run came from — which is what decides how
/// strict the version gate may be.
///
/// `Packaged` is the Node this build ships in `resources/runtime/node`. It is
/// an installer input: it is whatever we put there, it cannot drift, and an
/// exact pin is free. `Host` is a developer's own Node, found through the
/// `CODEVALANCHE_DESKTOP_TAURI_NODE` seam or on PATH, and it is the only case
/// where the pin costs anything.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum NodeProvenance {
    Packaged,
    Host,
}

/// `v24.24.0` -> `(24, 24)`. Anything that is not `v<major>.<minor>.<rest>`
/// with numeric major and minor is `None`, so an unparseable answer can only
/// ever fail the gate — never widen it.
fn node_version_line(reported: &str) -> Option<(u64, u64)> {
    let mut parts = reported.strip_prefix('v')?.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    // A two-component answer is not a Node version string; require the patch
    // field to exist even though its value is what this gate forgives.
    parts.next()?;
    Some((major, minor))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum NodeVersionVerdict {
    /// Exactly the pinned build.
    Exact,
    /// Same major.minor, different patch, on a developer's own Node. Admitted
    /// with a warning; see `node_version_verdict`.
    HostPatchDrift,
    /// Refused.
    Mismatch,
}

/// The gate, as a pure decision so both halves of it can be tested without a
/// Node on the machine.
///
/// PACKAGED STAYS EXACT. The packaged runtime is an installer input; if it is
/// not the pinned build, the build is wrong and shipping it anyway is how a
/// broken payload reaches users.
///
/// A DEVELOPER'S OWN NODE IS ADMITTED AT THE SAME MAJOR.MINOR, LOUDLY. The pin
/// was byte-exact for every provenance, so a machine on 24.18.0 could not run
/// a locally built shell at all — the gate refused `node_version_mismatch`
/// before anything started, for a patch difference that the sidecar cannot
/// observe. The tolerance is deliberately narrow: same major AND same minor,
/// so a 24.17 or a 25.x still refuses, and every admission is logged with both
/// versions so a drift can never be silent.
fn node_version_verdict(reported: &str, provenance: NodeProvenance) -> NodeVersionVerdict {
    if reported == REQUIRED_NODE_VERSION {
        return NodeVersionVerdict::Exact;
    }
    if provenance == NodeProvenance::Packaged {
        return NodeVersionVerdict::Mismatch;
    }
    match (
        node_version_line(reported),
        node_version_line(REQUIRED_NODE_VERSION),
    ) {
        (Some(found), Some(required)) if found == required => NodeVersionVerdict::HostPatchDrift,
        _ => NodeVersionVerdict::Mismatch,
    }
}

fn validate_node_version(
    node: &Path,
    provenance: NodeProvenance,
    scope: &BootPreparationScope,
) -> Result<(), String> {
    let remaining = scope.remaining("node_version")?;
    let mut command = std::process::Command::new(node);
    command.arg("--version");
    // CREATE_NO_WINDOW: this probe runs on the boot thread, which starts
    // BEFORE `StudioWindow::create_first_frame` builds the window (see
    // `run()` in `lib.rs`, "WINDOW FIRST"). `node.exe` is a console-subsystem
    // binary; spawned from a GUI process with no console of its own, Windows
    // allocates it a brand new one, which the compositor shows and then tears
    // down the instant this probe exits. On the reference system that is
    // the window that "opens and closes" before the Studio window's first
    // frame ever paints — a stray console flash racing the real window, not a
    // second Studio window or a leftover splash. Every other child this shell
    // spawns already carries this flag (`host_process.rs`, `safe_reset.rs`,
    // `update_handoff.rs`, `account_auth.rs`,
    // `cli_update.rs`); this probe was the one gap, and it runs on every
    // single boot.
    codevalanche_platform::launch::hide_console(&mut command);
    let output = codevalanche_platform::bounded_probe::run(
        &mut command,
        remaining,
        65_536,
        &scope.cancel,
    )
    .map_err(|error| format!("node_version_probe_failed:{error:?}"))?;
    // A completed probe cannot revive an attempt withdrawn in the meantime.
    scope.remaining("node_version")?;
    if !output.success {
        return Err("node_version_mismatch".into());
    }
    let reported = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    match node_version_verdict(&reported, provenance) {
        NodeVersionVerdict::Exact => Ok(()),
        NodeVersionVerdict::HostPatchDrift => {
            crate::shell_log!(
                Warn,
                "node_version_host_patch_drift found={reported} pinned={REQUIRED_NODE_VERSION}"
            );
            Ok(())
        }
        NodeVersionVerdict::Mismatch => Err("node_version_mismatch".into()),
    }
}
/// `readCodevalancheDesktopRuntimeEnvFiles`, packaged semantics.
///
/// Only `CODEVALANCHE_DESKTOP_ENV_FILE` is read. The `.cjs` scans the launch
/// directory and ancestors ONLY in a source run; a packaged build reads the
/// explicit override and nothing else, so an installed app can never inherit a
/// `.env` from whatever directory it happened to be started from.
fn read_runtime_env_file_overlay() -> BTreeMap<String, String> {
    let mut overlay = BTreeMap::new();
    let Some(explicit) = env::var_os("CODEVALANCHE_DESKTOP_ENV_FILE") else {
        return overlay;
    };
    let path = PathBuf::from(explicit);
    let Ok(text) = fs::read_to_string(&path) else {
        crate::shell_log!(Error, "env_file_unreadable");
        return overlay;
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = trimmed
            .strip_prefix("export ")
            .unwrap_or(trimmed)
            .trim_start();
        let Some((name, value)) = body.split_once('=') else {
            continue;
        };
        let name = name.trim();
        // The `.cjs` regex: a shell-style identifier and nothing else.
        if name.is_empty()
            || !name.bytes().enumerate().all(|(index, byte)| {
                byte == b'_' || byte.is_ascii_alphabetic() || (index > 0 && byte.is_ascii_digit())
            })
        {
            continue;
        }
        let value = value.trim();
        // One matched pair of surrounding quotes is stripped, as the `.cjs` does.
        let unquoted = if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            &value[1..value.len() - 1]
        } else {
            value
        };
        overlay.insert(name.to_owned(), unquoted.to_owned());
    }
    overlay
}

fn read_or_create_session_secret(user_data_path: &Path) -> Result<String, String> {
    let path = user_data_path
        .join("auth")
        .join("codevalanche-session-secret");
    let legacy_path = user_data_path.join("auth").join("creator-session-secret");
    let parent = path
        .parent()
        .ok_or_else(|| "session_secret_dir_missing".to_owned())?;
    fs::create_dir_all(parent).map_err(|error| format!("session_secret_dir_failed:{error}"))?;
    crate::commands::authorities::private_acl::secure_private_path(parent, true)
        .map_err(|_| "session_secret_permission_failed".to_owned())?;

    // The final name is the cross-process election: exactly one launch creates
    // it, while every loser reads that winner's value. Writing after `exists`
    // lets two launches return two different authorities for the same profile.
    //
    // Create and write are two steps, so a launch that died between them (a
    // power cut, a crash) leaves an empty or short file behind. A live writer
    // fills it within milliseconds; one that is still short after
    // `SESSION_SECRET_WRITER_GRACE` was abandoned. It is set aside once and the
    // election runs again, instead of every later start failing with
    // `session_secret_read_failed:pending` for good.
    let mut pending_deadline = Instant::now() + SESSION_SECRET_WRITER_GRACE;
    let mut abandoned_set_aside = false;
    let mut legacy_abandoned = false;
    loop {
        let expired = Instant::now() >= pending_deadline;
        match read_private_session_secret(&path)? {
            SessionSecret::Ready(secret) => return Ok(secret),
            SessionSecret::Pending => {
                if !abandoned_set_aside && (expired || session_secret_is_abandoned(&path)) {
                    abandoned_set_aside = true;
                    set_aside_abandoned_session_secret(&path)?;
                    pending_deadline = Instant::now() + SESSION_SECRET_WRITER_GRACE;
                    continue;
                }
                if expired {
                    return Err("session_secret_read_failed:pending".to_owned());
                }
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            SessionSecret::Missing if legacy_abandoned => {}
            SessionSecret::Missing => match read_private_session_secret(&legacy_path)? {
                SessionSecret::Ready(secret) => return Ok(secret),
                SessionSecret::Pending => {
                    // Never written again by this build: an abandoned legacy
                    // file is skipped (and kept), the canonical name is elected.
                    if expired || session_secret_is_abandoned(&legacy_path) {
                        legacy_abandoned = true;
                        pending_deadline = Instant::now() + SESSION_SECRET_WRITER_GRACE;
                    } else {
                        thread::sleep(Duration::from_millis(10));
                        continue;
                    }
                }
                SessionSecret::Missing => {}
            },
        }

        let secret = random_secret_hex();
        match create_new_handle(&path) {
            Ok(mut file) => {
                if crate::commands::authorities::private_acl::secure_private_path(&path, false)
                    .is_err()
                {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    return Err("session_secret_permission_failed".to_owned());
                }
                if let Err(error) = file
                    .write_all(format!("{secret}\n").as_bytes())
                    .and_then(|_| file.sync_all())
                {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    return Err(format!("session_secret_write_failed:{error}"));
                }
                drop(file);
                // The file under the final name is the authority. If this
                // launch was stalled long enough for another one to set its
                // file aside and win a new election, adopt the winner's value.
                match read_private_session_secret(&path)? {
                    SessionSecret::Ready(current) if current != secret => return Ok(current),
                    SessionSecret::Ready(_) => return Ok(secret),
                    SessionSecret::Pending | SessionSecret::Missing => continue,
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("session_secret_write_failed:{error}")),
        }
    }
}

/// How long a session-secret file may stay empty or short before the launch
/// that created it counts as dead. The create-to-write window of a live writer
/// is milliseconds.
const SESSION_SECRET_WRITER_GRACE: Duration = Duration::from_secs(2);

/// Still short and last written longer ago than the writer grace: whoever
/// created it is not going to fill it.
fn session_secret_is_abandoned(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    let old_enough = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age >= SESSION_SECRET_WRITER_GRACE);
    old_enough
        && fs::read_to_string(path)
            .map(|text| text.trim().len() < 32)
            .unwrap_or(false)
}

/// Moves an abandoned session-secret file to `<name>.abandoned-<ms>` (kept,
/// never deleted). If what was moved turns out to be a live launch's fresh file
/// (it replaced the abandoned one after this launch looked), it is put back.
fn set_aside_abandoned_session_secret(path: &Path) -> Result<(), String> {
    let mut aside = path.as_os_str().to_owned();
    aside.push(format!(".abandoned-{}", now_ms()));
    let aside = PathBuf::from(aside);
    match move_entry(path, &aside) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("session_secret_read_failed:{error}")),
    }
    let moved_was_abandoned = fs::metadata(&aside)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age >= SESSION_SECRET_WRITER_GRACE);
    if !moved_was_abandoned && link_new(&aside, path).is_ok() {
        let _ = fs::remove_file(&aside);
    }
    Ok(())
}

enum SessionSecret {
    Missing,
    Pending,
    Ready(String),
}

fn read_private_session_secret(path: &Path) -> Result<SessionSecret, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => {
            crate::commands::authorities::private_acl::secure_private_path(path, false)
                .map_err(|_| "session_secret_permission_failed".to_owned())?;
            let existing = fs::read_to_string(path)
                .map_err(|error| format!("session_secret_read_failed:{error}"))?;
            let existing = existing.trim();
            if existing.len() >= 32 {
                Ok(SessionSecret::Ready(existing.to_owned()))
            } else {
                Ok(SessionSecret::Pending)
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(SessionSecret::Missing),
        Err(error) => Err(format!("session_secret_read_failed:{error}")),
    }
}

/// Poll `/api/health` on a bounded schedule, reporting the phase each time.
///
/// A sidecar that exits during the wait is reported as an exit, not as a
/// timeout: sixty seconds of polling a process that is already gone is a worse
/// error message for the same failure.
fn wait_until_ready(
    plan: &ReadinessPlan,
    sidecar: &ContainedChild,
    progress: &dyn Fn(BootStage),
    scope: &BootPreparationScope,
) -> Result<(), String> {
    let started_at = Instant::now();
    scope.remaining("readiness")?;
    let deadline = scope.deadline();
    let mut last = "not_attempted".to_owned();
    // The first report is unconditional; after that the caller hears from us on
    // READINESS_REPORT_INTERVAL rather than on every probe. See that constant.
    let mut last_reported: Option<Instant> = None;
    for attempt in 0..plan.max_attempts {
        scope.remaining("readiness")?;
        if let Some(code) = sidecar.exit_code() {
            progress(BootStage::RuntimeFailed);
            return Err(format!("sidecar_exited_before_readiness:{code}"));
        }
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        if last_reported.is_none_or(|at| now.duration_since(at) >= READINESS_REPORT_INTERVAL) {
            progress(BootStage::WaitingForRuntime {
                elapsed_ms: started_at.elapsed().as_millis() as u64,
            });
            last_reported = Some(now);
        }
        match probe_health_scoped(plan, scope) {
            Ok(status) if plan.accepts_status(status) => {
                scope.remaining("readiness")?;
                // How long the wait actually was, next to how long the shell
                // was prepared to wait. A field log that only says "ok" cannot
                // tell a 0.8s warm boot from a 9s cold one.
                crate::logging::boot_event(
                    "sidecar.readiness-wait",
                    "ok",
                    Some(serde_json::json!({
                        "waitedMs": started_at.elapsed().as_millis() as u64,
                        "probes": attempt + 1,
                    })),
                );
                return Ok(());
            }
            Ok(status) => last = format!("http_{status}"),
            Err(error) => last = error,
        }
        if attempt + 1 < plan.max_attempts {
            let remaining = deadline.saturating_duration_since(Instant::now());
            thread::sleep(plan.interval.min(remaining));
        }
    }
    progress(BootStage::RuntimeFailed);
    scope.remaining("readiness")?;
    Err(format!("sidecar_readiness_failed:{last}"))
}

/// The same bounded readiness poll, for a RESTART rather than for the boot.
///
/// SILENT: a restart is not a boot, so it reports no phase at all — the Studio
/// hears about it through `sidecar.onEvent` instead. The
/// shutdown flag is honoured on every iteration so closing the window during a
/// restart does not wait out a sixty-second readiness timeout.
fn wait_until_ready_quietly(
    plan: &ReadinessPlan,
    sidecar: &ContainedChild,
    stop: &std::sync::atomic::AtomicBool,
    scope: &BootPreparationScope,
) -> Result<(), String> {
    // The phase's first call renews the budget; the deadline is read after it.
    scope.remaining("restart_readiness")?;
    let deadline = scope.deadline();
    let mut last = "not_attempted".to_owned();
    for attempt in 0..plan.max_attempts {
        if stop.load(std::sync::atomic::Ordering::Acquire) {
            scope.cancel();
            return Err("sidecar_restart_abandoned".to_owned());
        }
        if let Some(code) = sidecar.exit_code() {
            return Err(format!("sidecar_exited_before_readiness:{code}"));
        }
        if Instant::now() >= deadline {
            break;
        }
        scope.remaining("restart_readiness")?;
        match probe_health_scoped(plan, scope) {
            Ok(status) if plan.accepts_status(status) => {
                if stop.load(std::sync::atomic::Ordering::Acquire) {
                    scope.cancel();
                    return Err("sidecar_restart_abandoned".to_owned());
                }
                scope.remaining("restart_readiness")?;
                return Ok(());
            }
            Ok(status) => last = format!("http_{status}"),
            Err(error) => last = error,
        }
        if attempt + 1 < plan.max_attempts {
            let remaining = deadline.saturating_duration_since(Instant::now());
            thread::sleep(plan.interval.min(remaining));
        }
    }
    scope.remaining("restart_readiness")?;
    Err(format!("sidecar_readiness_failed:{last}"))
}

/// One bounded readiness probe.
///
/// Written against the socket rather than through an HTTP client because the
/// only thing this needs is the status line, and an HTTP client for that would
/// be a dependency, a connection pool and a set of redirect and decompression
/// behaviours the readiness check has no opinion about.
fn probe_health(plan: &ReadinessPlan) -> Result<u16, String> {
    let scope = BootPreparationScope::new(READINESS_CONNECT_TIMEOUT + READINESS_READ_TIMEOUT);
    probe_health_scoped(plan, &scope)
}

fn probe_health_scoped(plan: &ReadinessPlan, scope: &BootPreparationScope) -> Result<u16, String> {
    let address: SocketAddr = plan
        .health_authority
        .parse()
        .map_err(|_| "health_address_invalid".to_owned())?;
    let mut stream = TcpStream::connect_timeout(
        &address,
        READINESS_CONNECT_TIMEOUT.min(scope.remaining("readiness_connect")?),
    )
    .map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(
            READINESS_READ_TIMEOUT.min(scope.remaining("readiness_read")?),
        ))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(
            READINESS_READ_TIMEOUT.min(scope.remaining("readiness_write")?),
        ))
        .map_err(|error| error.to_string())?;
    let challenge = plan.proof_key.as_ref().map(|_| crate::sidecar::random_secret_hex());
    let challenge_line = challenge
        .as_deref()
        .map(|value| format!("{HEALTH_CHALLENGE_HEADER}: {value}\r\n"))
        .unwrap_or_default();
    write!(
        stream,
        "GET {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nAccept: */*\r\n{challenge_line}\r\n",
        plan.health_path, plan.health_authority
    )
    .map_err(|error| error.to_string())?;
    // read_line may refill repeatedly, resetting a socket's relative timeout.
    // Check the absolute attempt deadline on every byte and cap the status line.
    use std::io::Read;
    let mut status_line = String::new();
    loop {
        let remaining = scope.remaining("readiness_read")?;
        stream
            .set_read_timeout(Some(READINESS_READ_TIMEOUT.min(remaining)))
            .map_err(|error| error.to_string())?;
        let mut byte = [0u8; 1];
        if stream.read(&mut byte).map_err(|error| error.to_string())? == 0 {
            break;
        }
        if status_line.len() >= 4096 {
            return Err("health_status_too_long".into());
        }
        status_line.push(char::from(byte[0]));
        if byte[0] == b'\n' {
            break;
        }
    }
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("health_status_unreadable:{}", status_line.trim()))?;
    let (Some(key), Some(challenge)) = (plan.proof_key.as_deref(), challenge.as_deref()) else {
        return Ok(status);
    };
    if !plan.accepts_status(status) {
        return Ok(status);
    }
    // Read the header block (bounded) and look for the proof. A 2xx without a
    // valid proof is someone else on our port: refuse it as not ready, so the
    // launch token, admission secret and session cookie are never sent there.
    let mut headers = Vec::with_capacity(512);
    loop {
        let remaining = scope.remaining("readiness_read")?;
        stream
            .set_read_timeout(Some(READINESS_READ_TIMEOUT.min(remaining)))
            .map_err(|error| error.to_string())?;
        let mut byte = [0u8; 1];
        if stream.read(&mut byte).map_err(|error| error.to_string())? == 0 {
            break;
        }
        if headers.len() >= HEALTH_HEADERS_MAX_BYTES {
            return Err("health_headers_too_long".into());
        }
        headers.push(byte[0]);
        if headers.ends_with(b"\r\n\r\n") || headers.ends_with(b"\n\n") {
            break;
        }
    }
    let headers = String::from_utf8_lossy(&headers);
    let presented = headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case(HEALTH_PROOF_HEADER)
            .then(|| value.trim().to_owned())
    });
    if presented.is_some_and(|value| health_proof_matches(key, challenge, &value)) {
        Ok(status)
    } else {
        crate::logging::boot_event(
            "sidecar.readiness-proof",
            "refused",
            Some(serde_json::json!({ "reason": "port_answered_without_proof" })),
        );
        Err("health_proof_missing".into())
    }
}

/// Owner of the two header names; Node mirrors them in
/// lib/desktop/codevalancheDesktopHealthProof.ts.
pub(crate) const HEALTH_CHALLENGE_HEADER: &str = "x-codevalanche-desktop-health-challenge";
pub(crate) const HEALTH_PROOF_HEADER: &str = "x-codevalanche-desktop-health-proof";
const HEALTH_PROOF_CONTEXT: &[u8] = b"codevalanche-sidecar-health-v1\0";
const HEALTH_HEADERS_MAX_BYTES: usize = 16 * 1024;

pub(crate) fn health_proof(key: &str, challenge: &str) -> String {
    use hmac::{Hmac, Mac};
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(HEALTH_PROOF_CONTEXT);
    mac.update(challenge.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn health_proof_matches(key: &str, challenge: &str, presented: &str) -> bool {
    use hmac::{Hmac, Mac};
    let Ok(bytes) = (0..presented.len())
        .step_by(2)
        .map(|index| {
            presented
                .get(index..index + 2)
                .and_then(|pair| u8::from_str_radix(pair, 16).ok())
                .ok_or(())
        })
        .collect::<Result<Vec<u8>, ()>>()
    else {
        return false;
    };
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(key.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(HEALTH_PROOF_CONTEXT);
    mac.update(challenge.as_bytes());
    // verify_slice is constant-time.
    mac.verify_slice(&bytes).is_ok()
}

#[cfg(test)]
#[path = "bootstrap_tests.rs"]
mod tests;
