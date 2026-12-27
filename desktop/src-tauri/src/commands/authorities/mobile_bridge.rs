//! The mobile-bridge authority: the shell's own LAN companion bridge.
//!
//! WHAT THIS OWNS AND WHAT IT DELEGATES. The custody decisions are the shell's
//! and live here: which port, which bind address, and whether a TLS identity
//! exists at all. The wire protocol the shipped iOS app already speaks — per-device HMAC, single-
//! use write signatures, the closed route table, the tamper-evident audit chain
//! — is the Rust crate `codevalanche-phone-bridge`, hosted in this process
//! (`mobile_bridge/in_process_host.rs`); it replaced the Node host that ran
//! `desktop/bridge/host.mjs` (removed 17 Dec 2026), answering the same methods.
//!
//! THE TLS IDENTITY IS THE PRECONDITION FOR THE LAN. Without a certificate there
//! is nothing for a phone to pin, so a LAN-bound plaintext socket would invite
//! exactly the connection the pin exists to prevent. This authority mints the
//! per-installation certificate through the shipped `codevalanche-bridge-tls`
//! satellite before the bridge starts; if that refuses, the bridge still comes
//! up but stays on loopback and pairing refuses with `lan_pairing_requires_tls`.
//! That is the same fail-closed shape the Electron `mobile-bridge.cjs` (deleted) had.
//!
//! A PAIRED PHONE IS A FULL REMOTE, like the Claude and ChatGPT phone apps
//! (owner, 11 Oct 2026: "Da, ca la Claude"). There is no writes switch and no
//! per-device rights: the QR pairing is the authorization, and unpairing is how
//! a phone is stopped.
//!
//! NO RELAY TRANSPORT LIVES HERE. The outbound companion relay is owned by the
//! bridge host (`codevalanche-phone-bridge`'s `relay`), which provisions the private room on its first start and reports
//! `transport: "lan_relay"` only while that relay is connected, `"lan"`
//! otherwise. This authority passes the host's answer through the validator in
//! `commands/mobile_bridge.rs`; with no answering host (`offline_state`) there is
//! no relay either, so it reports `"lan"`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::feature_flags::BridgeMode;
use super::host_process::{HostProcess, HostProcessError, HostProcessKillHandle};

#[path = "mobile_bridge/access_preferences.rs"]
mod access_preferences;
#[path = "mobile_bridge/tls_host.rs"]
mod tls_host;
#[path = "mobile_bridge/host_registry.rs"]
mod host_registry;
#[path = "mobile_bridge/start_supervision.rs"]
mod start_supervision;
#[path = "mobile_bridge/host_bring_up.rs"]
mod host_bring_up;
#[path = "mobile_bridge/display_receipts.rs"]
mod display_receipts;
#[path = "mobile_bridge/access_state.rs"]
mod access_state;
#[path = "mobile_bridge/in_process_host.rs"]
mod in_process_host;
#[path = "mobile_bridge/rust_host.rs"]
pub mod rust_host;

pub(super) use access_preferences::*;
pub use tls_host::*;
use host_registry::*;
use start_supervision::*;
use host_bring_up::*;
use in_process_host::{BridgeHost, HostKillHandle};
pub use in_process_host::{InProcessBridgeFactory, InProcessBridgeHost};

/// The port `desktop/bridge/start.mjs` and the Electron runtime both default to.
pub const DEFAULT_BRIDGE_PORT: u16 = 7788;

/// Minting a certificate, hydrating the registry and binding a socket all
/// happen inside one `start` call, so it gets a longer deadline than a method.
const START_TIMEOUT: Duration = Duration::from_secs(45);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const TLS_TIMEOUT: Duration = Duration::from_secs(20);

/// The environment a spawned helper is allowed to see.
///
/// Windows needs these to resolve system libraries and a temp directory at all;
/// nothing else crosses. Matched case-insensitively and re-emitted under the
/// canonical spelling because a process environment copied through a POSIX shell
/// arrives as `SYSTEMROOT` while PowerShell hands over `SystemRoot`, and a Node
/// child looking up the wrong case finds nothing.
const CHILD_ENV_NAMES: &[&str] = &[
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
];

