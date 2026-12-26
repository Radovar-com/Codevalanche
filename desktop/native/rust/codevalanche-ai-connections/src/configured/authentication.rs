//! `POST /api/codevalanche-desktop/connections/auth-observation`: asks the
//! provider's own CLI whether a configured official-login connection is signed
//! in, and records the answer as a receipt in the shared scoped resource.
//!
//! The CLI is the only reader of its credential. This module reads the same
//! noncredential facts the Node source reads (a file's identity, the account
//! the CLI's metadata names) and never copies, parses or keeps credential
//! bytes except to prove that the file is a structurally valid ChatGPT login,
//! as the source inspection does for the Codex home.
use super::{
    fsx,
    identity::{self, Env},
    managed::{self, json_string, Reply},
    observation::{Binding, Catalog, Effect, ExplicitScope, Intent, Outcome, Probed, Produced, Resolution, ScopeContext, VerificationRequest},
    ojson::J,
    schema::{exact, instance_id, instance_id_str, revision},
};
use crate::{
    accounts::{claude, codex, codex_home, process, profiles::{self, Provider}},
    Context,
};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub const PATH: &str = "/api/codevalanche-desktop/connections/auth-observation";
const INVALID: &str = "configured_authentication_request_invalid";
const NOT_FOUND: &str = "configured_authentication_connection_not_found";
const UNSUPPORTED: &str = "configured_authentication_unsupported";
const CHANGED: &str = "configured_authentication_context_changed";
const UNAVAILABLE: &str = "configured_authentication_unavailable";
const MAX_SAFE: u64 = 9_007_199_254_740_991;
const MAX_AUTH_JSON: u64 = 1024 * 1024;
/// Claude Code keeps every project's history beside the account it names, so
/// the file of someone who works in many folders grows past several MiB.
const MAX_CLAUDE_METADATA: u64 = 32 * 1024 * 1024;
const CODEX_STATUS_TIMEOUT_MS: u64 = 5_000;

#[cfg(test)]
#[path = "authentication_metadata_tests.rs"]
mod metadata_tests;

pub fn owns(path: &str) -> bool {
    path == PATH || path == "/api/creator-desktop/connections/auth-observation"
}

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

// ------------------------------------------------------------------ targets

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Managed { harness: &'static str, profile_id: String, connection_id: String },
    Slot { slot: &'static str, connection_id: String },
}
impl Target {
    pub fn connection_id(&self) -> &str {
        match self {
            Self::Managed { connection_id, .. } | Self::Slot { connection_id, .. } => connection_id,
        }
    }
    /// `configuredAuthenticationSourceKey`.
    pub fn source_key(&self) -> String {
        match self {
            Self::Managed { harness, profile_id, .. } => format!("profile:{harness}:{profile_id}"),
            Self::Slot { slot, .. } => format!("slot:{slot}"),
        }
    }
    fn harness(&self) -> &'static str {
        match self {
            Self::Managed { harness, .. } => harness,
            Self::Slot { slot, .. } => {
                if *slot == "codex-primary" {
                    "codex"
                } else {
                    "claude-code"
                }
            }
        }
    }
    fn provider(&self) -> &'static str {
        if self.harness() == "codex" {
            "codex"
        } else {
            "anthropic-cli"
        }
    }
}
enum Resolved {
    Target(Target),
    Unsupported,
    Missing,
}
fn resolve_target(env: &Env, connection_id: &str) -> Resolved {
    for harness in ["codex", "claude-code"] {
        if let Some(row) = identity::configured_profiles(env, harness).into_iter().find(|r| r.configured_connection_id == connection_id) {
            return Resolved::Target(Target::Managed {
                harness: row.harness_id,
                profile_id: row.profile_id,
                connection_id: connection_id.to_owned(),
            });
        }
    }
    for slot in identity::SLOTS {
        if identity::read_slot(env, slot).as_deref() != Some(connection_id) {
            continue;
        }
        return match slot {
            "codex-primary" => Resolved::Target(Target::Slot { slot: "codex-primary", connection_id: connection_id.to_owned() }),
            "claude-primary" => Resolved::Target(Target::Slot { slot: "claude-primary", connection_id: connection_id.to_owned() }),
            _ => Resolved::Unsupported,
        };
    }
    Resolved::Missing
}

// ------------------------------------------------------------------ source

