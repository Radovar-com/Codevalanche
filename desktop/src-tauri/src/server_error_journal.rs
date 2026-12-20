//! The server error journal, owned by the shell (FN-8).
//!
//! Node wrote one JSON line per server failure to `<userData>/logs/server-errors.log`
//! from `instrumentation.ts` (`onRequestError` and the REL-16 process monitor,
//! `lib/desktop/codevalancheServerRequestErrorLog.ts`). Without Node the server
//! is this process, so its failures land in the same file, in the same record
//! shape, bounded and de-duplicated the same way: a panic anywhere in the shell
//! (a native route handler included, whose panic the ingress turns into an
//! answer) is written down once per signature, repeats are counted into one
//! `repeated_error_aggregate` line per minute.
//!
//! Every failure of this module is swallowed: a logger that can take the
//! server down is worse than no logger.
use codevalanche_fs_journal::atomic::{move_entry, open_append, write_scratch_file};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

/// `CODEVALANCHE_SERVER_REQUEST_ERROR_LOG_RELATIVE_PATH`.
pub const RELATIVE_PATH: [&str; 2] = ["logs", "server-errors.log"];
/// `DEFAULT_ROTATING_LOG_MAX_BYTES` / `DEFAULT_ROTATING_LOG_GENERATIONS`.
const MAX_BYTES: u64 = 20 * 1024 * 1024;
const GENERATIONS: u32 = 5;
/// `RepeatedErrorAggregator` defaults.
const CAPACITY: usize = 1_024;
const IDLE_MS: i64 = 5 * 60_000;
const NOTICE_INTERVAL_MS: i64 = 60_000;

/// `CodevalancheServerRequestErrorRecord`, field for field.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorRecord {
    pub time: String,
    pub digest: Option<String>,
    pub name: String,
    pub message: String,
    pub stack: Option<String>,
    pub path: String,
    pub method: String,
    pub route_path: Option<String>,
    pub route_type: Option<String>,
    pub render_source: Option<String>,
}

#[derive(Serialize)]
struct AggregateRecord<'a> {
    time: &'a str,
    kind: &'static str,
    suppressed: u64,
}

#[derive(Default)]
struct Aggregator {
    seen: HashMap<String, i64>,
    order: Vec<String>,
    pending: u64,
    last_notice: Option<i64>,
}

enum Decision {
    Original,
    Suppressed,
    Aggregate(u64),
}

impl Aggregator {
    fn record(&mut self, signature: String, now: i64) -> Decision {
        let idle: Vec<String> = self
            .seen
            .iter()
            .filter(|(_, seen)| now - **seen >= IDLE_MS)
            .map(|(key, _)| key.clone())
            .collect();
        for key in idle {
            self.seen.remove(&key);
            self.order.retain(|entry| entry != &key);
        }
        if self.last_notice.is_none_or(|last| now < last) {
            self.last_notice = Some(now);
        }
        if !self.seen.contains_key(&signature) {
            if self.seen.len() >= CAPACITY && !self.order.is_empty() {
                let oldest = self.order.remove(0);
                self.seen.remove(&oldest);
            }
            self.seen.insert(signature.clone(), now);
            self.order.push(signature);
            return Decision::Original;
        }
        self.seen.insert(signature.clone(), now);
        self.order.retain(|entry| entry != &signature);
        self.order.push(signature);
        self.pending += 1;
        if now - self.last_notice.unwrap_or(now) < NOTICE_INTERVAL_MS {
            return Decision::Suppressed;
        }
        let suppressed = std::mem::take(&mut self.pending);
        self.last_notice = Some(now);
        Decision::Aggregate(suppressed)
    }
}

pub struct Journal {
    path: PathBuf,
    aggregator: Mutex<Aggregator>,
    crash_box: Option<crash_box::Session>,
}