fn child_environment() -> BTreeMap<String, String> {
    // Native names/values need not be Unicode. The JSON child protocol can
    // carry only Unicode pairs; omit unrepresentable entries without changing
    // them lossily or letting an unrelated ambient variable panic startup.
    let ambient: Vec<(String, String)> = std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect();
    let mut environment = BTreeMap::new();
    for canonical in CHILD_ENV_NAMES {
        let found = ambient
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(canonical));
        if let Some((_, value)) = found {
            if !value.is_empty() && !value.contains('\0') {
                environment.insert((*canonical).to_owned(), value.clone());
            }
        }
    }
    environment
}

/// Reads an environment value under the current spelling or the pre-rename one.
///
/// `CREATOR_*` is the name a profile configured before the product rename; the
/// Electron shell mirrored both spellings through a generic bridge, and dropping
/// the legacy one would silently retract an owner's opt-in.
fn read_env(current: &str, legacy: &str) -> Option<String> {
    std::env::var(current)
        .ok()
        .or_else(|| std::env::var(legacy).ok())
}

// ── the owner's persisted decisions ─────────────────────────────────────────
//
// One document, `<profile>/mobile-bridge/settings.json`. This authority owns
// `mobileAccessEnabled` (whether the LAN transport may exist at all). Writes
// merge rather than replace, so a key an older build left there (such as the
// retired `mobileWritesEnabled`) survives untouched.

/// Version 2 is the first that carries a transport decision at all.
pub(crate) const PREFERENCES_VERSION: u64 = 2;

#[path = "mobile_bridge_document.rs"]
mod mobile_bridge_document;

fn configured_port() -> u16 {
    read_env("CODEVALANCHE_BRIDGE_PORT", "CREATOR_BRIDGE_PORT")
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(DEFAULT_BRIDGE_PORT)
}

/// What the shell needs to bring the bridge up. Every field is something only
/// the shell knows; nothing here is re-derived inside the host.
pub struct MobileBridgeConfig {
    pub(crate) mode: BridgeMode,
    /// `%APPDATA%\Codevalanche Desktop`. The device registry, the audit chain,
    /// the access decision and the TLS state all hang off it.
    pub user_data_path: PathBuf,
    /// The private sidecar origin every mirrored request is proxied to.
    pub sidecar_origin: String,
    /// This launch's shell↔sidecar capability, forwarded upstream by the bridge.
    pub launch_token: String,
    /// The per-install session secret, on the local-owner branch only.
    ///
    /// The launch token authenticates the SHELL and says nothing about who is
    /// signed in, which is why three agent handlers had to stay ungated: gating
    /// them would have 401'd the phone. With this the bridge mints the same
    /// local-owner session the shell already mints for its own WebView, so
    /// those routes can require a session like their neighbours. `None` under
    /// Accounts — see `BootstrapRuntime::bridge_session_secret`.
    pub session_secret: Option<String>,
    /// The certificate minter, when this build has one.
    pub tls_host: Option<PathBuf>,
    /// Internal deterministic test seam; production registration always None.
    #[doc(hidden)]
    pub(crate) tls_spawn_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    /// Internal deterministic test seam after a valid one-shot result.
    #[doc(hidden)]
    pub(crate) tls_result_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[doc(hidden)]
    pub(crate) tls_before_spawn_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[doc(hidden)]
    pub(crate) tls_after_spawn_hook: Option<Arc<dyn Fn(u32) + Send + Sync>>,
    /// The Rust bridge host (see `in_process_host.rs`), built in this process.
    /// `None` means this configuration has no bridge host: the bridge refuses
    /// with `bridge_module_missing` / `bridge_host_absent`.
    pub in_process_host: Option<InProcessBridgeFactory>,
}

/// The TRANSPORT's state. Not the owner's intent, and not the pairing state.
///
/// Three things were one thing before: whether the owner wants remote access,
/// whether a socket happens to be up, and whether a phone is paired. They are
/// kept apart now — intent in `BridgeCore::access_enabled`, pairing in the
/// host's own `pairing`/`deviceCount` fields, and the transport here — because
/// every confusing behaviour in this area came from reading one as another. A
/// `ready` listener is not a connected phone; a `blocked` transport is not a
/// retracted decision.
enum Slot {
    /// Inert. The owner has not enabled remote access, or has disabled it. No
    /// certificate, no helper, no socket — and nothing in this state may create
    /// one except an explicit `enable`.
    Disabled,
    /// The start thread is minting, spawning and binding.
    Starting,
    /// The host answers.
    Ready(PublishedHost),
    /// One caller owns the host process outside this mutex. Shutdown uses the
    /// independent kill handle rather than waiting for that caller.
    Calling(ActiveHostLease),
    /// Access is enabled but the transport could not come up: a busy port, a
    /// refused permission, an unreadable registry. Reversible — the supervisor
    /// may retry it while consent stands, and `disable` returns to `Disabled`.
    Blocked {
        error: &'static str,
        detail: Option<String>,
    },
    /// Terminal. The shell is going down; nothing may publish a host again.
    Stopped {
        error: &'static str,
        detail: Option<String>,
    },
}

