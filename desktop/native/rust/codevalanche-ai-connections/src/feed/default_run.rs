//! A run that names no model (`captureCodevalancheDesktopNativeDefaultRun`,
//! `codevalancheDesktopNativeDefaultAuthority.ts`): the account's own CLI picks
//! the model, so the run is admitted only against what the account's native
//! configuration says today. The lease it returns binds, besides the source
//! ([`NativeRunSource`]):
//!
//! - the native configuration: the CLI executable and the home's settings files
//!   (identity and content), and the environment names those settings read,
//! - the workspace's own native settings (invocation evidence, never a
//!   connection preference),
//! - the account's subject, its credential's presence and the managed policy
//!   revision.
//!
//! A change to any of them makes `assert_current` refuse with
//! `native_default_configuration_unavailable`; a credential refresh does not.
//! The fingerprints are compared with themselves over time: they are digests of
//! this machine's files and are never shown or stored.
use super::native::current_source;
use super::run_source::{NativeRunSource, UNAVAILABLE};
use crate::accounts::{
    codex_home, process,
    profiles::{self, Provider},
};
use crate::configured::{fsx, guard::RunGuard};
use crate::Context;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

const FIELDS: [&str; 8] = ["kind", "connectionId", "driverId", "harnessId", "harnessConnectionId", "nativeDefaultRef", "configurationRevision", "options"];
const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;

/// `reference`: a non-empty, trimmed string of at most 128 characters.
fn reference(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.is_empty() && text.encode_utf16().count() <= 128 && text == crate::trim_ecma(text))
}

/// `decodeCodevalancheAgentDefaultChoice`: one strict descriptive decoder. It
/// grants no authority and keeps only the choice's own fields.
pub fn decode_choice(value: &Value) -> Option<Value> {
    let record = value.as_object()?;
    if record.get("kind").and_then(Value::as_str) != Some("agent_default") || record.keys().any(|key| !FIELDS.contains(&key.as_str())) {
        return None;
    }
    let connection = record.get("connectionId")?;
    let driver = record.get("driverId").and_then(Value::as_str)?;
    let harness = record.get("harnessId").and_then(Value::as_str)?;
    if !reference(connection) || !super::tables::is_driver_id(driver) || !super::tables::is_harness_id(harness) {
        return None;
    }
    if record.get("nativeDefaultRef").is_some_and(|value| !reference(value)) {
        return None;
    }
    if let Some(revision) = record.get("configurationRevision") {
        // Number.isSafeInteger(value) && value > 0
        let number = revision.as_f64()?;
        if number.fract() != 0.0 || number <= 0.0 || number > 9_007_199_254_740_991.0 {
            return None;
        }
    }
    if record.get("harnessConnectionId").is_some_and(|value| value != connection) {
        return None;
    }
    let options = match record.get("options") {
        None => None,
        // A plain record: not null, not an array.
        Some(Value::Object(options)) => Some(options.iter().filter(|(key, _)| key.as_str() != "__proto__").map(|(key, value)| (key.clone(), value.clone())).collect::<Map<_, _>>()),
        Some(_) => return None,
    };
    let mut choice = Map::new();
    choice.insert("kind".into(), json!("agent_default"));
    choice.insert("connectionId".into(), connection.clone());
    choice.insert("driverId".into(), json!(driver));
    choice.insert("harnessId".into(), json!(harness));
    if let Some(options) = options {
        choice.insert("options".into(), Value::Object(options));
    }
    Some(Value::Object(choice))
}

/// `observeCodevalancheDesktopNativeDefaultChoice`: read-only description of a
/// configured source; authentication and executor admission stay separate owners.
pub fn observe_choice(ctx: &Context, connection_id: &str, driver: &str, harness: &str) -> Option<Value> {
    let current = current_source(ctx, connection_id, driver, harness)?;
    if current.source.subject.as_deref().is_none_or(str::is_empty) || !current.source.credential_present {
        return None;
    }
    decode_choice(&json!({"kind": "agent_default", "connectionId": connection_id, "driverId": driver, "harnessId": harness}))
}

// ---------------------------------------------------------------------------
// Fingerprints.
// ---------------------------------------------------------------------------

