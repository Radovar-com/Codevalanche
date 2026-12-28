//! Native port of the Codex thread store
//! (`lib/desktop/chat/codevalancheDesktopCodexThreadStore.ts`).
//!
//! One identity-bound JSON document, `codex-threads.json`, in the desktop
//! profile. A record maps workspace + conversation + binding to the Codex
//! thread id the native app-server issued. The binding is made only of opaque
//! digests and public ids (connection, driver, credential-scope fingerprint,
//! model, CODEX_HOME digest) so the file never carries a secret or a path.
//!
//! Ported byte-exact (frozen answers: `codex_threads/node.json`):
//! path resolution, binding derivation (+ connection id and the two
//! credential-scope producers), document parse/normalize (v2, legacy v1 and
//! the pre-rename `creator.*` names), lookup/refusals, `read` with the
//! verified-refresh / model-switch rules, `upsert` (record replacement and
//! checkpoint preservation), quarantine of unreadable JSON, and the atomic
//! staged write (temp in `.tmp-private` when it is a real directory, else
//! beside the store; create-new + fsync + rename + best-effort dir fsync),
//! plus delete / checkout / restore / application-context update.
//!
//! Not ported: upsert's explicit usage-checkpoint / application-context
//! arguments (the production caller never passes them), the persist-proof
//! registry, and the native producers of the identity itself
//! (auth-file inspection, stat-derived seal); see `ThreadIdentity`.
use crate::{AgentError, AgentResult};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

mod node_compat;
use node_compat::{join, normalize_absolute_path, quarantine, write_document};
pub use node_compat::{is_absolute, iso_millis, js_trim, resolve};

pub const STORE_FORMAT: &str = "codevalanche.desktop.codex_threads.v2";
const STORE_FORMAT_LEGACY: &str = "codevalanche.desktop.codex_threads.v1";
const STORE_FORMAT_PRE_RENAME_LEGACY: &str = "creator.desktop.codex_threads.v1";
const STORE_FORMAT_PRE_RENAME: &str = "creator.desktop.codex_threads.v2";
const CREDENTIAL_FINGERPRINT_DOMAIN: &str =
    "codevalanche.desktop.codex_thread_store/credential-scope/v1";
const CODEX_HOME_ID_DOMAIN: &str = "codevalanche.desktop.codex_thread_store/codex-home/v1";
const USAGE_FORMAT: &str = "codevalanche.codex_cli.usage_checkpoint.v1";
const USAGE_ACCEPTED_FORMATS: [&str; 4] = [
    "codevalanche.codex_cli.usage_checkpoint.v1",
    "codevalanche.codex_sdk.usage_checkpoint.v1",
    "creator.codex_cli.usage_checkpoint.v1",
    "creator.codex_sdk.usage_checkpoint.v1",
];
const STORE_FILE_NAME: &str = "codex-threads.json";
const PRIVATE_STAGING_DIRECTORY_NAME: &str = ".tmp-private";
const WRITE_REFUSAL_LABEL: &str = "Native harness state file";

pub const ERR_INVALID_FORMAT: &str = "codevalanche_desktop_codex_thread_store_invalid_format";
pub const ERR_INVALID_IDENTITY: &str = "codevalanche_desktop_codex_thread_store_invalid_identity";
/// Not a Node string: the code under which a refused contained write is
/// reported (Node throws a bare `Error` whose message is kept verbatim here).
pub const ERR_WRITE_REFUSED: &str = "codevalanche_desktop_codex_thread_store_write_refused";

/// Node's `CODEVALANCHE_PROVIDER_DRIVER_IDS` (`lib/ai/providerIdentity.ts`).
const DRIVER_IDS: [&str; 15] = [
    "openai", "codex", "anthropic", "anthropic-cli", "gemini", "deepseek", "grok", "zai",
    "zai-plan", "moonshot", "meta", "openrouter", "creator-local", "lmstudio", "openai-compatible-local",
];

/// Process-wide mutation queue, as Node's module-level `storeMutationTail`.
static MUTATION: Mutex<()> = Mutex::new(());

// ------------------------------------------------------------------ identity

/// `CodevalancheAccountIdentity` as the thread store consumes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountIdentity {
    /// Persisted driver spelling; resolved through the persisted alias table.
    pub driver_id: String,
    /// Named account (`Some`, possibly empty) or the unnamed account (`None`).
    pub account_ref: Option<String>,
    /// Opaque rotation scope; only its digest is persisted.
    pub credential_scope: String,
}

/// `CodevalancheDesktopCodexThreadIdentity`: what a caller must name before it
/// may claim a persisted thread. Node produces it in
/// `lib/desktop/codevalancheDesktopCodexRuntimeIdentity.ts`:
/// - subscription (`deriveCodevalancheDesktopCodexRuntimeIdentity`, :138):
///   driver `codex`, account_ref = auth.json account id, credential_scope =
///   [`subscription_credential_scope`], codex_home = resolved CODEX_HOME;
/// - api key (`deriveCodevalancheDesktopCodexApiKeyRuntimeIdentity`, :90):
///   driver `openai`, account_ref `None`, credential_scope =
///   [`api_key_credential_scope`] of OPENAI_API_KEY, codex_home =
///   `<user data>/codex-api-key-homes/<that scope>`;
/// - local engine (:110): registered continuity driver or `creator-local`,
///   account_ref `None`, credential_scope from the local home binding.
/// model_id is the run's selected model, verbatim.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadIdentity {
    pub account: AccountIdentity,
    pub model_id: String,
    pub codex_home: String,
    /// A managed connection's id (`cvconn_...`): the run's thread belongs to it,
    /// not to the id derived from the driver and scope.
    pub connection_id: Option<String>,
}