/// How long a host-level failure is left alone before another attempt.
///
/// A bridge whose host timed out or died is worth bringing back — that is what
/// the settings card's Refresh promises — but not on every poll, which would
/// mint a certificate and spawn a process several times a second.
const RESTART_BACKOFF: Duration = Duration::from_secs(15);

/// How often the consent-gated supervisor looks at a blocked transport.
const SUPERVISOR_TICK: Duration = Duration::from_millis(500);

/// Registry work that CHANGES something and therefore cannot be a file read.
///
/// Each rewrites `devices.json`, appends to the tamper-evident audit chain, or
/// reads that chain's verification — all of which live in the Node runtime this
/// module hosts rather than re-implements. With the transport off they are
/// answered by a host that hydrates the registry and never binds a socket.
const REGISTRY_MUTATIONS: &[&str] = &[
    "mobileBridge.revokeDevice",
    "mobileBridge.revokeAllDevices",
    "mobileBridge.renameDevice",
    "mobileBridge.approveDevice",
    "mobileBridge.readAudit",
];

/// Everything a start attempt, the supervisor and the authority all reach.
///
/// It exists so that a bring-up can run from a thread that does not hold the
/// authority: the retry moved out of `invoke` (where a status read used to
/// trigger it) into a supervisor that only runs while consent stands, and both
/// need the same handful of Arcs.
struct BridgeCore {
    slot: Mutex<Slot>,
    /// The bind address the start thread settled on, for the state envelope.
    bound_host: Mutex<&'static str>,
    /// Kept so a host that died can be brought back without a shell restart.
    config: Arc<MobileBridgeConfig>,
    /// The process can be killed without acquiring `slot`, including while a
    /// caller is blocked waiting for its correlated reply.
    active_host: Mutex<ActiveHostRegistry>,
    /// Serializes terminal recheck, child spawn and kill-handle publication.
    /// Released before any TLS/Node protocol round trip.
    spawn_gate: Mutex<()>,
    /// Set once the shell is going down. TERMINAL: `disable` never sets it.
    stopping: Arc<AtomicBool>,
    /// The owner's transport decision as this process holds it. The ONLY thing
    /// that may turn it on is an explicit `mobileBridge.enable`.
    access_enabled: AtomicBool,
    /// Bumped by every enable and every disable; see [`StartLease`].
    start_generation: Arc<AtomicU64>,
    /// The earliest a further start attempt may run.
    restart_after: Mutex<Option<Instant>>,
    /// Whether a supervisor thread is alive. One at a time, and only while
    /// access is enabled — a disabled bridge has nothing to supervise.
    supervisor_running: AtomicBool,
    /// The trial activation in force, if this decision is one. See
    /// [`TemporaryActivation`].
    temporary_activation: Mutex<Option<TemporaryActivation>>,
    /// How long a trial lasts: the pairing window, so the deadline and the code
    /// the owner is looking at run out together.
    temporary_window_ms: AtomicU64,
    /// The principal the live transport was opened under, once one has been
    /// observed. `None` means nothing has been observed yet, and the first
    /// frame adopts rather than closes.
    account_principal: Mutex<Option<String>>,
    /// Where the owner's decisions are persisted.
    settings_path: PathBuf,
    port: u16,
    /// The phone companion preview flag (`crate::feature_flags`) suspended a
    /// standing decision: the transport is down and `access_enabled` reads
    /// false in memory, but the decision on disk is untouched and comes back
    /// when the flag does. Never persisted.
    suspended_by_feature_gate: AtomicBool,
}

impl BridgeCore {
    /// Open a new attempt: bump the generation and take a lease on it.
    ///
    /// ALWAYS CALLED UNDER THE SLOT LOCK, and the lease is handed straight to
    /// the attempt. Reading the generation later instead would let a `disable`
    /// that landed in between be adopted as the attempt's OWN generation, so
    /// the thing the owner just cancelled would install itself.
    fn open_attempt(&self) -> StartLease {
        let mine = self.start_generation.fetch_add(1, Ordering::SeqCst) + 1;
        StartLease {
            stopping: Arc::clone(&self.stopping),
            generation: Arc::clone(&self.start_generation),
            mine,
        }
    }

