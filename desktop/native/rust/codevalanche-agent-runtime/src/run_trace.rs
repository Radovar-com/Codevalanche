//! The run step trace (`codevalancheDesktopRunTrace.ts`, `traceCodevalancheRun`):
//! one JSON line per step in `logs/run-trace.log` under the app's user-data
//! folder, best-effort and never failing the caller. Lines carry codes and
//! ids only, never prompt bytes or secrets. Replayed against Node by
//! tests/subagent_trace.rs (scripts/fn3/subagent-trace-oracle.mts).
use codevalanche_fs_journal::atomic;
use serde_json::{Map, Value};
use std::io::Write;
use std::path::{Path, PathBuf};

/// `appendRotatingLogLine`'s defaults.
const MAX_BYTES: u64 = 20 * 1024 * 1024;
const GENERATIONS: u32 = 5;
/// One writer at a time in this process (Node's per-path append queue).
static APPENDS: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// `resolveCodevalancheRunTraceLogPath`: only under an absolute user-data folder.
pub fn log_path(user_data: &Path) -> Option<PathBuf> {
    user_data.is_absolute().then(|| user_data.join("logs").join("run-trace.log"))
}

/// `writeTraceLine`'s record: time, run, step, then the details in order.
pub fn line(time_ms: i64, run_id: &str, step: &str, details: Map<String, Value>) -> String {
    let time = chrono::DateTime::from_timestamp_millis(time_ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string();
    let mut record = Map::new();
    record.insert("time".into(), Value::String(time));
    record.insert("runId".into(), Value::String(run_id.into()));
    record.insert("step".into(), Value::String(step.into()));
    record.extend(details);
    // P24: every catalogued credential is masked (an error detail can quote one).
    codevalanche_redaction::mask(&format!("{}\n", Value::Object(record)))
}

/// Appends one step; every failure is swallowed (tracing must never become
/// the failure it exists to explain).
pub fn trace(user_data: &Path, run_id: &str, step: &str, details: Map<String, Value>) {
    let Some(path) = log_path(user_data) else { return };
    let line = line(chrono::Utc::now().timestamp_millis(), run_id, step, details);
    let _serial = APPENDS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _ = append_rotating(&path, &line);
}

/// Use the same rotating writer for the isolated transport cost probe.
#[cfg(test)]
pub(crate) fn install_test_writer(path: PathBuf) {
    crate::runtime::run_trace::install(std::sync::Arc::new(move |line| {
        append_rotating(&path, line).expect("temporary trace append");
    }));
}

/// `appendRotatingLogLine`: a full active file moves into the numbered chain
/// before the next line; a line larger than a generation leaves a notice.
fn append_rotating(path: &Path, line: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let numbered = |n: u32| PathBuf::from(format!("{}.{n}", path.display()));
    let active = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if active > 0 && active + line.len() as u64 > MAX_BYTES {
        let _ = std::fs::remove_file(numbered(GENERATIONS - 1));
        for generation in (1..GENERATIONS).rev() {
            let source = if generation == 1 { path.to_path_buf() } else { numbered(generation - 1) };
            let _ = atomic::move_entry(&source, &numbered(generation));
        }
    }
    let line = if line.len() as u64 > MAX_BYTES { "[log_record_too_large]\n" } else { line };
    if std::fs::metadata(path).map(|m| m.len()).unwrap_or(0) + line.len() as u64 > MAX_BYTES {
        return atomic::write_scratch_file(path, line.as_bytes());
    }
    atomic::open_append(path)?.write_all(line.as_bytes())
}

/// `controlCodexCliSubagent`'s step: the child id as sent, the action, and
/// the refusal code when the control did not apply.
pub fn subagent_control(user_data: &Path, run_id: &str, child_id: &str, stop: bool, error: Option<&str>) {
    let mut details = Map::new();
    details.insert("childId".into(), Value::String(child_id.into()));
    details.insert("action".into(), Value::String(if stop { "stop" } else { "message" }.into()));
    if let Some(error) = error {
        details.insert("error".into(), Value::String(error.into()));
    }
    trace(user_data, run_id, "subagent.control", details);
}