fn hash(parts: &[String]) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update((part.len() as u64).to_le_bytes());
        digest.update(part.as_bytes());
    }
    format!("{:x}", digest.finalize())
}
fn same_path(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
    } else {
        left == right
    }
}
/// Modification and change times in nanoseconds (milliseconds where the platform gives no more).
fn times(metadata: &std::fs::Metadata) -> (i128, i128) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec()), i128::from(metadata.ctime()) * 1_000_000_000 + i128::from(metadata.ctime_nsec()))
    }
    #[cfg(not(unix))]
    {
        let modified = metadata.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as i128);
        (modified, 0)
    }
}

/// `fileIdentity`: private evidence of one file (its identity, size, times and, if asked, content),
/// "absent" when there is none; any other state of the path is a refusal.
fn file_identity(file: &Path, read_content: bool) -> Result<String, ()> {
    let shown = fsx::resolve(file).to_string_lossy().into_owned();
    let before = match fsx::lstat(file) {
        Ok(stat) => stat,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(format!("{shown}\u{1f}absent")),
        Err(_) => return Err(()),
    };
    let moved = std::fs::symlink_metadata(file).map_err(|_| ())?;
    if !before.file || before.link || before.nlink != 1 || fsx::realpath(file).map_or(true, |real| !same_path(&real, &fsx::resolve(file))) || (read_content && before.size > MAX_SETTINGS_BYTES) {
        return Err(());
    }
    let mut handle = match fsx::open_nofollow(file) {
        Ok(handle) => handle,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(format!("{shown}\u{1f}absent")),
        Err(_) => return Err(()),
    };
    let opened = fsx::fstat(&handle).map_err(|_| ())?;
    let opened_times = times(&handle.metadata().map_err(|_| ())?);
    let content = if read_content {
        let mut bytes = Vec::new();
        (&mut handle).take(MAX_SETTINGS_BYTES + 1).read_to_end(&mut bytes).map_err(|_| ())?;
        hash(&[String::from_utf8_lossy(&bytes).into_owned()])
    } else {
        String::new()
    };
    let after = fsx::lstat(file).map_err(|_| ())?;
    let after_times = times(&std::fs::symlink_metadata(file).map_err(|_| ())?);
    let first = times(&moved);
    for (current, observed) in [(opened, opened_times), (after, after_times)] {
        if current.dev != before.dev || current.ino != before.ino || current.nlink != 1 || current.size != before.size || observed != first {
            return Err(());
        }
    }
    Ok(format!("{shown}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{content}", before.dev, before.ino, before.size, first.0, first.1))
}

/// `directoryIdentity`.
fn directory_identity(directory: &Path) -> Result<String, ()> {
    let stat = fsx::lstat(directory).map_err(|_| ())?;
    if !stat.dir || stat.link || fsx::realpath(directory).map_or(true, |real| !same_path(&real, &fsx::resolve(directory))) {
        return Err(());
    }
    Ok(format!("{}\u{1f}{}\u{1f}{}", fsx::resolve(directory).to_string_lossy(), stat.dev, stat.ino))
}

pub(crate) fn settings_files(driver: &str) -> (&'static [&'static str], &'static [&'static str]) {
    if driver == "codex" {
        (&["config.toml"], &["CODEX_PROFILE", "CODEX_CONFIG"])
    } else {
        // The first one is the person's own settings file.
        (&["settings.json", "settings.local.json"], &["ANTHROPIC_MODEL", "CLAUDE_CODE_EFFORT_LEVEL"])
    }
}

/// `nativeDefaultConfigurationFingerprint`.
fn configuration_fingerprint(driver: &str, home: &Path, command: &Path, env: &BTreeMap<String, String>) -> Result<String, ()> {
    if !command.is_absolute() {
        return Err(());
    }
    let runtime = file_identity(command, false)?;
    if runtime.ends_with("\u{1f}absent") {
        return Err(());
    }
    let (files, names) = settings_files(driver);
    let mut parts = vec![directory_identity(home)?, runtime];
    for file in files {
        parts.push(file_identity(&home.join(file), true)?);
    }
    for name in names {
        parts.push(format!("{name}\u{1f}{}", env.get(*name).map_or("\u{0}null".to_owned(), Clone::clone)));
    }
    Ok(hash(&parts))
}

/// `nativeDefaultWorkspaceFingerprint`: the workspace's own native settings.
fn workspace_fingerprint(root: Option<&str>, driver: &str) -> Result<String, ()> {
    let Some(root) = root else { return Ok(hash(&["no_workspace".to_owned()])) };
    let root = Path::new(root);
    if !root.is_absolute() {
        return Err(());
    }
    let files: &[&str] = if driver == "codex" { &[".codex/config.toml"] } else { &[".claude/settings.json", ".claude/settings.local.json"] };
    let mut parts = vec![directory_identity(root)?];
    for file in files {
        parts.push(file_identity(&root.join(file), true)?);
    }
    Ok(hash(&parts))
}