/// `CodevalancheConfiguredAuthenticationPrivateSource`.
#[derive(Clone, Debug)]
pub struct Source {
    pub provider_id: &'static str,
    pub connection_id: String,
    pub source_key: String,
    pub fingerprint: Option<String>,
    pub subject: Option<String>,
    pub credential_present: bool,
    pub environment_id: String,
    pub managed_revision: u64,
    pub policy_revision: u64,
    pub detached: bool,
}
#[derive(Clone, Debug)]
pub struct Current {
    pub source: Source,
    pub home: PathBuf,
}

/// What `stat(…, { bigint: true })` told the fingerprints, in nanoseconds.
struct Times {
    dev: u64,
    ino: u64,
    size: u64,
    birth_ns: i128,
    mtime_ns: i128,
    ctime_ns: i128,
}
fn times(metadata: &fs::Metadata) -> Times {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let birth = metadata
            .created()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos() as i128);
        Times {
            dev: metadata.dev(),
            ino: metadata.ino(),
            size: metadata.len(),
            birth_ns: birth,
            mtime_ns: i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec()),
            ctime_ns: i128::from(metadata.ctime()) * 1_000_000_000 + i128::from(metadata.ctime_nsec()),
        }
    }
    #[cfg(not(unix))]
    {
        let ns = |t: std::io::Result<std::time::SystemTime>| {
            t.ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as i128)
        };
        Times { dev: 0, ino: 0, size: metadata.len(), birth_ns: ns(metadata.created()), mtime_ns: ns(metadata.modified()), ctime_ns: ns(metadata.modified()) }
    }
}
#[cfg(not(unix))]
fn identity_of(path: &Path, metadata: &fs::Metadata) -> Times {
    let mut t = times(metadata);
    if let Ok(stat) = fsx::lstat(path) {
        t.dev = stat.dev;
        t.ino = stat.ino;
    }
    t
}
#[cfg(unix)]
fn identity_of(_: &Path, metadata: &fs::Metadata) -> Times {
    times(metadata)
}
/// A test can pin what a login file's identity reads under its fixture folder
/// (the device, inode and times are the machine's) so the hashes built over it
/// can be compared with ones recorded on another machine.
#[cfg(test)]
pub(crate) const PINNED_FOLDER: &str = "/tmp/l5e-feed-fixture/";
#[cfg(test)]
fn pinned(path: &Path, t: Times) -> Times {
    if path.starts_with(PINNED_FOLDER) {
        const NS: i128 = 1_700_000_000_000_000_000;
        return Times { dev: 1, ino: 2, size: t.size, birth_ns: NS, mtime_ns: NS, ctime_ns: NS };
    }
    t
}
#[cfg(not(test))]
fn pinned(_: &Path, t: Times) -> Times {
    t
}

