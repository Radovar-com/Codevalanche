//! The refused-request counter. Port of `desktop/bridge/requestRefusals.mjs`.
//!
//! One fixed-size local snapshot (`request-refusals.json` beside
//! `devices.json`): four category counts, a total and the last time. Nothing
//! from the request (path, query, headers, ids) ever enters it. A burst of
//! refusals coalesces behind ONE writer thread, so a stalled disk never holds
//! a refused request and never grows a queue.
use std::{
    io::Write,
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, PoisonError},
};

use serde::Serialize;
use serde_json::Value;

use crate::registry::live::lock;
use crate::registry::{Clock, Logger};

pub const REQUEST_REFUSALS_SCHEMA: &str = "codevalanche-bridge-request-refusals-v1";

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Where the snapshot goes. Errors are logged, never surfaced.
pub trait RefusalStore: Send + Sync {
    fn write(&self, text: &str) -> std::io::Result<()>;
}

/// The default store: `<path>.tmp` (owner-only on Unix), then a rename.
pub struct FileRefusalStore {
    pub path: PathBuf,
}

impl RefusalStore for FileRefusalStore {
    fn write(&self, text: &str) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut temp = self.path.as_os_str().to_owned();
        temp.push(".tmp");
        let temp = PathBuf::from(temp);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&temp)?.write_all(text.as_bytes())?;
        std::fs::rename(&temp, &self.path)
    }
}

#[derive(Clone, Copy, Default, Serialize, PartialEq, Eq, Debug)]
struct Reasons {
    headers: u64,
    device: u64,
    timestamp: u64,
    signature: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot<'a> {
    schema: &'a str,
    total: u64,
    last_at: Option<i64>,
    reasons: Reasons,
}

#[derive(Default)]
struct CounterState {
    total: u64,
    last_at: Option<i64>,
    reasons: Reasons,
    writing: bool,
    dirty: bool,
}

struct Inner {
    store: Option<Arc<dyn RefusalStore>>,
    clock: Clock,
    log: Logger,
    state: Mutex<CounterState>,
    idle: Condvar,
}

/// `createRequestRefusalCounter`. Cheap to clone; clones share the counts.
#[derive(Clone)]
pub struct RequestRefusalCounter {
    inner: Arc<Inner>,
}

impl RequestRefusalCounter {
    /// `store: None` counts in memory only (no registry path).
    pub fn new(store: Option<Arc<dyn RefusalStore>>, clock: Clock, log: Logger) -> Self {
        Self { inner: Arc::new(Inner { store, clock, log, state: Mutex::new(CounterState::default()), idle: Condvar::new() }) }
    }

    /// The default file beside the registry: `<dir of devices.json>/request-refusals.json`.
    pub fn beside_registry(registry_path: Option<&std::path::Path>, clock: Clock, log: Logger) -> Self {
        let store = registry_path.map(|path| {
            let directory = path.parent().map(PathBuf::from).unwrap_or_default();
            Arc::new(FileRefusalStore { path: directory.join("request-refusals.json") }) as Arc<dyn RefusalStore>
        });
        Self::new(store, clock, log)
    }

    /// Count one refusal by its reason code (`AuthRefusal::as_str`).
    pub fn record(&self, reason: &str) {
        let now = (self.inner.clock)();
        let spawn = {
            let mut state = lock(&self.inner.state);
            let category = match reason {
                "missing_device_headers" => &mut state.reasons.headers,
                "unknown_device" => &mut state.reasons.device,
                reason if reason.starts_with("timestamp_") => &mut state.reasons.timestamp,
                _ => &mut state.reasons.signature,
            };
            *category = (*category + 1).min(MAX_SAFE_INTEGER);
            state.total = (state.total + 1).min(MAX_SAFE_INTEGER);
            state.last_at = Some(now);
            if self.inner.store.is_none() {
                return;
            }
            state.dirty = true;
            !std::mem::replace(&mut state.writing, true)
        };
        if spawn {
            let inner = Arc::clone(&self.inner);
            std::thread::spawn(move || Self::write_cycles(&inner));
        }
    }

    fn write_cycles(inner: &Inner) {
        let store = inner.store.as_ref().expect("only a persistent counter writes");
        loop {
            let text = {
                let mut state = lock(&inner.state);
                if !state.dirty {
                    state.writing = false;
                    inner.idle.notify_all();
                    return;
                }
                state.dirty = false;
                Self::render(&state)
            };
            if store.write(&text).is_err() {
                (inner.log)("request_refusal_counter_unavailable", Value::Null);
            }
        }
    }

    fn render(state: &CounterState) -> String {
        let snapshot = Snapshot { schema: REQUEST_REFUSALS_SCHEMA, total: state.total, last_at: state.last_at, reasons: state.reasons };
        serde_json::to_string(&snapshot).expect("a snapshot always serializes") + "\n"
    }

    /// The current snapshot as JSON.
    pub fn snapshot(&self) -> Value {
        serde_json::from_str(&Self::render(&lock(&self.inner.state))).expect("a snapshot always parses")
    }

    /// Wait until no write cycle is in progress (diagnostics, shutdown).
    pub fn flush(&self) {
        let mut state = lock(&self.inner.state);
        while state.writing {
            state = self.inner.idle.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
    }
}
