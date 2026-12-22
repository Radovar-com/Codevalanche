//! Production authorities for the DesktopHost groups.
//!
//! `commands/*.rs` is validate→delegate→validate; `host_bridge.rs` is the
//! reachable shim and the registry. This module is the DELEGATE — the thing in
//! the middle that actually does the work, chosen per group to be the same
//! delegation the Electron main handler uses today:
//!
//! | group | delegation |
//! |---|---|
//! | `pty` | client of the shipped `codevalanche-pty-host` (`PTY_PROTOCOL_VERSION` of `codevalanche-pty-protocol`) |
//! | `securityState` | safe-reset host + the secret store + the shell's sidecar |
//! | `update` | the sidecar's update route, through the shell's own proxy |
//! | `power` | the resident `codevalanche-windows-power-host` |
//! | `cliUpdates` | the `codevalanche-cli-update-host`, behind a route recheck |
//! | `accountAuth` | the credential authority, admitted by SHA-256 first |
//! | `platform` | Rust app-icon persistence + packaged build identity |
//! | `workspaceSelection` | the production Tauri folder dialog |
//! | `userBrowser` | one main-thread native child-WebView controller on proven Windows runtimes |
//! | `mobileBridge` | the shell-owned LAN companion bridge, hosted on Node |
//! | `appShell` | native OS notifications, gated by the profile's settings |
//!
//! **An unimplemented group is not registered.** `host_bridge` answers
//! `host_authority_unavailable` for it, which is visible from the renderer.
//! Registering a stub that returned a plausible success would be the one thing
//! worse than an unwired surface.
//!
//! `appShell` used to be in that category and was the defect: the bridge
//! advertised `notifications.publish`, the renderer published through it, and
//! the group was never registered, so every publish answered
//! `host_authority_unavailable` and was swallowed. It is registered now; the
//! menu-action stream is still not an authority, it travels on the shell's own
//! menu event.
//!
//! `mobileBridge` is no longer in that list. It is not a renderer fallback onto
//! the standalone Node CLI — the shell mints the per-installation TLS identity
//! through the shipped `codevalanche-bridge-tls` satellite, spawns and supervises
//! the bridge host itself, keeps the bind address and the companion-writes
//! decision on this side, and kills the host with the shell. See
//! [`mobile_bridge`] for why the wire protocol stays in `desktop/bridge/`.
//!
//! Within a registered group, an operation whose guarantee cannot be made yet
//! refuses with its OWN typed code rather than dragging the whole group down —
//! `secrets.set` is the live example, and its reason is in
//! [`security_state`].

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use crate::host_bridge::{HostAuthorities, HostGroup};

pub mod account_auth;
pub mod account_auth_backend;
pub mod app_shell;
pub mod cli_update;
pub mod computer_use;
pub mod host_process;
mod node_residency;
pub(crate) mod node_demand_account_bootstrap;
use node_demand_account_bootstrap::{AccountAuthBootstrap, AccountAuthView};
pub mod install_on_quit_liveness;
pub mod install_rollback_recovery;
pub mod mobile_bridge;
pub mod pinned_satellites;
pub mod platform;
pub mod power;
pub mod power_events;
pub mod pty;
pub mod remote_pcs;
// Credential custody is owned by its crate; the shell keeps the paths it always used.
pub use codevalanche_platform::{connections_store, private_acl, secrets_custody, secrets_store};
#[cfg(test)]
mod secrets_shell_contract_tests;
pub mod pty_env;
pub mod pty_plan;
pub mod pty_redaction;
pub mod pty_replay;
pub mod pty_transcripts;
pub mod safe_reset;
pub mod security_state;
pub mod connections_publication;
mod connections_authority;
mod connections_deletion_authority;
pub mod sidecar_http;
pub mod update;
pub(crate) mod update_backend_operations;
pub mod update_boot_health;
pub(crate) mod update_migration_provenance;
pub(crate) mod backend_lifecycle_control;
pub(crate) mod backend_owned_process;
pub(crate) mod agent_turn_custody;
pub(crate) mod prefix_cache_cutover;
pub mod update_handoff;
pub mod update_receipts;
pub mod user_browser;
pub mod workspace_roots;
pub mod workspace_selection;

mod packaged_version;
pub(crate) use packaged_version::{packaged_build_info_path, packaged_version_identity, resolve_packaged_current_version};

/// What the authorities need from the shell to exist.
///
/// Every field is something only the shell knows. Nothing here is re-derived
/// inside an authority: a second resolver for the same fact is a second answer
/// waiting to disagree with the first.
pub struct AuthorityConfig {
    /// `%APPDATA%\Codevalanche Desktop` (or the macOS equivalent).
    pub user_data_path: PathBuf,
    /// The packaged `native/` directory beside the shell, when there is one.
    pub packaged_native_dir: Option<PathBuf>,
    /// The packaged `resources/runtime/` directory, which holds the host
    /// binaries the Electron build ships under the same layout.
    pub packaged_runtime_dir: Option<PathBuf>,
    /// The packaged `resources/` root, which owns the generated build identity.
    pub packaged_resources_dir: Option<PathBuf>,
    /// The Node the bootstrap resolved and version-checked for the sidecar. The
    /// mobile bridge host runs on the same one.
    pub node_executable: Option<PathBuf>,
    /// The application root the sidecar was started from. The bridge sources
    /// ship under it, at `desktop/bridge/`.
    pub app_root: Option<PathBuf>,
    /// The shell's own authenticated loopback proxy origin. The update client
    /// goes through it rather than opening a second door to the sidecar.
    pub proxy_origin: String,
    /// Private loopback origin, never exposed to the renderer.
    pub sidecar_origin: String,
    /// This launch's shell↔sidecar shared secret, for the capability the import
    /// route verifies.
    pub launch_token: String,
    /// Renderer-inaccessible second factor for private account broker routes.
    pub account_auth_admission_secret: String,
    /// The per-install session secret for the LAN companion bridge, on the
    /// local-owner branch only. See `BootstrapRuntime::bridge_session_secret`.
    pub bridge_session_secret: Option<String>,
    pub session_jar: Arc<crate::proxy::cookies::SessionCookieJar>,
    /// The user's home directory, which is the only root outside the profile a
    /// reset may consider.
    pub home_dir: Option<PathBuf>,
    /// Publishes a `pty.subscribe` frame, scoped to the Studio window.
    pub frame_sink: pty::FrameSink,
    /// Publishes a `power.onEvent` frame, scoped the same way.
    pub power_event_sink: power::EventSink,
    /// Publishes an `accountAuth.onState` frame, scoped the same way.
    ///
    /// The welcome screen records the guest choice and reloads from THIS
    /// stream rather than from `accountAuth.skip`'s return value, so a shell
    /// that leaves it unwired leaves "Continue as Guest" spinning.
    pub account_auth_state_sink: account_auth::StateSink,
    /// Publishes a `cliUpdates.onProgress` frame.
    ///
    /// Its OWN channel: these frames carry update progress, and putting them on
    /// the PTY channel would deliver them to the terminal's listener.
    pub cli_update_progress_sink: cli_update::ProgressSink,
    /// Opens a folder-picker dialog. The production picker needs an `AppHandle`.
    pub folder_picker: Box<dyn workspace_selection::FolderPicker>,
    /// Reports the sidecar's real state, read from the shell's contained child.
    pub sidecar_state: security_state::SidecarStateReader,
    /// Opens a URI through the OS. `None` on platforms with no implementation.
    pub uri_opener: Option<power::UriOpener>,
    /// Projects the sidecar's latest in-memory native observation into a trusted PiP window.
    pub computer_use_pip: platform::ComputerUsePipController,
    /// The sole tab-scoped native browser runtime. Unsupported or uninitialized
    /// platforms carry an unavailable runtime and remain unregistered.
    pub user_browser: user_browser::UserBrowserRuntime,
    /// Signer pins embedded by the release build. Staged metadata may only
    /// corroborate these; it can never supply authority itself.
    pub update_trusted_signer_pins: Option<update_handoff::TrustedSignerPins>,
    /// CV-016: the updater verifier's SHA-256 compiled into this shell
    /// (`pinned_satellites::compiled_updater_verifier_sha256`). `None` refuses.
    pub update_verifier_sha256: Option<String>,
    /// Stops shell-owned work before a silent installer is spawned.
    pub update_quiesce: update_handoff::LifecycleQuiesce,
    /// Requests a controlled Tauri exit after the durable spawn receipt/audit.
    pub update_exit: update_handoff::LifecycleExit,
    /// Which directories may be a workspace root. Built by the shell around the
    /// storage root the SIDECAR was given, and shared with `ShellState` so
    /// "the shell may act on this path" has one definition.
    pub workspace_roots: Arc<workspace_roots::WorkspaceRootRegistry>,
    /// The settings file the running product actually reads, including the
    /// legacy compatibility location. Resolved once by the shell.
    pub settings_path: PathBuf,
    /// Puts the chosen app icon on the real window and taskbar (item 19).
    pub app_badge_applier: crate::window::app_badge::BadgeApplier,
    pub app_icon_applier: crate::window::app_icon::IconApplier,
    /// Shows one OS notification. `unavailable_presenter()` on a platform with
    /// no wired surface, which refuses rather than claiming a delivery.
    pub notification_presenter: app_shell::NotificationPresenter,
    /// Whether the Studio window has focus. Without it the `unfocused`
    /// notification frequencies are meaningless.
    pub studio_focused: app_shell::FocusReader,
}

/// Everything registered for this launch, kept so the shell can shut it down.
struct BackendBootstrapConfig { proxy_origin: String, sidecar_origin: String, launch_token: String, admission_secret: String }

