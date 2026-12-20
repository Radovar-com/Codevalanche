//! Native port of `lib/desktop/codevalancheDesktopClaudeSessionStore.ts`: the
//! server-owned Claude session continuity store (`claude-threads.json`), plus
//! the start/resume/fork decision `claudeCliExternalAgentProvider.ts` makes
//! from it (lines 523-568) and the `#183` fork source check
//! (`planCodevalancheClaudeNativeFork`, codevalancheConversationNativeFork.ts:278).
//!
//! Byte-exact with Node for everything on disk: the document format, the
//! record order, the 2-space JSON with trailing newline, the legacy
//! `creator.desktop.claude_threads.v1` read, quarantine of unparsable JSON
//! (`<path>.corrupt-<ms>-<uuid>`) and the atomic publish through
//! `<profile>/.tmp-private` (durable-file-io.mjs `writeFileAtomicDurable`).
//! Fixtures: `tests/fixtures/fn3-agent-runtime/claude_sessions/`, recorded by
//! `scripts/fn3/claude-sessions-oracle.mts` from the real Node functions.
use crate::runtime::native_plans::Continuity;
use crate::{AgentError, AgentResult};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use codevalanche_fs_journal::atomic;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const STORE_FORMAT: &str = "codevalanche.desktop.claude_threads.v1";
pub const STORE_FORMAT_LEGACY_CREATOR: &str = "creator.desktop.claude_threads.v1";
pub const STORE_FILE_NAME: &str = "claude-threads.json";
pub const INVALID_FORMAT: &str = "codevalanche_desktop_claude_thread_store_invalid_format";
pub const PRIVATE_STAGING_DIRECTORY_NAME: &str = ".tmp-private";
const POSIX_USER_DATA_ROOT_NAME: &str = ".creator-desktop";
const MACOS_USER_DATA_ROOT_NAME: &str = "Codevalanche Desktop";
const CLAUDE_HARNESS_ID: &str = "claude-code";
const SESSION_KEY_DOMAIN: &[u8] = b"codevalanche.conversation-handoff-session.v1\0";

/// Node: one module-level promise chain serializes every upsert in the process.
static MUTATION: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountScope {
    pub account_ref: String,
    pub config_dir: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadRecord {
    pub workspace_id: String,
    pub conversation_id: String,
    pub model_id: String,
    pub credential_fingerprint: String,
    pub session_id: String,
    pub updated_at: String,
    pub account_scope: Option<AccountScope>,
}
impl ThreadRecord {
    /// The record exactly as Node serializes it (key order included).
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("workspaceId".into(), json!(self.workspace_id));
        map.insert("conversationId".into(), json!(self.conversation_id));
        map.insert("modelId".into(), json!(self.model_id));
        map.insert("credentialFingerprint".into(), json!(self.credential_fingerprint));
        map.insert("sessionId".into(), json!(self.session_id));
        map.insert("updatedAt".into(), json!(self.updated_at));
        if let Some(scope) = &self.account_scope {
            map.insert(
                "accountScope".into(),
                json!({"accountRef": scope.account_ref, "configDir": scope.config_dir}),
            );
        }
        Value::Object(map)
    }
}

/// `readCodevalancheDesktopClaudeThreadRecord` input. `account_scope` is the
/// raw caller value (Node normalizes it; an invalid one reads nothing).
#[derive(Clone, Debug, Default)]
pub struct ReadQuery {
    pub workspace_id: String,
    pub conversation_id: String,
    pub model_id: String,
    pub credential_fingerprint: String,
    pub account_scope: Option<AccountScope>,
    pub allow_model_change: bool,
}
/// `upsertCodevalancheDesktopClaudeThreadRecord` input.
#[derive(Clone, Debug, Default)]
pub struct UpsertInput {
    pub workspace_id: String,
    pub conversation_id: String,
    pub model_id: String,
    pub credential_fingerprint: String,
    pub session_id: String,
    pub account_scope: Option<AccountScope>,
}

fn invalid_format() -> AgentError {
    AgentError::new(500, INVALID_FORMAT, INVALID_FORMAT)
}