/// `CodevalancheDesktopCodexThreadBinding`: the derived, non-invertible
/// identity persisted beside a thread id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadBinding {
    pub connection_id: String,
    pub driver_id: String,
    pub credential_fingerprint: String,
    pub model_id: String,
    pub codex_home_id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ThreadRecord {
    pub workspace_id: String,
    pub conversation_id: String,
    pub binding: Option<ThreadBinding>,
    pub thread_id: String,
    /// Normalized usage checkpoint object, already in its persisted shape.
    pub usage_checkpoint: Option<Value>,
    /// Normalized application-context checkpoint object.
    pub application_context: Option<Value>,
    pub updated_at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Absent,
    UnboundRecord,
    UnclaimedIdentity,
    IdentityMismatch,
}
impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::Absent => "absent",
            Refusal::UnboundRecord => "unbound_record",
            Refusal::UnclaimedIdentity => "unclaimed_identity",
            Refusal::IdentityMismatch => "identity_mismatch",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Lookup {
    pub stored: Vec<ThreadRecord>,
    pub resumable: Option<ThreadRecord>,
    pub refusal: Option<Refusal>,
}

/// Flags of `readCodevalancheDesktopCodexThreadRecord`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReadOptions {
    pub require_bound_identity: bool,
    pub allow_verified_model_switch: bool,
}
impl ReadOptions {
    /// Exactly what the production Node caller passes
    /// (`app/api/codevalanche-desktop/agent/_externalHarnessRuntime.ts:629`).
    pub fn native_run(identity: &ThreadIdentity) -> Self {
        Self {
            require_bound_identity: true,
            allow_verified_model_switch: true,
        }
    }
}

// ------------------------------------------------------------------ store env

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathFlavor {
    Posix,
    Windows,
}
impl PathFlavor {
    pub fn native() -> Self {
        if cfg!(windows) { PathFlavor::Windows } else { PathFlavor::Posix }
    }
    fn sep(self) -> char {
        if self == PathFlavor::Windows { '\\' } else { '/' }
    }
}

/// The environment Node's `CodevalancheDesktopCodexThreadStoreEnv` reads,
/// plus the host facts Node takes from `process.platform` / `os.homedir()`.
#[derive(Clone, Debug)]
pub struct StoreEnv {
    pub vars: BTreeMap<String, String>,
    /// Node `process.platform` spelling: `win32`, `darwin`, `linux`, ...
    pub platform: String,
    pub flavor: PathFlavor,
    pub homedir: Option<String>,
}
impl StoreEnv {
    pub fn native(vars: BTreeMap<String, String>) -> Self {
        let platform = match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            other => other,
        };
        #[allow(deprecated)]
        let homedir = std::env::home_dir().map(|p| p.to_string_lossy().into_owned());
        Self { vars, platform: platform.into(), flavor: PathFlavor::native(), homedir }
    }
    fn var(&self, name: &str) -> Option<&str> {
        self.vars.get(name).map(String::as_str)
    }
}

/// `resolveCodevalancheDesktopCodexThreadStorePath`.
pub fn resolve_store_path(env: &StoreEnv) -> Option<String> {
    let f = env.flavor;
    if let Some(explicit) = normalize_absolute_path(env.var("CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH"), f) {
        return Some(explicit);
    }
    if let Some(dir) = normalize_absolute_path(env.var("CODEVALANCHE_DESKTOP_USER_DATA_DIR"), f) {
        return Some(join(f, &dir, &[STORE_FILE_NAME]));
    }
    let platform_dir = if let Some(local) = normalize_absolute_path(env.var("LOCALAPPDATA"), f) {
        join(f, &local, &["CodevalancheDesktop"])
    } else if let Some(app) = normalize_absolute_path(env.var("APPDATA"), f) {
        join(f, &app, &["CodevalancheDesktop"])
    } else {
        let home = normalize_absolute_path(env.var("HOME"), f)
            .or_else(|| normalize_absolute_path(env.var("USERPROFILE"), f))
            .unwrap_or_else(|| env.homedir.clone().unwrap_or_default());
        match env.platform.as_str() {
            "darwin" => join(f, &home, &["Library", "Application Support", "Codevalanche Desktop"]),
            _ => join(f, &home, &[".creator-desktop"]),
        }
    };
    Some(join(f, &platform_dir, &[STORE_FILE_NAME]))
}

// ------------------------------------------------------------------ derivation

/// `deriveCodevalancheDesktopCodexThreadBinding`, with Node's host path rules.
pub fn derive_binding(identity: &ThreadIdentity) -> Option<ThreadBinding> {
    derive_binding_for(identity, PathFlavor::native())
}