    fn reset_bound_host(&self) {
        if let Ok(mut bound) = self.bound_host.lock() {
            *bound = "127.0.0.1";
        }
    }

    /// Kill whatever host this process owns, without holding `slot`.
    fn kill_active_host(&self) {
        let spawn_guard = self.spawn_gate.lock().ok();
        let killer = self
            .active_host
            .lock()
            .ok()
            .and_then(|mut active| active.take_current());
        drop(spawn_guard);
        if let Some(killer) = killer {
            let _ = killer.terminate(Duration::from_secs(1));
        }
    }
}

/// The owner turns remote access OFF, reversibly — the whole of it, so the trial
/// watch can perform exactly the same teardown the button does.
///
/// Order matters. The trial is dropped and the generation invalidated BEFORE
/// teardown, so a start still in flight can never install what it built and the
/// watch cannot reverse a decision it no longer owns; the slot goes to `Disabled`
/// under the same lock a start would publish through; and only then is the
/// process killed. Paired devices are left exactly where they are — disabling is
/// not revoking.
fn disable_transport(core: &Arc<BridgeCore>) -> Value {
    // The deadline is cancelled with the decision: a disable inside the trial
    // window is the owner settling the question, and nothing may fire later.
    if let Ok(mut held) = core.temporary_activation.lock() {
        *held = None;
    }
    let persisted = write_access_decision(&core.settings_path, false, None);
    core.access_enabled.store(false, Ordering::SeqCst);
    core.start_generation.fetch_add(1, Ordering::SeqCst);
    let previous = {
        let Ok(mut slot) = core.slot.lock() else {
            return json!({ "ok": false, "error": "access_change_failed" });
        };
        if matches!(&*slot, Slot::Stopped { .. }) {
            // The shell is going down. Nothing to stop, nothing to promise.
            return json!(display_receipts::AccessChanged { ok: true, access_enabled: false });
        }
        Some(std::mem::replace(&mut *slot, Slot::Disabled))
    };
    core.reset_bound_host();
    core.kill_active_host();
    if let Some(Slot::Ready(mut published)) = previous {
        published.host.shutdown();
    }
    if let Ok(mut after) = core.restart_after.lock() {
        *after = None;
    }
    if !persisted {
        // The socket IS down; only the durable record is not. Saying so beats
        // reporting a success the next launch would contradict.
        return json!({ "ok": false, "error": "access_settings_persist_failed" });
    }
    json!(display_receipts::AccessChanged { ok: true, access_enabled: false })
}

#[path = "mobile_bridge_feature_gate.rs"]
mod mobile_bridge_feature_gate;
use mobile_bridge_feature_gate::{resume_after_feature_gate, suspend_for_feature_gate};

/// How often the trial watch wakes. The window is minutes long; this only has to
/// be short enough that a `disable`, a pairing or a shutdown is noticed promptly.
const TEMPORARY_ACTIVATION_TICK: Duration = Duration::from_millis(100);

/// The default trial window: the pairing code's own five minutes
/// (`PAIRING_CODE_TTL_MS` in `desktop/bridge/pairing.mjs`).
const TEMPORARY_ACTIVATION_WINDOW_MS: u64 = 5 * 60 * 1000;