/// ECMAScript `String.prototype.trim` (WhiteSpace + LineTerminator), which is
/// not Rust's `str::trim` (U+FEFF trims in JS, U+0085 does not).
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| {
        matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

/// `CANONICAL_UUID_PATTERN` (no trimming: JS `$` matches only at the end).
pub fn is_canonical_uuid(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != 36 {
        return false;
    }
    let hex = |c: u8| c.is_ascii_digit() || (b'a'..=b'f').contains(&c);
    b.iter().enumerate().all(|(i, &c)| match i {
        8 | 13 | 18 | 23 => c == b'-',
        14 => (b'1'..=b'8').contains(&c),
        19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
        _ => hex(c),
    })
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// `isCanonicalIsoTimestamp`: `new Date(Date.parse(v)).toISOString() === v`.
pub fn is_canonical_iso_timestamp(value: &str) -> bool {
    let b = value.as_bytes();
    let (year, rest): (i64, &[u8]) = match b.first() {
        Some(b'+') | Some(b'-') if b.len() == 27 => {
            if !b[1..7].iter().all(u8::is_ascii_digit) {
                return false;
            }
            let magnitude: i64 = value[1..7].parse().unwrap_or(-1);
            let year = if b[0] == b'-' { -magnitude } else { magnitude };
            if (0..=9999).contains(&year) {
                return false; // toISOString writes these with four digits (and never -000000)
            }
            (year, &b[7..])
        }
        _ if b.len() == 24 => {
            if !b[0..4].iter().all(u8::is_ascii_digit) {
                return false;
            }
            (value[0..4].parse().unwrap_or(-1), &b[4..])
        }
        _ => return false,
    };
    // rest: -MM-DDTHH:mm:ss.sssZ
    let shape = b"-00-00T00:00:00.000Z";
    if rest.len() != shape.len()
        || !rest
            .iter()
            .zip(shape)
            .all(|(c, s)| if *s == b'0' { c.is_ascii_digit() } else { c == s })
    {
        return false;
    }
    let num = |a: usize, n: usize| -> i64 {
        rest[a..a + n].iter().fold(0, |acc, c| acc * 10 + (c - b'0') as i64)
    };
    let (month, day, hour, minute, second, ms) =
        (num(1, 2), num(4, 2), num(7, 2), num(10, 2), num(13, 2), num(16, 3));
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let month_days = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !(1..=12).contains(&month)
        || day < 1
        || day > month_days[(month - 1) as usize]
        || hour > 23
        || minute > 59
        || second > 59
    {
        return false;
    }
    let epoch_ms = days_from_civil(year, month, day) * 86_400_000
        + ((hour * 60 + minute) * 60 + second) * 1000
        + ms;
    epoch_ms.abs() <= 8_640_000_000_000_000
}

/// Node `path.isAbsolute(trimmed) ? path.resolve(trimmed) : null`.
pub fn normalize_absolute_path(value: &str) -> Option<String> {
    let trimmed = js_trim(value);
    if trimmed.is_empty() {
        return None;
    }
    resolve_absolute(trimmed)
}
#[cfg(not(windows))]
fn resolve_absolute(path: &str) -> Option<String> {
    if !path.starts_with('/') {
        return None;
    }
    Some(posix_normalize_absolute(path))
}
#[cfg(windows)]
fn resolve_absolute(path: &str) -> Option<String> {
    // path.win32.isAbsolute: a leading separator, or `X:` followed by one.
    let b = path.as_bytes();
    let sep = |c: u8| c == b'/' || c == b'\\';
    let absolute = sep(b[0]) || (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && sep(b[2]));
    if !absolute {
        return None;
    }
    // GetFullPathNameW: the same lexical resolution path.win32.resolve performs.
    std::path::absolute(path).ok().and_then(|p| p.to_str().map(str::to_owned))
}
/// path.posix.resolve of an absolute path: `.`/`..`/empty segments collapse,
/// no trailing separator except the root.
pub fn posix_normalize_absolute(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}
fn join(base: &str, tail: &[&str]) -> String {
    #[cfg(not(windows))]
    {
        posix_normalize_absolute(&format!("{base}/{}", tail.join("/")))
    }
    #[cfg(windows)]
    {
        let mut path = PathBuf::from(base);
        tail.iter().for_each(|t| path.push(t));
        path.to_string_lossy().into_owned()
    }
}

fn normalize_account_scope(scope: &AccountScope) -> Option<AccountScope> {
    let account_ref = js_trim(&scope.account_ref);
    let config_dir = normalize_absolute_path(&scope.config_dir)?;
    (!account_ref.is_empty()).then(|| AccountScope {
        account_ref: account_ref.to_owned(),
        config_dir,
    })
}

/// Host platform for the last-resort user-data root.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Windows,
    MacOs,
    Other,
}
impl Platform {
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOs
        } else {
            Self::Other
        }
    }
}

