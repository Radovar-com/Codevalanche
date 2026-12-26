use crate::sidecar_supervisor::automation_clock::{ClockDocument, ClockStore};
use serde_json::{json, Value};

#[test]
fn shared_node_rust_clock_contracts() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/astra133/clock-contracts.json"
    ))
    .unwrap();
    for case in cases {
        let actual = ClockDocument::parse(case["document"].clone())
            .ok()
            .map(|doc| doc.plan(case["nowMs"].as_i64().unwrap()));
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            case["expected"],
            "{}",
            case["name"]
        );
    }
}
#[test]
fn atomic_replacement_restart_deletion_and_failed_publish_keep_the_last_whole_list() {
    let root = tempfile::tempdir().unwrap();
    let store = ClockStore::new(root.path().join("clock.json"));
    assert!(store.read().is_err(), "missing is unknown, not empty");
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/astra133/clock-contracts.json"
    ))
    .unwrap();
    let old = ClockDocument::parse(cases[0]["document"].clone()).unwrap();
    store.replace(&old).unwrap();
    assert_eq!(
        ClockStore::new(root.path().join("clock.json"))
            .read()
            .unwrap(),
        old
    );
    let empty = ClockDocument::parse(cases[4]["document"].clone()).unwrap();
    store.replace(&empty).unwrap();
    assert_eq!(
        store.read().unwrap().plan(50000),
        json!({"wakeAtMs":null,"dueIds":[]})
    );
    std::fs::write(root.path().join("clock.json"), b"{broken").unwrap();
    assert!(store.read().is_err());
    assert!(ClockStore::new(root.path().join("absent/clock.json"))
        .replace(&old)
        .is_err());
}
#[test]
fn lead_sleep_clock_steps_and_zone_changes_are_native_clock_events_only() {
    use crate::sidecar_supervisor::automation_clock::{ClockAction, ClockAlarm};
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/astra133/clock-contracts.json"
    ))
    .unwrap();
    let doc = ClockDocument::parse(cases[0]["document"].clone()).unwrap();
    let alarm = ClockAlarm::new(doc, 10000, "zone-a".into());
    assert_eq!(alarm.action(14000, 4000, "zone-a"), ClockAction::Wait);
    assert_eq!(
        alarm.action(15000, 5000, "zone-a"),
        ClockAction::WakeFor(20000)
    );
    assert_eq!(alarm.action(90000, 5000, "zone-a"), ClockAction::Reconcile);
    assert_eq!(alarm.action(5000, 5000, "zone-a"), ClockAction::Reconcile);
    assert_eq!(alarm.action(11000, 1000, "zone-b"), ClockAction::Reconcile);
}
#[test]
fn concurrent_readers_never_observe_a_torn_or_missing_deadline_list() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("clock.json");
    let store = ClockStore::new(path.clone());
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/astra133/clock-contracts.json"
    ))
    .unwrap();
    let a = ClockDocument::parse(cases[0]["document"].clone()).unwrap();
    let b = ClockDocument::parse(cases[4]["document"].clone()).unwrap();
    store.replace(&a).unwrap();
    let writer = std::thread::spawn({
        let a = a.clone();
        let b = b.clone();
        move || {
            for i in 0..100 {
                ClockStore::new(path.clone())
                    .replace(if i % 2 == 0 { &b } else { &a })
                    .unwrap();
            }
        }
    });
    for _ in 0..500 {
        let read = store.read().unwrap();
        assert!(read == a || read == b);
    }
    writer.join().unwrap();
}
