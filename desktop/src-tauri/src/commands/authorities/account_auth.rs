//! Native account state machine and credential-authority admission. Browser
//! handoff, restore, Guest/logout and account switch share one generation.
//!
//! ## The projection is the security boundary
//!
//! The credential authority holds tokens. `listAccounts` copies out an explicit
//! allow-list of nine descriptive fields and nothing else, so an authority that
//! started returning an `accessToken` alongside its account records could not
//! leak it through this surface. That is a copy, never a filter of the original
//! record — a filter forgets a field it has not heard of, a copy cannot.
//!
//! ## Admission is an integrity gate, not a path lookup
//!
//! Before the authority is ever run, its package manifest is read and the
//! executable's SHA-256 is recomputed and compared. A binary that does not hash
//! to what its own manifest declares is refused — this process holds the user's
//! account tokens, so "the file is where we expected" is not enough.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const PATHS: &[&str] = &[
    "accountAuth.cancel",
    "accountAuth.getState",
    "accountAuth.listAccounts",
    "accountAuth.onState",
    "accountAuth.signOut",
    "accountAuth.skip",
    "accountAuth.start",
    "accountAuth.switchAccount",
];

pub const MANIFEST_FORMAT: &str = "codevalanche.account-credential-authority-package.v1";
pub const MANIFEST_FILE_NAME: &str = "codevalanche-account-credential-authority-package.json";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_STDOUT_BYTES: usize = 4 * 1024 * 1024;

const UNAVAILABLE: &str = "credential_authority_unavailable";
const MANIFEST_INVALID: &str = "credential_authority_manifest_invalid";
const INTEGRITY_MISMATCH: &str = "credential_authority_integrity_mismatch";
const INVALID_RESPONSE: &str = "credential_authority_invalid_response";
const TIMEOUT: &str = "credential_authority_timeout";
const STORE_UNAVAILABLE: &str = "account_store_unavailable";

/// The nine fields a listed account may carry to the renderer. Tokens are not
/// among them and there is no path by which they could be.
const ACCOUNT_FIELDS: &[&str] = &[
    "accountRef",
    "userId",
    "tenantId",
    "displayName",
    "email",
    "avatarUrl",
    "roles",
    "created",
    "lastOnlineAuthAt",
];

pub fn executable_name() -> &'static str {
    codevalanche_platform::executable!("codevalanche-account-credential-authority")
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Admission {
    pub executable_path: PathBuf,
    pub exe_sha256: String,
}

/// Reads the package manifest beside the executable and proves the binary is
/// the one it describes.
///
/// `Err` is the code the client answers with, unchanged, so a mismatch is
/// visibly different from a missing file.
pub fn admit(executable_path: &Path) -> Result<Admission, &'static str> {
    let is_regular_file = |path: &Path| {
        std::fs::symlink_metadata(path)
            .map(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
            .unwrap_or(false)
    };
    if !is_regular_file(executable_path) {
        // A missing binary and a symlinked one are different failures, and the
        // `.cjs` distinguishes them the same way.
        return Err(if executable_path.exists() {
            INTEGRITY_MISMATCH
        } else {
            UNAVAILABLE
        });
    }
    let manifest_path = executable_path
        .parent()
        .ok_or(MANIFEST_INVALID)?
        .join(MANIFEST_FILE_NAME);
    if !is_regular_file(&manifest_path) {
        return Err(MANIFEST_INVALID);
    }
    let manifest: Value = std::fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .ok_or(MANIFEST_INVALID)?;

    let declared_sha = manifest
        .get("exeSha256")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let basename = executable_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    if manifest.get("format").and_then(Value::as_str) != Some(MANIFEST_FORMAT)
        || manifest.get("executable").and_then(Value::as_str) != Some(basename)
        || manifest.get("platform").and_then(Value::as_str) != Some(manifest_platform())
        || manifest.get("arch").and_then(Value::as_str) != Some(manifest_arch())
        || declared_sha.len() != 64
        || !declared_sha
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(MANIFEST_INVALID);
    }

    let bytes = std::fs::read(executable_path).map_err(|_| INTEGRITY_MISMATCH)?;
    let actual = format!("{:x}", Sha256::digest(&bytes));
    if actual != declared_sha {
        return Err(INTEGRITY_MISMATCH);
    }
    Ok(Admission {
        executable_path: executable_path.to_path_buf(),
        exe_sha256: actual,
    })
}

/// The manifest is written by the packaging step running under NODE, so it
/// spells the platform and architecture Node's way. Rust says `windows` and
/// `x86_64` where Node says `win32` and `x64`, and comparing the two vocabularies
/// directly rejects every genuine package — which is exactly what the live test
/// caught.
fn manifest_platform() -> &'static str {
    codevalanche_platform::node_platform()
}

fn manifest_arch() -> &'static str {
    codevalanche_platform::node_arch()
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

/// The per-installation binding sent with every operation. The authority scopes
/// what it will return to exactly this identity.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AuthorityBinding {
    pub user_data_path: String,
    pub install_id: String,
    pub issuer: String,
    pub client_id: String,
    pub application_name: String,
}

impl AuthorityBinding {
    fn write_into(&self, request: &mut serde_json::Map<String, Value>) {
        request.insert("userDataPath".into(), json!(self.user_data_path));
        request.insert("installId".into(), json!(self.install_id));
        request.insert("issuer".into(), json!(self.issuer));
        request.insert("clientId".into(), json!(self.client_id));
        request.insert("applicationName".into(), json!(self.application_name));
    }
}

/// Runs one operation against the credential authority.
///
/// The environment is EMPTY. A process holding account tokens is given nothing
/// from this one's environment — no proxy, no home, no credentials of any kind.
pub fn invoke_authority(
    admission: &Admission,
    binding: &AuthorityBinding,
    operation: &str,
) -> Result<Value, &'static str> {
    invoke_authority_request(admission, binding, operation, None, None)
}

fn build_authority_request(
    binding: &AuthorityBinding,
    operation: &str,
    account_ref: Option<&str>,
    payload: Option<&Value>,
) -> Value {
    let mut request = serde_json::Map::new();
    request.insert("operation".into(), json!(operation));
    binding.write_into(&mut request);
    if let Some(account_ref) = account_ref {
        request.insert("accountRef".into(), json!(account_ref));
    }
    if let Some(payload) = payload {
        request.insert("payload".into(), payload.clone());
    }
    Value::Object(request)
}

pub fn invoke_authority_request(
    admission: &Admission,
    binding: &AuthorityBinding,
    operation: &str,
    account_ref: Option<&str>,
    request_payload: Option<&Value>,
) -> Result<Value, &'static str> {
    let payload =
        build_authority_request(binding, operation, account_ref, request_payload).to_string();

    let mut command = Command::new(&admission.executable_path);
    command
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    codevalanche_platform::launch::hide_console(&mut command);
    let result = run_command_bounded(&mut command, payload.as_bytes(), MAX_STDOUT_BYTES, REQUEST_TIMEOUT)
        .map_err(|error| match error {
            BoundedProcessError::Spawn => UNAVAILABLE,
            BoundedProcessError::Timeout => TIMEOUT,
            BoundedProcessError::Io => INVALID_RESPONSE,
        })?;
    if result.stdout.len() > MAX_STDOUT_BYTES {
        return Err(INVALID_RESPONSE);
    }

    let response: Value =
        serde_json::from_slice(result.stdout.as_slice().trim_ascii()).map_err(|_| INVALID_RESPONSE)?;
    if !response.get("ok").is_some_and(Value::is_boolean) {
        return Err(INVALID_RESPONSE);
    }
    // A non-zero exit that still claims success is not a success.
    if result.exit_code != Some(0) && response.get("ok") == Some(&json!(true)) {
        return Err(INVALID_RESPONSE);
    }
    Ok(response)
}

pub(crate) struct BoundedProcessOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
}

pub(crate) enum BoundedProcessError {
    Spawn,
    Io,
    Timeout,
}

