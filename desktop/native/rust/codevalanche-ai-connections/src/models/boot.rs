use crate::Request;
use serde_json::Value;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Condvar, Mutex,
    },
    time::{Duration, Instant},
};
pub struct Gate {
    marked: AtomicBool,
    lock: Mutex<()>,
    changed: Condvar,
    pub(super) ceiling_ms: AtomicU64,
}
impl Default for Gate {
    fn default() -> Self {
        Self {
            marked: AtomicBool::new(false),
            lock: Mutex::new(()),
            changed: Condvar::new(),
            ceiling_ms: AtomicU64::new(20_000),
        }
    }
}
impl Gate {
    pub fn mark(&self) {
        self.marked.store(true, Ordering::Release);
        self.changed.notify_all();
    }
    pub fn wake(&self) {
        self.changed.notify_all();
    }
    pub fn interactive(&self) -> bool {
        self.marked.load(Ordering::Acquire)
    }
    pub fn wait(&self, current: impl Fn() -> bool) -> bool {
        let start = Instant::now();
        let ceiling = Duration::from_millis(self.ceiling_ms.load(Ordering::Acquire));
        let mut guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        while !self.interactive() && start.elapsed() < ceiling && current() {
            let waited = self
                .changed
                .wait_timeout(guard, ceiling.saturating_sub(start.elapsed()))
                .unwrap_or_else(|e| e.into_inner());
            guard = waited.0;
        }
        current()
    }
}
pub fn holds(payload: &Value, request: &Request) -> bool {
    let normalize = |s: &str| {
        let s = crate::trim_ecma(s);
        if s.is_empty() || s == "auto" || s.encode_utf16().count() > 512 {
            None
        } else {
            Some(s.to_string())
        }
    };
    let selected = request
        .query
        .get("selected")
        .and_then(|s| normalize(s))
        .or_else(|| payload["defaultModelId"].as_str().and_then(normalize));
    payload["models"].as_array().is_some_and(|rows| {
        rows.iter().any(|r| {
            r["id"].is_string()
                && r["modelChoice"].is_object()
                && selected.as_ref().is_none_or(|id| r["id"] == *id)
        })
    })
}