pub fn derive_binding_for(identity: &ThreadIdentity, flavor: PathFlavor) -> Option<ThreadBinding> {
    let driver_id = resolve_persisted_driver_id(&identity.account.driver_id)?;
    let credential_scope = js_trim(&identity.account.credential_scope);
    if credential_scope.is_empty() {
        return None;
    }
    let model_id = js_trim(&identity.model_id);
    if model_id.is_empty() {
        return None;
    }
    let codex_home_id = codex_home_id(&identity.codex_home, flavor)?;
    if identity.connection_id.as_deref().is_some_and(|id| !is_native_connection_id(id)) {
        return None;
    }
    Some(ThreadBinding {
        connection_id: identity.connection_id.clone().unwrap_or_else(|| connection_id(driver_id, identity.account.account_ref.as_deref())),
        driver_id: driver_id.into(),
        credential_fingerprint: digest32(CREDENTIAL_FINGERPRINT_DOMAIN, credential_scope),
        model_id: model_id.into(),
        codex_home_id,
    })
}

/// `deriveCodevalancheProviderConnection(...).connectionId` for an account
/// binding (`lib/ai/codevalancheProviderConnectionDerivation.ts`).
pub fn connection_id(driver_id: &str, account_ref: Option<&str>) -> String {
    let mut hash = Sha256::new();
    hash.update("creator-provider-connection/v1 ");
    hash.update(driver_id);
    hash.update(" ");
    hash.update(if account_ref.is_none() { "unnamed" } else { "named" });
    hash.update(" ");
    hash.update(account_ref.unwrap_or(""));
    hex(&hash.finalize())[..32].to_string()
}

/// The api-key route's credential scope: sha256 hex of the selected
/// OPENAI_API_KEY value (`captureCodevalancheDesktopRunEnvironmentCredential`).
pub fn api_key_credential_scope(api_key: &str) -> String {
    hex(&Sha256::digest(api_key.as_bytes()))
}

/// The subscription route's credential scope
/// (`fingerprintCodevalancheDesktopCodexCliSourceAuthority`): sha256 hex of
/// `JSON.stringify([accountId, sha256(auth.json bytes), fileIdentity, homeIdentity])`.
pub fn subscription_credential_scope(
    account_id: &str,
    auth_sha256: &str,
    file_identity: &str,
    codex_home_identity: &str,
) -> String {
    let text = serde_json::to_string(&[account_id, auth_sha256, file_identity, codex_home_identity])
        .expect("string array serializes");
    hex(&Sha256::digest(text.as_bytes()))
}

/// `codevalancheDesktopCodexCliFileIdentity`: Node `lstat(..., {bigint})`
/// fields joined with `:`.
pub fn file_identity(dev: u128, ino: u128, size: u128, mode: u128, mtime_ns: i128, ctime_ns: i128, birthtime_ns: i128) -> String {
    format!("{dev}:{ino}:{size}:{mode}:{mtime_ns}:{ctime_ns}:{birthtime_ns}")
}

/// `codevalancheDesktopCodexCliDirectoryIdentity`.
pub fn directory_identity(dev: u128, ino: u128, mode: u128, birthtime_ns: i128) -> String {
    format!("{dev}:{ino}:{mode}:{birthtime_ns}")
}

/// `deriveCodevalancheDesktopCodexThreadHomeId`: the digest the store records
/// for a home, for comparing homes without paths (separate history).
pub fn home_id(codex_home: &str) -> Option<String> {
    codex_home_id(codex_home, PathFlavor::native())
}

/// `readCodevalancheDesktopCodexThreadHomeIds`: the home digests the store
/// recorded for one conversation's bound threads.
pub fn home_ids(env: &StoreEnv, workspace_id: &str, conversation_id: &str) -> AgentResult<std::collections::BTreeSet<String>> {
    let Some(store_path) = resolve_store_path(env) else {
        return Ok(Default::default());
    };
    let doc = load_document(Path::new(&store_path))?;
    Ok(find_records(&doc.records, workspace_id, conversation_id)
        .into_iter()
        .filter_map(|record| record.binding.map(|binding| binding.codex_home_id))
        .filter(|id| !id.is_empty())
        .collect())
}

fn codex_home_id(codex_home: &str, flavor: PathFlavor) -> Option<String> {
    let trimmed = js_trim(codex_home);
    if trimmed.is_empty() || !is_absolute(trimmed, flavor) {
        return None;
    }
    let resolved = resolve(trimmed, flavor).replace('\\', "/");
    let value = if flavor == PathFlavor::Windows { resolved.to_lowercase() } else { resolved };
    Some(digest32(CODEX_HOME_ID_DOMAIN, &value))
}

fn digest32(domain: &str, value: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(domain);
    hash.update("\u{0}");
    hash.update(value);
    hex(&hash.finalize())[..32].to_string()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn resolve_persisted_driver_id(value: &str) -> Option<&'static str> {
    let trimmed = js_trim(value);
    if let Some(id) = DRIVER_IDS.iter().find(|id| **id == trimmed) {
        return Some(id);
    }
    match trimmed {
        "claude-cli" => Some("anthropic-cli"),
        "codevalanche-local" => Some("creator-local"),
        _ => None,
    }
}

// ------------------------------------------------------------------ read