pub struct RegisteredAuthorities {
    backend_lifecycle: Arc<backend_lifecycle_control::BackendLifecycleControl>,
    backend_bootstrap: Option<Arc<BackendBootstrapConfig>>,
    /// Kept so the shell can put the PERSISTED icon back once the window it
    /// belongs to exists (item 19).
    platform: Arc<platform::PlatformAuthorityImpl>,
    /// The suspend/resume producer (item 13). Stopped with the shell so its
    /// thread does not outlive the sink it publishes into.
    suspend_detector: Mutex<Option<power_events::SuspendDetector>>,
    user_browser: user_browser::UserBrowserRuntime,
    pty: Arc<pty::PtyAuthorityImpl>,
    power: Arc<power::PowerAuthorityImpl>,
    mobile_bridge: Arc<mobile_bridge::MobileBridgeAuthorityImpl>,
    /// Kept so a REPLACED sidecar can be handed the account session again. See
    /// [`account_auth::AccountAuthAuthorityImpl::restore_after_backend_restart`].
    account_auth: Arc<AccountAuthBootstrap>,
    /// The same mutex-owning authority registered on the public bridge. Cold
    /// replacement publication reads current custody through this Arc.
    security: Arc<security_state::SecurityStateAuthorityImpl>,
    /// Kept so the window-destroyed exit can launch the install the quit gate
    /// armed (owner, 10 Oct 2026). See [`Self::launch_install_on_quit`].
    update: Arc<update::UpdateAuthorityImpl>,
    shutdown_started: std::sync::atomic::AtomicBool,
}

/// The one observer of the native sidecar lifecycle stream.
///
/// Split out of [`RegisteredAuthorities::backend_lifecycle_observer`] so a test
/// can run the REAL wiring — a real [`backend_lifecycle_control::BackendLifecycleControl`]
/// driven by a real `SidecarSupervisor` restart — against a recorded action
/// instead of the account authority's network chain. Follow-up 2 exists because
/// the first cut was tested against `SidecarStatus::publish` and the edge alone,
/// which is exactly the pair of pieces that agreed with each other while the
/// wiring between them did not.
///
/// ORDER IS THE WHOLE FIX. The restart decision is made on EVERY frame, before
/// anything that can return early. `observe_native_process_event` answers the
/// frame's own `ready` flag — not "this frame was fresh" — so the `if !… {
/// return; }` below swallows every not-ready frame, and anything downstream of
/// it can only ever see a sidecar coming up, never one going down. In the
/// installed 0.2.7776 that was the whole of the defect: a sidecar killed by pid
/// came back and the account restore never ran.
fn backend_lifecycle_observer_for(
    control: Arc<backend_lifecycle_control::BackendLifecycleControl>,
    config: Option<Arc<BackendBootstrapConfig>>,
    on_backend_restart: Arc<dyn Fn() + Send + Sync>,
) -> crate::sidecar_supervisor::NativeSidecarLifecycleObserver {
    // H95: a restarted sidecar is a fresh process with an empty session store,
    // so the account session has to be established against it the same way the
    // boot established it against the first one. The edge is what tells a
    // replacement apart from the boot's own frame, which is replayed to this
    // observer the moment it attaches.
    let restart_edge = Arc::new(crate::sidecar_supervisor::BackendRestartEdge::new());
    Arc::new(move |event| {
        if restart_edge.observe(event) {
            // OFF THE MONITOR THREAD. The chain is three network round trips
            // (refresh, admit, session) and the thread that delivered this
            // frame is the one watching the sidecar for the next death.
            let on_backend_restart = on_backend_restart.clone();
            let _ = std::thread::Builder::new()
                .name("codevalanche-account-session-restore".into())
                .spawn(move || on_backend_restart());
        }
        if !control.observe_native_process_event(event) { return; }
        let Some(config) = config.as_ref().cloned() else { return; };
        let control = control.clone();
        // One bounded bootstrap transaction per existing supervisor generation,
        // never a second scheduler/runner. No network I/O on the monitor thread.
        let _ = std::thread::Builder::new().name("codevalanche-backend-bootstrap".into()).spawn(move || {
            let _ = control.bootstrap_sidecar_for_event(Some(event.sequence), &config.proxy_origin, &config.sidecar_origin, &config.launch_token, &config.admission_secret);
        });
    })
}

impl RegisteredAuthorities {
    /// W6-TRAY (item 21): the tray's "agent working" state, read from the one
    /// activity snapshot the power authority already keeps.
    /// The count is told after every reconcile; one is asked for now so the
    /// tray is right from the start, not from the next publish.
    pub fn observe_agent_activity(&self, observer: crate::desktop_integration::tray::ActivityObserver) {
        crate::desktop_integration::tray::set_agent_activity_observer(observer);
        self.power.request_reconcile();
    }

    /// Owner, 10 Oct 2026: the verified update installs when the person quits.
    /// Called once by the window-destroyed exit, after [`Self::shutdown`] and
    /// the shell's teardown completed, never at session end: it launches the
    /// install the quit gate armed, silently, with no relaunch and no
    /// elevation, or launches nothing and leaves the update staged.
    pub fn launch_install_on_quit(&self) -> Value {
        self.update.launch_install_on_quit()
    }

    /// Since Node stopped owning the backend (457325577) there is no sidecar
    /// bootstrap, so nothing ever registered a backend generation and every
    /// native run admission (FN-3 `reserve`) refused `backend_lifecycle_not_ready`:
    /// no agent could start. The native runtime owns this generation itself.
    pub(crate) fn register_native_backend_generation(&self) -> Result<String, String> {
        let generation = uuid::Uuid::new_v4().to_string();
        let response = self.update.register_backend_generation_for_process(&generation, None);
        if response.get("ok").and_then(Value::as_bool) == Some(true) {
            Ok(generation)
        } else {
            Err(response.get("error").and_then(Value::as_str).unwrap_or("backend_generation_registration_failed").to_owned())
        }
    }

    pub(crate) fn backend_lifecycle_observer(&self) -> crate::sidecar_supervisor::NativeSidecarLifecycleObserver {
        let account_auth = self.account_auth.clone();
        let security = self.security.clone();
        let observer = backend_lifecycle_observer_for(
            self.backend_lifecycle.clone(),
            self.backend_bootstrap.clone(),
            Arc::new(move || {
                // Before any later activation may admit a run, the new child
                // receives its own incarnation's current coherent snapshot.
                let _ = security.republish_connections();
                account_auth.restore_after_backend_restart();
            }),
        );
        let account_bootstrap = self.account_auth.clone();
        Arc::new(move |event| {
            if event.ready { account_bootstrap.start_for_healthy(); }
            observer(event);
        })
    }

    /// Terminates every PTY this launch created, with its tree, and releases the
    /// OS power request.
    ///
    /// The power host is stopped explicitly rather than left to process exit:
    /// the request is released three independent ways (a `shutdown` frame, EOF
    /// on stdin, and the OS clearing it when the process goes), and the first of
    /// those only happens if somebody asks.
    ///
    /// The mobile bridge is stopped for a sharper reason: it holds a LAN-facing
    /// listening socket. A host that outlived the shell would keep answering a
    /// phone for an application the user closed.
    /// Returns whether this caller performed the teardown. An overlapping
    /// update must not start its installer while Quit is still stopping PTYs.
    pub fn shutdown(&self) -> bool {
        if self
            .shutdown_started
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            return false;
        }
        self.backend_lifecycle.stop();
        self.account_auth.stop();
        self.user_browser.shutdown();
        self.pty.shutdown();
        // The detector goes before the power authority it publishes into: a
        // frame arriving at a stopped sink is harmless, but a thread outliving
        // the shell is not.
        if let Some(mut detector) = self
            .suspend_detector
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            detector.shutdown();
        }
        self.power.shutdown();
        self.mobile_bridge.shutdown();
        true
    }

    pub fn drain_terminal_for_quit(&self) -> Result<(), String> {
        self.pty.drain_for_quit()
    }

    pub fn drain_terminal_for_update(&self) -> Result<(), String> {
        self.pty.drain_for_update()
    }

    pub fn user_browser_capability(&self) -> user_browser::UserBrowserCapability {
        self.user_browser.capability()
    }

    /// ITEM 19's second half: the selection the user made last time goes back
    /// on the window. Called once the Studio window exists, because there is no
    /// window to put an icon on before that.
    pub fn restore_app_icon(&self) -> crate::window::app_icon::IconApplication {
        self.platform.restore_persisted_icon()
    }

    /// Internal lifecycle evidence for the explicit live-registration test.
    /// The PID is not part of DesktopHost and never reaches the renderer.
    #[doc(hidden)]
    pub fn mobile_bridge_host_pid(&self) -> Option<u32> {
        self.mobile_bridge.host_pid()
    }

    pub fn shutdown_started(&self) -> bool {
        self.shutdown_started
            .load(std::sync::atomic::Ordering::Acquire)
    }
}

/// One packaged host binary: `<resources>/runtime/<subdir>/<executable>`.
///
/// The same layout `safe-reset.cjs`, `windows-power.cjs`, `cli-update.cjs` and
/// `account-credential-client.cjs` each resolve against `resourcesPath`, and the
/// same `resources/` anchor `bootstrap::packaged_app_root` uses. Returns `None`
/// unless the file is actually there, so an authority is handed a path that
/// exists or no path at all.
fn packaged_host(
    runtime_dir: Option<&Path>,
    subdirectory: &str,
    executable: &str,
) -> Option<PathBuf> {
    let candidate = runtime_dir?.join(subdirectory).join(executable);
    candidate.is_file().then_some(candidate)
}