/// `resolveCodevalancheDesktopClaudeThreadStorePath(env, {platform, homedir})`.
/// `env` is the server process environment Node reads (`process.env` /
/// `input.input.env`), NOT a child launch environment.
pub fn resolve_store_path(
    env: &dyn Fn(&str) -> Option<String>,
    platform: Platform,
    homedir: &dyn Fn() -> String,
) -> String {
    let var = |name: &str| env(name).and_then(|v| normalize_absolute_path(&v));
    if let Some(explicit) = var("CODEVALANCHE_DESKTOP_CLAUDE_THREADS_PATH") {
        return explicit;
    }
    if let Some(user_data) = var("CODEVALANCHE_DESKTOP_USER_DATA_DIR") {
        return join(&user_data, &[STORE_FILE_NAME]);
    }
    if let Some(local) = var("LOCALAPPDATA") {
        return join(&local, &["CodevalancheDesktop", STORE_FILE_NAME]);
    }
    let home = var("HOME")
        .or_else(|| var("USERPROFILE"))
        .unwrap_or_else(homedir);
    match platform {
        Platform::MacOs => join(
            &home,
            &["Library", "Application Support", MACOS_USER_DATA_ROOT_NAME, STORE_FILE_NAME],
        ),
        Platform::Windows | Platform::Other => {
            join(&home, &[POSIX_USER_DATA_ROOT_NAME, STORE_FILE_NAME])
        }
    }
}

struct Document {
    records: Vec<ThreadRecord>,
    unreadable: bool,
}

fn load_document(store_path: &Path) -> AgentResult<Document> {
    let bytes = match fs::read(store_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(Document { records: vec![], unreadable: false })
        }
        Err(error) => return Err(error.into()),
    };
    parse_document(&String::from_utf8_lossy(&bytes))
}

fn parse_document(text: &str) -> AgentResult<Document> {
    let Ok(parsed) = serde_json::from_str::<Value>(text) else {
        return Ok(Document { records: vec![], unreadable: true });
    };
    let Some(object) = parsed.as_object() else {
        return Err(invalid_format());
    };
    let format = object.get("format").and_then(Value::as_str);
    if format != Some(STORE_FORMAT) && format != Some(STORE_FORMAT_LEGACY_CREATOR) {
        return Err(invalid_format());
    }
    let Some(records) = object.get("records").and_then(Value::as_array) else {
        return Err(invalid_format());
    };
    let records = records
        .iter()
        .map(normalize_record)
        .collect::<Option<Vec<_>>>()
        .ok_or_else(invalid_format)?;
    Ok(Document { records, unreadable: false })
}

fn key(raw: &Map<String, Value>, name: &str) -> String {
    raw.get(name).and_then(Value::as_str).map(js_trim).unwrap_or("").to_owned()
}

fn normalize_record(value: &Value) -> Option<ThreadRecord> {
    let raw = value.as_object()?;
    let text = |name: &str| raw.get(name).and_then(Value::as_str).unwrap_or("").to_owned();
    let account_scope = match raw.get("accountScope") {
        None => None,
        Some(scope) => Some(normalize_account_scope(&AccountScope {
            account_ref: scope.get("accountRef").and_then(Value::as_str).map(str::to_owned).unwrap_or_default(),
            config_dir: scope.get("configDir").and_then(Value::as_str).map(str::to_owned).unwrap_or_default(),
        })
        .filter(|_| scope.is_object())?),
    };
    let record = ThreadRecord {
        workspace_id: key(raw, "workspaceId"),
        conversation_id: key(raw, "conversationId"),
        model_id: key(raw, "modelId"),
        credential_fingerprint: key(raw, "credentialFingerprint"),
        session_id: text("sessionId"),
        updated_at: text("updatedAt"),
        account_scope,
    };
    let valid = !record.workspace_id.is_empty()
        && !record.conversation_id.is_empty()
        && !record.model_id.is_empty()
        && !record.credential_fingerprint.is_empty()
        && is_canonical_uuid(&record.session_id)
        && is_canonical_iso_timestamp(&record.updated_at);
    valid.then_some(record)
}

