//! Persistent shell diagnostics: `<userData>/logs/main.log`.
//!
//! WHY THIS EXISTS. The shell used to write diagnostics only via `eprintln!` to
//! an uncaptured stderr, so when the installed app misbehaved in the field it
//! left NO trace. Electron had already solved this: its `main-logger.cjs` (deleted
//! with the shell) wrote every main-process line to `<userData>/logs/main.log` with size-based
//! rotation. This module reproduces that file, in that format, for the Tauri
//! shell — a field incident on either shell reads the same way.
//!
//! THE LINE FORMAT IS MEASURED, NOT INVENTED. `formatElectronMainLog` produces
//!
//! ```text
//! ${utc} +${elapsedMs.toFixed(3)}ms [${level}] [codevalanche-desktop] ${message} ${JSON.stringify(details)}\n
//! ```
//!
//! with the whole line capped at 4096 characters (the body is sliced to
//! `4096 - prefix.length - 1` before the newline). `format_line` below matches
//! it byte for byte — the parity test pins output captured by running the real
//! `main-logger.cjs` under node, so drift on either side breaks a test rather
//! than a field investigation.
//!
//! FAIL-OPEN IS THE LAW HERE. A logging failure must never take the shell down
//! or eat a boot: every filesystem error degrades to the stderr copy (which is
//! always written first — dev runs read stderr), and a poisoned lock skips the
//! file rather than panicking. Nothing in this module unwraps on the write path.
//!
//! THREAD-SAFE BY CONSTRUCTION. Callers only enqueue complete formatted lines
//! on an unbounded channel. A dedicated worker owns the file sink and performs
//! every open, append, and rotation; the elapsed clock lives behind `OnceLock`.

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    mpsc::{self, SyncSender, TrySendError},
    Arc, Mutex, OnceLock,
};
use std::thread::JoinHandle;
use std::time::Instant;

use codevalanche_fs_journal::atomic::{move_entry, open_append, open_scratch_file, write_scratch_file};
use serde_json::Value;

#[path = "logging_privacy.rs"]
mod privacy;

/// Same cap as `ELECTRON_MAIN_LOG_MAX_LINE_LENGTH`.
const MAX_LINE_LENGTH: usize = 4096;
/// Each generation is bounded to 20 MiB.
const MAIN_LOG_MAX_BYTES: u64 = 20 * 1024 * 1024;
/// `main.log` plus `.1` through `.4`.
const MAIN_LOG_MAX_FILES: u32 = 5;
const MAIN_LOG_QUEUE_CAPACITY: usize = 1024;
/// Same tag `formatElectronMainLog` writes.
const LOG_TAG: &str = "codevalanche-desktop";
/// Same schema string Electron's boot timeline entries carry in main.log.
const BOOT_TIMELINE_SCHEMA: &str = "codevalanche.desktop.boot-timeline@1";

/// The four levels `formatElectronMainLog` normalizes to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Debug => "debug",
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
        }
    }
}

/// Log a formatted line at `$level` (a `Level` variant name), through the same
/// path as [`log`]: the Electron main.log format, the stderr copy, the file.
///
/// ```ignore
/// crate::shell_log!(Error, "boot_failed:{error}");
/// ```
#[macro_export]
macro_rules! shell_log {
    ($level:ident, $($arg:tt)*) => {
        $crate::logging::log($crate::logging::Level::$level, &format!($($arg)*), None)
    };
}

// ---------------------------------------------------------------------------
// The global logger
// ---------------------------------------------------------------------------

struct ShellLogger {
    /// The elapsed-milliseconds origin, `performance.now()`'s role in the
    /// Electron logger. First touch of the logger starts the clock.
    started: Instant,
    worker: Mutex<Option<MainLogWorker>>,
}

static LOGGER: OnceLock<ShellLogger> = OnceLock::new();