/// The roots Safe Reset may act on, composed from what the shell resolved once.
///
/// ITEM 15. Two of these used to be computed here and nowhere else, and both
/// were wrong for a profile the product was actually running:
///
/// * `workspace_storage_root` was hardcoded to `<userData>/.creator-workspaces`
///   while the sidecar was given whatever
///   [`crate::sidecar::resolve_workspace_storage_root`] resolved, so an operator
///   override made the reset preview and delete a directory the running product
///   was not using — and silently leave the real one behind; and
/// * `legacy_settings` was always `None`, so a profile reading the
///   compatibility settings file kept every preference across a reset that told
///   the user everything had been cleared.
///
/// A function rather than an inline literal so the tests exercise the SHIPPED
/// rule instead of a second copy of it, which is the exact shape of the defect.
fn safe_reset_roots(
    user_data_path: &Path,
    workspace_storage_root: &Path,
    settings_path: &Path,
    home_dir: Option<PathBuf>,
) -> safe_reset::SafeResetRoots {
    // The home directory, plus the workspace storage root when an override put
    // it outside the profile. Without the second entry the host refuses its own
    // storage root as "outside the state root" and Safe Reset offers nothing.
    let mut allowed_external_roots: Vec<PathBuf> = home_dir.into_iter().collect();
    if !workspace_storage_root.starts_with(user_data_path) && workspace_storage_root.is_absolute() {
        allowed_external_roots.push(workspace_storage_root.to_path_buf());
    }
    safe_reset::SafeResetRoots {
        state_root: user_data_path.to_path_buf(),
        workspace_storage_root: workspace_storage_root.to_path_buf(),
        allowed_external_roots,
        legacy_settings: legacy_settings_target(settings_path, user_data_path),
    }
}

/// The legacy settings file Safe Reset may also clear, and the one directory it
/// is allowed to clear it from.
///
/// ITEM 15. `SafeResetRoots::legacy_settings` was hardcoded to `None`, so a
/// profile whose settings live at the COMPATIBILITY location — the same file
/// the sidecar is pointed at through `CODEVALANCHE_DESKTOP_SETTINGS_PATH` —
/// kept every preference across a reset that told the user everything was
/// cleared.
///
/// The legacy file must differ from the profile's canonical path, the same test
/// [`crate::bootstrap::start`] uses to decide whether the override is needed at
/// all, so the two cannot disagree about which file is in play. The allowed
/// root is the file's own parent and nothing wider — a legacy path with a
/// broad allowed root would be an unbounded delete target.
fn legacy_settings_target(
    settings_path: &Path,
    user_data_path: &Path,
) -> Option<(PathBuf, PathBuf)> {
    let profile_settings = codevalanche_desktop_domain_api::settings::SettingsEnvironment::user_data(user_data_path);
    if profile_settings.settings_path().as_deref() == Some(settings_path) {
        return None;
    }
    if !settings_path.is_absolute() {
        return None;
    }
    let parent = settings_path.parent()?;
    (parent.is_absolute() && parent != Path::new(""))
        .then(|| (settings_path.to_path_buf(), parent.to_path_buf()))
}

/// Registers every implemented authority.
///
/// SEAM: this is the one call `lib.rs` needs to make after it builds
/// `ShellState`, and it is deliberately the only thing Agent B asks of that
/// file. Groups land here one at a time; the ones that have not landed stay
/// unregistered and keep refusing.
fn invoke_registered_account_auth(
    account: &impl AccountAuthView,
    bridge: &Arc<Mutex<Option<Arc<mobile_bridge::MobileBridgeAuthorityImpl>>>>,
    path: &str,
    request: &Value,
) -> Value {
    if let Err(refusal) = crate::commands::account_auth::validate_request(path, request) {
        return refusal.to_value();
    }
    if matches!(path, "accountAuth.signOut" | "accountAuth.switchAccount") {
        if let Some(bridge) = bridge.lock().ok().and_then(|held| held.clone()) {
            bridge.close_for_account_transition();
        }
    }
    account.invoke(path, request)
}

fn observe_registered_account_state(
    account: &impl AccountAuthView,
    observer: &Arc<Mutex<Option<Arc<mobile_bridge::MobileBridgeAuthorityImpl>>>>,
    frame: &Value,
) {
    if let Ok(slot) = observer.lock() {
        if let Some(bridge) = slot.as_ref() {
            // A publisher frame may have waited behind registration. Correlate
            // it with the existing account state before affecting transport.
            if account.invoke("accountAuth.onState", &Value::Null)["state"] == *frame {
                bridge.observe_account_state(frame);
            }
        }
    }
}

fn install_mobile_bridge_account_observer(
    account: &impl AccountAuthView,
    observer: &Arc<Mutex<Option<Arc<mobile_bridge::MobileBridgeAuthorityImpl>>>>,
    bridge: Arc<mobile_bridge::MobileBridgeAuthorityImpl>,
) {
    if let Ok(mut slot) = observer.lock() {
        // Restore may already have completed, or persisted Guest may publish
        // nothing. Seed from the same state getter used by native subscribers.
        bridge.observe_account_state(&account.invoke("accountAuth.onState", &Value::Null)["state"]);
        *slot = Some(bridge);
    }
}

/// Publishes the current connections snapshot to the sidecar on its own named
/// thread. The authority is `Arc`-shared with the bridge registration (it is
/// `Send + Sync`; the backend-restart observer already moves a clone into a
/// spawned thread), and `republish_connections` takes the authority's own
/// mutation lock, so it serializes against concurrent connection commands.
fn spawn_connections_republish(
    security: Arc<security_state::SecurityStateAuthorityImpl>,
) -> std::io::Result<std::thread::JoinHandle<bool>> {
    std::thread::Builder::new()
        .name("codevalanche-connections-republish".into())
        .spawn(move || security.republish_connections())
}