fn same_path(left: &Path, right: &Path) -> bool {
    let normal = |p: &Path| {
        let text = fsx::resolve(p).to_string_lossy().replace('\\', "/");
        if cfg!(windows) { text.to_lowercase() } else { text }
    };
    normal(left) == normal(right)
}
fn real(path: &Path) -> Option<PathBuf> {
    let real = fs::canonicalize(path).ok()?;
    #[cfg(windows)]
    {
        let text = real.to_string_lossy().into_owned();
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return Some(PathBuf::from(rest));
            }
        }
    }
    Some(real)
}
#[derive(PartialEq)]
enum FileState {
    Missing,
    Valid,
    Invalid,
}
/// `privateFileState`.
fn private_file_state(file: &Path, max_bytes: u64) -> FileState {
    match fs::symlink_metadata(file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => FileState::Missing,
        Err(_) => FileState::Invalid,
        Ok(metadata) => {
            let stat = fsx::lstat(file);
            let links = stat.as_ref().map(|s| s.nlink);
            if metadata.is_file()
                && !metadata.file_type().is_symlink()
                && links.is_ok_and(|n| n == 1)
                && metadata.len() <= max_bytes
                && real(file).is_some_and(|r| same_path(&r, file))
            {
                FileState::Valid
            } else {
                FileState::Invalid
            }
        }
    }
}
/// `readCodevalancheDesktopClaudeCliCredentialFingerprint`: the file's identity, never its bytes.
fn claude_fingerprint(credentials: &Path) -> Option<String> {
    let metadata = fs::metadata(credentials).ok()?;
    if !metadata.is_file() || metadata.len() == 0 {
        return None;
    }
    let t = pinned(credentials, identity_of(credentials, &metadata));
    Some(format!("{}:{}:{}:{}:{}:{}", t.dev, t.ino, t.size, t.birth_ns, t.mtime_ns, t.ctime_ns))
}
/// `claudeSubject`: the account email the CLI's metadata names, from a file that did not change while read.
fn claude_subject(home: &Path) -> Option<String> {
    let file = home.join(".claude.json");
    let before = fsx::lstat(&file).ok()?;
    let metadata = fs::symlink_metadata(&file).ok()?;
    if !before.file || before.link || before.nlink != 1 || metadata.len() > MAX_CLAUDE_METADATA {
        return None;
    }
    let mut handle = fsx::open_nofollow(&file).ok()?;
    let opened = fsx::fstat(&handle).ok()?;
    if opened.dev != before.dev || opened.ino != before.ino
        || opened.nlink != 1 || opened.size > MAX_CLAUDE_METADATA
    {
        return None;
    }
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(
        &mut std::io::Read::take(&mut handle, MAX_CLAUDE_METADATA + 1), &mut bytes,
    ).ok()?;
    if bytes.len() as u64 > MAX_CLAUDE_METADATA {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    let record: serde_json::Value = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()?;
    let after = fsx::lstat(&file).ok()?;
    if after.dev != opened.dev || after.ino != opened.ino || after.nlink != 1 {
        return None;
    }
    let value = record.get("oauthAccount")?.get("emailAddress")?.as_str()?;
    (!crate::trim_ecma(value).is_empty() && value.encode_utf16().count() <= 512).then(|| crate::trim_ecma(value).to_lowercase())
}

/// `inspectCodevalancheDesktopCodexCliSourceAuth`, reduced to what the source needs:
/// `Some((identity, account))` for a present login or a renewable expired one,
/// `Some(None)` for no login at all, `None` for anything the source refuses.
pub(crate) fn codex_auth(ctx: &Context, home: &Path) -> Option<Option<(String, String)>> {
    codex_home::validate_write_home(&ctx.user_data, home).ok()?;
    let stat = match fsx::lstat(home) {
        Ok(stat) => stat,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(None),
        Err(_) => return None,
    };
    let resolved = real(home)?;
    if stat.link || !stat.dir {
        return None;
    }
    codex_home::validate_write_home(&ctx.user_data, &resolved).ok()?;
    let auth_file = resolved.join("auth.json");
    let stats = match fsx::lstat(&auth_file) {
        Ok(stats) => stats,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(None),
        Err(_) => return None,
    };
    let resolved_auth = match real(&auth_file) {
        Some(path) => path,
        None => return if fs::symlink_metadata(&auth_file).is_err() { Some(None) } else { None },
    };
    if stats.link || !stats.file || stats.nlink != 1 || stats.size == 0 || stats.size > MAX_AUTH_JSON || !same_path(&auth_file, &resolved_auth) {
        return None;
    }
    let metadata = fs::symlink_metadata(&auth_file).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != current_uid() || metadata.mode() & 0o077 != 0 {
            return None;
        }
    }
    let bytes = match crate::storage::read_bytes(&auth_file, MAX_AUTH_JSON as usize).ok()? {
        Some(bytes) => bytes,
        None => return Some(None),
    };
    let document: serde_json::Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
    if document.is_object() && document["auth_mode"] != "chatgpt" {
        return None;
    }
    let inspected = profiles::inspect_codex_auth(&document, fsx::now_ms() as i64)?;
    if inspected["ready"] != true && inspected["renewable"] != true {
        return None;
    }
    let account = inspected["accountRef"].as_str()?.to_owned();
    let t = pinned(&auth_file, identity_of(&auth_file, &metadata));
    let identity = format!("{}:{}:{}:{}:{}:{}", resolved_auth.display(), t.dev, t.ino, t.size, t.mtime_ns, t.ctime_ns);
    Some(Some((identity, account)))
}

/// An additional profile is counted in the profile list, independently of
/// which app session the caller has selected.
pub(crate) fn codex_primary_present(ctx: &Context) -> bool {
    if codex_home::is_qa_profile(ctx) && codex_home::validated_qa_home(ctx).is_none() {
        return false;
    }
    let selected = process::codex_account_home(ctx, None);
    let profiles = Provider::Codex.root(ctx);
    let selected_profile = super::guard::profile_id_of(
        &fsx::realpath(&profiles).unwrap_or(profiles),
        &fsx::realpath(&selected).unwrap_or_else(|_| selected.clone()),
        cfg!(windows),
    );
    let home = if selected_profile.is_some() {
        process::codex_subscription_home(ctx)
    } else {
        selected
    };
    codex_auth(ctx, &home).is_some_and(|source| source.is_some())
}
#[cfg(unix)]
fn current_uid() -> u32 {
    extern "C" {
        fn getuid() -> u32;
    }
    // SAFETY: getuid has no preconditions and cannot fail.
    unsafe { getuid() }
}