/// `lookupCodevalancheDesktopCodexThreadRecords`.
pub fn lookup(
    env: &StoreEnv,
    workspace_id: &str,
    conversation_id: &str,
    identity: Option<&ThreadIdentity>,
    require_bound_identity: bool,
) -> AgentResult<Lookup> {
    let store_path = resolve_store_path(env);
    let claimed = require_claimed_binding(identity, env.flavor)?;
    let Some(store_path) = store_path else {
        return Ok(Lookup { stored: vec![], resumable: None, refusal: Some(Refusal::Absent) });
    };
    let doc = load_document(Path::new(&store_path))?;
    let stored = find_records(&doc.records, workspace_id, conversation_id);
    Ok(resolve_lookup(stored, claimed.as_ref(), require_bound_identity))
}

/// `readCodevalancheDesktopCodexThreadRecord`. The production caller uses
/// [`ReadOptions::native_run`]; a native fork reads its source conversation
/// the same way (`planCodevalancheCodexNativeFork` → `threadStore.read`).
pub fn read(
    env: &StoreEnv,
    workspace_id: &str,
    conversation_id: &str,
    identity: Option<&ThreadIdentity>,
    options: ReadOptions,
) -> AgentResult<Option<ThreadRecord>> {
    let found = lookup(env, workspace_id, conversation_id, identity, options.require_bound_identity)?;
    if !options.allow_verified_model_switch {
        return Ok(found.resumable);
    }
    let Some(claimed) = identity.and_then(|i| derive_binding_for(i, env.flavor)) else {
        return Ok(None);
    };
    let mut candidates: Vec<(f64, ThreadRecord)> = found
        .stored
        .into_iter()
        .filter(|record| {
            record.binding.as_ref().is_some_and(|b| {
                b.driver_id == claimed.driver_id
                    && b.connection_id == claimed.connection_id
                    && b.codex_home_id == claimed.codex_home_id
            })
        })
        .map(|record| (iso_millis(&record.updated_at).map(|ms| ms as f64).unwrap_or(f64::NAN), record))
        .collect();
    // Stable descending sort; a NaN comparator result keeps order, as in V8.
    candidates.sort_by(|left, right| {
        let delta = right.0 - left.0;
        if delta > 0.0 {
            std::cmp::Ordering::Greater
        } else if delta < 0.0 {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Equal
        }
    });
    Ok(candidates.into_iter().next().map(|(_, record)| record))
}

// ------------------------------------------------------------------ upsert

/// `upsertCodevalancheDesktopCodexThreadRecord` with `usageCheckpoint` and
/// `applicationContext` left undefined (what the production caller passes):
/// both are kept from the record this one replaces when it is the same thread.
/// `now` defaults to the current time as `Date#toISOString`.
/// `Ok(None)` is Node's `null` (unusable keys or thread id; nothing written).
pub fn upsert(
    env: &StoreEnv,
    workspace_id: &str,
    conversation_id: &str,
    thread_id: &str,
    identity: Option<&ThreadIdentity>,
    now: Option<&str>,
) -> AgentResult<Option<ThreadRecord>> {
    let claimed = require_claimed_binding(identity, env.flavor)?;
    let store_path = resolve_store_path(env);
    let workspace_id = js_trim(workspace_id);
    let conversation_id = js_trim(conversation_id);
    let thread_id = js_trim(thread_id);
    let Some(store_path) = store_path else { return Ok(None) };
    if workspace_id.is_empty() || conversation_id.is_empty() || thread_id.is_empty() {
        return Ok(None);
    }
    let _guard = MUTATION.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = Path::new(&store_path);
    let doc = load_document(path)?;
    if doc.unreadable {
        quarantine(path)?;
    }
    let siblings = find_records(&doc.records, workspace_id, conversation_id);
    let binding = claimed.or_else(|| {
        let same: Vec<_> = siblings.iter().filter(|r| r.thread_id == thread_id).collect();
        if same.len() == 1 { same[0].binding.clone() } else { None }
    });
    let key = binding_key(binding.as_ref());
    let existing = siblings.iter().find(|r| binding_key(r.binding.as_ref()) == key);
    let same_thread = existing.filter(|r| r.thread_id == thread_id);
    let next = ThreadRecord {
        workspace_id: workspace_id.into(),
        conversation_id: conversation_id.into(),
        binding,
        thread_id: thread_id.into(),
        usage_checkpoint: same_thread.and_then(|r| r.usage_checkpoint.clone()),
        application_context: same_thread.and_then(|r| r.application_context.clone()),
        updated_at: match now {
            Some(now) if !now.is_empty() => now.into(),
            _ => chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        },
    };
    let records = replace_record(&doc.records, &next);
    write_document(path, &records)?;
    Ok(Some(next))
}

// ------------------------------------------------------------------ other mutations

pub const ERR_INVALID_APPLICATION_CONTEXT: &str =
    "codevalanche_desktop_codex_thread_store_invalid_application_context";