fn logger() -> &'static ShellLogger {
    LOGGER.get_or_init(|| ShellLogger {
        started: Instant::now(),
        worker: Mutex::new(None),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnqueueResult {
    Queued,
    Dropped,
}

enum WorkerMessage {
    Line(String),
    Flush(mpsc::Sender<std::io::Result<()>>),
    Shutdown(mpsc::Sender<std::io::Result<()>>),
}

struct MainLogWorker {
    sender: Option<SyncSender<WorkerMessage>>,
    dropped: Arc<AtomicU64>,
    join: Option<JoinHandle<()>>,
    #[cfg(test)]
    capacity: usize,
}

impl MainLogWorker {
    fn spawn(logs_dir: PathBuf) -> std::io::Result<Self> {
        let capacity = MAIN_LOG_QUEUE_CAPACITY;
        let (sender, receiver) = mpsc::sync_channel::<WorkerMessage>(capacity);
        let dropped = Arc::new(AtomicU64::new(0));
        let worker_dropped = Arc::clone(&dropped);
        let join = std::thread::Builder::new()
            .name("codevalanche-main-log".to_owned())
            .spawn(move || match FileSink::open(&logs_dir) {
                Ok(sink) => {
                    let sink = std::cell::RefCell::new(sink);
                    run_worker_loop(
                        receiver,
                        &worker_dropped,
                        |line| sink.borrow_mut().append(line),
                        || sink.borrow_mut().flush(),
                    );
                }
                Err(error) => {
                    let message = format!(
                        "codevalanche main.log unavailable; continuing on stderr only: {error}\n"
                    );
                    let _ = std::io::stderr().write_all(message.as_bytes());
                }
            })?;
        Ok(Self {
            sender: Some(sender),
            dropped,
            join: Some(join),
            #[cfg(test)]
            capacity,
        })
    }

    #[cfg(test)]
    fn spawn_with_writer<WriteLine>(write_line: WriteLine) -> std::io::Result<Self>
    where
        WriteLine: FnMut(String) + Send + 'static,
    {
        Self::spawn_with_writer_and_capacity(MAIN_LOG_QUEUE_CAPACITY, write_line)
    }

    #[cfg(test)]
    fn spawn_with_writer_and_capacity<WriteLine>(
        capacity: usize,
        mut write_line: WriteLine,
    ) -> std::io::Result<Self>
    where
        WriteLine: FnMut(String) + Send + 'static,
    {
        let (sender, receiver) = mpsc::sync_channel::<WorkerMessage>(capacity);
        let dropped = Arc::new(AtomicU64::new(0));
        let worker_dropped = Arc::clone(&dropped);
        let join = std::thread::Builder::new()
            .name("codevalanche-main-log-test".to_owned())
            .spawn(move || {
                run_worker_loop(
                    receiver,
                    &worker_dropped,
                    |line| write_line(line.to_owned()),
                    || Ok(()),
                );
            })?;
        Ok(Self {
            sender: Some(sender),
            dropped,
            join: Some(join),
            capacity,
        })
    }

    fn enqueue(&self, line: String) -> EnqueueResult {
        let Some(sender) = &self.sender else {
            return EnqueueResult::Dropped;
        };
        match sender.try_send(WorkerMessage::Line(line)) {
            Ok(()) => EnqueueResult::Queued,
            Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                EnqueueResult::Dropped
            }
        }
    }

    fn flush(&self) -> std::io::Result<()> {
        let sender = self
            .sender
            .as_ref()
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "worker stopped"))?;
        let (acknowledge, acknowledged) = mpsc::channel();
        sender
            .send(WorkerMessage::Flush(acknowledge))
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "worker stopped"))?;
        acknowledged
            .recv()
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "worker stopped"))?
    }

    fn shutdown(&mut self) -> std::io::Result<()> {
        let Some(sender) = self.sender.take() else {
            return Ok(());
        };
        let (acknowledge, acknowledged) = mpsc::channel();
        let sent = sender
            .send(WorkerMessage::Shutdown(acknowledge))
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "worker stopped"));
        let flushed = if sent.is_ok() {
            acknowledged.recv().map_err(|_| {
                std::io::Error::new(std::io::ErrorKind::BrokenPipe, "worker stopped")
            })?
        } else {
            sent
        };
        let joined = if let Some(join) = self.join.take() {
            join.join()
                .map_err(|_| std::io::Error::other("main-log worker panicked"))
        } else {
            Ok(())
        };
        flushed.and(joined)
    }

    #[cfg(test)]
    fn pending_capacity(&self) -> usize {
        self.capacity
    }

    #[cfg(test)]
    fn dropped_lines(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

fn dropped_summary(count: u64) -> String {
    format_line(
        Level::Warn,
        &format!("dropped {count} main-log lines because the worker queue was full"),
        None,
        &utc_now_iso(),
        0.0,
    )
}

fn run_worker_loop<WriteLine, Flush>(
    receiver: mpsc::Receiver<WorkerMessage>,
    dropped: &AtomicU64,
    mut write_line: WriteLine,
    mut flush: Flush,
) where
    WriteLine: FnMut(&str),
    Flush: FnMut() -> std::io::Result<()>,
{
    let emit_dropped = |write_line: &mut WriteLine| {
        let count = dropped.swap(0, Ordering::AcqRel);
        if count > 0 {
            write_line(&dropped_summary(count));
        }
    };
    while let Ok(message) = receiver.recv() {
        match message {
            WorkerMessage::Line(line) => {
                emit_dropped(&mut write_line);
                write_line(&line);
            }
            WorkerMessage::Flush(acknowledge) => {
                emit_dropped(&mut write_line);
                let _ = acknowledge.send(flush());
            }
            WorkerMessage::Shutdown(acknowledge) => {
                emit_dropped(&mut write_line);
                let _ = acknowledge.send(flush());
                break;
            }
        }
    }
}

fn install_main_log_worker(
    slot: &Mutex<Option<MainLogWorker>>,
    logs_dir: PathBuf,
) -> std::io::Result<bool> {
    let mut guard = slot
        .lock()
        .map_err(|_| std::io::Error::other("main-log worker lock poisoned"))?;
    if guard.is_some() {
        return Ok(false);
    }
    *guard = Some(MainLogWorker::spawn(logs_dir)?);
    Ok(true)
}

/// Attach the `<userData>/logs/main.log` file sink.
///
/// Called once user data resolves, BEFORE bootstrap starts, so every boot
/// milestone is queued for the file. Everything logged before this call (or
/// after a failed one) still reaches stderr — configuring the file is an
/// upgrade, never a precondition. The worker also performs rotate-at-open when
/// the previous run left an oversized file.
pub fn init_file_logging(user_data_path: &Path) {
    let logs_dir = codevalanche_platform::paths::logs(user_data_path);
    match install_main_log_worker(&logger().worker, logs_dir) {
        Ok(_) => {}
        Err(error) => {
            // Fail-open: the shell keeps running on stderr alone, and says so
            // once — through the logger, which at this point has no sink.
            log(
                Level::Error,
                "file logging unavailable; continuing on stderr only",
                Some(serde_json::json!({ "error": error.to_string() })),
            );
        }
    }
}

pub fn flush_file_logging() {
    if let Ok(guard) = logger().worker.lock() {
        if let Some(worker) = guard.as_ref() {
            let _ = worker.flush();
        }
    }
}

pub fn shutdown_file_logging() {
    crate::server_error_journal::crash_box::end_session(); // P28: an end the app chose is not a crash.
    let worker = logger()
        .worker
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    if let Some(mut worker) = worker {
        let _ = worker.shutdown();
    }
}

/// Write one line: stderr always (dev runs read it), the file when configured.
pub fn log(level: Level, message: &str, details: Option<Value>) {
    let shell = logger();
    let elapsed_ms = shell.started.elapsed().as_secs_f64() * 1000.0;
    emit(
        shell,
        level,
        message,
        details.as_ref(),
        &utc_now_iso(),
        elapsed_ms,
    );
}

/// [`log`] at info.
pub fn info(message: &str, details: Option<Value>) {
    log(Level::Info, message, details);
}

/// [`log`] at warn.
pub fn warn(message: &str, details: Option<Value>) {
    log(Level::Warn, message, details);
}

/// [`log`] at error.
pub fn error(message: &str, details: Option<Value>) {
    log(Level::Error, message, details);
}

/// One boot milestone, in the shape Electron's `recordBootEvent` writes into
/// main.log: message `boot.<event>`, details carrying the timeline schema, the
/// event name, the timestamp pair and the outcome. Electron additionally keeps
/// `boot-timeline.jsonl`; the shell reconstructs a field incident from main.log
/// alone, so only the main.log line is reproduced here.
pub fn boot_event(event: &str, outcome: &str, extra: Option<Value>) {
    let shell = logger();
    let utc = utc_now_iso();
    let elapsed_ms = shell.started.elapsed().as_secs_f64() * 1000.0;
    let mut details = serde_json::Map::new();
    details.insert("schema".into(), Value::String(BOOT_TIMELINE_SCHEMA.into()));
    details.insert("event".into(), Value::String(event.to_owned()));
    details.insert("utc".into(), Value::String(utc.clone()));
    details.insert(
        "elapsedMs".into(),
        serde_json::json!((elapsed_ms * 1000.0).round() / 1000.0),
    );
    details.insert("outcome".into(), Value::String(outcome.to_owned()));
    if let Some(Value::Object(map)) = extra {
        for (key, value) in map {
            // 28 Nov 2026: a step's own detail never replaces the line's fields (a step once sent
            // its duration as `elapsedMs` and moved itself 21 s later on the timeline).
            details.entry(key).or_insert(value);
        }
    }
    let level = if outcome == "failed" || outcome == "error" {
        Level::Error
    } else {
        Level::Info
    };
    emit(
        shell,
        level,
        &format!("boot.{event}"),
        Some(&Value::Object(details)),
        &utc,
        elapsed_ms,
    );
}

fn emit(
    shell: &ShellLogger,
    level: Level,
    message: &str,
    details: Option<&Value>,
    utc: &str,
    elapsed_ms: f64,
) {
    let line = format_line(level, message, details, utc, elapsed_ms);
    // stderr FIRST and unconditionally: the current dev workflow reads the
    // shell's stderr, and the file below is allowed to fail. `eprintln!` would
    // panic on a closed stderr, which a detached packaged app can have — write
    // through the raw handle and ignore the result instead.
    let _ = std::io::stderr().write_all(line.as_bytes());
    if let Ok(guard) = shell.worker.lock() {
        if let Some(worker) = guard.as_ref() {
            let _ = worker.enqueue(line);
        }
    }
}

// ---------------------------------------------------------------------------
// Formatting — byte parity with formatElectronMainLog
// ---------------------------------------------------------------------------

/// Build one main.log line exactly as `formatElectronMainLog` does.
///
/// Kept as a pure function of its inputs so the parity test can pin it against
/// lines captured from the real `main-logger.cjs` under node.
fn format_line(
    level: Level,
    message: &str,
    details: Option<&Value>,
    utc: &str,
    elapsed_ms: f64,
) -> String {
    let prefix = format!("{utc} +{elapsed_ms:.3}ms [{}] [{LOG_TAG}] ", level.as_str());
    let budget = MAX_LINE_LENGTH
        .saturating_sub(prefix.len())
        .saturating_sub(1);
    let mut body = redact_text(message);
    let coded_details = if matches!(level, Level::Warn | Level::Error) {
        let mut record = details
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let supplied = record.get("code").and_then(Value::as_str);
        let candidate = supplied.unwrap_or_else(|| message.split(':').next().unwrap_or(""));
        let code = if !candidate.is_empty()
            && candidate.len() <= 128
            && candidate
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            candidate.to_owned()
        } else {
            "shell_error".to_owned()
        };
        record.insert("code".into(), Value::String(code));
        Some(Value::Object(record))
    } else {
        details.cloned()
    };
    if let Some(details) = coded_details.as_ref() {
        let safe_details = redact_value(details);
        let mut serialized = serde_json::to_string(&safe_details)
            .unwrap_or_else(|_| "\"[Unserializable]\"".to_owned());
        if matches!(level, Level::Warn | Level::Error) {
            if serialized.len() > budget / 2 {
                serialized =
                    serde_json::json!({"code": safe_details["code"], "detailsTruncated": true})
                        .to_string();
            }
            // Reserve the structured code before shortening a long message.
            body = truncate_at_char_boundary(&body, budget.saturating_sub(serialized.len() + 1))
                .to_owned();
        }
        body.push(' ');
        body.push_str(&serialized);
    }
    // `body.slice(0, Math.max(0, MAX - prefix.length - 1))` in the original.
    // JS slices UTF-16 code units; this slices bytes at a char boundary, which
    // is identical for the ASCII diagnostics the shell writes.
    let mut line = prefix;
    line.push_str(truncate_at_char_boundary(&body, budget));
    line.push('\n');
    line
}

