use crate::{
    commands::authorities::node_residency::automation_clock::{enabled, NativeAutomationClock},
    sidecar_supervisor::automation_clock::{ClockDocument, ClockStore},
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
fn document() -> ClockDocument {
    ClockDocument::parse(json!({"schema":"codevalanche.automation-clock@1", "capturedAtMs":10000,"timeZone":"UTC", "scheduledAutomations":2,"pendingWakes":0,
    "deadlines":[{"id":"a","kind":"schedule","dueAtMs":20000},{"id":"b","kind":"retry","dueAtMs":20000}]})).unwrap()
}
fn census() -> Value {
    json!({"schema":"codevalanche.node-lifecycle-idle@1","status":"busy","backgroundInFlight":false,"pendingWakes":0,"activeMonitors":0,"scheduledAutomations":2,"unknownSources":[]})
}
fn workers() -> Value {
    json!({"schema":"codevalanche.update-idle@1","status":"idle","liveWorkers":0,"unknownWorkers":0,"runnableQueues":0,"pausedQueues":0,"unknownSources":0})
}
#[test]
fn durable_handoff_covers_only_future_terms_with_complete_worker_coverage() {
    let doc = document();
    let original = census();
    let mut node = original.clone();
    assert!(NativeAutomationClock::cover(
        &doc,
        &mut node,
        &workers(),
        14000
    ));
    assert_eq!(node["status"], "idle");
    assert_eq!(node["scheduledAutomations"], 0);
    for now in [15000, 20000, 90000] {
        let mut node = original.clone();
        assert!(!NativeAutomationClock::cover(
            &doc,
            &mut node,
            &workers(),
            now
        ));
        assert_eq!(node, original);
    }
    for bad in [
        Value::Null,
        json!({}),
        json!({"schema":"codevalanche.update-idle@1","status":"busy","liveWorkers":1,"unknownWorkers":0,"runnableQueues":0,"pausedQueues":0,"unknownSources":0}),
        json!({"schema":"codevalanche.update-idle@1","status":"busy","liveWorkers":0,"unknownWorkers":0,"runnableQueues":1,"pausedQueues":0,"unknownSources":0}),
    ] {
        let mut node = original.clone();
        assert!(!NativeAutomationClock::cover(&doc, &mut node, &bad, 14000));
        assert_eq!(node, original);
    }
    let mut mismatch = original.clone();
    mismatch["scheduledAutomations"] = json!(3);
    assert!(!NativeAutomationClock::cover(
        &doc,
        &mut mismatch,
        &workers(),
        14000
    ));
    let mut monitor = original;
    monitor["activeMonitors"] = json!(1);
    assert!(NativeAutomationClock::cover(
        &doc,
        &mut monitor,
        &workers(),
        14000
    ));
    assert_eq!(monitor["status"], "busy");
}
#[test]
fn failed_response_or_persistence_never_acknowledges_or_forgets_a_term() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("clock.json");
    let doc = document();
    ClockStore::new(path.clone()).replace(&doc).unwrap();
    let fail = Arc::new(AtomicBool::new(true));
    let clock = NativeAutomationClock::new(ClockStore::new(path.clone()), {
        let fail = fail.clone();
        let doc = doc.clone();
        Arc::new(move || {
            if fail.load(Ordering::SeqCst) {
                Err("lost-response".into())
            } else {
                Ok(doc.clone())
            }
        })
    });
    assert!(clock.refresh().is_err());
    assert_eq!(ClockStore::new(path.clone()).read().unwrap(), doc);
    fail.store(false, Ordering::SeqCst);
    assert_eq!(clock.refresh().unwrap(), doc);
    let unavailable = NativeAutomationClock::new(
        ClockStore::new(root.path().join("missing/clock.json")),
        Arc::new(move || Ok(document())),
    );
    assert!(unavailable.refresh().is_err());
}
#[test]
fn retired_node_clock_never_becomes_another_clock_owner() {
    for flag in [None, Some("node"), Some("rust"), Some("0"), Some("1"), Some("invalid")] {
        assert!(!enabled(flag, Some("1")));
    }
    assert!(!enabled(Some("rust"), None));
}