fn same_identity(record: &ThreadRecord, w: &str, c: &str, m: &str, f: &str) -> bool {
    record.workspace_id == js_trim(w)
        && record.conversation_id == js_trim(c)
        && record.model_id == js_trim(m)
        && record.credential_fingerprint == js_trim(f)
}

/// `readCodevalancheDesktopClaudeThreadRecord`. The production caller always
/// passes `allow_model_change: true` (claudeCliExternalAgentProvider.ts:535).
pub fn read(store_path: &Path, query: &ReadQuery) -> AgentResult<Option<ThreadRecord>> {
    let document = load_document(store_path)?;
    let (w, c, m, f) = (
        &query.workspace_id,
        &query.conversation_id,
        &query.model_id,
        &query.credential_fingerprint,
    );
    if query.account_scope.is_none() && !query.allow_model_change {
        return Ok(document.records.into_iter().find(|r| same_identity(r, w, c, m, f)));
    }
    let scope = query.account_scope.as_ref().and_then(normalize_account_scope);
    if query.account_scope.is_some() && scope.is_none() {
        return Ok(None);
    }
    let mut matches: Vec<ThreadRecord> = document
        .records
        .into_iter()
        .filter(|record| {
            if record.workspace_id != js_trim(w) || record.conversation_id != js_trim(c) {
                return false;
            }
            if !query.allow_model_change && record.model_id != js_trim(m) {
                return false;
            }
            let same_account = matches!((&scope, &record.account_scope), (Some(s), Some(r)) if s == r);
            if record.account_scope.is_some() && !same_account {
                return false;
            }
            same_account || record.credential_fingerprint == js_trim(f)
        })
        .collect();
    // Array.prototype.sort is stable; `b.updatedAt.localeCompare(a.updatedAt)`
    // on canonical ISO strings of the same width is the ordinal order.
    matches.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(matches.into_iter().next())
}

/// `upsertCodevalancheDesktopClaudeThreadRecord`, with `now` = Node's
/// `input.now?.() ?? new Date().toISOString()`.
pub fn upsert(store_path: &Path, input: &UpsertInput, now: Option<&str>) -> AgentResult<ThreadRecord> {
    let (w, c, m, f) = (
        js_trim(&input.workspace_id),
        js_trim(&input.conversation_id),
        js_trim(&input.model_id),
        js_trim(&input.credential_fingerprint),
    );
    let session_id = js_trim(&input.session_id);
    let account_scope = input.account_scope.as_ref().and_then(normalize_account_scope);
    if [w, c, m, f].iter().any(|v| v.is_empty())
        || !is_canonical_uuid(session_id)
        || (input.account_scope.is_some() && account_scope.is_none())
    {
        return Err(invalid_format());
    }
    let _guard = MUTATION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let document = load_document(store_path)?;
    let updated_at = match now {
        Some(now) => now.to_owned(),
        None => chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    if !is_canonical_iso_timestamp(&updated_at) {
        return Err(invalid_format());
    }
    if document.unreadable {
        quarantine_unreadable_file(store_path)?;
    }
    let record = ThreadRecord {
        workspace_id: w.to_owned(),
        conversation_id: c.to_owned(),
        model_id: m.to_owned(),
        credential_fingerprint: f.to_owned(),
        session_id: session_id.to_owned(),
        updated_at,
        account_scope,
    };
    let mut records = vec![record.to_json()];
    records.extend(
        document
            .records
            .iter()
            .filter(|existing| !same_identity(existing, w, c, m, f))
            .map(ThreadRecord::to_json),
    );
    let mut doc = Map::new();
    doc.insert("format".into(), json!(STORE_FORMAT));
    doc.insert("records".into(), Value::Array(records));
    let text = serde_json::to_string_pretty(&Value::Object(doc))
        .map_err(|e| AgentError::new(500, "agent_io_error", e.to_string()))?;
    write_file_atomic_durable(store_path, format!("{text}\n").as_bytes())?;
    Ok(record)
}

/// Delete chat (Maintainer, 24 Nov 2026): once Claude Code's own files of a
/// deleted chat are gone (`codevalanche_conversations::archive::cli_copies`),
/// its rows leave this store too, every model and account of it. Under the
/// same lock as `upsert`, so a run recording another chat loses nothing.
/// `false` when the chat had no row. An unreadable store is left as it is.
pub fn forget_conversation(store_path: &Path, workspace_id: &str, conversation_id: &str) -> AgentResult<bool> {
    let (w, c) = (js_trim(workspace_id), js_trim(conversation_id));
    if w.is_empty() || c.is_empty() {
        return Ok(false);
    }
    let _guard = MUTATION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let document = load_document(store_path)?;
    if document.unreadable {
        return Ok(false);
    }
    let kept: Vec<Value> = document
        .records
        .iter()
        .filter(|record| record.workspace_id != w || record.conversation_id != c)
        .map(ThreadRecord::to_json)
        .collect();
    if kept.len() == document.records.len() {
        return Ok(false);
    }
    let mut doc = Map::new();
    doc.insert("format".into(), json!(STORE_FORMAT));
    doc.insert("records".into(), Value::Array(kept));
    let text = serde_json::to_string_pretty(&Value::Object(doc))
        .map_err(|e| AgentError::new(500, "agent_io_error", e.to_string()))?;
    write_file_atomic_durable(store_path, format!("{text}\n").as_bytes())?;
    Ok(true)
}

fn random_uuid() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

fn is_transient_lock(error: &std::io::Error) -> bool {
    // isTransientFsLockError: EPERM / EBUSY / EACCES, on win32 only.
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33 | 170))
}
fn rename_with_transient_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1000);
    let mut backoff = 10u64;
    loop {
        match atomic::move_entry(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => {
                let now = std::time::Instant::now();
                if !is_transient_lock(&error) || now >= deadline {
                    return Err(error);
                }
                let remaining = (deadline - now).as_millis() as u64;
                std::thread::sleep(std::time::Duration::from_millis(backoff.min(remaining)));
                backoff = (backoff * 2).min(160);
            }
        }
    }
}

