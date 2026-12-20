//! The run step trace (`lib/desktop/codevalancheDesktopRunTrace.ts`
//! `traceCodevalancheRun`): one JSON line per step, best effort, never on a
//! run's critical path. The line is built here exactly as Node builds it
//! (`{"time","runId","step",...details}`); where it goes (`<userData>/logs/
//! run-trace.log`, rotated) is the composition's, installed once.
use serde_json::{Map, Value};
use std::sync::{Arc, RwLock};

pub type TraceSink = Arc<dyn Fn(&str) + Send + Sync>;
static SINK: RwLock<Option<TraceSink>> = RwLock::new(None);

/// Installs the line sink (the composition's rotating `run-trace.log`).
pub fn install(sink: TraceSink) {
    *SINK.write().unwrap_or_else(|p| p.into_inner()) = Some(sink);
}
/// `JSON.stringify({ time, runId, step, ...details })` plus the newline.
pub fn line(time: &str, run_id: &str, step: &str, details: &Value) -> String {
    let mut row = Map::new();
    row.insert("time".into(), Value::String(time.into()));
    row.insert("runId".into(), Value::String(run_id.into()));
    row.insert("step".into(), Value::String(step.into()));
    if let Some(details) = details.as_object() {
        for (key, value) in details {
            row.insert(key.clone(), value.clone());
        }
    }
    // P24: an error detail can quote a helper's command line or headers.
    // Every catalogued credential is masked before the line leaves.
    codevalanche_redaction::mask(&format!("{}\n", codevalanche_projects::fs::json_stringify(&Value::Object(row), false)))
}
/// `new Date().toISOString()`.
pub fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
/// One step. Silent without a sink, as Node is without a user-data folder.
pub fn trace(run_id: &str, step: &str, details: Value) {
    let sink = SINK.read().unwrap_or_else(|p| p.into_inner()).clone();
    if let Some(sink) = sink {
        sink(&line(&iso_now(), run_id, step, &details));
    }
}

// A Stop can precede publication of its actor. The existing per-run urgent
// flag is the identity here, never a conversation name, thread id or reused
// request key. Keep no owner alive. This cache is diagnostic only and never
// decides whether a Stop is delivered.
use std::sync::{atomic::AtomicBool, Mutex, Weak};
type Pending = std::collections::VecDeque<(Weak<AtomicBool>, String)>;
static LAUNCHING: Mutex<Pending> = Mutex::new(Pending::new());

pub(super) fn remember_press(flag: &Arc<AtomicBool>, press: &str) {
    let mut pending = LAUNCHING.lock().unwrap_or_else(|p| p.into_inner());
    pending.retain(|(owner, _)| owner.strong_count() != 0);
    let key = Arc::downgrade(flag);
    if pending.iter().any(|(owner, _)| owner.ptr_eq(&key)) {
        return;
    }
    if pending.len() == 256 {
        pending.pop_front();
    }
    pending.push_back((key, press.to_owned()));
}

pub(super) fn take_press(flag: &Arc<AtomicBool>) -> Option<String> {
    let mut pending = LAUNCHING.lock().unwrap_or_else(|p| p.into_inner());
    let key = Arc::downgrade(flag);
    let index = pending.iter().position(|(owner, _)| owner.ptr_eq(&key))?;
    pending.remove(index).map(|(_, press)| press)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn p27_launch_receipts_are_scoped_first_only_and_one_shot() {
        let a = Arc::new(AtomicBool::new(false));
        let b = Arc::new(AtomicBool::new(false));
        remember_press(&a, "req_000000000001");
        remember_press(&a, "req_000000000002");
        remember_press(&b, "req_000000000003");
        assert_eq!(Arc::strong_count(&a), 1);
        assert_eq!(take_press(&b).as_deref(), Some("req_000000000003"));
        assert_eq!(take_press(&a).as_deref(), Some("req_000000000001"));
        assert!(take_press(&a).is_none());
        assert!(!a.load(std::sync::atomic::Ordering::SeqCst));
    }
}