pub fn register_all(
    authorities: &HostAuthorities,
    config: AuthorityConfig,
) -> RegisteredAuthorities {
    let current_version =
        resolve_packaged_current_version(config.packaged_resources_dir.as_deref());
    let cli_update_app_version = current_version.clone();
    config.user_browser.register(authorities);

    // THE ONE SET OF DIRECTORIES THAT MAY BE A WORKSPACE ROOT. Shared by the
    // PTY plan (which used to take the root off the request), the workspace
    // pickers (which admit what the OS dialog returned) and the shell's own
    // path-taking commands through `ShellState`.
    let workspace_roots = config.workspace_roots.clone();

    let pty_authority = Arc::new(pty::PtyAuthorityImpl::new(pty::PtyConfig {
        transcript_root: Some(config.user_data_path.join("pty-transcripts")),
        packaged_native_dir: config.packaged_native_dir.clone(),
        frame_sink: config.frame_sink.clone(),
        // THE SWAP-IN. Gated on `pty_redaction`'s parity corpus: 46 chunk
        // sequences captured from the production `.cjs` redactor, asserted
        // byte-for-byte INCLUDING hold-back timing, and proven discriminating by
        // mutation testing. `FailClosedRedactor` remains the fallback type for
        // anything that cannot build one.
        redactor_factory: pty_redaction::production_redactor_factory(),
        workspace_roots: workspace_roots.clone(),
    }));
    let registered = pty_authority.clone();
    authorities.register(
        HostGroup::Pty,
        Arc::new(move |path: &str, request: &Value| registered.invoke(path, request)),
    );

    let runtime_dir = config.packaged_runtime_dir.as_deref();

    // ── securityState: safe reset + secrets + the shell's own sidecar ──────
    //
    // The reset roots are fixed HERE and are not addressable from the renderer,
    // which is the containment the safe-reset client is built around: a renderer
    // proposes which of its own projects to include, never where to delete.
    let safe_reset = Arc::new(safe_reset::SafeResetAuthorityImpl::new(
        safe_reset::SafeResetConfig {
            exe_path: packaged_host(runtime_dir, "safe-reset", safe_reset::executable_name()),
            ..safe_reset::SafeResetConfig::unavailable(safe_reset_roots(
                &config.user_data_path,
                workspace_roots.storage_root(),
                &config.settings_path,
                config.home_dir.clone(),
            ))
        },
    ));
    let connections_in_process = crate::native_route_extensions::connections_runtime::serves_in_process(config.node_executable.as_deref());
    let connection_reload_mode = if connections_in_process {
        crate::native_route_extensions::ai_connections::ReloadMode::NativeOnly
    } else {
        crate::native_route_extensions::ai_connections::ReloadMode::NativeAndLegacy
    };
    let security = Arc::new(security_state::SecurityStateAuthorityImpl::new(
        security_state::SecurityStateConfig {
            user_data_path: config.user_data_path.clone(),
            safe_reset,
            sidecar_state: config.sidecar_state.clone(),
            // Reload and publication use the same launch-bound backend choice.
            // A missing/failing native owner remains pending; a Node payload
            // still needs its separately authenticated sidecar acknowledgement.
            reload_secrets: crate::native_route_extensions::ai_connections::compose_reloader(
                &config.user_data_path,
                &config.launch_token,
                security_state::sidecar_secrets_reloader(
                security_state::SidecarSecretsReloaderConfig {
                    user_data_path: config.user_data_path.clone(),
                    sidecar_origin: config.sidecar_origin.clone(),
                    launch_token: config.launch_token.clone(),
                    // The SAME renderer-inaccessible second factor the account
                    // broker routes take. One shell-held secret per launch,
                    // used by the routes only the shell may reach; a second
                    // one would be a second thing to keep out of the renderer.
                    admission_secret: config.account_auth_admission_secret.clone(),
                    timeout: Duration::from_secs(10),
                },
                ),
                connection_reload_mode,
            ),
        },
    ).with_connections_transport(
        // Without Node the shell holds the one authority and reaches it in process;
        // with Node the sidecar is published to, and the native runtime authority
        // (the one native runs capture their lease from) mirrors the same frames.
        if connections_in_process {
            crate::native_route_extensions::connections_runtime::in_process_transport(&config.user_data_path, &config.launch_token)
        } else {
            connections_publication::mirrored(
                connections_publication::transport(
                    security_state::SidecarSecretsReloaderConfig {
                        user_data_path: config.user_data_path.clone(),
                        sidecar_origin: config.sidecar_origin.clone(),
                        launch_token: config.launch_token.clone(),
                        admission_secret: config.account_auth_admission_secret.clone(),
                        timeout: Duration::from_secs(10),
                    },
                ),
                codevalanche_ai_connections::connections_runtime::RuntimeAuthority::shared(),
            )
        },
    ));
    let registered_security = security.clone();
    authorities.register(
        HostGroup::SecurityState,
        Arc::new(move |path: &str, request: &Value| security.invoke(path, request)),
    );
    // Registration follows the shell's child-health boundary. The initial
    // cache is cold until this exact authority confirms its first snapshot.
    // OFF THE CALLING THREAD: `register_all` runs on the main/UI thread, and
    // the publication is several private round trips (10 s timeout each).
    // Nothing waits for it: a run that needs the snapshot treats a missing
    // one as cold, and activations serialize behind the same mutation lock.
    let _ = spawn_connections_republish(registered_security.clone());

    // ── update: a client of the sidecar route, through the shell's proxy ───
    let update_handoff = Arc::new(update_handoff::UpdateHandoffAuthority::new(
        update_handoff::UpdateHandoffConfig {
            user_data_path: config.user_data_path.clone(),
            packaged_native_dir: config.packaged_native_dir.clone(),
            current_version: current_version.clone(),
            trusted_signer_pins: config.update_trusted_signer_pins.clone(),
            verifier_sha256: config.update_verifier_sha256.clone(),
            runner: update_handoff::production_handoff_runner(
                Duration::from_secs(120),
                config.update_verifier_sha256.clone(),
            ),
            audit: update_handoff::update_audit_sink(),
            quiesce: config.update_quiesce.clone(),
            exit: config.update_exit.clone(),
            clock: update_handoff::system_handoff_clock(),
        },
    ));
    let update = Arc::new(update::UpdateAuthorityImpl::new(update::UpdateConfig {
        proxy_origin: config.proxy_origin.clone(),
        user_data_path: config.user_data_path.clone(),
        current_version,
        handoff: Some(update_handoff),
    }));
    // FN-3: the native run host's process authority (bound only when the run runtime composed).
    crate::native_composition::agents_owners_host::bind_update_authority(&update);
    let backend_lifecycle = Arc::new(backend_lifecycle_control::BackendLifecycleControl::new(update.clone()));
    // FN-3: while the native runtime owns the prompt-queue wakeup, the wake
    // goes through the shell's ingress (the native tick route) and is also
    // the runtime's settle-wake requester. Missing owners refuse through that
    // ingress; they never redirect update reads to the retired backend port.
    let native_queue = crate::native_composition::agents::runtime_composed();
    let wake_origin = config.proxy_origin.clone();
    backend_lifecycle.configure_prompt_queue_wake(wake_origin,config.launch_token.clone(),config.account_auth_admission_secret.clone(),config.session_jar.clone());
    if native_queue {
        let waker = Arc::downgrade(&backend_lifecycle);
        crate::native_composition::agents::install_queue_waker(Arc::new(move || {
            if let Some(control) = waker.upgrade() { let _ = control.wake_prompt_queue(&uuid::Uuid::new_v4().to_string()); }
        }));
        // L3b: the shell's own beat sends the same wake every minute and sweeps
        // every local tenant's parked runs; Node's beat no longer sends it.
        let beat_waker = Arc::downgrade(&backend_lifecycle);
        crate::native_composition::agents_upkeep::start_beat(Arc::new(move || {
            if let Some(control) = beat_waker.upgrade() { let _ = control.wake_prompt_queue(&uuid::Uuid::new_v4().to_string()); }
        }));
    }
    let idle_control = Arc::downgrade(&backend_lifecycle);
    update.set_global_idle_observer(Arc::new(move || {
        let census = idle_control.upgrade().ok_or("update_activity_unavailable")?.observe_update_idle()?;
        // L3b: the native runtime's kept Claude children count like Node's (#171).
        let parked = codevalanche_agent_runtime::actors::parked::process_ledger().map_or(0, |ledger| ledger.count());
        Ok(update::idle::with_native_parked_work(census, parked))
    }));
    node_residency::automation_clock::register_root(&config.sidecar_origin, &config.user_data_path);
    let backend_bootstrap = crate::proxy::register_backend_lifecycle(&config.proxy_origin, &backend_lifecycle).ok().map(|_| Arc::new(BackendBootstrapConfig {
        proxy_origin: config.proxy_origin.clone(), sidecar_origin: config.sidecar_origin.clone(), launch_token: config.launch_token.clone(), admission_secret: config.account_auth_admission_secret.clone(),
    }));
    let registered_update = update.clone();
    authorities.register(
        HostGroup::Update,
        Arc::new(move |path: &str, request: &Value| registered_update.invoke(path, request)),
    );

    // ── power ──────────────────────────────────────────────────────────────
    let power_authority = Arc::new(power::PowerAuthorityImpl::new(power::PowerConfig {
        exe_path: packaged_host(runtime_dir, "windows-power", power::executable_name()),
        state_path: Some(config.user_data_path.join("power-state.json")),
        event_sink: config.power_event_sink.clone(),
        // ITEM 13: a real observation. `unknown_machine_observer` answered the
        // default for every machine, which `activity_state` reads as "active" -
        // locked, idle and flat-battery machines all included.
        observer: power_events::production_machine_observer(config.studio_focused.clone()),
        opener: config
            .uri_opener
            .clone()
            .unwrap_or_else(power::unavailable_uri_opener),
        ..power::PowerConfig::unavailable(config.settings_path.clone())
    }));
    let registered_power = power_authority.clone();
    let native_activity = Arc::downgrade(&update);
    let power_wake = Arc::downgrade(&power_authority);
    update.set_backend_activity_observer(Arc::new(move || {
        if let Some(power) = power_wake.upgrade() { power.request_reconcile(); }
    }));
    power_authority.start_backend_reconciliation(Arc::new(move ||
        native_activity.upgrade().map(|authority| authority.backend_power_activity()).unwrap_or_default()));
    let update_activity = update.clone();
    authorities.register(
        HostGroup::Power,
        Arc::new(move |path: &str, request: &Value| {
            if path == "power.publishActivity" {
                let response = update_activity
                    .publish_activity(request, || registered_power.record_renderer_activity(request));
                // Reconciliation reads native activity and may wait on its OS
                // host. It must run after the updater's admission lock is free.
                return if response.get("ok").and_then(Value::as_bool) == Some(true) {
                    registered_power.reconcile_published_activity()
                } else { response };
            }
            registered_power.invoke(path, request)
        }),
    );

    // ── cliUpdates ─────────────────────────────────────────────────────────
    //
    // The route comes from the sidecar's provider inventory, read through the
    // shell's own proxy. An inventory that cannot be read yields no route, which
    // is `cli_update_not_runnable` — the same answer a CLI with no update gets,
    // because an unreadable inventory is not evidence that an update is safe.
    let cli_update = Arc::new(cli_update::configured_authority(
        &config, runtime_dir, cli_update_app_version,
    ));
    authorities.register(
        HostGroup::CliUpdate,
        Arc::new(move |path: &str, request: &Value| cli_update.invoke(path, request)),
    );

    // ── accountAuth: native state machine + private sidecar OIDC transport ─
    let account_executable = packaged_host(
        runtime_dir,
        "account-credentials",
        account_auth::executable_name(),
    );
    let account_binding = account_auth::AuthorityBinding {
        user_data_path: config.user_data_path.to_string_lossy().into_owned(),
        application_name: crate::sidecar::CODEVALANCHE_USER_DATA_DIR_NAME.to_owned(),
        ..account_auth::AuthorityBinding::default()
    };
    let browser_opener: account_auth_backend::BrowserOpener = if crate::playlist_mode::enabled() {
        Arc::new(crate::playlist_mode::capture_auth_url)
    } else {
        match config.uri_opener.clone() {
            Some(opener) => {
                Arc::new(move |url| opener(url).map_err(|_| "browser_open_failed".to_owned()))
            }
            None => Arc::new(|_url| Err("browser_open_failed".to_owned())),
        }
    };
    // The jar supports Guest plus adopted account cookies. The private sidecar
    // configuration decides whether a native account broker is available.
    let account_demand = crate::sidecar_supervisor::demand_registry::registered(&config.sidecar_origin);
    // THE REMOTE SESSION IS BOUND TO THE PROFILE IT WAS ENABLED UNDER.
    //
    // The bridge's delegated identity is decided at bootstrap and cannot be
    // re-scoped at runtime, so a live transport must not outlive a change of
    // principal: the phone would keep a channel opened by the previous account.
    // The account authority already publishes every state change through this
    // sink, so the bridge observes it here rather than polling or growing a
    // second view of who is signed in. The slot exists because the bridge is
    // built further down; until it is filled, a frame simply has no observer.
    let mobile_bridge_observer: Arc<Mutex<Option<Arc<mobile_bridge::MobileBridgeAuthorityImpl>>>> =
        Arc::new(Mutex::new(None));
    let observer_for_sink = Arc::clone(&mobile_bridge_observer);
    let account_for_observer = Arc::new(Mutex::new(std::sync::Weak::<AccountAuthBootstrap>::new()));
    let account_for_sink = Arc::clone(&account_for_observer);
    let downstream_state_sink = config.account_auth_state_sink.clone();
    let account_state_sink: account_auth::StateSink = Arc::new(move |frame: Value| {
        if let Some(account) = account_for_sink.lock().ok().and_then(|held| held.upgrade()) {
            observe_registered_account_state(&account, &observer_for_sink, &frame);
        }
        // The renderer's subscription is downstream and unchanged: a bridge
        // decision must never swallow or delay the frame the welcome screen is
        // waiting for.
        downstream_state_sink(frame);
    });
    let profile_hardening = account_executable
        .clone()
        .map(|executable| (executable, account_binding.clone()));
    let account_origin = config.sidecar_origin.clone();
    let account_launch = config.launch_token.clone();
    let account_admission = config.account_auth_admission_secret.clone();
    let account_jar = Arc::clone(&config.session_jar);
    // FN-7: with the shell's account authority installed, the broker needs no
    // Node to be built, so the account state is ready at first paint.
    let account_auth = if account_demand.is_some() && crate::fn7_auth::installed().is_none() {
        let factory = Arc::new(move |state_sink: account_auth::StateSink| {
            // An unavailable configuration transport is still unknown account
            // state. Keep the restoring hold until the original broker can
            // authoritatively report its configured capabilities.
            let backend = account_auth_backend::connect_production_backend(
                account_origin.clone(), account_launch.clone(), account_admission.clone(),
                account_jar.clone(), account_executable.clone(), account_binding.clone(),
                browser_opener.clone(),
            )?;
            Ok(Arc::new(account_auth::AccountAuthAuthorityImpl::new(account_auth::AccountAuthConfig {
                executable_path: account_executable.clone(), binding: account_binding.clone(),
                backend: Some(backend), state_sink,
            })))
        });
        AccountAuthBootstrap::deferred(factory, account_state_sink)
    } else {
        // Preserve the original flag-off constructor and error policy.
        let backend = account_auth_backend::connect_production_backend(account_origin,
            account_launch, account_admission, account_jar, account_executable.clone(),
            account_binding.clone(), browser_opener).ok();
        AccountAuthBootstrap::ready(Arc::new(account_auth::AccountAuthAuthorityImpl::new(
            account_auth::AccountAuthConfig {
                executable_path: account_executable, binding: account_binding, backend,
                state_sink: account_state_sink,
            },
        )))
    };
    if let Ok(mut held) = account_for_observer.lock() {
        *held = Arc::downgrade(&account_auth);
    }
    // The stored account comes back on its own at boot; the sidecar is already
    // answering here (registration runs after `sidecar_ready`), so the session
    // cookie can be re-established before the renderer asks who is signed in.
    account_auth.restore_at_boot();
    // M5 + live #80: the declared profile directories outside `auth` (list in
    // profile_acl.rs: transcripts, drafts, logs, webview2, codex-*-homes, ...)
    // and every workspace's `.creator` lose the inherited CodexSandboxUsers
    // entry; the working trees around `.creator` keep theirs. The authority
    // saves each previous descriptor it cannot simply re-inherit, proves the
    // result, and reports the workspaces as counts (`workspaceMetadata`).
    // It runs one icacls per directory, so it is kept OFF the boot path: a
    // detached thread, well after the composer is interactive, never awaited
    // and never able to delay registration or the renderer. Packaged only —
    // dev has no staged authority, exactly like the vault's own ACL.
    if let Some((executable, binding)) = profile_hardening {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(20));
            let outcome = account_auth::admit(&executable).and_then(|admission| {
                account_auth::invoke_authority(&admission, &binding, "hardenProfileDirectories")
            });
            match outcome {
                Ok(report) if report.get("ok") == Some(&Value::Bool(true))
                    && report.get("allPrivate") == Some(&Value::Bool(true)) =>
                {
                    crate::logging::info(
                        "profile directories are private",
                        Some(serde_json::json!({
                            "directories": report.get("directories").cloned(),
                            "workspaceMetadata": report.get("workspaceMetadata").cloned(),
                            "profileFiles": report.get("profileFiles").cloned(),
                            "elapsedMs": report.get("elapsedMs").cloned(),
                        })),
                    );
                }
                Ok(report) => {
                    crate::logging::warn(
                        "profile directory hardening left a directory shared",
                        Some(serde_json::json!({
                            "directories": report.get("directories").cloned(),
                            "workspaceMetadata": report.get("workspaceMetadata").cloned(),
                            "profileFiles": report.get("profileFiles").cloned(),
                            "error": report.get("error").cloned(),
                        })),
                    );
                }
                Err(reason) => {
                    crate::logging::warn(
                        "profile directory hardening could not run",
                        Some(serde_json::json!({ "reason": reason })),
                    );
                }
            }
        });
    }
    let registered_account_auth = account_auth.clone();
    let account_bridge_observer = mobile_bridge_observer.clone();
    authorities.register(
        HostGroup::AccountAuth,
        Arc::new(move |path: &str, request: &Value| invoke_registered_account_auth(
            &account_auth, &account_bridge_observer, path, request)),
    );

    // ── platform: the app icon and the packaged build identity ─────────────
    let build_info_path = packaged_build_info_path(config.packaged_resources_dir.as_deref());
    let platform_authority = Arc::new(
        platform::PlatformAuthorityImpl::with_pip(
            config.user_data_path.clone(),
            build_info_path,
            config.computer_use_pip,
        )
        // ITEM 19: the half that was missing. Without it `appIcon.set`
        // persisted a preference, reported success, and never changed a native
        // surface.
        .with_icon_applier(config.app_icon_applier)
        .with_badge_applier(config.app_badge_applier),
    );
    let registered_platform = platform_authority.clone();
    authorities.register(
        HostGroup::Platform,
        Arc::new(move |path: &str, request: &Value| platform_authority.invoke(path, request)),
    );

    // ── workspaceSelection: the production dialog ──────────────────────────
    let workspace = Arc::new(
        workspace_selection::WorkspaceSelectionAuthorityImpl::new(
            config.folder_picker,
            config.launch_token.clone(),
        )
        .with_workspace_roots(workspace_roots.clone()),
    );
    authorities.register(
        HostGroup::WorkspaceSelection,
        Arc::new(move |path: &str, request: &Value| workspace.invoke(path, request)),
    );

    // ── mobileBridge: the LAN companion bridge, the Rust host in process ──
    //
    // The certificate minter is resolved HERE so the authority is handed a path
    // that exists or no path at all, the same discipline `packaged_host` applies
    // to the four Rust hosts above. Without it the bridge still starts, stays on
    // loopback and reports `pairing: "requires_tls"` — a bridge nobody can pair
    // with says so, rather than binding the Wi-Fi with no identity to pin.
    // Web remote's engine reaches the same proxy's native routes.
    mobile_bridge::rust_host::bind_web_remote_origin(&config.proxy_origin);
    let bridge_config = mobile_bridge::rust_host::shell_config(
        &config.user_data_path,
        config.proxy_origin.clone(),
        config.launch_token.clone(),
        config.bridge_session_secret.clone(),
        mobile_bridge::resolve_tls_host(runtime_dir, config.app_root.as_deref()),
    );
    let mobile_bridge_authority = Arc::new(mobile_bridge::MobileBridgeAuthorityImpl::create(bridge_config));
    install_mobile_bridge_account_observer(&registered_account_auth, &mobile_bridge_observer, Arc::clone(&mobile_bridge_authority));
    let registered_bridge = mobile_bridge_authority.clone();
    authorities.register(
        HostGroup::MobileBridge,
        Arc::new(move |path: &str, request: &Value| registered_bridge.invoke(path, request)),
    );

    remote_pcs::register(authorities, config.user_data_path.clone());

    // ── appShell: the native activity notifications ────────────────────────
    //
    // ITEM 12. This group was the one the module header called "no backing
    // runtime", and it stayed unregistered while the bridge advertised
    // `notifications.publish` and the renderer published through it — so every
    // publish answered `host_authority_unavailable` and was swallowed. The
    // decision (settings, frequency, focus, privacy) lives in [`app_shell`];
    // only the OS delivery is injected, so a platform without one refuses with
    // its own typed code instead of pretending.
    //
    // The settings file is the SAME one the shell resolved for the sidecar and
    // for the power authority. A second resolver here would be a second answer,
    // and the answer decides whether the user is interrupted.
    // The PHONE channel (`phoneNotifications`, ON since #92): every run's
    // lifecycle event goes to the bridge host's `notifyPhones`, which pushes to
    // the paired phones' Expo tokens. The bridge authority answers `sent: 0`
    // when the transport is off or nobody registered a token, so nothing waits
    // on it and nothing lies about it.
    let phone_bridge = Arc::clone(&mobile_bridge_authority);
    let app_shell = Arc::new(app_shell::AppShellAuthorityImpl::new(
        app_shell::AppShellConfig {
            settings_path: config.settings_path.clone(),
            presenter: config.notification_presenter,
            focused: config.studio_focused,
            phone_notifier: Some(Arc::new(move |params: &Value| {
                phone_bridge.invoke("mobileBridge.notifyPhones", params)
            })),
            system_locale: app_shell::operating_system_locale(),
        },
    ));
    // #92: the run lifecycle's phone notifications arrive on the signed backend lane; the app shell decides.
    backend_lifecycle.configure_run_notifications({ let shell = Arc::clone(&app_shell); Arc::new(move |notification: &Value| shell.publish_run_notification(notification)) });
    authorities.register(
        HostGroup::AppShell,
        Arc::new(move |path: &str, request: &Value| app_shell.invoke(path, request)),
    );

    // ITEM 13, THE PRODUCER. The native host has always accepted
    // `sleepInterruption` frames and the Studio has always rendered them;
    // nothing in this shell ever produced one, so the reconciliation after a
    // laptop lid closed on a running agent simply never happened. See
    // [`power_events`] for why the detector watches the clock instead of
    // subclassing the Studio's window procedure.
    let suspend_tasks = power_authority.clone();
    let suspend_journal = power_authority.clone();
    let native_suspend_tasks = power_authority.clone();
    let suspend_detector = power_events::SuspendDetector::start_with_journal(power_events::SuspendDetectorConfig {
        clock: power_events::system_wall_clock(),
        active_tasks: Arc::new(move || suspend_tasks.active_task_count()),
        sink: config.power_event_sink.clone(),
        sample_interval: power_events::SAMPLE_INTERVAL,
        threshold_ms: power_events::SUSPEND_GAP_MS,
    }, Arc::new(move |action| suspend_journal.note_native_power_event(action)), Arc::new(move || native_suspend_tasks.observed_active_task_count()));

    RegisteredAuthorities {
        backend_lifecycle,
        backend_bootstrap,
        platform: registered_platform,
        suspend_detector: Mutex::new(Some(suspend_detector)),
        user_browser: config.user_browser,
        pty: pty_authority,
        power: power_authority,
        mobile_bridge: mobile_bridge_authority,
        account_auth: registered_account_auth,
        security: registered_security,
        update,
        shutdown_started: std::sync::atomic::AtomicBool::new(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    /// A headless configuration: no packaged payload, no dialog, no live
    /// sidecar. Every authority is still CONSTRUCTED, so these tests exercise
    /// the same wiring the shell performs and not a reduced version of it.
    pub(super) fn headless_config(user_data_path: PathBuf) -> AuthorityConfig {
        let user_data_path_for_test = user_data_path.clone();
        AuthorityConfig {
            user_data_path,
            packaged_native_dir: None,
            packaged_runtime_dir: None,
            packaged_resources_dir: None,
            // No Node and no application root: the mobile bridge is constructed
            // exactly as the shell constructs it and settles on its own refusal
            // rather than being skipped by the test configuration.
            node_executable: None,
            app_root: None,
            proxy_origin: "http://127.0.0.1:0".to_owned(),
            sidecar_origin: "http://127.0.0.1:0".to_owned(),
            launch_token: "launch-token-for-tests".to_owned(),
            account_auth_admission_secret: "c".repeat(64),
            bridge_session_secret: None,
            session_jar: Arc::new(crate::proxy::cookies::SessionCookieJar::new(
                crate::proxy::cookies::SessionAuthority::Accounts,
            )),
            home_dir: None,
            frame_sink: pty::null_frame_sink(),
            power_event_sink: power::null_event_sink(),
            account_auth_state_sink: account_auth::null_state_sink(),
            cli_update_progress_sink: cli_update::null_progress_sink(),
            folder_picker: Box::new(workspace_selection::UnavailablePicker),
            sidecar_state: security_state::unknown_sidecar_state(),
            uri_opener: None,
            computer_use_pip: Arc::new(
                |_, _| json!({ "ok": false, "error": "computer_use_pip_not_implemented" }),
            ),
            user_browser: user_browser::UserBrowserRuntime::unavailable(),
            update_trusted_signer_pins: None,
            update_verifier_sha256: None,
            update_quiesce: Arc::new(|| Ok(())),
            update_exit: Arc::new(|| {}),
            workspace_roots: Arc::new(workspace_roots::WorkspaceRootRegistry::new(
                user_data_path_for_test.join(".creator-workspaces"),
            )),
            settings_path: user_data_path_for_test.join("settings.json"),
            notification_presenter: app_shell::unavailable_presenter(),
            studio_focused: app_shell::assume_unfocused(),
            app_badge_applier: crate::window::app_badge::unavailable_applier(),
            app_icon_applier: crate::window::app_icon::unsupported_platform_applier(),
        }
    }

    #[test]
    fn registering_wires_every_implemented_group_and_leaves_the_rest_refusing() {
        let directory = tempdir().expect("tempdir");
        let authorities = HostAuthorities::default();
        let _registered = register_all(
            &authorities,
            headless_config(directory.path().to_path_buf()),
        );

        for group in [
            HostGroup::AccountAuth,
            // ITEM 12: this group was the one the bridge advertised and the
            // registry omitted, so every `notifications.publish` answered
            // `host_authority_unavailable` and was swallowed by a renderer
            // whose delivery is best-effort by design.
            HostGroup::AppShell,
            HostGroup::CliUpdate,
            HostGroup::MobileBridge,
            HostGroup::Platform,
            HostGroup::Power,
            HostGroup::Pty,
            HostGroup::RemotePcs,
            HostGroup::SecurityState,
            HostGroup::Update,
            HostGroup::WorkspaceSelection,
        ] {
            assert!(
                authorities.get(group).is_some(),
                "{} was not registered",
                group.name()
            );
        }

        // This one has no backing runtime in this configuration. A fabricated
        // answer would be displayed by the Studio as fact, so the shim keeps
        // answering `host_authority_unavailable` instead.
        assert!(
            authorities.get(HostGroup::UserBrowser).is_none(),
            "{} was registered without an implementation",
            HostGroup::UserBrowser.name()
        );
    }

    /// A publish reaches the registered authority and comes back as a real
    /// answer rather than `host_authority_unavailable`. The headless
    /// configuration carries the honest `unavailable_presenter`, so this proves
    /// the WIRING: the request was routed, decided and answered by
    /// `appShell`.
    /// ITEM 13. The suspend/resume producer is STARTED by registration and
    /// stopped by shutdown. Before this the native host accepted
    /// `sleepInterruption` frames, the Studio rendered them, and nothing in
    /// the shell ever produced one - so the reconciliation after a laptop lid
    /// closed on a running agent simply never happened.
    #[test]
    fn registration_starts_the_suspend_producer_and_shutdown_stops_it() {
        let directory = tempdir().expect("tempdir");
        let authorities = HostAuthorities::default();
        let registered = register_all(
            &authorities,
            headless_config(directory.path().to_path_buf()),
        );
        assert!(
            registered
                .suspend_detector
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_some(),
            "registration did not start the suspend/resume producer"
        );

        registered.shutdown();
        assert!(
            registered
                .suspend_detector
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_none(),
            "the producer thread outlived the shell"
        );
        // Idempotent, exactly as the rest of shutdown is.
        registered.shutdown();
    }

    #[test]
    fn a_notification_publish_reaches_the_registered_app_shell_authority() {
        let directory = tempdir().expect("tempdir");
        let authorities = HostAuthorities::default();
        let _registered = register_all(
            &authorities,
            headless_config(directory.path().to_path_buf()),
        );
        let invoke = authorities
            .get(HostGroup::AppShell)
            .expect("appShell is registered");
        let answer = invoke(
            "notifications.publish",
            &json!({
                "event": "finished",
                "eventId": "evt_wiring",
                "providerTaskId": "task_1",
                "workspaceId": "ws_1",
                "conversationId": "conv_1",
                "workspaceName": "",
            }),
        );
        assert_ne!(
            answer["error"],
            json!(crate::host_bridge::AUTHORITY_UNAVAILABLE),
            "appShell is still refusing as an unregistered group"
        );
        assert_eq!(
            answer["href"],
            json!("/studio?workspaceId=ws_1&conversationId=conv_1"),
            "the authority answered without deciding where the click lands"
        );
        // With no OS surface wired the honest answer is the typed delivery
        // failure, NOT a claimed delivery.
        assert_eq!(answer["ok"], json!(false));
        assert_eq!(answer["error"], json!("native_notification_delivery_failed"));
    }

    #[test]
    fn packaged_registration_constructs_the_real_update_handoff_authority() {
        use std::io::{Read, Write};
        use update_handoff::fixtures::{manifest_for, write_verifier};

        let directory = tempdir().expect("tempdir");
        let native = directory.path().join("native");
        std::fs::create_dir_all(&native).expect("native");
        let verifier = b"MZ registration verifier fixture\n";
        write_verifier(&native, verifier, Some(manifest_for(verifier)));
        let mut config = headless_config(directory.path().join("profile"));
        config.packaged_native_dir = Some(native);
        config.update_verifier_sha256 = Some(update_handoff::fixtures::sha256_hex(verifier));
        config.update_trusted_signer_pins = Some(
            update_handoff::TrustedSignerPins::new("a".repeat(64), "b".repeat(64)).expect("pins"),
        );
        // Exercise the registered native census with zero renderer claims.
        // Both pre-cut and final reads must cross private HTTP.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("idle census listener");
        listener.set_nonblocking(true).expect("bounded accept");
        config.sidecar_origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        // TR-13: since 1126 the update census reads the native proxy origin,
        // never the retired sidecar one, so this fixture answers both. The
        // connection frames below cross private HTTP only when Node runs;
        // without Node the shell's own authority is reached in process.
        config.proxy_origin = config.sidecar_origin.clone();
        config.node_executable = Some(directory.path().join("node"));
        let launch_token = config.launch_token.clone();
        let admission_secret = config.account_auth_admission_secret.clone();
        let idle_server = std::thread::spawn(move || {
            let mut idle_reads = 0;
            let mut connections_reads = 0;
            // An empty profile publishes on every platform now: with no
            // ciphertext there is no key to open or mint.
            let expected_connections_reads = 5;
            // The registration publication runs on its own thread, so its
            // frames may interleave with the idle census in any order.
            for _ in 0..(3 + expected_connections_reads) {
                if idle_reads == 2 && connections_reads == expected_connections_reads { break; }
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
                let mut socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline => {
                                std::thread::sleep(std::time::Duration::from_millis(5));
                            }
                        Err(error) => panic!("native idle census was not reached: {error}"),
                    }
                };
                socket.set_read_timeout(Some(std::time::Duration::from_secs(1))).unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    socket.read_exact(&mut byte).expect("private GET header");
                    request.push(byte[0]);
                    assert!(request.len() <= 8192, "bounded private GET");
                }
                let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
                // Registration discovers OIDC before exposing update actions.
                // This headless fixture has no account backend, as before.
                if request.starts_with("post /api/codevalanche/auth/desktop/oidc http/1.1\r\n") {
                    let length = request.lines().find_map(|line| line.strip_prefix("content-length: "))
                        .unwrap_or("0").parse::<usize>().unwrap();
                    assert!(length <= 8192);
                    socket.read_exact(&mut vec![0; length]).unwrap();
                    let body = r#"{"ok":false,"error":"route_not_found"}"#;
                    write!(socket, "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}", body.len(), body).unwrap();
                    continue;
                }
                if request.starts_with("post /api/codevalanche-desktop/secrets/connections/reload http/1.1\r\n") {
                    assert!(request.contains(&format!("x-codevalanche-desktop-launch-token: {launch_token}\r\n")));
                    assert!(request.contains(&format!("{}: {admission_secret}\r\n", crate::proxy::policy::ADMISSION_HEADER)));
                    let length=request.lines().find_map(|line|line.strip_prefix("content-length: ")).unwrap().parse::<usize>().unwrap();
                    assert!(length<=8192);
                    let mut bytes=vec![0;length];socket.read_exact(&mut bytes).unwrap();
                    let frame:Value=serde_json::from_slice(&bytes).unwrap();
                    let incarnation="9b69b583-69c2-4589-aad7-204dfc30c3dc";
                    let body=match connections_reads {
                        0=>{assert_eq!(frame,json!({"operation":"challenge"}));json!({"ok":true,"incarnationId":incarnation})},
                        1|4=>{
                            assert_eq!(frame.as_object().unwrap().len(),6);assert_eq!(frame["operation"],"inventory");assert_eq!(frame["incarnationId"],incarnation);
                            assert!(frame["storeEpoch"].as_str().unwrap().starts_with("cvepoch_"));
                            assert_eq!(frame["connections"],json!([]));assert_eq!(frame["storeRevision"],0);assert_eq!(frame["metadataRevision"],0);
                            json!({"ok":true,"incarnationId":incarnation,"storeEpoch":frame["storeEpoch"],"storeRevision":0,"metadataRevision":0,"state":"current"})
                        },
                        2=>{
                            assert_eq!(frame.as_object().unwrap().len(),3);assert_eq!(frame["operation"],"status");assert_eq!(frame["incarnationId"],incarnation);
                            assert!(frame["connectionId"].as_str().unwrap().starts_with("cvconn_"));
                            json!({"ok":true,"incarnationId":incarnation,"connectionId":frame["connectionId"],"storeEpoch":null,"storeRevision":null,"mutationId":null,"activationId":null,"state":"cold"})
                        },
                        3=>{
                            assert_eq!(frame.as_object().unwrap().len(),6);assert_eq!(frame["operation"],"snapshot");assert_eq!(frame["incarnationId"],incarnation);
                            assert_eq!(frame["connections"],json!([]));assert_eq!(frame["legacyDefaults"],json!({}));assert_eq!(frame["storeRevision"],0);
                            json!({"ok":true,"incarnationId":incarnation,"storeEpoch":frame["storeEpoch"],"storeRevision":frame["storeRevision"],"state":"ready"})
                        },_=>panic!("unexpected additional connection publication"),
                    }.to_string();
                    connections_reads+=1;
                    write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",body.len(),body).unwrap();
                    continue;
                }
                assert!(request.starts_with("get /api/codevalanche-desktop/update/idle http/1.1\r\n"),
                    "unexpected private request: {:?}", request.lines().next());
                assert!(request.contains(&format!("x-codevalanche-desktop-launch-token: {launch_token}\r\n")));
                assert!(request.contains(&format!("{}: {admission_secret}\r\n", crate::proxy::policy::ADMISSION_HEADER)));
                for forbidden in ["cookie:", "authorization:", "origin:", "referer:", "content-type:"] {
                    assert!(!request.contains(forbidden), "browser header escaped: {forbidden}");
                }
                let body = json!({"schema":"codevalanche.update-idle@1", "status":"idle",
                    "liveWorkers":0, "unknownWorkers":0, "runnableQueues":0, "pausedQueues":0, "unknownSources":0});
                assert_eq!(body.as_object().unwrap().len(), 7);
                let body = body.to_string();
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}", body.len(), body).unwrap();
                idle_reads += 1;
            }
            assert_eq!(idle_reads, 2, "both native census reads reached the private fixture");
            assert_eq!(connections_reads,expected_connections_reads,"registration publishes current configured metadata around exactly one empty custody snapshot");
        });
        let authorities = HostAuthorities::default();
        let registered = register_all(&authorities, config);

        let update = authorities.get(HostGroup::Update).expect("update");
        assert_eq!(update("updates.openStagedInstaller", &json!({"version":"0.2.0"}))["error"],
            "update_activity_unavailable", "missing legacy coverage stays unknown");
        let power = authorities.get(HostGroup::Power).expect("power");
        assert_eq!(power("power.publishActivity", &json!({"claims":[]}))["ok"], true);
        let answer = update(
            "updates.openStagedInstaller",
            &json!({ "version": "0.2.0" }),
        );
        assert_eq!(
            answer["error"],
            json!(update_handoff::STAGED_METADATA_MISSING)
        );
        assert_ne!(answer["error"], json!(update::HANDOFF_NOT_PACKAGED));
        idle_server.join().expect("both registered private idle reads");
        registered.shutdown();
    }

    #[test]
    fn the_registered_pty_authority_answers_through_the_adapters_own_validation() {
        let directory = tempdir().expect("tempdir");
        let authorities = HostAuthorities::default();
        let registered = register_all(
            &authorities,
            headless_config(directory.path().to_path_buf()),
        );

        let invoke = authorities.get(HostGroup::Pty).expect("pty authority");
        let root = directory.path().to_string_lossy().into_owned();
        let planned = invoke("pty.plan", &json!({ "workspaceRoot": root }));
        assert_eq!(planned["ok"], json!(true));
        // The platform default: PowerShell on Windows, the login shell on Mac/Linux.
        assert_eq!(
            planned["plan"]["shell"],
            json!(crate::platform::pty::default_shell(crate::platform::DesktopPlatform::current()))
        );

        assert!(!registered.shutdown_started());
        assert!(registered.shutdown());
        assert!(!registered.shutdown());
        assert!(registered.shutdown_started());
    }

    #[test]
    fn a_registered_group_answers_with_its_own_reason_instead_of_being_unavailable() {
        // The whole point of the unit: these paths used to answer
        // `host_authority_unavailable` from the shim. Now they reach a real
        // authority, which answers for itself — with a refusal here, because
        // this configuration has no hosts staged.
        let directory = tempdir().expect("tempdir");
        let authorities = HostAuthorities::default();
        let registered = register_all(
            &authorities,
            headless_config(directory.path().to_path_buf()),
        );

        let security = authorities.get(HostGroup::SecurityState).expect("security");
        // A real read against a real (empty) store.
        assert_eq!(security("secrets.list", &Value::Null)["ok"], json!(true));
        // A real refusal from the safe-reset client, not the shim's blanket one.
        let refused = security("safeReset.preview", &json!({ "selectedProjectPaths": [] }));
        assert_eq!(refused["error"], json!("host_unavailable"));
        assert_ne!(
            refused["error"],
            json!(crate::host_bridge::AUTHORITY_UNAVAILABLE)
        );

        let power = authorities.get(HostGroup::Power).expect("power");
        let status = power("power.getStatus", &Value::Null);
        assert_eq!(status["authorityAvailable"], json!(false));
        assert_ne!(
            status["error"],
            json!(crate::host_bridge::AUTHORITY_UNAVAILABLE)
        );

        let account = authorities.get(HostGroup::AccountAuth).expect("account");
        let listed = account("accountAuth.listAccounts", &Value::Null);
        assert_eq!(listed["ok"], json!(true));
        assert_eq!(
            listed["state"]["reason"],
            json!("credential_authority_unavailable")
        );

        // The picker refuses distinctly from a user who cancelled — and on the
        // REAL path name, which carries no group prefix.
        let workspace = authorities
            .get(HostGroup::WorkspaceSelection)
            .expect("workspace");
        assert!(crate::commands::workspace_selection::PATHS.contains(&"pickWorkspaceFolder"));
        let picked = workspace("pickWorkspaceFolder", &Value::Null);
        assert_eq!(picked["ok"], json!(false));
        assert_eq!(picked["error"], json!("workspace_picker_unavailable"));

        registered.shutdown();
    }

    #[test]
    fn the_packaged_layout_names_are_the_ones_the_electron_resolvers_use() {
        // A wrong subdirectory name here is invisible: the authority simply
        // reports its host unavailable forever, in a packaged build, with every
        // test still green. So the four names are pinned against the `.cjs`
        // resolvers they come from.
        let directory = tempdir().expect("tempdir");
        let runtime = directory.path().join("resources").join("runtime");
        let hosts = [
            ("safe-reset", safe_reset::executable_name()),
            ("windows-power", power::executable_name()),
            ("cli-update", cli_update::executable_name()),
            ("account-credentials", account_auth::executable_name()),
        ];
        for (subdirectory, executable) in hosts {
            let directory = runtime.join(subdirectory);
            std::fs::create_dir_all(&directory).expect("host dir");
            std::fs::write(directory.join(executable), b"host").expect("host");
        }
        for (subdirectory, executable) in hosts {
            assert_eq!(
                packaged_host(Some(&runtime), subdirectory, executable),
                Some(runtime.join(subdirectory).join(executable)),
                "{subdirectory} did not resolve"
            );
        }

        // A directory with the right name but no binary yields None rather than
        // a path that would fail later, further from the cause.
        assert_eq!(
            packaged_host(Some(&runtime), "safe-reset", "not-the-host.exe"),
            None
        );
        assert_eq!(
            packaged_host(None, "safe-reset", safe_reset::executable_name()),
            None
        );

        // And with the layout present, the group that depends on it stops
        // reporting its host missing.
        let authorities = HostAuthorities::default();
        let mut config = headless_config(directory.path().to_path_buf());
        config.packaged_runtime_dir = Some(runtime);
        let registered = register_all(&authorities, config);
        let power = authorities.get(HostGroup::Power).expect("power");
        assert_eq!(
            power("power.getStatus", &Value::Null)["authorityAvailable"],
            json!(true),
            "the staged power host was not picked up"
        );
        registered.shutdown();
    }

    #[test]
    fn registration_resolves_build_info_from_the_packaged_resources_root() {
        let directory = tempdir().expect("tempdir");
        let resources = directory.path().join("resources");
        let build_info_dir = resources.join("build-info");
        std::fs::create_dir_all(&build_info_dir).expect("build info directory");
        std::fs::write(
            build_info_dir.join("creator-desktop-build-info.json"),
            br#"{
              "appName": "Codevalanche",
              "version": "0.2.1",
              "commit": "28a9bc2e45c02fe5613c4ceb1309d1bbfee30457",
              "buildLabel": "dev.20260830-1",
              "channel": "dev",
              "generatedAt": "2026-08-30T19:25:21.015Z"
            }"#,
        )
        .expect("write build info");
        let authorities = HostAuthorities::default();
        let mut config = headless_config(directory.path().join("profile"));
        config.packaged_resources_dir = Some(resources);

        let registered = register_all(&authorities, config);
        let platform = authorities.get(HostGroup::Platform).expect("platform");
        let answer = platform("getBuildInfo", &Value::Null);

        assert_eq!(answer["version"], json!("0.2.1"));
        assert_eq!(
            answer["commit"],
            json!("28a9bc2e45c02fe5613c4ceb1309d1bbfee30457")
        );
        assert_eq!(answer["channel"], json!("dev"));
        registered.shutdown();
    }

    #[test]
    fn updater_current_version_uses_the_packaged_artifact_identity() {
        let directory = tempdir().expect("tempdir");
        let resources = directory.path().join("resources");
        let build_info_dir = resources.join("build-info");
        std::fs::create_dir_all(&build_info_dir).expect("build info directory");
        std::fs::write(
            build_info_dir.join("creator-desktop-build-info.json"),
            br#"{
              "version": "0.2.0",
              "buildLabel": "dev.20260902-115745-10cf4b84a5dd",
              "artifactVersion": "0.2.0-dev.20260902-115745-10cf4b84a5dd"
            }"#,
        )
        .expect("write build info");

        assert_eq!(
            resolve_packaged_current_version(Some(&resources)),
            "0.2.0-dev.20260902-115745-10cf4b84a5dd"
        );
    }

    #[test]
    fn a_test_build_keeps_its_fourth_number_after_the_build_label() {
        // Owner 13 Nov 2026: test builds are 1.1.69.1, 1.1.69.2 … (`1.1.69+1`).
        let directory = tempdir().expect("tempdir");
        let resources = directory.path().join("resources");
        std::fs::create_dir_all(resources.join("build-info")).expect("build info directory");
        let write = |artifact: &str| {
            std::fs::write(
                resources.join("build-info").join("creator-desktop-build-info.json"),
                json!({ "version": "1.1.69+1", "buildLabel": "stable-0123456789ab", "artifactVersion": artifact })
                    .to_string(),
            )
            .expect("write build info");
        };
        write("1.1.69-stable-0123456789ab+1");
        assert_eq!(resolve_packaged_current_version(Some(&resources)), "1.1.69-stable-0123456789ab+1");
        // The old composition put the label after the build metadata: not trusted.
        write("1.1.69+1-stable-0123456789ab");
        assert_eq!(resolve_packaged_current_version(Some(&resources)), env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn the_safe_reset_roots_come_from_the_shell_and_never_from_the_caller() {
        // The containment, asserted at the REGISTRATION boundary: the roots the
        // shell fixed are the ones used, whatever the request carries.
        let directory = tempdir().expect("tempdir");
        let authorities = HostAuthorities::default();
        let mut config = headless_config(directory.path().to_path_buf());
        config.home_dir = Some(directory.path().to_path_buf());
        let _registered = register_all(&authorities, config);

        let security = authorities.get(HostGroup::SecurityState).expect("security");
        let hostile = json!({
            "selectedProjectPaths": [],
            "stateRoot": "C:\\Windows",
        });
        // Refused by the ADAPTER-shaped request check before anything else: the
        // request shape has no room for a root, which is the design.
        let answer = security("safeReset.preview", &hostile);
        assert_eq!(answer["ok"], json!(false));
    }

    /// ITEM 15, HALF ONE. Safe Reset hardcoded `<userData>/.creator-workspaces`
    /// while the sidecar was given whatever
    /// `sidecar::resolve_workspace_storage_root` resolved - so with an operator
    /// override in play, the reset previewed and deleted a directory the running
    /// product was not using, and silently left the real one behind.
    #[test]
    fn safe_reset_targets_the_workspace_root_the_product_is_actually_using() {
        let profile = tempdir().expect("tempdir");
        let elsewhere = tempdir().expect("override root");

        // The default: the storage root under the profile.
        let default_roots = safe_reset_roots(
            profile.path(),
            &profile.path().join(".creator-workspaces"),
            &profile.path().join("settings.json"),
            None,
        );
        assert_eq!(
            default_roots.workspace_storage_root,
            profile.path().join(".creator-workspaces")
        );

        // With an override, the reset follows the product rather than the
        // default, and the override's own root is admitted so the host does not
        // refuse it as "outside the state root".
        let overridden = safe_reset_roots(
            profile.path(),
            elsewhere.path(),
            &profile.path().join("settings.json"),
            None,
        );
        assert_eq!(overridden.workspace_storage_root, elsewhere.path());
        assert!(
            overridden
                .allowed_external_roots
                .iter()
                .any(|root| root == elsewhere.path()),
            "the overridden storage root was not admitted and would be refused"
        );
    }

    /// ITEM 15, HALF TWO. `legacy_settings` was hardcoded `None`, so a profile
    /// whose settings live at the COMPATIBILITY location - the very file the
    /// sidecar is pointed at through `CODEVALANCHE_DESKTOP_SETTINGS_PATH` - kept
    /// every preference across a reset that told the user everything was
    /// cleared.
    #[test]
    fn safe_reset_offers_the_legacy_settings_file_only_when_this_profile_reads_one() {
        let profile = tempdir().expect("tempdir");
        let legacy = tempdir().expect("legacy profile");

        // A profile using its own settings.json has no legacy file to offer.
        assert_eq!(
            legacy_settings_target(&profile.path().join("settings.json"), profile.path()),
            None
        );

        // A profile reading the compatibility location does, and the allowed
        // root is that file's own parent and nothing wider.
        let compatibility = legacy.path().join("settings.json");
        assert_eq!(
            legacy_settings_target(&compatibility, profile.path()),
            Some((compatibility.clone(), legacy.path().to_path_buf()))
        );

        // A relative path is never a delete target.
        assert_eq!(
            legacy_settings_target(Path::new("settings.json"), profile.path()),
            None
        );
    }

    /// One resolver, three readers. The disagreement item 15 is about is only
    /// possible while two of them compute the answer separately.
    #[test]
    fn the_workspace_storage_root_has_exactly_one_resolver() {
        use std::collections::BTreeMap;
        let profile = Path::new(if cfg!(windows) { "C:\\profile" } else { "/profile" });

        let default_env: BTreeMap<String, String> = BTreeMap::new();
        assert_eq!(
            crate::sidecar::resolve_workspace_storage_root(profile, &default_env),
            profile.join(".creator-workspaces")
        );

        let override_path = if cfg!(windows) { "C:\\elsewhere" } else { "/elsewhere" };
        let overridden: BTreeMap<String, String> = [(
            "CODEVALANCHE_WORKSPACE_ROOT".to_owned(),
            override_path.to_owned(),
        )]
        .into_iter()
        .collect();
        assert_eq!(
            crate::sidecar::resolve_workspace_storage_root(profile, &overridden),
            PathBuf::from(override_path)
        );

        // A blank or relative override is ignored rather than followed: a
        // relative workspace root would be resolved against whatever directory
        // the shell happened to be started from.
        for hostile in ["", "   ", "relative/path"] {
            let env: BTreeMap<String, String> = [(
                "CODEVALANCHE_WORKSPACE_ROOT".to_owned(),
                hostile.to_owned(),
            )]
            .into_iter()
            .collect();
            assert_eq!(
                crate::sidecar::resolve_workspace_storage_root(profile, &env),
                profile.join(".creator-workspaces"),
                "a {hostile:?} override was followed"
            );
        }
    }
}

/// H95, follow-up 2 â€” the account restore against the REAL lifecycle wiring.
///
/// The first cut of the restart edge was tested against `SidecarStatus::publish`
/// and the edge alone. Both were right; the wiring between them was not, and in
/// the installed 0.2.7776 the restore never ran. These tests drive the real
/// observer â€” real `BackendLifecycleControl`, real `SidecarSupervisor`, real
/// monitor loop, a supervised child that really dies â€” and assert on the action
/// the observer takes.
#[cfg(test)]
#[path = "backend_restart_wiring_tests.rs"]
mod backend_restart_wiring_tests;

#[cfg(test)]
#[path = "registration_publication_tests.rs"]
mod registration_publication_tests;

#[cfg(test)]
#[path = "native_only_reloader_tests.rs"]
mod native_only_reloader_tests;

#[cfg(test)]
#[path = "native_no_fallback_1126_tests.rs"]
mod native_no_fallback_1126_tests;