/// `new Date().toISOString()`: UTC, millisecond precision, trailing Z.
fn utc_now_iso() -> String {
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond(),
    )
}

fn truncate_at_char_boundary(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------
//
// A DELIBERATELY LIGHTER PASS than sanitizeElectronMainLogText. The Electron
// logger redacts a dozen credential shapes because it also mirrors the
// sidecar's raw stdout/stderr into main.log; the shell logs only its own
// diagnostics. The two shapes that could still leak here — a bearer token in a
// proxied error and an UPPER_CASE env assignment ending in TOKEN/SECRET/KEY/
// PASSWORD (the same suffix set Electron's env rule matches) — are covered.
// Secret-NAMED keys inside structured details are redacted wholesale, matching
// isElectronMainLogSecretKey's word list.
//
// S1 (15 Oct 2026): a provider key pasted into an error, a URL or a lower-case
// `token=` carries no secret-shaped name, so bare provider tokens are matched
// by their own prefix too: `sk-`, `gh[pousr]_`, `github_pat_`, `AIza` and
// `xox[baprse]-` (plus the `xoxo-` this filter already caught), each with the
// same minimum body length the diagnostics redaction
// (codevalancheDiagnosticsRedaction.ts) uses, so a word that merely starts
// like a prefix (`sk-short`, `desk-top`) stays readable. The prefix list
// mirrors that TS filter; change both together.

pub(crate) fn redact_text(text: &str) -> String {
    let text = privacy::redact(text);
    let text = text.as_str();
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if let Some(from) = credential_value_start(text, index) {
            let (value_start, value_end) = credential_value_range(bytes, from);
            if value_end != value_start {
                out.push_str(&text[index..value_start]);
                out.push_str("[REDACTED]");
                index = value_end;
                continue;
            }
        }
        if let Some(next) = redact_provider_token(text, index, &mut out) {
            index = next;
            continue;
        }
        let next = next_char_boundary(text, index);
        out.push_str(&text[index..next]);
        index = next;
    }
    // Then every other vendor shape of the one shared list (AKIA/ASIA,
    // glpat-, hf_, sk_live_/rk_live_, npm_, ...): text with none is unchanged.
    codevalanche_redaction::mask(&out)
}