/// `resolveCodevalancheDesktopConfiguredAuthenticationIdentity` joined with the policy read of
/// `resolveCodevalancheDesktopConfiguredAuthenticationSource`.
pub fn resolve_source(ctx: &Context, target: &Target) -> Option<Current> {
    if target.harness() == "codex" && codex_home::is_qa_profile(ctx)
        && codex_home::validated_qa_home(ctx).is_none()
    {
        return None;
    }
    let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    // n10 native rule (15 Nov 2026): an unreadable policy falls back to the
    // last readable one (the owner's decision stands); a policy never readable
    // leaves the native source as its CLI sees it, logged. The feed still
    // shows the store as invalid.
    let metadata = managed::read_policy_for_runs(&env).unwrap_or_else(|| {
        eprintln!("[codevalanche] managed connection policy unreadable and never read; native sources stay as their CLI sees them");
        Vec::new()
    });
    let source_key = target.source_key();
    let id = target.connection_id();
    let policy = metadata.iter().find(|row| row.connection_id == id || row.source_key == source_key);
    if policy.is_some_and(|row| row.connection_id != id || row.source_key != source_key) {
        return None;
    }
    let root = env.absolute()?;
    if !fsx::real_directory(&root) || !instance_id_str(id) {
        return None;
    }
    let harness = target.harness();
    let home = match target {
        Target::Managed { profile_id, .. } => {
            let valid = profile_id.strip_prefix("acct_").is_some_and(|h| h.len() == 8 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
            if !valid || identity::read_account(&env, harness, profile_id).as_deref() != Some(id) {
                return None;
            }
            let folder = identity::HARNESSES.iter().find(|(h, _)| *h == harness)?.1;
            fsx::join(&fsx::join(&root, folder), profile_id)
        }
        Target::Slot { slot, .. } => {
            if identity::read_slot(&env, slot).as_deref() != Some(id) {
                return None;
            }
            if harness == "codex" {
                codex_home::run_auth_source(ctx).unwrap_or_else(|| process::codex_account_home(ctx, None))
            } else {
                fsx::resolve(&Provider::Claude.inherited_home(ctx)?)
            }
        }
    };
    if (harness != "codex" || matches!(target, Target::Managed { .. })) && !fsx::real_directory(&home) {
        return None;
    }
    let (fingerprint, subject, credential_present) = if harness == "codex" {
        match codex_auth(ctx, &home)? {
            None => (None, None, false),
            Some((identity, account)) => {
                if matches!(target, Target::Slot { slot: "codex-primary", .. })
                    && !crate::accounts::codex_reconnect::matches_primary_subject(ctx, &home, &account)
                {
                    return None;
                }
                (Some(hash(&identity)), Some(account), true)
            }
        }
    } else {
        let credentials = home.join(".credentials.json");
        let named = ctx.env("CLAUDE_CONFIG_DIR").is_some_and(|v| !crate::trim_ecma(v).is_empty());
        let metadata_home = if matches!(target, Target::Managed { .. }) || named {
            home.clone()
        } else {
            home.parent().map_or_else(|| home.clone(), Path::to_path_buf)
        };
        if private_file_state(&credentials, MAX_AUTH_JSON) == FileState::Invalid
            || private_file_state(&metadata_home.join(".claude.json"), MAX_CLAUDE_METADATA) == FileState::Invalid
        {
            return None;
        }
        let fingerprint = claude_fingerprint(&credentials);
        (fingerprint.as_deref().map(hash), claude_subject(&metadata_home), fingerprint.is_some())
    };
    Some(Current {
        home,
        source: Source {
            provider_id: target.provider(),
            connection_id: id.to_owned(),
            source_key,
            fingerprint,
            subject,
            credential_present,
            environment_id: format!("desktop-{}", &hash(&fsx::resolve(&root).to_string_lossy())[..24]),
            managed_revision: policy.map_or(0, |row| row.revision),
            policy_revision: policy.map_or(0, |row| row.policy_revision.unwrap_or(row.revision)),
            detached: policy.is_some_and(|row| row.detached),
        },
    })
}

// ------------------------------------------------------------------ observer

/// `descriptor`: what the receipt of this source is bound to.
pub fn describe(target: &Target, source: Option<&Source>) -> Option<Binding> {
    let provider = target.provider();
    let source = source?;
    if source.connection_id != target.connection_id()
        || source.source_key != target.source_key()
        || source.provider_id != provider
        || source.policy_revision > MAX_SAFE
    {
        return None;
    }
    let scope = ExplicitScope {
        connection_id: target.connection_id().to_owned(),
        config_revision: None,
        credential_ref: None,
        activation_id: None,
        store_epoch: format!("configured-auth-{}", &hash(&source.environment_id)[..24]),
        runtime_revision: format!("native-auth-{}", hash(source.fingerprint.as_deref().unwrap_or("absent"))),
        policy_id: "managed-connection-new-runs@1".to_owned(),
        policy_revision: source.policy_revision,
        context: ScopeContext {
            route_id: if provider == "codex" { "codex-native-account" } else { "claude-native-account" }.to_owned(),
            method_id: "official_login".to_owned(),
            environment_id: source.environment_id.clone(),
            account_id: source.subject.as_deref().filter(|s| !s.is_empty()).map(hash),
            selection_id: None,
            scope_id: "desktop-global".to_owned(),
        },
    };
    Some(Binding { provider_id: provider.to_owned(), authority_generation: hash(&scope.key()), explicit_scope: scope })
}
/// Two scopes of one sign-in: everything but the login file's identity is the same, the
/// account is named, and a login file is present in both.
fn same_sign_in(earlier: &ExplicitScope, now: &ExplicitScope) -> bool {
    let absent = format!("native-auth-{}", hash("absent"));
    let without_file = |scope: &ExplicitScope| ExplicitScope { runtime_revision: String::new(), ..scope.clone() };
    earlier.runtime_revision != absent
        && now.runtime_revision != absent
        && earlier.context.account_id.is_some()
        && without_file(earlier) == without_file(now)
}
fn same_binding(left: &Option<Binding>, right: &Option<Binding>) -> bool {
    match (left, right) {
        (Some(a), Some(b)) => a.provider_id == b.provider_id && a.authority_generation == b.authority_generation && a.explicit_scope == b.explicit_scope,
        (None, None) => true,
        _ => false,
    }
}

/// The observer: the shared scoped resource, and the tickets this route claims in it.
#[derive(Clone)]
pub struct Observer {
    catalog: Catalog,
    next_ticket: Arc<Mutex<u64>>,
    provider_ticket: Arc<std::sync::atomic::AtomicU64>,
}
impl Observer {
    pub fn new(catalog: Catalog) -> Self {
        Self { catalog, next_ticket: Arc::new(Mutex::new(0)), provider_ticket: Arc::new(std::sync::atomic::AtomicU64::new(0)) }
    }
    /// `captureCodevalancheDesktopProviderObservationTicket`: orders requests, interprets nothing.
    pub fn capture_provider_ticket(&self) -> u64 {
        self.provider_ticket.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1
    }
    pub fn catalog(&self) -> &Catalog {
        &self.catalog
    }

    /// `evidence`: the verification receipt of the last observation, when this source still matches it.
    pub fn evidence(&self, ctx: &Context, target: &Target) -> Option<Evidence> {
        let id = target.connection_id();
        let last = self.catalog.snapshot().into_iter().find(|e| e.explicit_scope.connection_id == id && e.verification.facet == Some("authentication"))?;
        let current = resolve_source(ctx, target)?;
        let scope = describe(target, Some(&current.source))?;
        if let Some(at) = (current.source.provider_id == "codex").then(|| codex::refused_at(ctx, &current.home)).flatten() {
            return Some(Evidence {
                binding: scope, observation_generation: last.observation_generation,
                state: "failed", observed_at_ms: Some(at),
            });
        }
        let entry = self.catalog.read(&scope);
        if entry.verification.facet == Some("authentication") && entry.verification.state != "untested" {
            return Some(Evidence { binding: scope, observation_generation: entry.observation_generation, state: entry.verification.state, observed_at_ms: entry.verification.observed_at_ms });
        }
        // Owner, 9 Nov 2026 (1.1.40): "Your AIs" showed Claude connected, then not, then
        // connected again. The CLI renews its token by rewriting its login file (Claude Code
        // does so often, from every running session), which gives the file a new identity
        // and so a new scope, and the receipt of the check made minutes earlier no longer
        // matched. A renewal is the same sign-in: the receipt still stands while only the
        // file's identity moved and the same account is still signed in on the same
        // connection. Another account, a removed login or another policy is a new sign-in.
        if last.verification.state == "verified" && last.provider_id == scope.provider_id && same_sign_in(&last.explicit_scope, &scope.explicit_scope) {
            let binding = Binding { provider_id: last.provider_id.clone(), authority_generation: last.authority_generation.clone(), explicit_scope: last.explicit_scope.clone() };
            return Some(Evidence { binding, observation_generation: last.observation_generation, state: "verified", observed_at_ms: last.verification.observed_at_ms });
        }
        None
    }

    /// `observe`. The boolean is whether this very observation verified the login.
    pub fn observe(
        &self,
        ctx: &Context,
        target: &Target,
        expected_revision: u64,
        probe: Arc<dyn Fn(&Current) -> bool + Send + Sync>,
    ) -> bool {
        self.observe_with(ctx, target, Some(expected_revision), None, probe)
    }
    /// `observe` as the native-setup source calls it: no revision is expected, and an
    /// abort that arrives before or during the probe makes the answer inconclusive.
    pub fn observe_with(
        &self,
        ctx: &Context,
        target: &Target,
        expected_revision: Option<u64>,
        abort: Option<Arc<std::sync::atomic::AtomicBool>>,
        probe: Arc<dyn Fn(&Current) -> bool + Send + Sync>,
    ) -> bool {
        self.observe_checked(ctx, target, expected_revision, abort, Arc::new(move |source| Some(probe(source))))
    }

    pub(crate) fn observe_checked(
        &self,
        ctx: &Context,
        target: &Target,
        expected_revision: Option<u64>,
        abort: Option<Arc<std::sync::atomic::AtomicBool>>,
        probe: StatusProbe,
    ) -> bool {
        let deadline = Instant::now() + Duration::from_secs(15);
        let aborted = {
            let abort = abort.clone();
            move || Instant::now() >= deadline || abort.as_ref().is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire))
        };
        if aborted() {
            return false;
        }
        let first = resolve_source(ctx, target);
        let scope = describe(target, first.as_ref().map(|c| &c.source));
        let (Some(first), Some(scope)) = (first, scope) else { return false };
        if expected_revision.is_some_and(|expected| first.source.managed_revision != expected) {
            return false;
        }
        let ticket = {
            let mut next = self.next_ticket.lock().unwrap_or_else(|e| e.into_inner());
            let seen = self.catalog.snapshot().iter().map(|e| e.observation_generation).max().unwrap_or(0);
            let ticket = (*next).max(seen) + 1;
            if ticket > MAX_SAFE {
                return false;
            }
            *next = ticket;
            self.catalog.begin(&scope, ticket);
            ticket
        };
        let verified = Arc::new(Mutex::new(false));
        let produce = {
            let (ctx, target, scope, verified) = (ctx.clone(), target.clone(), scope.clone(), verified.clone());
            let aborted = aborted.clone();
            move || {
                let before = resolve_source(&ctx, &target);
                let Some(bound) = before.as_ref().filter(|current| {
                    same_binding(&describe(&target, Some(&current.source)), &Some(scope.clone()))
                }) else {
                    return Ok(Produced { probed: Probed::FacetOnly, outcome: Some(Outcome::Inconclusive) });
                };
                let check = |source: &Current| {
                    if refused(&ctx, source) { Some(false) } else { probe(source) }
                };
                let mut official = check(bound);
                // One retry, within the same observation ticket and deadline.
                if official.is_none() && !aborted() {
                    if let Some(retry) = resolve_source(&ctx, &target) {
                        if same_binding(&describe(&target, Some(&retry.source)), &Some(scope.clone())) {
                            official = check(&retry);
                        }
                    }
                }
                if aborted() {
                    return Ok(Produced { probed: Probed::FacetOnly, outcome: Some(Outcome::Inconclusive) });
                }
                let after = resolve_source(&ctx, &target);
                let unchanged = same_binding(&describe(&target, after.as_ref().map(|c| &c.source)), &Some(scope.clone()));
                let present = |c: &Option<Current>| c.as_ref().is_some_and(|c| c.source.credential_present && c.source.fingerprint.as_deref().is_some_and(|f| !f.is_empty()) && c.source.subject.as_deref().is_some_and(|s| !s.is_empty()));
                let denied = after.as_ref().is_some_and(|c| refused(&ctx, c));
                let ok = official == Some(true) && unchanged && present(&before) && present(&after) && !denied;
                *verified.lock().unwrap_or_else(|e| e.into_inner()) = ok;
                Ok(Produced {
                    probed: Probed::FacetOnly,
                    outcome: Some(if !unchanged {
                        Outcome::Inconclusive
                    } else if ok {
                        Outcome::Verified
                    } else if denied || official == Some(false) {
                        Outcome::Failed
                    } else {
                        Outcome::Inconclusive
                    }),
                })
            }
        };
        let bounded = self.catalog.resolve(
            Resolution {
                binding: scope.clone(),
                ticket,
                budget_ms: Some(deadline.saturating_duration_since(Instant::now()).as_millis().max(1) as i64),
                refresh: true,
                verification: Some(VerificationRequest { intent: Intent::Verify, facet: "authentication", potentially_billable: false, effects: vec![Effect::Network] }),
                facet_only: true,
            },
            produce,
        );
        if bounded.verification.state == "checking" {
            self.catalog.finish_timed_out(&scope, ticket);
        }
        let current = describe(target, resolve_source(ctx, target).as_ref().map(|c| &c.source));
        let receipt = self.catalog.read(&scope);
        let ok = *verified.lock().unwrap_or_else(|e| e.into_inner());
        ok && same_binding(&current, &Some(scope)) && receipt.observation_generation == ticket && receipt.verification.state == "verified"
    }
}