/// `updateCodevalancheDesktopCodexThreadApplicationContext` (the production
/// caller's `writeApplicationContext`). `Some(checkpoint)` sets it on the
/// exact still-owned mapping; `None` clears it from every mapping of that
/// native thread under the same account/home.
pub fn update_application_context(
    env: &StoreEnv,
    workspace_id: &str,
    conversation_id: &str,
    thread_id: &str,
    identity: &ThreadIdentity,
    application_context: Option<&Value>,
) -> AgentResult<bool> {
    let claimed = require_claimed_binding(Some(identity), env.flavor)?;
    let store_path = resolve_store_path(env);
    let context = match application_context {
        None => None,
        Some(value) => Some(normalize_application_context(value).ok_or_else(|| {
            AgentError::new(400, ERR_INVALID_APPLICATION_CONTEXT, ERR_INVALID_APPLICATION_CONTEXT)
        })?),
    };
    let (Some(store_path), Some(claimed)) = (store_path, claimed) else { return Ok(false) };
    let _guard = MUTATION.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = Path::new(&store_path);
    let doc = load_document(path)?;
    let stored = find_records(&doc.records, workspace_id, conversation_id);
    let Some(existing) = resolve_lookup(stored, Some(&claimed), true).resumable else { return Ok(false) };
    if existing.thread_id != thread_id || doc.unreadable {
        return Ok(false);
    }
    let records = if let Some(context) = context {
        replace_record(&doc.records, &ThreadRecord { application_context: Some(context), ..existing })
    } else {
        doc.records
            .iter()
            .map(|candidate| {
                let owned = candidate.thread_id == thread_id
                    && candidate.binding.as_ref().is_some_and(|b| {
                        b.driver_id == claimed.driver_id
                            && b.connection_id == claimed.connection_id
                            && b.codex_home_id == claimed.codex_home_id
                    });
                ThreadRecord {
                    application_context: if owned { None } else { candidate.application_context.clone() },
                    ..candidate.clone()
                }
            })
            .collect()
    };
    write_document(path, &records)?;
    Ok(true)
}

/// `deleteCodevalancheDesktopCodexThreadRecord`: a named identity deletes
/// exactly its own record; no identity forgets the whole conversation.
pub fn delete(
    env: &StoreEnv,
    workspace_id: &str,
    conversation_id: &str,
    identity: Option<&ThreadIdentity>,
) -> AgentResult<bool> {
    let claimed = require_claimed_binding(identity, env.flavor)?;
    let store_path = resolve_store_path(env);
    let (workspace_id, conversation_id) = (js_trim(workspace_id), js_trim(conversation_id));
    let Some(store_path) = store_path else { return Ok(false) };
    if workspace_id.is_empty() || conversation_id.is_empty() {
        return Ok(false);
    }
    let claimed_key = identity.map(|_| binding_key(claimed.as_ref()));
    let _guard = MUTATION.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = Path::new(&store_path);
    let doc = load_document(path)?;
    if doc.unreadable {
        quarantine(path)?;
    }
    let records: Vec<ThreadRecord> = doc
        .records
        .iter()
        .filter(|r| {
            r.workspace_id != workspace_id
                || r.conversation_id != conversation_id
                || claimed_key.as_ref().is_some_and(|key| binding_key(r.binding.as_ref()) != *key)
        })
        .cloned()
        .collect();
    if records.len() == doc.records.len() {
        return Ok(false);
    }
    write_document(path, &records)?;
    Ok(true)
}

/// `checkoutCodevalancheDesktopCodexThreadRecord`: retire the one record this
/// identity could resume, only when it still names `thread_id`.
pub fn checkout(
    env: &StoreEnv,
    workspace_id: &str,
    conversation_id: &str,
    thread_id: &str,
    identity: Option<&ThreadIdentity>,
    require_bound_identity: bool,
) -> AgentResult<bool> {
    let claimed = require_claimed_binding(identity, env.flavor)?;
    let store_path = resolve_store_path(env);
    let (workspace_id, conversation_id, thread_id) = (js_trim(workspace_id), js_trim(conversation_id), js_trim(thread_id));
    let Some(store_path) = store_path else { return Ok(false) };
    if workspace_id.is_empty() || conversation_id.is_empty() || thread_id.is_empty() {
        return Ok(false);
    }
    let _guard = MUTATION.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = Path::new(&store_path);
    let doc = load_document(path)?;
    if doc.unreadable {
        quarantine(path)?;
    }
    let stored = find_records(&doc.records, workspace_id, conversation_id);
    let Some(existing) = resolve_lookup(stored, claimed.as_ref(), require_bound_identity).resumable else {
        return Ok(false);
    };
    if existing.thread_id != thread_id {
        return Ok(false);
    }
    let existing_key = binding_key(existing.binding.as_ref());
    let records: Vec<ThreadRecord> = doc
        .records
        .iter()
        .filter(|r| {
            r.workspace_id != workspace_id
                || r.conversation_id != conversation_id
                || binding_key(r.binding.as_ref()) != existing_key
        })
        .cloned()
        .collect();
    write_document(path, &records)?;
    Ok(true)
}

/// `restoreCodevalancheDesktopCodexThreadRecord`: re-persist a record exactly
/// as it was read, binding included. `record` is its persisted JSON shape.
pub fn restore(env: &StoreEnv, record: &Value) -> AgentResult<bool> {
    let store_path = resolve_store_path(env);
    let (Some(store_path), Some(record)) = (store_path, normalize_record(record, true)) else {
        return Ok(false);
    };
    let _guard = MUTATION.lock().unwrap_or_else(|poison| poison.into_inner());
    let path = Path::new(&store_path);
    let doc = load_document(path)?;
    if doc.unreadable {
        quarantine(path)?;
    }
    write_document(path, &replace_record(&doc.records, &record))?;
    Ok(true)
}