/// `quarantineUnreadableFile`: `<path>.corrupt-<Date.now()>-<uuid>`.
fn quarantine_unreadable_file(path: &Path) -> AgentResult<PathBuf> {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".corrupt-{}-{}", chrono::Utc::now().timestamp_millis(), random_uuid()));
    let destination = PathBuf::from(name);
    rename_with_transient_retry(path, &destination)?;
    Ok(destination)
}

fn temp_suffix() -> String {
    format!(".tmp.{}.{}", std::process::id(), random_uuid())
}

/// `writeFileAtomicDurable(path, bytes, {stagingDirectory: <dir>/.tmp-private})`.
pub(crate) fn write_file_atomic_durable(path: &Path, bytes: &[u8]) -> AgentResult<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let staging = parent.join(PRIVATE_STAGING_DIRECTORY_NAME);
    let staged_dir = fs::symlink_metadata(&staging).map(|m| m.is_dir()).unwrap_or(false);
    let file_name = path.file_name().unwrap_or_default();
    if staged_dir {
        let mut name = file_name.to_owned();
        name.push(temp_suffix());
        match publish_through_temp(&staging.join(name), path, bytes) {
            Ok(()) => return Ok(()),
            // isStagingFallbackError: ENOENT / EXDEV fall back beside the target.
            Err(error) if error.kind() == ErrorKind::NotFound || error.kind() == ErrorKind::CrossesDevices => {}
            Err(error) => return Err(error.into()),
        }
    }
    let mut temp = path.as_os_str().to_owned();
    temp.push(temp_suffix());
    publish_through_temp(Path::new(&temp), path, bytes).map_err(Into::into)
}