pub struct Evidence {
    pub binding: Binding,
    pub observation_generation: u64,
    pub state: &'static str,
    pub observed_at_ms: Option<i64>,
}

pub(crate) type StatusProbe = Arc<dyn Fn(&Current) -> Option<bool> + Send + Sync>;

fn refused(ctx: &Context, current: &Current) -> bool {
    current.source.provider_id == "codex" && codex::run_refused(ctx, &current.home)
}

/// Only a definitive CLI answer is evidence about the login.
pub(crate) fn codex_status(ctx: &Context, home: &Path, cwd: &Path) -> Option<bool> {
    if codex::run_refused(ctx, home) {
        return Some(false);
    }
    let executable = process::executable(ctx, Provider::Codex)?;
    let (success, text) = process::run_in(ctx, &executable, Provider::Codex,
        Some(home), Some(cwd), &["login", "status"], CODEX_STATUS_TIMEOUT_MS).ok()?;
    let status = codex::parse(success, &text);
    if status["authenticated"] == true {
        return Some(status["authMode"] == "chatgpt");
    }
    (status["status"] == "not_signed_in" && codex::explicitly_signed_out(&text)).then_some(false)
}

/// What the provider's own CLI says about the home, as the route's probe does.
pub fn official_probe(ctx: Context) -> Arc<dyn Fn(&Current) -> bool + Send + Sync> {
    let probe = official_status(ctx);
    Arc::new(move |current| probe(current) == Some(true))
}