// ------------------------------------------------------------------ document

struct Document {
    records: Vec<ThreadRecord>,
    unreadable: bool,
}

fn invalid_format() -> AgentError {
    AgentError::new(500, ERR_INVALID_FORMAT, ERR_INVALID_FORMAT)
}

fn require_claimed_binding(identity: Option<&ThreadIdentity>, flavor: PathFlavor) -> AgentResult<Option<ThreadBinding>> {
    match identity {
        None => Ok(None),
        Some(identity) => derive_binding_for(identity, flavor)
            .map(Some)
            .ok_or_else(|| AgentError::new(400, ERR_INVALID_IDENTITY, ERR_INVALID_IDENTITY)),
    }
}

fn load_document(path: &Path) -> AgentResult<Document> {
    match std::fs::read(path) {
        Ok(bytes) => parse_document(&String::from_utf8_lossy(&bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(Document { records: vec![], unreadable: false })
        }
        Err(error) => Err(error.into()),
    }
}

/// `parseCodevalancheDesktopCodexThreadStoreDocument` (public for tests).
pub fn parse_document_records(text: &str) -> AgentResult<Option<Vec<ThreadRecord>>> {
    parse_document(text).map(|doc| (!doc.unreadable).then_some(doc.records))
}

fn parse_document(text: &str) -> AgentResult<Document> {
    let Ok(parsed) = serde_json::from_str::<Value>(text) else {
        return Ok(Document { records: vec![], unreadable: true });
    };
    let Some(object) = parsed.as_object() else { return Err(invalid_format()) };
    let format = object.get("format").and_then(Value::as_str);
    let legacy = matches!(format, Some(STORE_FORMAT_LEGACY | STORE_FORMAT_PRE_RENAME_LEGACY));
    let current = matches!(format, Some(STORE_FORMAT | STORE_FORMAT_PRE_RENAME));
    let Some(raw_records) = object.get("records").and_then(Value::as_array) else {
        return Err(invalid_format());
    };
    if !current && !legacy {
        return Err(invalid_format());
    }
    let records = raw_records
        .iter()
        .map(|record| normalize_record(record, !legacy))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(invalid_format)?;
    Ok(Document { records, unreadable: false })
}

fn normalize_record(value: &Value, allow_binding: bool) -> Option<ThreadRecord> {
    let raw = value.as_object()?;
    let workspace_id = string_key(raw.get("workspaceId"));
    let conversation_id = string_key(raw.get("conversationId"));
    let thread_id = string_key(raw.get("threadId"));
    if workspace_id.is_empty() || conversation_id.is_empty() || thread_id.is_empty() {
        return None;
    }
    let binding = match raw.get("binding") {
        None | Some(Value::Null) => None,
        Some(_) if !allow_binding => return None,
        Some(value) => Some(normalize_binding(value)?),
    };
    let usage_checkpoint = match raw.get("usageCheckpoint") {
        None => None,
        Some(value) => Some(normalize_usage_checkpoint(value)?),
    };
    let application_context = match raw.get("applicationContext") {
        None => None,
        Some(value) => Some(normalize_application_context(value)?),
    };
    let updated_at = match raw.get("updatedAt") {
        None => "1970-01-01T00:00:00.000Z".to_string(),
        Some(value) => {
            let text = value.as_str().map(js_trim).unwrap_or("");
            if text.is_empty() || iso_millis(text).is_none() {
                return None;
            }
            text.to_string()
        }
    };
    Some(ThreadRecord {
        workspace_id: workspace_id.into(),
        conversation_id: conversation_id.into(),
        binding,
        thread_id: thread_id.into(),
        usage_checkpoint,
        application_context,
        updated_at,
    })
}

/// `/^cvconn_<uuid v4>$/u` (`isNativeConnectionId`).
fn is_native_connection_id(value: &str) -> bool {
    let Some(uuid) = value.strip_prefix("cvconn_") else { return false };
    let lower_hex = |part: &str, len: usize| part.len() == len && part.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    let parts: Vec<&str> = uuid.split('-').collect();
    parts.len() == 5
        && lower_hex(parts[0], 8)
        && lower_hex(parts[1], 4)
        && parts[2].starts_with('4')
        && lower_hex(parts[2], 4)
        && matches!(parts[3].as_bytes().first(), Some(b'8' | b'9' | b'a' | b'b'))
        && lower_hex(parts[3], 4)
        && lower_hex(parts[4], 12)
}

fn normalize_binding(value: &Value) -> Option<ThreadBinding> {
    let raw = value.as_object()?;
    let driver_id = resolve_persisted_driver_id(raw.get("driverId")?.as_str()?)?;
    let model_id = string_key(raw.get("modelId"));
    let digest = |key: &str| {
        raw.get(key)
            .and_then(Value::as_str)
            .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
            .map(str::to_string)
    };
    if model_id.is_empty() {
        return None;
    }
    Some(ThreadBinding {
        connection_id: digest("connectionId").or_else(|| raw.get("connectionId").and_then(Value::as_str).filter(|id| is_native_connection_id(id)).map(str::to_string))?,
        driver_id: driver_id.into(),
        credential_fingerprint: digest("credentialFingerprint")?,
        model_id: model_id.into(),
        codex_home_id: digest("codexHomeId")?,
    })
}

fn normalize_usage_checkpoint(value: &Value) -> Option<Value> {
    let raw = value.as_object()?;
    let format = raw.get("format").and_then(Value::as_str)?;
    if !USAGE_ACCEPTED_FORMATS.contains(&format) {
        return None;
    }
    let input = safe_integer(raw.get("input_tokens"))?;
    let cached = safe_integer(raw.get("cached_input_tokens"))?;
    let cache_write = match raw.get("cache_write_input_tokens") {
        None => None,
        Some(value) => Some(safe_integer(Some(value))?),
    };
    let output = safe_integer(raw.get("output_tokens"))?;
    let reasoning = safe_integer(raw.get("reasoning_output_tokens"))?;
    if cached > input || reasoning > output {
        return None;
    }
    let mut out = Map::new();
    out.insert("format".into(), USAGE_FORMAT.into());
    out.insert("input_tokens".into(), input.into());
    out.insert("cached_input_tokens".into(), cached.into());
    if let Some(cache_write) = cache_write {
        out.insert("cache_write_input_tokens".into(), cache_write.into());
    }
    out.insert("output_tokens".into(), output.into());
    out.insert("reasoning_output_tokens".into(), reasoning.into());
    Some(Value::Object(out))
}

/// `Number.isSafeInteger(v) && v >= 0`, written back as an integer.
fn safe_integer(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_number()?;
    if let Some(n) = number.as_u64() {
        return (n <= 9_007_199_254_740_991).then_some(n);
    }
    let f = number.as_f64()?;
    (f.is_finite() && f.fract() == 0.0 && f >= 0.0 && f <= 9_007_199_254_740_991.0).then_some(f as u64)
}

/// `normalizeCodexApplicationContextCheckpoint`.
fn normalize_application_context(value: &Value) -> Option<Value> {
    let raw = value.as_object()?;
    let sha = |key: &str| {
        raw.get(key)
            .and_then(Value::as_str)
            .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    };
    let value_sha = sha("valueSha256")?;
    let binding_sha = sha("bindingSha256")?;
    let source = raw.get("source").and_then(Value::as_str)?;
    if source != "additional_context" && source != "legacy_composed" {
        return None;
    }
    let mut out = Map::new();
    out.insert("valueSha256".into(), value_sha.into());
    out.insert("bindingSha256".into(), binding_sha.into());
    out.insert("source".into(), source.into());
    Some(Value::Object(out))
}

impl ThreadRecord {
    /// `serializeCodevalancheDesktopCodexThreadRecord`: the persisted shape.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("workspaceId".into(), self.workspace_id.clone().into());
        out.insert("conversationId".into(), self.conversation_id.clone().into());
        out.insert(
            "binding".into(),
            match &self.binding {
                None => Value::Null,
                Some(b) => {
                    let mut binding = Map::new();
                    binding.insert("connectionId".into(), b.connection_id.clone().into());
                    binding.insert("driverId".into(), b.driver_id.clone().into());
                    binding.insert("credentialFingerprint".into(), b.credential_fingerprint.clone().into());
                    binding.insert("modelId".into(), b.model_id.clone().into());
                    binding.insert("codexHomeId".into(), b.codex_home_id.clone().into());
                    Value::Object(binding)
                }
            },
        );
        out.insert("threadId".into(), self.thread_id.clone().into());
        if let Some(usage) = &self.usage_checkpoint {
            out.insert("usageCheckpoint".into(), usage.clone());
        }
        if let Some(context) = &self.application_context {
            out.insert("applicationContext".into(), context.clone());
        }
        out.insert("updatedAt".into(), self.updated_at.clone().into());
        Value::Object(out)
    }
}