/// The same total deadline bounds stdin, stdout, process exit, and a limited reap.
pub(crate) fn run_command_bounded(
    command: &mut Command,
    stdin_frame: &[u8],
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<BoundedProcessOutput, BoundedProcessError> {
    let mut child = command.spawn().map_err(|_| BoundedProcessError::Spawn)?;
    let deadline = Instant::now() + timeout;
    let cleanup_budget = std::cmp::min(timeout / 10, Duration::from_millis(100));
    let work_deadline = deadline - cleanup_budget;
    let Some(mut stdin) = child.stdin.take() else {
        terminate_child_bounded(&mut child, deadline);
        return Err(BoundedProcessError::Io);
    };
    let Some(stdout) = child.stdout.take() else {
        terminate_child_bounded(&mut child, deadline);
        return Err(BoundedProcessError::Io);
    };
    let (write_sender, write_receiver) = std::sync::mpsc::channel();
    let frame = stdin_frame.to_vec();
    std::thread::spawn(move || {
        let _ = write_sender.send(stdin.write_all(&frame).is_ok());
    });
    let (read_sender, read_receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout
            .take(max_stdout_bytes as u64 + 1)
            .read_to_end(&mut bytes)
            .map(|_| bytes);
        let _ = read_sender.send(result);
    });
    let mut wrote = None;
    let mut output = None;
    let mut exit_code = None;
    loop {
        if wrote.is_none() {
            match write_receiver.try_recv() {
                Ok(value) => wrote = Some(value),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => wrote = Some(false),
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
            }
        }
        if output.is_none() {
            match read_receiver.try_recv() {
                Ok(value) => output = Some(value),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    terminate_child_bounded(&mut child, deadline);
                    return Err(BoundedProcessError::Io);
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
            }
        }
        if exit_code.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => exit_code = Some(status.code()),
                Ok(None) => {}
                Err(_) => {
                    terminate_child_bounded(&mut child, deadline);
                    return Err(BoundedProcessError::Io);
                }
            }
        }
        if wrote == Some(false) || output.as_ref().is_some_and(Result::is_err) {
            terminate_child_bounded(&mut child, deadline);
            return Err(BoundedProcessError::Io);
        }
        if wrote == Some(true) && output.is_some() && exit_code.is_some() {
            return Ok(BoundedProcessOutput {
                exit_code: exit_code.expect("checked above"),
                stdout: output.expect("checked above").map_err(|_| BoundedProcessError::Io)?,
            });
        }
        if Instant::now() >= work_deadline {
            terminate_child_bounded(&mut child, deadline);
            return Err(BoundedProcessError::Timeout);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn terminate_child_bounded(child: &mut Child, deadline: Instant) {
    let _ = child.kill();
    loop {
        if !matches!(child.try_wait(), Ok(None)) || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

// ---------------------------------------------------------------------------
// The listAccounts projection
// ---------------------------------------------------------------------------

/// Copies one account record into the declared shape.
///
/// A COPY of an allow-list, never a filter of the original: a filter has to know
/// every field it must remove, and forgets the one added last week. Anything
/// missing or wrongly typed becomes `null` rather than being carried through.
fn project_account(account: &Value, active_ref: Option<&str>) -> Option<Value> {
    let account_ref = account
        .get("accountRef")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())?;
    let text = |key: &str| match account.get(key).and_then(Value::as_str) {
        Some(value) => json!(value),
        None => Value::Null,
    };
    let projected = json!({
        "accountRef": account_ref,
        "active": Some(account_ref) == active_ref,
        "userId": text("userId"),
        "tenantId": text("tenantId"),
        "displayName": text("displayName"),
        "email": text("email"),
        "avatarUrl": text("avatarUrl"),
        "roles": account
            .get("roles")
            .and_then(Value::as_array)
            .map(|roles| roles.iter().filter(|role| role.is_string()).cloned().collect::<Vec<_>>())
            .unwrap_or_default(),
        "created": account.get("created") == Some(&json!(true)),
        "lastOnlineAuthAt": text("lastOnlineAuthAt"),
    });
    // `ACCOUNT_FIELDS` is the declared allow-list, so it is checked against what
    // was actually built rather than left as a comment that could drift from it.
    debug_assert!(
        projected
            .as_object()
            .is_some_and(|fields| fields.len() == ACCOUNT_FIELDS.len() + 1
                && ACCOUNT_FIELDS
                    .iter()
                    .all(|field| fields.contains_key(*field))),
        "the account projection no longer matches its declared fields"
    );
    Some(projected)
}

/// `listAccounts`. Turns the store's answer into the renderer's shape.
pub fn project_account_list(listed: &Value) -> Value {
    if listed.get("ok") != Some(&json!(true))
        || !listed.get("accounts").is_some_and(Value::is_array)
    {
        return json!({
            "ok": false,
            "reason": listed
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or(STORE_UNAVAILABLE),
            "activeAccountRef": Value::Null,
            "accounts": [],
        });
    }
    let declared_active = listed.get("activeAccountRef").and_then(Value::as_str);
    let accounts: Vec<Value> = listed
        .get("accounts")
        .and_then(Value::as_array)
        .map(|accounts| {
            accounts
                .iter()
                .filter_map(|account| project_account(account, declared_active))
                .collect()
        })
        .unwrap_or_default();
    // An active ref naming an account that is not in the list is dropped: the UI
    // would otherwise show a selection that does not exist.
    let active = declared_active.filter(|active| {
        accounts
            .iter()
            .any(|account| account["accountRef"].as_str() == Some(active))
    });
    json!({
        "ok": true,
        "activeAccountRef": match active {
            Some(active) => json!(active),
            None => Value::Null,
        },
        "accounts": accounts,
    })
}

// ---------------------------------------------------------------------------
// The authority
// ---------------------------------------------------------------------------

/// Why each unported operation refuses. Distinct per operation so a renderer
/// learns which capability is missing rather than that the group is unwired.
/// Publishes an `accountAuth.onState` frame, scoped to the Studio window.
pub type StateSink = Arc<dyn Fn(Value) + Send + Sync>;

pub fn null_state_sink() -> StateSink {
    Arc::new(|_frame| {})
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountAuthCapabilities {
    pub accounts: &'static str,
    pub signup: bool,
    pub google: bool,
    pub apple: bool,
    pub github: bool,
    pub local_fallback: bool,
}

impl AccountAuthCapabilities {
    fn to_value(&self) -> Value {
        json!({
            "accounts": self.accounts,
            "signup": self.signup,
            "google": self.google,
            "apple": self.apple,
            "github": self.github,
            "localFallback": self.local_fallback,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthProgress {
    Exchanging,
    Admitting,
}

impl AuthProgress {
    fn phase(self) -> &'static str {
        match self {
            Self::Exchanging => "exchanging",
            Self::Admitting => "admitting",
        }
    }
}

#[derive(Debug, Clone)]
pub struct CancellationToken {
    state: Arc<AtomicU8>,
}

impl CancellationToken {
    pub fn new() -> Self {
        Self {
            state: Arc::new(AtomicU8::new(0)),
        }
    }

    pub(crate) fn cancel(&self) -> bool {
        self.state
            .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    pub fn commit(&self) -> bool {
        match self
            .state
            .compare_exchange(0, 2, Ordering::SeqCst, Ordering::SeqCst)
        {
            Ok(_) => true,
            Err(2) => true,
            Err(_) => false,
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.state.load(Ordering::SeqCst) == 1
    }
}

impl Default for CancellationToken {
    fn default() -> Self {
        Self::new()
    }
}

/// An account session established from the vault alone, before any network.
///
/// Carries no token: the user is the admission's public record and the two
/// timestamps are what the renderer's `offline` record is made of.
#[derive(Debug, Clone)]
pub struct RestoredOfflineSession {
    pub user: Value,
    /// When this session stops standing without a successful online renewal.
    pub grace_until: Option<String>,
    /// The checkpoint the grace window was measured from.
    pub last_online_auth_at: String,
}

/// The credential-bearing implementation behind the renderer-safe state
/// machine. Implementations may hold tokens; returned users and failures may
/// not. The state machine copies the public user allow-list before publishing.
pub trait AccountAuthBackend: Send + Sync {
    fn capabilities(&self) -> AccountAuthCapabilities;
    fn list_accounts(&self) -> Value;
    fn sign_in(
        &self,
        mode: &str,
        cancellation: &CancellationToken,
        progress: &mut dyn FnMut(AuthProgress),
    ) -> Result<Value, String>;
    fn sign_out(&self) -> Result<(), String>;
    fn sign_out_cancellable(&self, cancellation: &CancellationToken) -> Result<(), String> {
        if cancellation.is_cancelled() { return Err("operation_canceled".to_owned()); }
        self.sign_out()
    }
    /// Retry durable logout without restoring or restaging its old identity.
    fn resume_sign_out(&self, cancellation: &CancellationToken) -> Result<(), String> {
        self.sign_out_cancellable(cancellation)
    }
    /// Drop the desktop session this launch established, keeping the stored
    /// credential and staging no sign-out.
    ///
    /// This is not a sign-out: it is how an offline-grace session established
    /// from the local snapshot is taken back when the online chain that was
    /// meant to confirm it returns a DEFINITIVE answer. The credential stays
    /// where it is — the next boot tries again, and the user signs in from a
    /// welcome screen that says why.
    fn discard_session(&self) -> Result<(), String> { Ok(()) }
    fn discard_session_cancellable(&self, cancellation: &CancellationToken) -> Result<(), String> {
        if cancellation.is_cancelled() { return Err("operation_canceled".to_owned()); }
        self.discard_session()
    }
    fn continue_as_guest(&self) -> Result<(), String> { Ok(()) }
    fn continue_as_guest_cancellable(&self, cancellation: &CancellationToken) -> Result<(), String> {
        if cancellation.is_cancelled() { return Err("operation_canceled".to_owned()); }
        self.continue_as_guest()
    }
    /// Re-establish the account session from the credential the vault already
    /// holds, without any browser round trip. Called once at boot.
    ///
    /// `Ok(None)` is the honest answer when nothing is stored (fresh install,
    /// signed out): the shell stays on the local-owner session. `Err` keeps the
    /// stored credential untouched — a laptop that boots offline must not be
    /// signed out by a failed refresh; the next boot tries again.
    fn restore_session(&self) -> Result<Option<Value>, String> { Ok(None) }
    /// The same restore, with the offline stage reported as it lands.
    ///
    /// THE GUEST PAINT IS A LATENCY BUG, NOT A DESIGN. The online chain — a
    /// token refresh, a remote admission and a session, over two round trips to
    /// the identity provider — took 4.5–10.7 s on the owner's twelve measured
    /// boots, and the Studio is interactive long before that. Everything the
    /// shell needs to know WHO is signed in, though, is already on this disk:
    /// the vault's identity snapshot and the checkpoint of the last online
    /// authentication. `establish_offline_session` turns those into a real
    /// session the moment the vault is read, and `on_offline` publishes it, so
    /// the first paint belongs to the account. The online chain then runs and
    /// replaces it; the tenant does not change, so nothing reloads.
    fn restore_session_staged(
        &self,
        on_offline: &mut dyn FnMut(RestoredOfflineSession),
    ) -> Result<Option<Value>, String> {
        let _ = on_offline;
        self.restore_session()
    }
    /// Restore activation must honor a later Guest/logout choice. Backends
    /// with credential side effects check this token at their commit boundary.
    fn restore_session_cancellable(
        &self,
        cancellation: &CancellationToken,
        on_offline: &mut dyn FnMut(RestoredOfflineSession),
    ) -> Result<Option<Value>, String> {
        if cancellation.is_cancelled() { return Err("operation_canceled".to_owned()); }
        self.restore_session_staged(on_offline)
    }
    fn switch_account(
        &self,
        account_ref: &str,
        progress: &mut dyn FnMut(AuthProgress),
    ) -> Result<Value, String>;
    fn switch_account_cancellable(&self, account_ref: &str, cancellation: &CancellationToken, progress: &mut dyn FnMut(AuthProgress)) -> Result<Value, String> {
        if cancellation.is_cancelled() { return Err("operation_canceled".to_owned()); }
        self.switch_account(account_ref, progress)
    }
}

/// What the renderer is told this shell can do.
///
/// EVERY FLAG IS ABOUT THIS SHELL, NOT ABOUT THE OPERATOR'S CONFIG. The OIDC
/// flow, the device-code poll and the sign-out queue live in the deleted
/// `account-auth-ipc.cjs` and are not ported, so `signup` and the three brokers
/// are FALSE here: a `true` would draw a button whose click reaches
/// `accountAuth.start` and is refused.
///
/// `accounts: "disabled"` says the same thing in the field the renderer
/// actually branches on. `LoginModal` reads it as "this host has no native
/// account broker" and sends Continue-with-Email to the sidecar's own web
/// sign-in route instead of through the bridge — a path that works — rather
/// than into a refusal. It is the honest answer for a shell with no broker, and
/// it is the only field any renderer reads.
///
/// `localFallback: true` is the one capability this shell really has, and it is
/// not a claim about a feature to come: `bootstrap` already mints the
/// local-owner session and `proxy` already attaches it to every request, which
/// is why the running app says "Guest" in the sidebar today. Reporting it false
/// was what removed "Continue as Guest" from the welcome screen and left a
/// fresh profile with no way into the application at all.
fn local_capabilities() -> AccountAuthCapabilities {
    AccountAuthCapabilities {
        accounts: "disabled",
        signup: false,
        google: false,
        apple: false,
        github: false,
        local_fallback: true,
    }
}

fn state_value(
    phase: &str,
    mode: Option<&str>,
    error_code: Option<&str>,
    user: Value,
    capabilities: &AccountAuthCapabilities,
) -> Value {
    json!({
        "phase": phase,
        "mode": mode,
        "errorCode": error_code,
        "user": user,
        "offline": Value::Null,
        "capabilities": capabilities.to_value(),
    })
}

/// Copy the public identity allow-list. A backend answer is never filtered in
/// place: a newly added token field therefore cannot cross by default.
fn project_public_user(user: &Value) -> Value {
    let text = |key: &str| match user.get(key).and_then(Value::as_str) {
        Some(value) => json!(value),
        None => Value::Null,
    };
    json!({
        "userId": text("userId"),
        "tenantId": text("tenantId"),
        "displayName": text("displayName"),
        "email": text("email"),
        "avatarUrl": text("avatarUrl"),
        "roles": user
            .get("roles")
            .and_then(Value::as_array)
            .map(|roles| roles.iter().filter(|role| role.is_string()).cloned().collect::<Vec<_>>())
            .unwrap_or_default(),
        "issuer": text("issuer"),
        "created": user.get("created") == Some(&json!(true)),
    })
}

pub struct AccountAuthConfig {
    /// The credential authority executable, when one is staged.
    pub executable_path: Option<PathBuf>,
    pub binding: AuthorityBinding,
    /// Credential-bearing work. `None` is the honest guest-only shell.
    pub backend: Option<Arc<dyn AccountAuthBackend>>,
    /// Publishes `accountAuth.onState`. The renderer records the guest choice
    /// and reloads from the SUBSCRIPTION, not from `skip`'s return value, so a
    /// skip that does not publish leaves the welcome screen spinning forever.
    pub state_sink: StateSink,
}

impl AccountAuthConfig {
    pub fn unavailable() -> Self {
        Self {
            executable_path: None,
            binding: AuthorityBinding::default(),
            backend: None,
            state_sink: null_state_sink(),
        }
    }

    pub fn with_backend(backend: Arc<dyn AccountAuthBackend>, state_sink: StateSink) -> Self {
        Self {
            executable_path: None,
            binding: AuthorityBinding::default(),
            backend: Some(backend),
            state_sink,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OperationKind {
    Interactive,
    AccountSwitch,
}

#[derive(Clone)]
struct Operation {
    generation: u64,
    kind: OperationKind,
    cancellation: CancellationToken,
}

struct Machine {
    state: Value,
    state_generation: u64,
    operation: Option<Operation>,
    entry_choice: Option<&'static str>,
    guest_this_launch: bool,
    /// This launch proved the logout cleanup complete (vault and pending
    /// record cleared), so a Guest chosen from Welcome may become durable.
    logout_settled: bool,
    /// A Cancel that landed while the resumed logout cleanup held a committed
    /// token: honoured by that operation once the cleanup returns (#119).
    deferred_cancel: Option<u64>,
}

#[derive(Default)]
struct PublicationQueue {
    frames: std::collections::VecDeque<(u64, Value)>,
    draining: bool,
}

struct StatePublisher {
    machine: std::sync::Weak<Mutex<Machine>>,
    sink: StateSink,
    queue: Mutex<PublicationQueue>,
}

impl StatePublisher {
    fn publish(self: &Arc<Self>, state: Value) {
        let Some(machine) = self.machine.upgrade() else { return; };
        let generation = {
            let Ok(machine) = machine.lock() else { return; };
            if machine.state != state { return; }
            machine.state_generation
        };
        let start = {
            let Ok(mut queue) = self.queue.lock() else { return; };
            queue.frames.push_back((generation, state));
            if queue.draining { false } else { queue.draining = true; true }
        };
        if start {
            let publisher = Arc::clone(self);
            std::thread::spawn(move || publisher.drain());
        }
    }

    fn drain(&self) {
        loop {
            let next = {
                let Ok(mut queue) = self.queue.lock() else { return; };
                match queue.frames.pop_front() {
                    Some(frame) => frame,
                    None => { queue.draining = false; return; }
                }
            };
            let current = self.machine.upgrade().is_some_and(|machine| {
                machine.lock().map(|machine| machine.state_generation == next.0).unwrap_or(false)
            });
            // One drainer orders in-progress delivery before every newer frame.
            // Queued obsolete generations are dropped; sink calls hold no lock
            // and never run on a native mutation or command thread.
            if current { (self.sink)(next.1); }
        }
    }
}

// Public onboarding preference, stored with the native profile rather than a
// web origin whose port changes across launches. It contains no identity.
fn entry_choice_path(binding: &AuthorityBinding) -> Option<PathBuf> {
    (!binding.user_data_path.is_empty()).then(|| Path::new(&binding.user_data_path).join("account-entry-choice.json"))
}

fn read_entry_choice(binding: &AuthorityBinding) -> Option<&'static str> {
    let bytes = std::fs::read(entry_choice_path(binding)?).ok()?;
    if bytes.len() > 1024 { return None; }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    if value["version"] != json!(1) { return None; }
    match value["choice"].as_str()? {
        "guest" => Some("guest"),
        "account" => Some("account"),
        "welcome" => Some("welcome"),
        _ => None,
    }
}

fn save_entry_choice(binding: &AuthorityBinding, choice: &'static str) -> Result<(), String> {
    let Some(path) = entry_choice_path(binding) else { return Ok(()); };
    let save = || -> std::io::Result<()> {
        let parent = path.parent().expect("profile preference parent");
        std::fs::create_dir_all(parent)?;
        codevalanche_fs_journal::atomic::replace_file(&path, json!({ "version": 1, "choice": choice }).to_string().as_bytes())
            .map_err(std::io::Error::other)
    };
    save().map_err(|_| "account_choice_store_unavailable".to_owned())
}

// Owner 11 Oct 2026: Guest is permanent until an explicit sign-in. Logout
// cleanup that is proven complete turns a Guest chosen from Welcome durable.
fn settle_logout(machine: &mut Machine, binding: &AuthorityBinding) {
    machine.logout_settled = true;
    if machine.guest_this_launch && machine.entry_choice == Some("welcome")
        && save_entry_choice(binding, "guest").is_ok() {
        machine.entry_choice = Some("guest");
    }
}

pub struct AccountAuthAuthorityImpl {
    config: AccountAuthConfig,
    capabilities: AccountAuthCapabilities,
    machine: Arc<Mutex<Machine>>,
    publisher: Arc<StatePublisher>,
    next_generation: AtomicU64,
}

impl AccountAuthAuthorityImpl {
    pub fn new(config: AccountAuthConfig) -> Self {
        let capabilities = config
            .backend
            .as_ref()
            .map(|backend| backend.capabilities())
            .unwrap_or_else(local_capabilities);
        let entry_choice = read_entry_choice(&config.binding);
        let state = state_value("idle", (entry_choice == Some("guest")).then_some("skip"), None, Value::Null, &capabilities);
        let machine = Arc::new(Mutex::new(Machine { state, state_generation: 0, operation: None, entry_choice,
            guest_this_launch: false, logout_settled: false, deferred_cancel: None }));
        let publisher = Arc::new(StatePublisher { machine: Arc::downgrade(&machine), sink: Arc::clone(&config.state_sink), queue: Mutex::new(PublicationQueue::default()) });
        Self {
            config,
            capabilities,
            machine,
            publisher,
            next_generation: AtomicU64::new(0),
        }
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        match path {
            "accountAuth.start" => self.start(request.as_str().unwrap_or("signin")),
            "accountAuth.cancel" => self.cancel(),
            "accountAuth.signOut" => self.sign_out(),
            "accountAuth.switchAccount" => self.switch_account(
                request
                    .get("accountRef")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            ),
            "accountAuth.listAccounts" => {
                json!({ "ok": true, "state": self.list_accounts() })
            }
            "accountAuth.getState" => {
                let state = self.read_state();
                // Boot diagnostics: record what a late-mounted renderer actually
                // reads, without logging the user, credential or grant fields.
                crate::logging::info(
                    "account restore state read by renderer",
                    Some(json!({
                        "phase": state["phase"].as_str(),
                        "offline": state["offline"]["active"].as_bool().unwrap_or(false),
                    })),
                );
                json!({ "ok": true, "state": state })
            }
            "accountAuth.skip" => self.continue_without_account(),
            "accountAuth.onState" => json!({ "ok": true, "state": self.read_state() }),
            _ => json!({ "ok": false, "error": "account_auth_not_implemented" }),
        }
    }

    fn read_state(&self) -> Value {
        self.machine
            .lock()
            .map(|machine| machine.state.clone())
            .unwrap_or_else(|_| {
                state_value(
                    "error",
                    None,
                    Some("account_auth_state_unavailable"),
                    Value::Null,
                    &self.capabilities,
                )
            })
    }

    fn publish(&self, state: &Value) {
        self.publisher.publish(state.clone());
    }

    fn replace_state(&self, state: Value, clear_operation: bool) -> Value {
        if let Ok(mut machine) = self.machine.lock() {
            machine.state = state.clone();
            machine.state_generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
            if clear_operation {
                machine.operation = None;
            }
        }
        self.publish(&state);
        state
    }

    fn start(&self, mode: &str) -> Value {
        let Some(backend) = self.config.backend.as_ref().cloned() else {
            let state = self.replace_state(
                state_value(
                    "error",
                    None,
                    Some("accounts_disabled"),
                    Value::Null,
                    &self.capabilities,
                ),
                true,
            );
            return json!({ "ok": true, "state": state });
        };
        if self.capabilities.accounts != "configured" {
            let code = format!("accounts_{}", self.capabilities.accounts);
            let state = self.replace_state(
                state_value("error", None, Some(&code), Value::Null, &self.capabilities),
                true,
            );
            return json!({ "ok": true, "state": state });
        }
        let available = match mode {
            "signin" => true,
            "signup" => self.capabilities.signup,
            "google" => self.capabilities.google,
            "apple" => self.capabilities.apple,
            "github" => self.capabilities.github,
            _ => false,
        };
        if !available {
            let state = self.replace_state(
                state_value(
                    "error",
                    Some(mode),
                    Some("sign_in_method_unavailable"),
                    Value::Null,
                    &self.capabilities,
                ),
                true,
            );
            return json!({ "ok": true, "state": state });
        }

        self.invalidate_operation();
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let cancellation = CancellationToken::new();
        let waiting = state_value(
            "waiting_browser",
            Some(mode),
            None,
            Value::Null,
            &self.capabilities,
        );
        if let Ok(mut machine) = self.machine.lock() {
            machine.operation = Some(Operation {
                generation,
                kind: OperationKind::Interactive,
                cancellation: cancellation.clone(),
            });
            machine.state = waiting.clone();
            machine.state_generation = generation;
        }
        self.publish(&waiting);

        let machine = Arc::clone(&self.machine);
        let publisher = Arc::clone(&self.publisher);
        let capabilities = self.capabilities.clone();
        let binding = self.config.binding.clone();
        let mode = mode.to_owned();
        std::thread::spawn(move || {
            let mut progress = |next: AuthProgress| {
                let state =
                    state_value(next.phase(), Some(&mode), None, Value::Null, &capabilities);
                if write_current_state(&machine, generation, state.clone(), false) {
                    publisher.publish(state);
                }
            };
            let prepared = prepare_account_entry(&machine, generation, &binding, backend.as_ref(), &cancellation);
            let (result, cancellation) = match prepared {
                Ok(token) => (backend.sign_in(&mode, &token, &mut progress), token),
                Err(error) => (Err(error), cancellation),
            };
            if !cancellation.commit() {
                return;
            }
            let state = match result {
                Ok(user) => state_value(
                    "success",
                    Some(&mode),
                    None,
                    project_public_user(&user),
                    &capabilities,
                ),
                Err(error) => {
                    let code = valid_error_code(&error, "auth_flow_failed");
                    crate::logging::info("account sign-in failed", Some(json!({"mode": mode, "error": code})));
                    state_value("error", Some(&mode), Some(code), Value::Null, &capabilities)
                }
            };
            if write_account_choice_state(&machine, generation, state.clone(), &binding) {
                publisher.publish(state);
            }
        });

        json!({ "ok": true, "state": waiting })
    }

    /// Restore the signed-in account at boot from the stored credential.
    ///
    /// Until this existed the account session was established ONLY inside an
    /// interactive sign-in (`sign_in` → `establish_session`). The vault kept the
    /// refresh token across restarts, but nothing read it at boot, so every
    /// launch came up as Guest on the local-owner session and the user had to
    /// sign in again (owner, 0.2.7049, 2026-09-08). The restore runs off the
    /// main thread: the renderer keeps painting Guest until `success` is
    /// published, then `useCodevalancheSession` re-reads the session.
    ///
    /// Registered as a cancellable operation so an interactive `start` that
    /// races it wins: `invalidate_operation` cancels this one and its result
    /// is dropped at `commit`. When nothing is stored, or the refresh fails,
    /// the state stays `idle` and nothing is published — the welcome screen
    /// is already what the renderer shows for `idle`.
    ///
    /// A durable Guest choice declines the restore (owner, 11 Oct 2026): every
    /// boot stays on the same local Guest until an explicit sign-in, and the
    /// stored credential is kept for that sign-in.
    pub fn restore_at_boot(&self) {
        self.restore_stored_session(RestoreTrigger::Boot);
    }

    /// The same restore, run again because the sidecar this session was
    /// established against has been REPLACED.
    ///
    /// H95 (owner's installed 0.2.7774, 22 Sep 09:27–09:29). The supervisor's
    /// restart works — `main.log` shows `sidecar restarted by request` and the
    /// workspace comes back — but the account session did not survive it. The
    /// desktop session is a signed cookie NAMING AN ENTRY IN THE SIDECAR'S OWN
    /// MEMORY (`supabaseDesktopAccount.ts`: `globalThis.__supabaseDesktopTokens`,
    /// read by `verifySupabaseDesktopSession`, which throws
    /// `account_session_expired` when it finds none). The cookie outlives a
    /// restart — it is signed with the per-install secret on disk and the
    /// shell's jar still holds it — and the entry does not, because it never
    /// left the process that died. So the new sidecar answered
    /// `401 central-account-session-expired` to everything: 21 times across the
    /// three automatic restarts, and 109 times in the 55 s after the manual one,
    /// when the window navigated to `/studio` and landed on the sign-in page.
    ///
    /// Nothing new is stored and no secret is handed anywhere: this runs the
    /// boot's own refresh → admit → session chain against the process that is
    /// answering NOW, which is what puts the entry back. `restoring` is
    /// published exactly as at boot, which is how the renderer recovers both
    /// cases — the store publishes the `restoring` status only when no identity
    /// is on screen (`codevalancheSessionStore.ts`, `applyShellRestoring`), so a
    /// Studio that stayed up during an automatic restart is not disturbed, and
    /// the `success` frame that follows makes every reader re-read the session.
    ///
    /// ONE DIFFERENCE FROM THE BOOT, AND IT IS DELIBERATE: `Ok(None)` — nothing
    /// stored — publishes nothing here. At boot that answer is news, and the
    /// welcome screen is waiting for it. After a restart it is not: the boot
    /// already settled that this machine holds no credential, and publishing
    /// `idle` would announce a sign-out (`announceCodevalancheSessionSignOut`)
    /// to a Guest whose local-owner session is still perfectly good.
    pub fn restore_after_backend_restart(&self) {
        self.restore_stored_session(RestoreTrigger::BackendRestart);
    }

    fn restore_stored_session(&self, trigger: RestoreTrigger) {
        // EVERY WAY OUT OF THIS FUNCTION LEAVES A LINE IN `main.log`.
        //
        // Follow-up 2 (0.2.7776): the restart path did not run, and the only
        // evidence available on the reference system was the ABSENCE of a log
        // line — which is equally consistent with "it ran and declined". A
        // restore that does nothing now says why, so the next EXE verification
        // can tell "never called" from "called and refused" without a debugger.
        let declined = |reason: &'static str| {
            crate::logging::info(
                "account session restore declined",
                Some(json!({ "trigger": trigger.as_str(), "reason": reason })),
            );
        };
        let Some(backend) = self.config.backend.as_ref().cloned() else {
            declined("no_account_backend");
            return;
        };
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let cancellation = CancellationToken::new();
        let entry_choice;
        {
            let Ok(mut machine) = self.machine.lock() else {
                declined("state_unavailable");
                return;
            };
            if machine.operation.is_some() {
                declined("operation_in_flight");
                return;
            }
            // A durable Guest choice keeps every boot and restart on the same
            // local Guest; the saved credential stays for an explicit sign-in.
            if machine.guest_this_launch || machine.entry_choice == Some("guest") {
                declined("explicit_guest_choice");
                return;
            }
            entry_choice = machine.entry_choice;
            if self.capabilities.accounts != "configured" && entry_choice != Some("welcome") {
                declined("accounts_not_configured");
                return;
            }
            machine.operation = Some(Operation {
                generation,
                kind: OperationKind::AccountSwitch,
                cancellation: cancellation.clone(),
            });
        }
        let machine = Arc::clone(&self.machine);
        let publisher = Arc::clone(&self.publisher);
        let capabilities = self.capabilities.clone();

        if entry_choice == Some("welcome") {
            // Logout intent survives even a failed initial pending-vault write.
            // Retry cleanup only: never stage an offline or online identity.
            let binding = self.config.binding.clone();
            std::thread::spawn(move || {
                let result = backend.resume_sign_out(&cancellation);
                if result.is_ok() {
                    if let Ok(mut machine) = machine.lock() { settle_logout(&mut machine, &binding); }
                }
                let state = state_value("idle", None,
                    result.err().as_ref().map(|_| "sign_out_incomplete"), Value::Null, &capabilities);
                if write_current_state(&machine, generation, state.clone(), true) {
                    publisher.publish(state);
                }
            });
            return;
        }

        // THE IN-FLIGHT FRAME, PUBLISHED BEFORE THE THREAD STARTS.
        //
        // The restore is fired before the window navigates to `/studio`, so the
        // chrome routinely mounts while it is still running and cannot be
        // assumed to have been subscribed when it began. Writing the phase into
        // the state as well as pushing it down the subscription gives a
        // late-mounting renderer the same answer from `getState`: identity not
        // yet known. Measured on the reference system, that window is 3.7–10.7 s
        // of Studio painted for the Guest tenant with the account's model
        // preference not applied (12 boots, `main.log`, 2026-09-11).
        //
        // It is published synchronously so that when this returns the state
        // already says a restore is running — a renderer that reads a moment
        // later can never see `idle` and conclude nothing is coming.
        //
        // NOT FOR A SIDECAR RESTART, and the reason is the arm that publishes
        // nothing. `restoring` is a PROMISE that an answer is coming: the
        // session store turns it into the `restoring` status whenever no
        // identity is on screen, and the restart restore is allowed to finish
        // silently when the vault holds nothing (see
        // `restore_after_backend_restart`). A promise nobody keeps is a spinner
        // that never stops, so the restart path publishes its OUTCOME and
        // nothing before it — the Studio that is already up keeps its identity,
        // and the sign-in page keeps the screen the user can act on until
        // `success` arrives and every reader re-reads the session.
        if trigger == RestoreTrigger::Boot {
            let restoring = state_value(
                "restoring",
                Some("restore"),
                None,
                Value::Null,
                &capabilities,
            );
            if write_current_state(&machine, generation, restoring.clone(), false) {
                publisher.publish(restoring);
            }
        }

        std::thread::spawn(move || {
            // THE OFFLINE STAGE, PUBLISHED THE MOMENT THE VAULT IS READ.
            //
            // The identity is on this disk; only the confirmation is on the
            // network. The staged frame is a full `success` — the renderer has
            // a real, signed session behind it — carrying the `offline` record
            // so the chrome can say the account has not been re-verified yet.
            // It deliberately does NOT clear the operation: the online frame
            // below is still coming and replaces it.
            let staged: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
            let (result, attempt) = {
                let staged = Arc::clone(&staged);
                let machine = Arc::clone(&machine);
                let publisher = Arc::clone(&publisher);
                let capabilities = capabilities.clone();
                let mut on_offline = move |restored: RestoredOfflineSession| {
                    let mut state = state_value(
                        "success",
                        Some("restore"),
                        None,
                        project_public_user(&restored.user),
                        &capabilities,
                    );
                    state["offline"] = json!({
                        "active": true,
                        "graceUntil": restored.grace_until,
                        "lastOnlineAuthAt": restored.last_online_auth_at,
                    });
                    if restored.grace_until.is_none() { state["offline"]["unlimited"] = json!(true); }
                    if write_current_state(&machine, generation, state.clone(), false) {
                        if let Ok(mut slot) = staged.lock() {
                            *slot = Some(state.clone());
                        }
                        crate::logging::info(
                            "account session restored from the local snapshot",
                            Some(json!({ "trigger": trigger.as_str() })),
                        );
                        publisher.publish(state);
                    }
                };
                run_restore_attempts(
                    backend.as_ref(),
                    &cancellation,
                    RESTORE_RETRY_PAUSE,
                    &mut on_offline,
                )
            };
            let staged = staged.lock().ok().and_then(|slot| slot.clone());
            if cancellation.is_cancelled() {
                return;
            }
            match result {
                Ok(Some(user)) => {
                    crate::logging::info(
                        "account session restored",
                        Some(json!({ "attempts": attempt, "trigger": trigger.as_str() })),
                    );
                    let state = state_value(
                        "success",
                        Some("restore"),
                        None,
                        project_public_user(&user),
                        &capabilities,
                    );
                    if write_current_state(&machine, generation, state.clone(), true) {
                        publisher.publish(state);
                    }
                }
                Ok(None) if trigger == RestoreTrigger::BackendRestart => {
                    crate::logging::info(
                        "account session restore found no stored credential",
                        Some(json!({ "trigger": trigger.as_str(), "attempts": attempt })),
                    );
                    // NOTHING STORED IS NOT NEWS AFTER A RESTART. At boot this
                    // arm below tells a chrome holding its first paint that no
                    // identity is coming. After a sidecar restart the boot has
                    // already said so, and publishing `idle` here would reach
                    // `announceCodevalancheSessionSignOut` — signing a Guest out
                    // of a local-owner session the restart never touched. The
                    // operation is released and the state is left where it was.
                    release_operation(&machine, generation);
                }
                Ok(None) => {
                    // Nothing stored is not a failure, but it IS an answer: the
                    // chrome is holding its first paint on the `restoring`
                    // frame above and has to learn that no identity is coming.
                    crate::logging::info(
                        "account session restore found no stored credential",
                        Some(json!({ "trigger": trigger.as_str(), "attempts": attempt })),
                    );
                    let state =
                        state_value("idle", (entry_choice == Some("guest")).then_some("skip"), None, Value::Null, &capabilities);
                    if write_current_state(&machine, generation, state.clone(), true) {
                        publisher.publish(state);
                    }
                }
                Err(error)
                    if staged.is_some()
                        && restore_failure_is_transient(valid_error_code(&error, "restore_failed")) =>
                {
                    // AN OFFLINE SESSION OUTRANKS A NETWORK THAT IS AWAY — AND
                    // ONLY THAT. The user is signed in, there is a real session
                    // behind the frame already published, and a transport that
                    // did not answer is exactly what the grace window is for.
                    // Publishing the error frame here would take a working,
                    // signed-in Studio back to the welcome screen because a
                    // refresh timed out.
                    //
                    // The split is lane V's fail-fast list, used the other way
                    // round: the codes a second attempt can plausibly clear are
                    // the codes grace may cover. Everything else is the account
                    // service SAYING something about this credential, and is
                    // handled by the arm below.
                    //
                    // The operation is cleared so an interactive sign-in is not
                    // blocked; the wall-clock renewal deadline keeps trying,
                    // and `CODEVALANCHE_ACCOUNTS_OFFLINE_GRACE_DAYS` remains the
                    // bound on how long this may go on.
                    let code = valid_error_code(&error, "restore_failed");
                    crate::logging::info(
                        "account session renewal deferred; the offline session stands",
                        Some(json!({
                            "attempts": attempt,
                            "error": code,
                            "transient": restore_failure_is_transient(code),
                            "trigger": trigger.as_str(),
                        })),
                    );
                    write_current_state(&machine, generation, staged.unwrap_or_default(), true);
                }
                Err(error) => {
                    // A DEFINITIVE ANSWER ENDS AN OFFLINE SESSION. The grant
                    // refused, a subject that does not match, an email no
                    // longer verified: each is the account service answering
                    // about THIS credential, and no amount of grace may outlive
                    // it. The session established from the local snapshot is
                    // destroyed before the failure frame goes out, so the
                    // welcome screen is never sitting on top of a session the
                    // API would still honour. The credential itself stays —
                    // the next boot tries again and the user signs in with a
                    // reason on screen.
                    if staged.is_some() {
                        let code = valid_error_code(&error, "restore_failed");
                        let discarded = backend.discard_session_cancellable(&cancellation);
                        crate::logging::info(
                            "offline account session ended by a definitive answer",
                            Some(json!({
                                "error": code,
                                "discarded": discarded.is_ok(),
                            })),
                        );
                    }
                    // THE FAILURE IS PUBLISHED, NOT SWALLOWED. A restore that
                    // gives up used to leave the state `idle` and publish
                    // nothing, so the renderer kept the Guest tenant it had
                    // read first with no signal at all — and the focus refresh
                    // could not repair it, because no session cookie was ever
                    // established. The typed frame lets the chrome show the
                    // signed-out state it already has for a failed sign-in.
                    let code = valid_error_code(&error, "restore_failed");
                    crate::logging::info(
                        "account session restore failed; stored credential kept",
                        Some(json!({
                            "attempts": attempt,
                            "error": code,
                            "transient": restore_failure_is_transient(code),
                            "trigger": trigger.as_str(),
                        })),
                    );
                    let state = state_value(
                        "error",
                        Some("restore"),
                        Some(code),
                        Value::Null,
                        &capabilities,
                    );
                    if write_current_state(&machine, generation, state.clone(), true) {
                        publisher.publish(state);
                    }
                }
            }
        });
    }

    fn invalidate_operation(&self) {
        if let Ok(mut machine) = self.machine.lock() {
            if let Some(operation) = machine.operation.take() {
                operation.cancellation.cancel();
            }
        }
    }

    fn cancel(&self) -> Value {
        // Keep the interactive mode so idle after Cancel is distinct from logout.
        let outcome = self.machine.lock().ok().and_then(|mut machine| {
            let phase = machine.state.get("phase").and_then(Value::as_str).map(str::to_owned);
            let mode = machine.state.get("mode").and_then(Value::as_str).map(str::to_owned);
            let operation = machine.operation.as_ref().filter(|operation| {
                operation.kind == OperationKind::Interactive
                    && matches!(phase.as_deref(), Some("waiting_browser" | "exchanging" | "admitting"))
            })?.clone();
            let cancelled_now = if operation.cancellation.cancel() {
                true
            } else if phase.as_deref() == Some("waiting_browser") && machine.entry_choice == Some("welcome") {
                // Cleanup owns a committed token; its worker settles this cancel.
                machine.deferred_cancel = Some(operation.generation);
                false
            } else {
                return None;
            };
            let state = state_value("idle", mode.as_deref(), None, Value::Null, &self.capabilities);
            // Commit under the same lock as cancellation: a concurrent logout
            // must not lose its newer operation or its idle/null announcement.
            machine.state = state.clone();
            machine.state_generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
            if cancelled_now { machine.operation = None; }
            Some(state)
        });
        let Some(state) = outcome else {
            return json!({ "ok": true, "state": self.read_state() });
        };
        self.publish(&state);
        json!({ "ok": true, "state": state })
    }

    fn sign_out(&self) -> Value {
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let cancellation = CancellationToken::new();
        let preference;
        if let Ok(mut machine) = self.machine.lock() {
            if let Some(operation) = machine.operation.take() { operation.cancellation.cancel(); }
            preference = save_entry_choice(&self.config.binding, "welcome");
            // Keep the in-memory intent even when its durable write failed.
            machine.entry_choice = Some("welcome");
            machine.guest_this_launch = false;
            machine.logout_settled = false;
            machine.operation = Some(Operation { generation, kind: OperationKind::AccountSwitch, cancellation: cancellation.clone() });
        } else { return json!({ "ok": false, "error": "account_auth_state_unavailable" }); }
        let result = self
            .config
            .backend
            .as_ref()
            .map(|backend| backend.sign_out_cancellable(&cancellation))
            .unwrap_or(Ok(()));
        let error = (preference.is_err() || result.is_err()).then(|| "sign_out_incomplete".to_owned());
        // Only a durable Welcome plus a completed cleanup lets Guest replace it.
        if error.is_none() {
            if let Ok(mut machine) = self.machine.lock() { settle_logout(&mut machine, &self.config.binding); }
        }
        let state = state_value(
                "idle",
                None,
                error.as_deref(),
                Value::Null,
                &self.capabilities,
            );
        if !write_current_state(&self.machine, generation, state.clone(), true) {
            return json!({ "ok": true, "state": self.read_state() });
        }
        self.publish(&state);
        json!({ "ok": true, "state": state })
    }

    fn switch_account(&self, account_ref: &str) -> Value {
        let Some(backend) = self.config.backend.as_ref() else {
            let state = self.replace_state(
                state_value(
                    "error",
                    Some("switch"),
                    Some("account_switch_unavailable"),
                    Value::Null,
                    &self.capabilities,
                ),
                true,
            );
            return json!({ "ok": true, "state": state });
        };
        let listed = backend.list_accounts();
        let exists = listed
            .get("accounts")
            .and_then(Value::as_array)
            .is_some_and(|accounts| {
                accounts.iter().any(|account| {
                    account.get("accountRef").and_then(Value::as_str) == Some(account_ref)
                })
            });
        if !exists {
            let reason = if listed.get("ok") == Some(&json!(true)) {
                "account_not_found"
            } else {
                listed
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(|reason| valid_error_code(reason, "account_store_unavailable"))
                    .unwrap_or("account_store_unavailable")
            };
            let state = self.replace_state(
                state_value(
                    "error",
                    Some("switch"),
                    Some(reason),
                    Value::Null,
                    &self.capabilities,
                ),
                true,
            );
            return json!({ "ok": true, "state": state });
        }

        self.invalidate_operation();
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let cancellation = CancellationToken::new();
        let admitting = state_value(
            "admitting",
            Some("switch"),
            None,
            Value::Null,
            &self.capabilities,
        );
        if let Ok(mut machine) = self.machine.lock() {
            machine.operation = Some(Operation {
                generation,
                kind: OperationKind::AccountSwitch,
                cancellation: cancellation.clone(),
            });
            machine.state = admitting.clone();
            machine.state_generation = generation;
        }
        self.publish(&admitting);
        let mut progress = |_next: AuthProgress| {};
        let result = prepare_account_entry(&self.machine, generation, &self.config.binding, backend.as_ref(), &cancellation)
            .and_then(|token| backend.switch_account_cancellable(account_ref, &token, &mut progress));
        let state = match result {
            Ok(user) => state_value(
                "success",
                Some("switch"),
                None,
                project_public_user(&user),
                &self.capabilities,
            ),
            Err(error) => state_value(
                "error",
                Some("switch"),
                Some(valid_error_code(&error, "account_switch_failed")),
                Value::Null,
                &self.capabilities,
            ),
        };
        if write_account_choice_state(&self.machine, generation, state.clone(), &self.config.binding) {
            self.publish(&state);
        }
        json!({ "ok": true, "state": state })
    }

    /// "Continue as Guest": run on the local-owner session and say so.
    ///
    /// NOTHING IS ESTABLISHED HERE, WHICH IS THE POINT. Electron's version had
    /// to mint the local session cookie and install it into the Chromium
    /// session; this shell already did that at boot — `bootstrap` holds the jar
    /// and `proxy` attaches it to every request the webview makes. So the local
    /// session this reports is the one the application is ALREADY running on,
    /// not one this call brings into being. No account credential is created,
    /// the token store is not touched, and the state carries no user.
    ///
    /// The state is published on the subscription as well as returned, because
    /// `LoginModal` records the guest choice and reloads from its `onState`
    /// handler and NOT from this return value.
    ///
    /// The choice is PERMANENT (owner, 11 Oct 2026): `guest` is persisted and
    /// every later boot declines the restore until an explicit sign-in. Chosen
    /// while a sign-in is in flight, Guest cancels it and wins (#119, as the
    /// Codex CLI picker does).
    fn continue_without_account(&self) -> Value {
        let generation = self.next_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let cancellation = CancellationToken::new();
        {
            let Ok(mut machine) = self.machine.lock() else {
                return json!({ "ok": false, "error": "account_auth_skip_unavailable" });
            };
            if let Some(operation) = machine.operation.take() { operation.cancellation.cancel(); }
            // The operation fences restart admission while cleanup is running.
            // A durable preference is committed only after cleanup succeeds.
            machine.operation = Some(Operation {
                generation,
                kind: OperationKind::AccountSwitch,
                cancellation: cancellation.clone(),
            });
        }
        let result = self.config.backend.as_ref()
            .map(|backend| backend.continue_as_guest_cancellable(&cancellation)).unwrap_or(Ok(()));
        let (state, error) = {
            let Ok(mut machine) = self.machine.lock() else {
                return json!({ "ok": false, "error": "account_auth_skip_unavailable" });
            };
            if machine.operation.as_ref().map(|op| op.generation) != Some(generation) {
                return json!({ "ok": true, "state": machine.state.clone() });
            }
            // Local Guest may remain usable while logout cleanup is pending.
            // Welcome must survive boot until that cleanup actually completes;
            // after that, Guest is durable like any other Guest choice.
            let choice = if machine.entry_choice == Some("welcome") && !machine.logout_settled { "welcome" } else { "guest" };
            let error = result.and_then(|_| save_entry_choice(&self.config.binding, choice)).err()
                .map(|code| valid_error_code(&code, "account_auth_skip_unavailable").to_owned());
            if error.is_none() {
                machine.entry_choice = Some(choice);
                machine.guest_this_launch = true;
            }
            let state = state_value(if error.is_some() { "error" } else { "success" }, Some("skip"),
                error.as_deref().map(|code| valid_error_code(code, "account_auth_skip_unavailable")), Value::Null, &self.capabilities);
            machine.state = state.clone();
            machine.state_generation = generation;
            machine.operation = None;
            (state, error)
        };
        // The BARE state, not `{ state }`. Electron's preload delivered
        // `(_event, state) => callback(state)` and `LoginModal.handleState`
        // reads `state.phase` off what it is handed; a wrapper would make every
        // frame look like an unknown phase.
        self.publish(&state);
        match error {
            Some(_) => json!({ "ok": false, "error": "account_auth_skip_unavailable" }),
            None => json!({ "ok": true, "state": state }),
        }
    }

    fn list_accounts(&self) -> Value {
        if let Some(backend) = self.config.backend.as_ref() {
            return backend.list_accounts();
        }
        let refuse = |reason: &str| {
            json!({
                "ok": false,
                "reason": reason,
                "activeAccountRef": Value::Null,
                "accounts": [],
            })
        };
        let Some(executable) = self.config.executable_path.as_deref() else {
            return refuse(UNAVAILABLE);
        };
        let admission = match admit(executable) {
            Ok(admission) => admission,
            Err(code) => return refuse(code),
        };
        match invoke_authority(&admission, &self.config.binding, "list") {
            Ok(listed) => project_account_list(&listed),
            Err(code) => refuse(code),
        }
    }
}

/// How many times the boot restore tries before giving the boot up as offline.
const RESTORE_ATTEMPTS: u32 = 3;
/// The pause between boot-restore attempts.
const RESTORE_RETRY_PAUSE: std::time::Duration = std::time::Duration::from_secs(20);

/// The restore failures that a second attempt can plausibly clear, and nothing
/// else.
///
/// EVERY OTHER CODE FAILS FAST. The loop used to retry any `Err`, so a boot
/// that met a client/protocol refusal spent 67 s and 75 s asking three times
/// for the same answer (owner's `main.log`, 2026-09-09T07:38:14Z and
/// 10:58:52Z, both `{"attempts":3,"error":"exchange_invalid"}`). The sidecar
/// already separates the two classes — `network_error` / `idp_unavailable` at
/// `lib/desktop/runtime-shared/account-auth.cjs:797` and `:818` against
/// `exchange_invalid` at `:823` — and the Rust broker adds `sidecar_unreachable`
/// for a transport failure or timeout against a sidecar that is not up yet.
///
/// The list is an ALLOW-LIST on purpose. An unrecognised code is treated as
/// permanent, which costs a boot that could have recovered one retry and gains
/// every boot a typed failure frame the renderer can act on instead of a
/// silent Guest; `invalid_grant`, `offline_snapshot_invalid` and
/// `credential_store_unavailable` are all in that class and none of them is
/// fixed by waiting 20 s.
///
/// `account_store_unavailable` and `credential_store_unavailable` joined the
/// list when the boot restore stopped reporting a store it could not read as
/// "no account on this machine" (see `restore_session`). Both describe a vault
/// that did not answer THIS TIME — the credential authority is a child process
/// launched into a boot that Defender is still walking — and neither says
/// anything about the credential itself, which is exactly the shape a second
/// attempt clears.
const TRANSIENT_RESTORE_ERRORS: &[&str] = &[
    // The account admission endpoint reports this with HTTP 503. It says
    // nothing about credential validity; preserve the bounded offline session.
    "account_status_unavailable",
    "sidecar_unreachable",
    "network_error",
    "idp_unavailable",
    "account_store_unavailable",
    "credential_store_unavailable",
];

pub(super) fn restore_failure_is_transient(error: &str) -> bool {
    TRANSIENT_RESTORE_ERRORS.contains(&error)
}

/// The boot-restore attempt loop.
///
/// A boot is the one moment the network is routinely not there yet; three tries
/// a short pause apart cover a Wi-Fi that associates after the app is up,
/// without keeping a thread alive for minutes. The pause is a parameter so the
/// suite can prove the retry discipline without sleeping a minute.
fn run_restore_attempts(
    backend: &dyn AccountAuthBackend,
    cancellation: &CancellationToken,
    pause: Duration,
    on_offline: &mut dyn FnMut(RestoredOfflineSession),
) -> (Result<Option<Value>, String>, u32) {
    let mut result = backend.restore_session_cancellable(cancellation, on_offline);
    let mut attempt = 1u32;
    while attempt < RESTORE_ATTEMPTS && !cancellation.is_cancelled() {
        let Err(error) = result.as_ref() else { break };
        if !restore_failure_is_transient(error) {
            break;
        }
        std::thread::sleep(pause);
        if cancellation.is_cancelled() { break; }
        attempt += 1;
        result = backend.restore_session_cancellable(cancellation, on_offline);
    }
    (result, attempt)
}

/// Why the stored session is being re-established.
///
/// The chain is the same either way — refresh, admit, session — and so is every
/// frame it publishes. The trigger is carried so `main.log` says which of the
/// two happened (a boot restore and a restore caused by a sidecar restart are
/// different incidents and used to be indistinguishable), and so the one arm
/// that must behave differently can: see `restore_after_backend_restart`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RestoreTrigger {
    Boot,
    BackendRestart,
}

impl RestoreTrigger {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Boot => "boot",
            Self::BackendRestart => "backend-restart",
        }
    }
}

/// Release the restore's operation slot WITHOUT touching the published state.
///
/// The one caller is the arm that has nothing to say (see
/// `restore_after_backend_restart`). Leaving the operation in place would block
/// every later restore and an interactive sign-in with it, so an arm that
/// publishes nothing still has to hand the slot back — and only if it is still
/// holding it, which is the same generation check `write_current_state` makes.
fn release_operation(machine: &Arc<Mutex<Machine>>, generation: u64) {
    let Ok(mut machine) = machine.lock() else {
        return;
    };
    if machine
        .operation
        .as_ref()
        .map(|operation| operation.generation)
        == Some(generation)
    {
        machine.operation = None;
    }
}

fn write_current_state(
    machine: &Arc<Mutex<Machine>>,
    generation: u64,
    state: Value,
    clear_operation: bool,
) -> bool {
    let Ok(mut machine) = machine.lock() else {
        return false;
    };
    if machine
        .operation
        .as_ref()
        .map(|operation| operation.generation)
        != Some(generation)
    {
        return false;
    }
    machine.state = state;
    machine.state_generation = generation;
    if clear_operation {
        machine.operation = None;
    }
    true
}

fn write_account_choice_state(
    machine: &Arc<Mutex<Machine>>,
    generation: u64,
    state: Value,
    binding: &AuthorityBinding,
) -> bool {
    let Ok(mut machine) = machine.lock() else { return false; };
    if machine.operation.as_ref().map(|operation| operation.generation) != Some(generation) {
        return false;
    }
    if state["phase"] == json!("success") {
        // A preference write failure must not undo an established account.
        if save_entry_choice(binding, "account").is_err() {
            crate::logging::info("account entry preference could not be saved", None);
        }
        machine.entry_choice = Some("account");
        machine.guest_this_launch = false;
    }
    machine.state = state;
    machine.state_generation = generation;
    machine.operation = None;
    true
}

fn prepare_account_entry(machine: &Arc<Mutex<Machine>>, generation: u64, binding: &AuthorityBinding,
    backend: &dyn AccountAuthBackend, cancellation: &CancellationToken) -> Result<CancellationToken, String> {
    {
        let machine = machine.lock().map_err(|_| "account_auth_state_unavailable".to_owned())?;
        if machine.operation.as_ref().map(|op| op.generation) != Some(generation) { return Err("operation_canceled".into()); }
        if machine.entry_choice != Some("welcome") { return Ok(cancellation.clone()); }
        // Check persistence before destructive cleanup; repair a failed initial
        // Welcome write without revoking the intent.
        save_entry_choice(binding, "welcome")?;
    }
    let cleaned = backend.resume_sign_out(cancellation);
    let mut machine = machine.lock().map_err(|_| "account_auth_state_unavailable".to_owned())?;
    if cleaned.is_ok() { settle_logout(&mut machine, binding); }
    // #119: the Cancel recorded during the committed cleanup wins here, before
    // a fresh token exists and before any browser is opened. `cancel` already
    // published idle; releasing the fence leaves the worker nothing to publish.
    if machine.deferred_cancel == Some(generation) {
        machine.deferred_cancel = None;
        if machine.operation.as_ref().map(|op| op.generation) == Some(generation) { machine.operation = None; }
        return Err("operation_canceled".into());
    }
    cleaned?;
    if machine.operation.as_ref().map(|op| op.generation) != Some(generation) || cancellation.is_cancelled() {
        return Err("operation_canceled".into());
    }
    save_entry_choice(binding, "account")?;
    machine.entry_choice = Some("account");
    // Logout commits its cleanup token. The next interactive flow needs a
    // fresh cancellable token, installed only by the still-current operation.
    let token = CancellationToken::new();
    if let Some(operation) = machine.operation.as_mut() {
        operation.cancellation = token.clone();
    }
    Ok(token)
}

fn valid_error_code<'a>(candidate: &'a str, fallback: &'a str) -> &'a str {
    let valid = !candidate.is_empty()
        && candidate.len() <= 256
        && candidate.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_:-".contains(&byte)
        });
    if valid {
        candidate
    } else {
        fallback
    }
}


// Test responsibilities are kept separate while preserving every native test name.
#[cfg(test)]
mod tests {
    include!("account_auth_tests/credential_boundaries.rs");
    include!("account_auth_tests/guest_restore.rs");
    include!("account_auth_tests/guest_repair.rs");
}