// ---------------------------------------------------------------------------
// The lease.
// ---------------------------------------------------------------------------

/// What a caller hands the capture besides the choice.
#[derive(Clone, Debug)]
pub struct Input {
    pub choice: Value,
    pub driver_id: String,
    pub harness_id: String,
    pub workspace_root: Option<String>,
    pub command: Option<String>,
}

struct Snapshot {
    choice: Value,
    home: PathBuf,
    subject: String,
    credential_present: bool,
    policy_revision: u64,
    reference: String,
    revision: u64,
    env: BTreeMap<String, String>,
    driver: &'static str,
    managed: bool,
}

/// `snapshot`: the source, the runtime and the native configuration, now.
fn snapshot(ctx: &Context, connection_id: &str, input: &Input, admitted_home: Option<&Path>) -> Result<Snapshot, &'static str> {
    let current = current_source(ctx, connection_id, &input.driver_id, &input.harness_id).ok_or(UNAVAILABLE)?;
    let driver = current.source.provider_id;
    let missing_credentials = if driver == "codex" { codex_home::SIGN_IN_REQUIRED } else { UNAVAILABLE };
    let subject = current.source.subject.clone().filter(|subject| !subject.is_empty()).ok_or(missing_credentials)?;
    if !current.source.credential_present {
        return Err(missing_credentials);
    }
    let harness = if driver == "codex" { "codex" } else { "claude-code" };
    let mut env = ctx.env.clone();
    let home = if driver == "codex" {
        let home = match admitted_home {
            Some(home) => {
                codex_home::validate_run_home(&ctx.user_data, home).map_err(|_| UNAVAILABLE)?;
                home.to_path_buf()
            }
            None => codex_home::write_home_for_account(ctx, &current.home, |account| account == subject)?,
        };
        if codex_home::sign_in(Some(&home)).account_id.as_deref() != Some(subject.as_str()) {
            return Err(UNAVAILABLE);
        }
        codex_home::set_write_home(&mut env, &home).map_err(|_| UNAVAILABLE)?;
        home
    } else {
        env.insert("CLAUDE_CONFIG_DIR".into(), current.home.to_string_lossy().into_owned());
        current.home.clone()
    };
    let command = match &input.command {
        Some(command) => Some(PathBuf::from(command)),
        None => {
            let mut scoped = ctx.clone();
            scoped.env = env.clone();
            process::executable(&scoped, if driver == "codex" { Provider::Codex } else { Provider::Claude })
        }
    }
    .ok_or(UNAVAILABLE)?;
    let fingerprint = configuration_fingerprint(driver, &home, &command, &env).map_err(|()| UNAVAILABLE)?;
    let digest = hash(&[
        "native-default-configuration-v1".into(),
        connection_id.into(),
        input.driver_id.clone(),
        input.harness_id.clone(),
        current.source.environment_id.clone(),
        current.source.source_key.clone(),
        subject.clone(),
        fingerprint,
    ]);
    // Content revision: stable over identical native configuration, not a metadata-policy revision.
    // The full reference is always compared too; this safe integer is not an authority token.
    let revision = u64::from_str_radix(&digest[..13], 16).map_err(|_| UNAVAILABLE)? + 1;
    let choice = decode_choice(&json!({"kind": "agent_default", "connectionId": connection_id, "driverId": driver, "harnessId": harness})).ok_or(UNAVAILABLE)?;
    Ok(Snapshot {
        choice,
        home,
        subject,
        credential_present: current.source.credential_present,
        policy_revision: current.source.policy_revision,
        reference: format!("nd1_{digest}"),
        revision,
        env,
        driver,
        managed: current.source.source_key.starts_with("profile:"),
    })
}