fn official_status(ctx: Context) -> StatusProbe {
    Arc::new(move |current: &Current| {
        // The environment the CLI is asked in: the source's own home, and a production
        // mode unless the process was started as a test or development one.
        let mut scoped = ctx.clone();
        let node_env = match ctx.env("NODE_ENV") {
            Some(mode @ ("test" | "development")) => mode.to_owned(),
            _ => "production".to_owned(),
        };
        scoped.env.insert("NODE_ENV".into(), node_env);
        if current.source.provider_id == "codex" {
            let home = current.home.to_string_lossy().into_owned();
            scoped.env.insert("CODEX_HOME".into(), home.clone());
            scoped.env.insert("CODEVALANCHE_DESKTOP_CODEX_HOME".into(), home);
            codex_status(&scoped, &current.home, &current.home)
        } else {
            scoped.env.insert("CLAUDE_CONFIG_DIR".into(), current.home.to_string_lossy().into_owned());
            Some(claude::probe_for_run(&scoped, &current.home).0.signed_in())
        }
    })
}

// ------------------------------------------------------------------ the route

/// The verification receipt as the contract writes it.
pub fn write_verification(out: &mut String, binding: &Binding, observation_generation: u64, state: &str, observed_at_ms: Option<i64>, facet: Option<&str>, effects: &[Effect]) {
    let scope = &binding.explicit_scope;
    out.push_str("{\"descriptiveVerificationContext\":{\"providerId\":");
    json_string(out, &binding.provider_id);
    out.push_str(",\"connectionId\":");
    json_string(out, &scope.connection_id);
    out.push_str(&format!(",\"configRevision\":{}", scope.config_revision.map_or_else(|| "null".to_owned(), |n| n.to_string())));
    match &scope.credential_ref {
        None => out.push_str(",\"credentialRef\":null"),
        Some((id, version)) => {
            out.push_str(",\"credentialRef\":{\"credentialId\":");
            json_string(out, id);
            out.push_str(",\"version\":");
            json_string(out, version);
            out.push('}');
        }
    }
    out.push_str(",\"activationId\":");
    optional(out, scope.activation_id.as_deref());
    out.push_str(",\"storeEpoch\":");
    json_string(out, &scope.store_epoch);
    out.push_str(",\"runtimeRevision\":");
    json_string(out, &scope.runtime_revision);
    out.push_str(",\"policyId\":");
    json_string(out, &scope.policy_id);
    out.push_str(&format!(",\"policyRevision\":{}", scope.policy_revision));
    out.push_str(",\"context\":{\"routeId\":");
    json_string(out, &scope.context.route_id);
    out.push_str(",\"methodId\":");
    json_string(out, &scope.context.method_id);
    out.push_str(",\"environmentId\":");
    json_string(out, &scope.context.environment_id);
    out.push_str(",\"accountId\":");
    optional(out, scope.context.account_id.as_deref());
    out.push_str(",\"selectionId\":");
    optional(out, scope.context.selection_id.as_deref());
    out.push_str(",\"scopeId\":");
    json_string(out, &scope.context.scope_id);
    out.push_str("},\"authorityGeneration\":");
    json_string(out, &binding.authority_generation);
    out.push_str(&format!(",\"observationGeneration\":{observation_generation}}},\"receipt\":{{\"state\":"));
    json_string(out, state);
    out.push_str(",\"facet\":");
    optional(out, facet);
    out.push_str(",\"effects\":[");
    for (index, effect) in effects.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        json_string(out, effect.name());
    }
    out.push_str(&format!("],\"observedAtMs\":{}}}}}", observed_at_ms.map_or_else(|| "null".to_owned(), |n| n.to_string())));
}
fn optional(out: &mut String, value: Option<&str>) {
    match value {
        None => out.push_str("null"),
        Some(text) => json_string(out, text),
    }
}