fn publish_through_temp(temp: &Path, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let result = (|| {
        atomic::create_new_file(temp, bytes)?;
        rename_with_transient_retry(temp, path)?;
        // syncFileDirectory: best effort, after publication.
        if let Some(dir) = path.parent() {
            if let Ok(handle) = fs::File::open(dir) {
                let _ = handle.sync_all();
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

/// `hashCodevalancheConversationHandoffSessionId`: the session KEY a run's
/// durable evidence carries instead of the Claude session id.
pub fn session_key(session_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(SESSION_KEY_DOMAIN);
    hasher.update(session_id.as_bytes());
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// The Claude part of a resolved `#183` fork origin
/// (`CodevalancheNativeForkOrigin`); the lineage walk itself is the
/// conversation owner's (`resolveCodevalancheConversationNativeForkLineage`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkOrigin {
    pub source_conversation_id: String,
    /// `origin.destination.harnessId`.
    pub harness_id: String,
    /// `origin.failedAttempts["claude-code"]` is set.
    pub claude_attempt_failed: bool,
    /// `origin.claude`: `(sessionKey, resumeAtEntryId)`.
    pub claude: Option<(String, String)>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ForkResolution {
    NotForked,
    /// Fresh for a lineage reason, including an unreadable lineage.
    Fresh,
    Origin(ForkOrigin),
}

/// claudeCliExternalAgentProvider.ts:557-568 + planCodevalancheClaudeNativeFork:
/// a stored record resumes its session; otherwise a fork whose source
/// conversation's own record (read with the same identity, `allowModelChange`)
/// holds the anchor's session forks it under a new session id; anything else
/// starts a new session. `resolve` and `read_source` run only when needed, as in
/// Node; a failed source read starts fresh (`.catch(() => null)`).
pub fn continuity(
    stored: Option<&ThreadRecord>,
    resolve: impl FnOnce() -> ForkResolution,
    read_source: impl FnOnce(&str) -> AgentResult<Option<ThreadRecord>>,
    new_session_id: impl FnOnce() -> String,
) -> Continuity {
    if let Some(stored) = stored {
        return Continuity::ClaudeResume { session_id: stored.session_id.clone() };
    }
    let launch = match resolve() {
        ForkResolution::Origin(origin)
            if origin.harness_id == CLAUDE_HARNESS_ID && !origin.claude_attempt_failed =>
        {
            origin.claude.and_then(|(key, entry)| {
                read_source(&origin.source_conversation_id)
                    .ok()
                    .flatten()
                    .filter(|record| session_key(&record.session_id) == key)
                    .map(|record| (record.session_id, entry))
            })
        }
        _ => None,
    };
    let session_id = new_session_id();
    match launch {
        Some((source_session_id, resume_at_entry_id)) => Continuity::ClaudeFork {
            session_id,
            source_session_id,
            resume_at_entry_id,
        },
        None => Continuity::ClaudeStart { session_id },
    }
}

/// Node's `randomUUID()` for a fresh session (claudeCliExternalAgentProvider.ts:557).
pub fn new_session_id() -> String {
    random_uuid()
}

#[cfg(test)]
mod forget_conversation_tests {
    use super::*;

    fn record(dir: &Path, conversation: &str, model: &str) -> ThreadRecord {
        upsert(
            &dir.join(STORE_FILE_NAME),
            &UpsertInput {
                workspace_id: "cws_one".into(),
                conversation_id: conversation.into(),
                model_id: model.into(),
                credential_fingerprint: "fingerprint".into(),
                session_id: new_session_id(),
                account_scope: None,
            },
            Some("2026-11-24T10:00:00.000Z"),
        )
        .unwrap()
    }

    // Maintainer, 24 Nov 2026: a deleted chat's rows (its session ids and account)
    // leave the store once Claude's own files of it are gone.
    #[test]
    fn a_deleted_chats_rows_leave_the_store_and_every_other_row_stays_as_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STORE_FILE_NAME);
        let first = record(dir.path(), "conv_gone", "opus");
        let second = record(dir.path(), "conv_gone", "sonnet");
        let kept = record(dir.path(), "conv_live", "opus");
        assert!(forget_conversation(&path, " cws_one ", "conv_gone").unwrap());
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains(&first.session_id) && !text.contains(&second.session_id) && !text.contains("conv_gone"), "{text}");
        let left = load_document(&path).unwrap();
        assert_eq!(left.records, vec![kept.clone()], "the other chat's row is byte for byte what upsert wrote");
        assert!(text.ends_with("]\n}\n"), "the store keeps its format");
        // Nothing to do is not a write.
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        assert!(!forget_conversation(&path, "cws_one", "conv_gone").unwrap());
        assert!(!forget_conversation(&path, "cws_other", "conv_live").unwrap(), "the same chat id in another project is another chat");
        assert!(!forget_conversation(&path, "", "conv_live").unwrap());
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
        assert!(!forget_conversation(&dir.path().join("absent.json"), "cws_one", "conv_live").unwrap());
    }

    #[test]
    fn a_store_that_cannot_be_read_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(STORE_FILE_NAME);
        fs::write(&path, "{ not json").unwrap();
        assert!(!forget_conversation(&path, "cws_one", "conv_gone").unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ not json", "not quarantined, not rewritten: the next run decides");
    }
}