/// A run admitted to omit its model. `assert_current` is asked again before
/// every use of the lease.
pub struct NativeDefaultRun {
    ctx: Context,
    input: Input,
    connection_id: String,
    choice: Value,
    legacy_connection_id: String,
    source: NativeRunSource,
    account_scope: &'static str,
    env: BTreeMap<String, String>,
    initial: Snapshot,
    workspace: String,
    guard: RunGuard,
}
impl NativeDefaultRun {
    /// `captureCodevalancheDesktopNativeDefaultRun`.
    pub fn capture(ctx: &Context, input: &Input) -> Result<Self, &'static str> {
        let choice = decode_choice(&input.choice).ok_or(UNAVAILABLE)?;
        if choice["driverId"] != input.driver_id.as_str() || choice["harnessId"] != input.harness_id.as_str() {
            return Err(UNAVAILABLE);
        }
        let connection_id = choice["connectionId"].as_str().ok_or(UNAVAILABLE)?.to_owned();
        let initial = snapshot(ctx, &connection_id, input, None)?;
        let workspace = workspace_fingerprint(input.workspace_root.as_deref(), initial.driver).map_err(|()| UNAVAILABLE)?;
        let source = NativeRunSource::capture(ctx, &connection_id, &input.driver_id, None).map_err(|_| UNAVAILABLE)?;
        let guard = RunGuard::capture(ctx, initial.driver, Some(&connection_id));
        let run = Self {
            ctx: ctx.clone(),
            input: input.clone(),
            legacy_connection_id: profiles::connection_id(initial.driver, &initial.subject),
            choice,
            account_scope: if initial.managed { "profile" } else { "active" },
            env: initial.env.clone(),
            connection_id,
            source,
            initial,
            workspace,
            guard,
        };
        run.assert_current()?;
        Ok(run)
    }

    pub fn connection_id(&self) -> &str {
        &self.connection_id
    }
    pub fn choice(&self) -> &Value {
        &self.choice
    }
    pub fn legacy_connection_id(&self) -> &str {
        &self.legacy_connection_id
    }
    pub fn source_reference(&self) -> &str {
        self.source.source_reference()
    }
    pub fn account_scope(&self) -> &'static str {
        self.account_scope
    }
    /// The environment the run's CLI starts in.
    pub fn env(&self) -> &BTreeMap<String, String> {
        &self.env
    }

    /// `assertCurrent`: whatever the lease was admitted under still holds.
    pub fn assert_current(&self) -> Result<(), &'static str> {
        self.source.assert_current().map_err(|_| UNAVAILABLE)?;
        let current = snapshot(&self.ctx, &self.connection_id, &self.input, Some(&self.initial.home))?;
        let initial = &self.initial;
        let unchanged = current.reference == initial.reference
            && current.revision == initial.revision
            && current.home == initial.home
            && current.subject == initial.subject
            && current.credential_present
            && current.policy_revision == initial.policy_revision
            && self.guard.can_dispatch_new_prompt()
            && workspace_fingerprint(self.input.workspace_root.as_deref(), initial.driver).map_err(|()| UNAVAILABLE)? == self.workspace;
        if unchanged { Ok(()) } else { Err(UNAVAILABLE) }
    }
}

#[cfg(test)]
#[path = "../../../../../../tests/adapters/native-default-run.rs"]
mod replay;

/// The driver and harness checks read the one registry; the 1.1.36 lists stay
/// here only as evidence that every choice is decided as before.
#[cfg(test)]
mod registry_ids {
    use super::decode_choice;
    use serde_json::json;

    const DRIVERS_1_1_36: [&str; 19] = [
        "openai", "codex", "anthropic", "anthropic-cli", "gemini", "deepseek", "grok", "zai", "zai-plan", "moonshot", "meta", "creator-local", "lmstudio", "openai-compatible-local",
        "openai-compatible-cloud", "acp", "opencode", "pi", "muse",
    ];
    const HARNESSES_1_1_36: [&str; 10] = ["claude-code", "codex", "deepseek-harness", "gemini-cli", "zcode", "grok", "acp", "opencode", "pi", "muse"];

    #[test]
    fn every_driver_and_harness_is_decided_as_in_1_1_36() {
        let drivers = DRIVERS_1_1_36.iter().copied().chain(["", "unknown", "Codex", " codex", "claude", "claude-cli"]);
        for driver in drivers {
            for harness in HARNESSES_1_1_36.iter().copied().chain(["", "unknown", "Codex", "claude"]) {
                let choice = json!({"kind": "agent_default", "connectionId": "c1", "driverId": driver, "harnessId": harness});
                let expected = DRIVERS_1_1_36.contains(&driver) && HARNESSES_1_1_36.contains(&harness);
                assert_eq!(decode_choice(&choice).is_some(), expected, "{driver:?} × {harness:?}");
            }
        }
    }
}