impl Journal {
    pub fn for_user_data(user_data: &Path) -> Option<Self> {
        user_data.is_absolute().then(|| Self {
            path: RELATIVE_PATH.iter().fold(user_data.to_path_buf(), |p, s| p.join(s)),
            aggregator: Mutex::new(Aggregator::default()),
            crash_box: None,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Writes `record` (or the aggregate it folds into); never fails.
    pub fn record(&self, record: &ErrorRecord, now_ms: i64) {
        // Panic payloads and error messages can carry a token, a cookie or a
        // path; they go through the same filter as every other log line
        // (security review 1.1.17, finding 6).
        let record = &ErrorRecord {
            message: crate::logging::redact_text(&record.message),
            stack: record.stack.as_deref().map(crate::logging::redact_text),
            path: crate::logging::redact_text(&record.path),
            ..record.clone()
        };
        let signature = signature(record);
        let Ok(mut aggregator) = self.aggregator.lock() else {
            return;
        };
        let decision = aggregator.record(signature, now_ms);
        drop(aggregator);
        let line = match decision {
            Decision::Original => serde_json::to_string(record).ok(),
            Decision::Suppressed => None,
            Decision::Aggregate(suppressed) => serde_json::to_string(&AggregateRecord {
                time: &record.time,
                kind: "repeated_error_aggregate",
                suppressed,
            })
            .ok(),
        };
        if let Some(line) = line {
            let _ = append_rotating(&self.path, &format!("{line}\n"));
        }
    }
}

fn signature(record: &ErrorRecord) -> String {
    let mut hash = Sha256::new();
    for value in [
        record.digest.as_deref(),
        Some(record.message.as_str()),
        Some(record.method.as_str()),
        Some(record.name.as_str()),
        Some(record.path.as_str()),
        record.render_source.as_deref(),
        record.route_path.as_deref(),
        record.route_type.as_deref(),
    ] {
        hash.update(value.unwrap_or("\u{0}null").as_bytes());
        hash.update([0xff]);
    }
    format!("{:x}", hash.finalize())
}

/// `appendRotatingLogLine` for one writer: rotate the family before the cap.
pub(crate) fn append_rotating(path: &Path, line: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let active = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if active > 0 && active + line.len() as u64 > MAX_BYTES {
        let numbered = |n: u32| PathBuf::from(format!("{}.{n}", path.display()));
        for generation in (1..GENERATIONS).rev() {
            let source = if generation == 1 {
                path.to_path_buf()
            } else {
                numbered(generation - 1)
            };
            let _ = move_entry(&source, &numbered(generation));
        }
    }
    let line = if line.len() as u64 > MAX_BYTES {
        "[log_record_too_large]\n"
    } else {
        line
    };
    let remaining = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if remaining + line.len() as u64 > MAX_BYTES {
        return write_scratch_file(path, line.as_bytes());
    }
    open_append(path)?
        .write_all(line.as_bytes())
}

fn iso_now() -> (String, i64) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    // `Date.prototype.toISOString`: UTC, exactly three fractional digits.
    let time = time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(now) * 1_000_000)
        .map(|t| {
            format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
                t.year(),
                u8::from(t.month()),
                t.day(),
                t.hour(),
                t.minute(),
                t.second(),
                t.millisecond()
            )
        })
        .unwrap_or_default();
    (time, now)
}

/// The REL-16 record of a failure outside any request.
pub fn process_record(message: String, location: Option<String>, kind: &str) -> ErrorRecord {
    ErrorRecord {
        time: iso_now().0,
        digest: None,
        name: "Error".into(),
        message,
        stack: location,
        path: "(process)".into(),
        method: kind.into(),
        route_path: None,
        route_type: Some("process".into()),
        render_source: None,
    }
}

static INSTALLED: OnceLock<Journal> = OnceLock::new();

/// P28: the black box of this session, kept here beside the journal.
#[path = "crash_box.rs"]
pub mod crash_box;

fn crash_session() -> Option<&'static crash_box::Session> {
    INSTALLED.get().and_then(|journal| journal.crash_box.as_ref())
}

/// P28 (execution 36): from the first log line until `install`, a panic writes its box straight
/// into the profile (`crash_box::note_boot_panic`). Once the journal is installed its own hook
/// records panics and this one only passes them on.
pub fn install_boot_panic_hook(user_data: &Path) {
    let user_data = user_data.to_path_buf();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if INSTALLED.get().is_none() {
            let (message, location, thread) = panic_parts(info);
            crash_box::note_boot_panic(&user_data, &message, location.as_deref(), &thread);
        }
        previous(info);
    }));
}

fn panic_parts(info: &std::panic::PanicHookInfo<'_>) -> (String, Option<String>, String) {
    let message = info
        .payload()
        .downcast_ref::<&str>()
        .map(|s| (*s).to_owned())
        .or_else(|| info.payload().downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".into());
    let location = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
    let thread = std::thread::current().name().unwrap_or("unnamed").to_owned();
    (message, location, thread)
}

/// Installed once per process, chained in front of the existing panic hook,
/// so what the process does with a panic is unchanged.
pub fn install(user_data: &Path, crash_box: Option<crash_box::Session>) {
    let Some(mut journal) = Journal::for_user_data(user_data) else {
        return;
    };
    journal.crash_box = crash_box;
    if INSTALLED.set(journal).is_err() {
        return;
    }
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(journal) = INSTALLED.get() {
            let (message, location, thread) = panic_parts(info);
            crash_box::note_panic(&message, location.as_deref(), &thread);
            let mut record = process_record(message, location, "panic");
            record.render_source = Some(thread);
            journal.record(&record, iso_now().1);
        }
        previous(info);
    }));
}

#[cfg(test)]
#[path = "server_error_journal_tests.rs"]
mod tests;
