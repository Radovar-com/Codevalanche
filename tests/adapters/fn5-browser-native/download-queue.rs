#[path = "../../../desktop/native/rust/browser-cdp/src/downloads.rs"]
mod implementation;
use implementation::DownloadLedger;
use serde_json::json;
#[test]
fn active_downloads_and_completion_callbacks_are_not_capped_by_history_retention() {
    let mut ledger = DownloadLedger::new(None);
    for i in 0..1000 {
        ledger.begin_raw(&json!({"guid":format!("guid{i}"),"url":"http://localhost/file","suggestedFilename":"file"}),true,json!("fixture"),serde_json::value::RawValue::from_string("\"fixture\"".into()).unwrap());
    }
    assert_eq!(ledger.rows().len(), 1000);
    for i in 0..1000 {
        ledger.progress(&json!({"guid":format!("guid{i}"),"state":"completed","receivedBytes":1,"totalBytes":1}));
    }
    assert_eq!(ledger.rows().len(), 200);
    let events = ledger.drain();
    assert_eq!(events.len(), 2000);
    assert_eq!(
        events.iter().filter(|e| e["state"] == "completed").count(),
        1000
    );
    assert!(events
        .iter()
        .all(|e| e["allowed"] == true && e["grantedBy"] == "fixture"));
    assert!(ledger.drain().is_empty());
}

#[test]
fn raw_grantor_stays_with_its_transaction_and_all_drains_consume_one_queue() {
    use serde_json::value::RawValue;
    let mut ledger = DownloadLedger::new(None);
    let grantor: Box<RawValue> = serde_json::from_str(r#""grantor\ud800""#).unwrap();
    ledger.begin_raw(
        &json!({"guid":"raw","url":"http://localhost/file","suggestedFilename":"file"}),
        true,
        json!("scalar adapter"),
        grantor,
    );
    let begin = ledger.drain_json();
    assert_eq!(begin.len(), 1);
    assert!(begin[0].get().contains("grantor\\ud800"));
    assert!(ledger.drain().is_empty());
    ledger.progress(&json!({"guid":"raw","state":"completed","receivedBytes":7,"totalBytes":7}));
    let terminal = ledger.drain_json();
    assert_eq!(terminal.len(), 1);
    assert!(terminal[0].get().contains("grantor\\ud800"));
    assert!(ledger.drain_json().is_empty());
}