pub struct MobileBridgeAuthorityImpl {
    core: Arc<BridgeCore>,
    next_id: AtomicI64,
    /// Test-only pause after a completed pipe call and before slot publication.
    after_call_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// Test-only pause after publishing a call failure and before the stale
    /// owner makes its final scoped release attempt.
    after_stop_publication_hook: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl MobileBridgeAuthorityImpl {
    /// Builds the authority INERT.
    ///
    /// It used to start the bridge here, on every boot, for parity with the
    /// Electron shell — which meant a fresh install minted a certificate, spawned
    /// a Node child and bound the Wi-Fi before the window was drawn, for a user
    /// who had never mentioned a phone. Remote access is now a decision, and the
    /// only thing that reads it at boot is the persisted preference: an owner who
    /// enabled it keeps it across restarts (the product contract's "poate reveni
    /// la restart"), and everybody else gets an authority that answers questions
    /// and owns no socket.
    ///
    /// A restored enable still goes through the same start path as an explicit
    /// one, off the calling thread, because minting a certificate and binding a
    /// socket are slow enough to be visible in a window that has not been drawn.
    pub fn create(config: MobileBridgeConfig) -> Self {
        let settings_path = preferences_path(&config.user_data_path);
        let stored = read_access_decision(&settings_path);
        // /pair commits the registry before the trial watch promotes consent.
        // A restart in that gap must finish the paired decision; an unpaired
        // trial still ends with its process. An explicit OFF never promotes.
        let access_enabled = if stored.temporary_until_ms.is_some() {
            let paired = stored.enabled
                && !read_device_registry(&registry_path(&config.user_data_path)).is_empty();
            let persisted = write_access_decision(&settings_path, paired, None);
            paired && persisted
        } else {
            stored.enabled
        };
        // THE PHONE COMPANION PREVIEW FLAG. Off, a standing decision is held
        // DORMANT: no certificate, no Node child, no listener at launch, and
        // nothing on disk changes, so turning the flag on brings it back.
        let feature_enabled = config.mode.enabled(&config.user_data_path);
        let suspended_by_feature_gate = access_enabled && !feature_enabled;
        let access_enabled = access_enabled && feature_enabled;
        let core = Arc::new(BridgeCore {
            slot: Mutex::new(Slot::Disabled),
            bound_host: Mutex::new("127.0.0.1"),
            config: Arc::new(config),
            active_host: Mutex::new(ActiveHostRegistry::default()),
            spawn_gate: Mutex::new(()),
            stopping: Arc::new(AtomicBool::new(false)),
            access_enabled: AtomicBool::new(access_enabled),
            start_generation: Arc::new(AtomicU64::new(1)),
            restart_after: Mutex::new(None),
            supervisor_running: AtomicBool::new(false),
            temporary_activation: Mutex::new(None),
            temporary_window_ms: AtomicU64::new(TEMPORARY_ACTIVATION_WINDOW_MS),
            account_principal: Mutex::new(None),
            settings_path,
            port: configured_port(),
            suspended_by_feature_gate: AtomicBool::new(suspended_by_feature_gate),
        });
        if access_enabled {
            let lease = {
                let Ok(mut slot) = core.slot.lock() else {
                    unreachable!("a freshly built mutex cannot be poisoned")
                };
                let lease = core.open_attempt();
                *slot = Slot::Starting;
                lease
            };
            spawn_start(&core, StartOrigin::BootRestore, lease);
            spawn_supervisor(&core);
        }
        Self {
            core,
            next_id: AtomicI64::new(1),
            after_call_hook: Mutex::new(None),
            after_stop_publication_hook: Mutex::new(None),
        }
    }

    /// The owner turns remote access ON.
    ///
    /// This is the ONLY path that may create a certificate, a helper or a
    /// listener. It persists first: a decision that survives a crash between the
    /// two halves should be the conservative one only in the disable direction,
    /// and an enable whose preference could not be stored would silently come
    /// back off at the next launch while the UI said it was on.
    ///
    /// Enabling twice is a no-op, not a second host: the slot decides, and only
    /// `Disabled`/`Blocked` start anything.
    fn enable(&self) -> Value {
        if self.core.stopping.load(Ordering::SeqCst) {
            return json!({ "ok": false, "error": "bridge_not_ready" });
        }
        // A TRIAL, OR A DECISION. An enable from a state with nothing paired is
        // the owner trying the feature: it gets the pairing window as a deadline
        // and this authority expires it. An install that already trusts a phone
        // is not being tried out, and neither is a repeat press of a button that
        // is already on — that must not restart the clock.
        let already_on = self.core.access_enabled.load(Ordering::SeqCst);
        let trial_until_ms = if already_on {
            self.core
                .temporary_activation
                .lock()
                .ok()
                .and_then(|held| *held)
                .map(|activation| activation.expires_at_ms)
        } else if paired_device_count(&self.core) == 0 {
            Some(now_ms() + self.core.temporary_window_ms.load(Ordering::SeqCst))
        } else {
            None
        };
        if !write_access_decision(&self.core.settings_path, true, trial_until_ms) {
            return json!({ "ok": false, "error": "access_settings_persist_failed" });
        }
        self.core.access_enabled.store(true, Ordering::SeqCst);
        if let Ok(mut after) = self.core.restart_after.lock() {
            // An explicit enable is not a retry and must not wait out a backoff
            // an earlier failure left behind.
            *after = None;
        }
        let start = {
            let Ok(mut slot) = self.core.slot.lock() else {
                return json!({ "ok": false, "error": "bridge_not_ready" });
            };
            match &*slot {
                Slot::Disabled | Slot::Blocked { .. } => {
                    // THE GENERATION MOVES ONLY WHEN AN ATTEMPT BEGINS. Bumping
                    // it on every enable would make the SECOND press of an
                    // already-pressed button cancel the attempt the first one
                    // started — and, because the slot is already `Starting`,
                    // nothing would replace it. A repeat enable is a no-op.
                    let lease = self.core.open_attempt();
                    *slot = Slot::Starting;
                    Some(lease)
                }
                _ => None,
            }
        };
        if let Some(lease) = start {
            spawn_start(&self.core, StartOrigin::Enable, lease);
        }
        spawn_supervisor(&self.core);
        // The trial is armed after the transport is asked for, under the
        // generation this enable is answering, and only when it is new: a repeat
        // press finds the same deadline already in force and starts no second
        // watch.
        if let Some(expires_at_ms) = trial_until_ms {
            let activation = TemporaryActivation {
                expires_at_ms,
                generation: self.core.start_generation.load(Ordering::SeqCst),
            };
            let armed = match self.core.temporary_activation.lock() {
                Ok(mut held) if held.is_none() => {
                    *held = Some(activation);
                    true
                }
                _ => false,
            };
            if armed {
                spawn_temporary_activation_watch(&self.core, activation);
            }
        }
        json!(display_receipts::AccessChanged { ok: true, access_enabled: true })
    }

    /// The owner turns remote access OFF, reversibly.
    ///
    /// Order matters. The generation is invalidated BEFORE teardown so a start
    /// still in flight can never install what it built; the slot goes to
    /// `Disabled` under the same lock a start would publish through; and only
    /// then is the process killed. Paired devices are left exactly where they
    /// are — disabling is not revoking.
    fn disable(&self) -> Value {
        self.core.suspended_by_feature_gate.store(false, Ordering::SeqCst);
        disable_transport(&self.core)
    }

    fn allocate_id(&self) -> i64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    fn reset_bound_host(&self) {
        self.core.reset_bound_host();
    }

    /// Host-only lifecycle evidence. Never crosses a command response.
    pub fn host_pid(&self) -> Option<u32> {
        self.core
            .active_host
            .lock()
            .ok()
            .and_then(|active| active.current_pid())
    }

    /// The account state changed. Decide what that means for remote access.
    ///
    /// The native proxy supplies the current desktop session on each request.
    /// A principal change still closes this transport, so the next account
    /// does not inherit a channel enabled under the previous account.
    ///
    /// Pairings are left alone. Disabling is not revoking, and the devices
    /// belong to the machine's registry rather than to the session.
    ///
    /// Same-principal progress leaves it open. Explicit Guest is distinct from
    /// Welcome/sign-out, including when restore preceded observer registration.
    pub fn observe_account_state(&self, frame: &Value) {
        let phase = frame.get("phase").and_then(Value::as_str);
        let explicit_guest = phase == Some("guest") || (matches!(phase, Some("idle" | "success"))
            && matches!(frame.get("mode").and_then(Value::as_str), Some("skip" | "guest")));
        let signed_out = matches!(phase, Some("idle" | "signed-out" | "unauthenticated")) && !explicit_guest;
        let principal = frame
            .get("user")
            .and_then(|user| {
                let tenant = user.get("tenantId").and_then(Value::as_str)?;
                let id = user.get("userId").and_then(Value::as_str)?;
                Some(format!("{tenant}/{id}"))
            })
            .or_else(|| {
                // A signed-out shell is a principal too: going from an account
                // to nobody must close a transport the account opened.
                // Explicit Guest (including persisted idle/skip) is distinct
                // from idle/Welcome after sign-out, even though both lack a user.
                (explicit_guest || signed_out).then(|| "guest".to_owned())
            });
        let Some(principal) = principal else {
            return;
        };
        let changed = {
            let Ok(mut current) = self.core.account_principal.lock() else {
                return;
            };
            match current.as_deref() {
                // An active Guest sign-in cancellation also emits idle/null.
                // Explicit sign-out is already closed by the validated action
                // hook before cleanup; same-Guest progress must stay live.
                Some(previous) if previous == principal => false,
                Some(_) => {
                    *current = Some(principal);
                    true
                }
                // Boot restore can precede observer registration. A first
                // signed-out frame must still close an enabled account channel.
                None => {
                    *current = Some(principal);
                    signed_out
                }
            }
        };
        if !changed || !self.holds_access_decision() {
            return;
        }
        crate::logging::info(
            "mobile bridge access closed by an account change",
            Some(json!({ "reason": "account_changed" })),
        );
        self.disable();
    }

    /// A validated native account action closes this channel before backend
    /// cleanup can clear/replace its cookie. PC runs are owned elsewhere.
    pub(super) fn close_for_account_transition(&self) {
        if self.holds_access_decision() { self.disable(); }
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        // The phone companion preview flag comes first: off, every command
        // (the lifecycle ones included) is a typed refusal, and nothing here
        // may create a certificate, a helper or a listener.
        if !self.apply_bridge_feature_gate() {
            return json!({ "ok": false, "error": crate::feature_flags::FEATURE_DISABLED_ERROR });
        }
        // A scoped status request cannot choose the listener or change its
        // mode. Do not pass renderer scope through to the bridge runtime.
        if path == "mobileBridge.getState" && !request.is_null()
            && !crate::feature_flags::is_remote_pcs_enabled(&self.core.config.user_data_path)
        {
            return json!({ "ok": false, "error": crate::feature_flags::FEATURE_DISABLED_ERROR });
        }
        // The two lifecycle commands are the authority's own and never reach
        // the host: `enable` is what CREATES one, and `disable` is what must
        // work when there is none.
        match path {
            "mobileBridge.enable" => return self.enable(),
            "mobileBridge.disable" => return self.disable(),
            _ => {}
        }
        let Some((method, params)) = frame_for(path, request) else {
            return json!({ "ok": false, "error": "mobile_bridge_request_invalid" });
        };
        let mut published = {
            let Ok(mut slot) = self.core.slot.lock() else {
                return self.answer_offline(
                    path,
                    "error",
                    Some("unknown"),
                    Some("host_lock_poisoned"),
                );
            };
            match &mut *slot {
                // NOTHING HERE STARTS ANYTHING. A status read used to be able to
                // mint a certificate and spawn a helper, which made the settings
                // card's own poll sufficient to bring the LAN back up. The retry
                // lives in the consent-gated supervisor now; a question is only
                // ever answered.
                Slot::Disabled | Slot::Blocked { .. }
                    if REGISTRY_MUTATIONS.contains(&path) =>
                {
                    // A REVOCATION IS NOT A READ, and it must still work with
                    // the transport off: an owner who turned remote access off
                    // keeps the right to remove a phone they no longer trust.
                    // It rewrites the registry and appends to the tamper-
                    // evident audit chain, so it goes to the runtime that owns
                    // both — on a host that hydrates the registry and binds
                    // nothing. Still zero listeners; still one implementation.
                    drop(slot);
                    return self
                        .answer_from_registry_host(path, params)
                        .unwrap_or_else(Self::offline_refusal);
                }
                Slot::Starting | Slot::Calling(_) | Slot::Disabled | Slot::Blocked { .. } => {
                    let (status, error, detail) = Self::offline_status(&slot);
                    return self.answer_offline(path, status, error, detail.as_deref());
                }
                Slot::Stopped { error, detail } => {
                    let error = *error;
                    let detail = detail.clone();
                    return self.answer_offline(path, "error", Some(error), detail.as_deref());
                }
                Slot::Ready(current) => {
                    let lease = current.lease;
                    let Slot::Ready(published) =
                        std::mem::replace(&mut *slot, Slot::Calling(lease))
                    else {
                        unreachable!()
                    };
                    published
                }
            }
        };

        let answer = call(
            &mut published.host,
            self.allocate_id(),
            method,
            params,
            CALL_TIMEOUT,
        );
        // A failed caller finishes custody before it advertises a retryable
        // Stopped slot. The later scoped clear remains deliberately harmless:
        // a retry may publish a newer lease while the test hook pauses here.
        if answer.is_err() {
            published.host.shutdown();
            if let Ok(mut active) = self.core.active_host.lock() {
                active.clear_owned(published.lease);
            }
        }
        if let Some(hook) = self
            .after_call_hook
            .lock()
            .ok()
            .and_then(|hook| hook.clone())
        {
            hook();
        }
        let Ok(mut slot) = self.core.slot.lock() else {
            published.host.shutdown();
            if let Ok(mut active) = self.core.active_host.lock() {
                active.clear_owned(published.lease);
            }
            return self.answer_offline(path, "error", Some("unknown"), Some("host_lock_poisoned"));
        };
        // This lock is the publication linearization point shared with
        // shutdown. If shutdown replaced Calling while the pipe result was in
        // hand, it wins permanently and this caller cannot resurrect Ready.
        if self.core.stopping.load(Ordering::SeqCst)
            || !matches!(&*slot, Slot::Calling(lease) if *lease == published.lease)
        {
            let stopping = self.core.stopping.load(Ordering::SeqCst);
            // Disable, a feature suspension or a newer enable can also replace
            // Calling. Only shutdown is terminal; a stale caller owns neither
            // that replacement slot nor its bind address.
            if stopping {
                *slot = Slot::Stopped {
                    error: "unknown",
                    detail: Some("shell_stopping".to_owned()),
                };
            }
            drop(slot);
            published.host.shutdown();
            if stopping {
                self.reset_bound_host();
            }
            if let Ok(mut active) = self.core.active_host.lock() {
                active.clear_owned(published.lease);
            }
            let detail = if stopping { "shell_stopping" } else { "host_cancelled" };
            return self.answer_offline(path, "error", Some("unknown"), Some(detail));
        }
        match answer {
            Ok(answer) => {
                *slot = Slot::Ready(published);
                drop(slot);
                // A pairing code minted inside a trial carries the window the
                // owner is now looking at. The deadline follows it, so the code
                // and the access it needs cannot run out at different times.
                if path == "mobileBridge.openPairing" {
                    if let Some(code_expires_at_ms) = answer
                        .get("expiresAt")
                        .and_then(Value::as_u64)
                        .filter(|_| answer.get("ok") == Some(&Value::Bool(true)))
                    {
                        self.extend_temporary_activation(code_expires_at_ms);
                    }
                }
                self.decorate_state(answer)
            }
            Err(error) => {
                // A host that stopped answering is a BLOCKED transport, not a
                // retracted decision: the owner's consent still stands, so the
                // supervisor may bring it back and the card says "blocked"
                // rather than "off".
                self.reset_bound_host();
                *slot = Slot::Blocked {
                    error: "unknown",
                    detail: Some(error.code().to_owned()),
                };
                drop(slot);
                if let Some(hook) = self
                    .after_stop_publication_hook
                    .lock()
                    .ok()
                    .and_then(|hook| hook.clone())
                {
                    hook();
                }
                if let Ok(mut active) = self.core.active_host.lock() {
                    active.clear_owned(published.lease);
                }
                self.answer_offline(path, "error", Some("unknown"), Some(error.code()))
            }
        }
    }

    /// Closes the socket and the host process.
    ///
    /// Called from the window-destroyed handler, which runs on the main thread,
    /// so this must not wait on the host for anything: closing stdin is already
    /// the host's own shutdown signal (it stops the bridge on EOF) and the kill
    /// that follows closes the socket regardless. A `stop` round-trip here would
    /// hold the UI thread for as long as a wedged host took to answer.
    ///
    /// The slot transition and stopping flag are published together. A caller
    /// or start thread reaching the same lock afterwards can only observe the
    /// terminal state and may never publish Ready over it.
    pub fn shutdown(&self) {
        let previous = if let Ok(mut slot) = self.core.slot.lock() {
            self.core.stopping.store(true, Ordering::SeqCst);
            Some(std::mem::replace(
                &mut *slot,
                Slot::Stopped {
                    error: "unknown",
                    detail: Some("shell_stopping".to_owned()),
                },
            ))
        } else {
            self.core.stopping.store(true, Ordering::SeqCst);
            None
        };
        self.reset_bound_host();
        // If a start won the gate, its handle is published before this lock is
        // released; if shutdown won, the start recheck prevents the spawn.
        self.core.kill_active_host();
        if let Some(Slot::Ready(mut published)) = previous {
            published.host.shutdown();
        }
    }
}

/// Log every code CHANGE, then one line in twenty, carrying the running count.
///
/// A change is always news. A repetition is not, until enough of them have
/// piled up that "still failing, N times now" is itself worth one line.
const BRIDGE_BIND_FAILURE_LOG_EVERY: u64 = 20;

#[cfg(test)]
#[path = "mobile_bridge/tests.rs"]
mod tests;