/// The exact text Node writes: `JSON.stringify(doc, null, 2) + "\n"`.
pub fn serialize_document(records: &[ThreadRecord]) -> String {
    let mut doc = Map::new();
    doc.insert("format".into(), STORE_FORMAT.into());
    doc.insert("records".into(), Value::Array(records.iter().map(ThreadRecord::to_json).collect()));
    let mut text = serde_json::to_string_pretty(&Value::Object(doc)).expect("document serializes");
    text.push('\n');
    text
}

fn find_records(records: &[ThreadRecord], workspace_id: &str, conversation_id: &str) -> Vec<ThreadRecord> {
    let workspace_id = js_trim(workspace_id);
    let conversation_id = js_trim(conversation_id);
    if workspace_id.is_empty() || conversation_id.is_empty() {
        return vec![];
    }
    records
        .iter()
        .filter(|r| r.workspace_id == workspace_id && r.conversation_id == conversation_id)
        .cloned()
        .collect()
}

fn resolve_lookup(stored: Vec<ThreadRecord>, claimed: Option<&ThreadBinding>, require_bound: bool) -> Lookup {
    if stored.is_empty() {
        return Lookup { stored, resumable: None, refusal: Some(Refusal::Absent) };
    }
    let claimed_key = binding_key(claimed);
    let found = stored.iter().find(|r| binding_key(r.binding.as_ref()) == claimed_key).cloned();
    match found {
        Some(record) if !(require_bound && record.binding.is_none()) => {
            Lookup { stored, resumable: Some(record), refusal: None }
        }
        Some(_) => Lookup { stored, resumable: None, refusal: Some(Refusal::UnboundRecord) },
        None if claimed.is_none() => Lookup { stored, resumable: None, refusal: Some(Refusal::UnclaimedIdentity) },
        None => {
            let refusal = if stored.iter().all(|r| r.binding.is_none()) {
                Refusal::UnboundRecord
            } else {
                Refusal::IdentityMismatch
            };
            Lookup { stored, resumable: None, refusal: Some(refusal) }
        }
    }
}