/// Locate a value after a bearer keyword or a recognised credential assignment.
fn credential_value_start(text: &str, index: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if index + 7 <= bytes.len()
        && bytes[index..index + 6].eq_ignore_ascii_case(b"bearer")
        && bytes[index + 6].is_ascii_whitespace()
        && (index == 0 || !(bytes[index - 1].is_ascii_alphanumeric() || bytes[index - 1] == b'_'))
    {
        return Some(index + 6);
    }
    if bytes[index] != b'=' || index == 0 {
        return None;
    }
    let mut name_end = index;
    while name_end > 0 && bytes[name_end - 1].is_ascii_whitespace() {
        name_end -= 1;
    }
    let mut name_start = name_end;
    while name_start > 0
        && (bytes[name_start - 1].is_ascii_alphanumeric() || bytes[name_start - 1] == b'_')
    {
        name_start -= 1;
    }
    let name = &text[name_start..name_end];
    // Retain the original all-caps suffix rule as well: legacy names such as
    // APIKEY were protected before structured/camelCase names were added.
    let legacy_secret = ["TOKEN", "SECRET", "KEY", "PASSWORD"]
        .iter()
        .any(|suffix| name.ends_with(suffix));
    (legacy_secret || is_secret_key(name)).then_some(index + 1)
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// A bare provider token → `[REDACTED]`, prefix included. Only at the start
/// of a token-shaped run, so `desk-…` never matches as `sk-…`.
fn redact_provider_token(text: &str, index: usize, out: &mut String) -> Option<usize> {
    let bytes = text.as_bytes();
    if index > 0 && is_token_byte(bytes[index - 1]) {
        return None;
    }
    let rest = &bytes[index..];
    let (prefix_len, min_body) = codevalanche_redaction::DESKTOP_LOG_PREFIXES
        .iter()
        .find(|(prefix, _)| rest.starts_with(prefix))
        .map(|(prefix, min_body)| (prefix.len(), *min_body))
        .or_else(|| {
            let (stem, kinds, separator, min_body) = codevalanche_redaction::DESKTOP_LOG_SLACK;
            let prefix_len = stem.len() + 2;
            (rest.len() >= prefix_len
                && rest.starts_with(stem)
                && kinds.contains(&rest[stem.len()])
                && rest[prefix_len - 1] == separator)
                .then_some((prefix_len, min_body))
        })?;
    let body_start = index + prefix_len;
    let mut end = body_start;
    while end < bytes.len() && is_token_byte(bytes[end]) {
        end += 1;
    }
    if end - body_start < min_body {
        return None;
    }
    out.push_str("[REDACTED]");
    Some(end)
}

/// Consume a whole value, including adjacent quoted and bare fragments such
/// as `"first half"tail`. Both backslash/backtick escapes and doubled quotes
/// occur in CLI diagnostics. An unterminated quote consumes the rest.
fn credential_value_range(bytes: &[u8], mut start: usize) -> (usize, usize) {
    while start < bytes.len() && bytes[start].is_ascii_whitespace() {
        start += 1;
    }
    let mut end = start;
    let mut quote = None;
    while end < bytes.len() {
        if matches!(bytes[end], b'\\' | b'`') {
            end = (end + 2).min(bytes.len());
        } else if quote == Some(bytes[end]) {
            if bytes.get(end + 1) == quote.as_ref() {
                end += 2;
            } else {
                quote = None;
                end += 1;
            }
        } else if quote.is_none() && matches!(bytes[end], b'\'' | b'"') {
            quote = Some(bytes[end]);
            end += 1;
        } else if quote.is_none()
            && (bytes[end].is_ascii_whitespace() || matches!(bytes[end], b',' | b';'))
        {
            break;
        } else {
            end += 1;
        }
    }
    (start, end)
}

fn next_char_boundary(text: &str, index: usize) -> usize {
    let mut next = index + 1;
    while next < text.len() && !text.is_char_boundary(next) {
        next += 1;
    }
    next.min(text.len())
}

/// The word list of `ELECTRON_MAIN_LOG_SECRET_KEY`, applied to a normalized
/// (camelCase→snake, lowered, punctuation→`_`) key with word boundaries.
fn is_secret_key(key: &str) -> bool {
    let mut normalized = String::with_capacity(key.len() + 2);
    normalized.push('_');
    let mut previous_lower = false;
    for character in key.chars() {
        if character.is_ascii_uppercase() && previous_lower {
            normalized.push('_');
        }
        previous_lower = character.is_ascii_lowercase() || character.is_ascii_digit();
        if character.is_ascii_alphanumeric() {
            normalized.push(character.to_ascii_lowercase());
        } else {
            normalized.push('_');
        }
    }
    normalized.push('_');
    // Security review 1.1.17, finding 6: plurals, and the shell's own
    // one-time values (nonce, pairing code, capability, ticket, signature).
    // A key that is exactly `key` is a secret too; `keymap` or `key_count`
    // are not, so that one is matched whole.
    normalized == "_key_"
        || [
            "_authorization_",
            "_cookie_",
            "_cookies_",
            "_credential_",
            "_credentials_",
            "_password_",
            "_passwords_",
            "_secret_",
            "_secrets_",
            "_token_",
            "_tokens_",
            "_api_key_",
            "_api_keys_",
            "_private_key_",
            "_refresh_token_",
            "_access_token_",
            "_nonce_",
            "_pairing_code_",
            "_capability_",
            "_ticket_",
            "_signature_",
        ]
        .iter()
        .any(|needle| normalized.contains(needle))
}

fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_text(text)),
        Value::Array(items) => Value::Array(items.iter().map(redact_value).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, entry)| {
                    if is_secret_key(key) || privacy::is_user_content(key) {
                        (redact_text(key), Value::String("[REDACTED]".to_owned()))
                    } else {
                        (redact_text(key), redact_value(entry))
                    }
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

// ---------------------------------------------------------------------------
// The file sink — rotation parity with rotateFilesSync / boundFileTailSync
// ---------------------------------------------------------------------------

struct FileSink {
    path: PathBuf,
    current_bytes: u64,
    max_bytes: u64,
    max_files: u32,
}

impl FileSink {
    fn open(logs_dir: &Path) -> std::io::Result<Self> {
        Self::open_with(logs_dir, MAIN_LOG_MAX_BYTES, MAIN_LOG_MAX_FILES)
    }

    fn open_with(logs_dir: &Path, max_bytes: u64, max_files: u32) -> std::io::Result<Self> {
        fs::create_dir_all(logs_dir)?;
        let path = logs_dir.join("main.log");
        // `configure` rotates an oversized file left by the previous run.
        if file_size(&path) >= max_bytes {
            rotate_files(&path, max_files, max_bytes);
        }
        // A RETAINED generation is only ever bounded inside `rotate_files`, and
        // rotation only runs when the LIVE file fills. Measured on the owner's
        // profile 2026-09-04: main.log was 486 KB, main.log.1 was 981,498,116
        // bytes and six days old -- written by a build with no cap, and waiting
        // for a 20 MiB live file that never arrived. Bound the whole family at
        // open instead, so a stale generation costs one boot, not a gigabyte.
        for index in 1..max_files {
            bound_file_tail(&numbered(&path, index), max_bytes);
        }
        let current_bytes = file_size(&path);
        Ok(Self {
            path,
            current_bytes,
            max_bytes,
            max_files,
        })
    }

    /// Append one already-formatted line, rotating first when it would push the
    /// file over `max_bytes`. Every failure is swallowed: the stderr copy has
    /// already been written and diagnostics must never take the shell down.
    fn append(&mut self, line: &str) {
        let oversized = "[log_record_too_large]\n";
        let line = if line.len() as u64 > self.max_bytes {
            truncate_at_char_boundary(oversized, self.max_bytes as usize)
        } else {
            line
        };
        let bytes = line.len() as u64;
        if self.current_bytes > 0 && self.current_bytes + bytes > self.max_bytes {
            if !rotate_files(&self.path, self.max_files, self.max_bytes) {
                // Rotation is best-effort, but preservation of the triggering
                // line is not. Append it to whichever active file remains (or
                // recreate the active file if rotation moved it before failing).
                self.current_bytes = file_size(&self.path);
            } else {
                self.current_bytes = 0;
            }
        }
        // A blocked rotation must not turn into unlimited appends. Reset the
        // active generation if it still cannot accommodate this record.
        let reset = self.current_bytes + bytes > self.max_bytes;
        let opened = if reset {
            open_scratch_file(&self.path)
        } else {
            open_append(&self.path)
        };
        if let Ok(mut file) = opened {
            if reset {
                self.current_bytes = 0;
            }
            if file.write_all(line.as_bytes()).is_ok() {
                self.current_bytes += bytes;
            } else {
                self.current_bytes = file_size(&self.path);
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        open_append(&self.path)?.sync_all()
    }
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .filter(|metadata| metadata.is_file())
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

fn numbered(path: &Path, index: u32) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{index}"));
    PathBuf::from(name)
}

/// `rotateFilesSync`: drop the oldest, shift the middle up, move the live file
/// to `.1`, then bound every retained file's tail. `false` means the caller
/// must not write — never that it may crash.
fn rotate_files(path: &Path, max_files: u32, max_bytes: u64) -> bool {
    let shifted = (|| -> std::io::Result<()> {
        if max_files > 1 {
            // `force: true` in the original — a missing file is not an error.
            let _ = fs::remove_file(numbered(path, max_files - 1));
        }
        for index in (1..=max_files.saturating_sub(2)).rev() {
            let source = numbered(path, index);
            if source.exists() {
                move_entry(&source, &numbered(path, index + 1))?;
            }
        }
        if path.exists() {
            if max_files > 1 {
                move_entry(path, &numbered(path, 1))?;
            } else {
                fs::remove_file(path)?;
            }
        }
        Ok(())
    })();
    if shifted.is_err() {
        return false;
    }
    for index in 1..max_files {
        let retained = numbered(path, index);
        if retained.exists() && !bound_file_tail(&retained, max_bytes) {
            return false;
        }
    }
    true
}

/// `boundFileTailSync`: keep at most the last `max_bytes` of the file, dropping
/// the partial first line so the retained content starts on a line boundary.
fn bound_file_tail(path: &Path, max_bytes: u64) -> bool {
    let size = file_size(path);
    if max_bytes == 0 || size <= max_bytes {
        return true;
    }
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::File::open(path)?;
        file.seek(SeekFrom::Start(size - max_bytes))?;
        let mut tail = Vec::with_capacity(max_bytes as usize);
        file.read_to_end(&mut tail)?;
        drop(file);
        let retained = match tail.iter().position(|&byte| byte == b'\n') {
            Some(break_index) => &tail[break_index + 1..],
            None => &[][..],
        };
        write_scratch_file(path, retained)?;
        Ok(())
    })();
    result.is_ok()
}

#[cfg(test)]
#[path = "logging_tests.rs"]
mod tests;