fn failure(connection_id: Option<&str>, error: &str) -> Reply {
    let mut body = String::from("{\"ok\":false,\"connectionId\":");
    optional(&mut body, connection_id);
    body.push_str(",\"authentication\":\"unavailable\",\"verification\":null,\"error\":");
    json_string(&mut body, error);
    body.push('}');
    let status = match error {
        INVALID => 400,
        NOT_FOUND => 404,
        _ => 409,
    };
    Reply { status, body, no_store: true }
}

struct Action {
    connection_id: String,
    expected: u64,
    defer: bool,
}
fn parse_action(value: &J) -> Option<Action> {
    let entries = exact(value, &["connectionId", "expectedManagedRevision", "intent"], &[])?;
    let field = |key: &str| entries.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    Some(Action {
        connection_id: instance_id(field("connectionId")?)?,
        expected: revision(field("expectedManagedRevision")?)?,
        defer: match field("intent")?.as_str()? {
            "verify" => false,
            "defer" => true,
            _ => return None,
        },
    })
}

/// The route's POST.
pub fn serve(ctx: &Context, observer: &Observer, body: &[u8]) -> Reply {
    let parsed = match managed::object_body(body, INVALID) {
        Ok(parsed) => parsed,
        Err(reply) => return reply,
    };
    let Some(action) = parse_action(&parsed) else { return failure(None, INVALID) };
    execute(ctx, observer, &action)
}
fn execute(ctx: &Context, observer: &Observer, action: &Action) -> Reply {
    let id = Some(action.connection_id.as_str());
    let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let target = match resolve_target(&env, &action.connection_id) {
        Resolved::Missing => return failure(id, NOT_FOUND),
        Resolved::Unsupported => return failure(id, UNSUPPORTED),
        Resolved::Target(target) => target,
    };
    let Some(source) = resolve_source(ctx, &target) else { return failure(id, UNAVAILABLE) };
    if source.source.detached {
        return failure(id, UNAVAILABLE);
    }
    if source.source.managed_revision != action.expected {
        return failure(id, CHANGED);
    }
    if action.defer {
        let mut body = String::from("{\"ok\":true,\"connectionId\":");
        json_string(&mut body, &action.connection_id);
        body.push_str(",\"authentication\":\"deferred\",\"verification\":null,\"error\":null}");
        return Reply { status: 200, body, no_store: true };
    }
    observer.observe_checked(ctx, &target, Some(action.expected), None, official_status(ctx.clone()));
    let Some(evidence) = observer.evidence(ctx, &target) else { return failure(id, CHANGED) };
    if !matches!(evidence.state, "verified" | "failed" | "inconclusive") {
        return failure(id, CHANGED);
    }
    let mut body = String::from("{\"ok\":true,\"connectionId\":");
    json_string(&mut body, &action.connection_id);
    body.push_str(",\"authentication\":");
    json_string(&mut body, evidence.state);
    body.push_str(",\"verification\":");
    write_verification(&mut body, &evidence.binding, evidence.observation_generation, evidence.state, evidence.observed_at_ms, Some("authentication"), &[Effect::Network]);
    body.push_str(",\"error\":null}");
    Reply { status: 200, body, no_store: true }
}