fn replace_record(records: &[ThreadRecord], next: &ThreadRecord) -> Vec<ThreadRecord> {
    let next_key = binding_key(next.binding.as_ref());
    let mut out = vec![next.clone()];
    out.extend(records.iter().filter(|record| {
        if record.workspace_id != next.workspace_id || record.conversation_id != next.conversation_id {
            return true;
        }
        if next.binding.is_none() {
            return false;
        }
        let key = binding_key(record.binding.as_ref());
        key != next_key && record.binding.is_some()
    }).cloned());
    out
}

fn binding_key(binding: Option<&ThreadBinding>) -> String {
    match binding {
        None => "unbound".into(),
        // The credential fingerprint is stored but not compared: a refreshed
        // token or a new key of the same connection resumes the same thread.
        Some(b) => ["bound", &b.connection_id, &b.driver_id, &b.codex_home_id, &b.model_id]
            .join("\u{0}"),
    }
}

fn string_key(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).map(js_trim).unwrap_or("")
}

/// Delete chat (Maintainer, 24 Nov 2026): once Codex's own session files and rows
/// of a deleted chat are gone (`codevalanche_conversations::archive::cli_copies`),
/// its rows leave this store too, whatever account or home they were bound
/// to. Under the same lock as `upsert`. `false` when the chat had no row. An
/// unreadable store is left as it is.
pub fn forget_conversation(store_path: &Path, workspace_id: &str, conversation_id: &str) -> AgentResult<bool> {
    let (workspace_id, conversation_id) = (js_trim(workspace_id), js_trim(conversation_id));
    if workspace_id.is_empty() || conversation_id.is_empty() {
        return Ok(false);
    }
    let _guard = MUTATION.lock().unwrap_or_else(|poison| poison.into_inner());
    let doc = load_document(store_path)?;
    if doc.unreadable {
        return Ok(false);
    }
    let records: Vec<ThreadRecord> = doc
        .records
        .iter()
        .filter(|record| record.workspace_id != workspace_id || record.conversation_id != conversation_id)
        .cloned()
        .collect();
    if records.len() == doc.records.len() {
        return Ok(false);
    }
    write_document(store_path, &records)?;
    Ok(true)
}

/// Path of the profile file the store lives in, for a composer that holds a
/// profile directory instead of an environment.
pub fn store_path_in(profile_dir: &Path) -> PathBuf {
    profile_dir.join(STORE_FILE_NAME)
}

#[cfg(test)]
mod forget_conversation_tests {
    use super::*;

    const DOC: &str = r#"{
  "format": "codevalanche.desktop.codex_threads.v2",
  "records": [
    {"workspaceId": "cws_one", "conversationId": "conv_gone", "threadId": "019a0000-0000-7000-8000-00000000000a", "updatedAt": "2026-11-24T10:00:00.000Z"},
    {"workspaceId": "cws_one", "conversationId": "conv_gone", "threadId": "019a0000-0000-7000-8000-00000000000c", "updatedAt": "2026-11-24T10:00:01.000Z"},
    {"workspaceId": "cws_one", "conversationId": "conv_live", "threadId": "019a0000-0000-7000-8000-00000000000b", "updatedAt": "2026-11-24T10:00:02.000Z"}
  ]
}
"#;

    // Maintainer, 24 Nov 2026: a deleted chat's rows (its thread ids) leave the
    // store once Codex's own files and rows of it are gone.
    #[test]
    fn a_deleted_chats_rows_leave_the_store_and_the_others_stay() {
        let dir = tempfile::tempdir().unwrap();
        let path = store_path_in(dir.path());
        std::fs::write(&path, DOC).unwrap();
        let before = parse_document_records(DOC).unwrap().unwrap();
        assert_eq!(before.len(), 3, "the fixture is a document this store reads");
        assert!(forget_conversation(&path, "cws_one", " conv_gone ").unwrap());
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("conv_gone") && !text.contains("00000000000a") && !text.contains("00000000000c"), "{text}");
        assert_eq!(parse_document_records(&text).unwrap().unwrap(), vec![before[2].clone()]);
        let written = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert!(!forget_conversation(&path, "cws_one", "conv_gone").unwrap());
        assert!(!forget_conversation(&path, "cws_other", "conv_live").unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), written, "nothing to do is not a write");
        assert!(!forget_conversation(&dir.path().join("absent.json"), "cws_one", "conv_live").unwrap());
    }

    #[test]
    fn a_store_that_cannot_be_read_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = store_path_in(dir.path());
        std::fs::write(&path, "{ not json").unwrap();
        assert!(!forget_conversation(&path, "cws_one", "conv_gone").unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
    }
}
