//! Ports of desktop/bridge/__tests__/request-refusals.test.mjs (the counter
//! itself; the HTTP half belongs to the listener).
mod b_support;

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Condvar, Mutex,
};

use codevalanche_phone_bridge::pairing::{AuthRefusal, RefusalStore, RequestRefusalCounter};
use serde_json::{json, Value};

#[test]
fn a_memory_only_counter_records_refusals_only_in_bounded_memory() {
    let logs = Arc::new(b_support::Logs::default());
    let counter = RequestRefusalCounter::beside_registry(None, Arc::new(|| 1234), logs.logger());
    for _ in 0..20 {
        counter.record(AuthRefusal::MissingDeviceHeaders.as_str());
    }
    counter.record("unknown_device");
    counter.record("timestamp_malformed");
    counter.record("signature_mismatch");
    counter.flush();
    assert_eq!(
        counter.snapshot(),
        json!({ "schema": "codevalanche-bridge-request-refusals-v1", "total": 23, "lastAt": 1234,
            "reasons": { "headers": 20, "device": 1, "timestamp": 1, "signature": 1 } })
    );
    assert!(logs.messages().is_empty());
    assert!(counter.snapshot().to_string().len() < 2048);
}

#[test]
fn unpaired_refusals_are_counted_in_a_bounded_local_operator_file_without_request_material() {
    let dir = b_support::temp_dir("refusals");
    let registry = dir.path().join("devices.json");
    let counter = RequestRefusalCounter::beside_registry(Some(&registry), Arc::new(|| 99), Arc::new(|_, _| {}));
    for _ in 0..20 {
        counter.record("missing_device_headers");
    }
    counter.record("signature_mismatch");
    counter.flush();
    let text = std::fs::read_to_string(dir.path().join("request-refusals.json")).unwrap();
    let saved: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(saved["total"], 21);
    assert_eq!(saved["reasons"]["signature"], 1);
    assert!(text.len() < 2048 && text.ends_with('\n'));
    assert!(!text.contains("dev_") && !text.contains("127.0.0.1"));
}

/// A store whose first write blocks until released.
struct Stalled {
    writers: AtomicUsize,
    active: AtomicUsize,
    maximum: AtomicUsize,
    saved: Mutex<Vec<Value>>,
    released: Mutex<bool>,
    release: Condvar,
}

impl RefusalStore for Stalled {
    fn write(&self, text: &str) -> std::io::Result<()> {
        self.writers.fetch_add(1, Ordering::SeqCst);
        let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        self.maximum.fetch_max(active, Ordering::SeqCst);
        let mut released = self.released.lock().unwrap();
        while !*released {
            released = self.release.wait(released).unwrap();
        }
        drop(released);
        self.saved.lock().unwrap().push(serde_json::from_str(text).unwrap());
        self.active.fetch_sub(1, Ordering::SeqCst);
        Ok(())
    }
}

#[test]
fn a_stalled_counter_writer_never_holds_refused_handlers_or_grows_a_write_queue() {
    let store = Arc::new(Stalled {
        writers: AtomicUsize::new(0),
        active: AtomicUsize::new(0),
        maximum: AtomicUsize::new(0),
        saved: Mutex::new(Vec::new()),
        released: Mutex::new(false),
        release: Condvar::new(),
    });
    let counter = RequestRefusalCounter::new(Some(store.clone()), Arc::new(|| 5), Arc::new(|_, _| {}));
    let started = std::time::Instant::now();
    counter.record("missing_device_headers");
    while store.writers.load(Ordering::SeqCst) == 0 {
        std::thread::yield_now();
    }
    for _ in 1..40 {
        counter.record("missing_device_headers");
    }
    assert!(started.elapsed() < std::time::Duration::from_secs(1), "recording waited for the stalled writer");
    assert_eq!(counter.snapshot()["total"], 40);
    assert_eq!(store.writers.load(Ordering::SeqCst), 1, "a burst allocated more than one blocked writer");
    *store.released.lock().unwrap() = true;
    store.release.notify_all();
    counter.flush();
    assert_eq!(store.maximum.load(Ordering::SeqCst), 1);
    assert_eq!(store.writers.load(Ordering::SeqCst), 2, "the burst coalesces into one latest snapshot");
    assert_eq!(store.saved.lock().unwrap().last().unwrap()["total"], 40);
}
