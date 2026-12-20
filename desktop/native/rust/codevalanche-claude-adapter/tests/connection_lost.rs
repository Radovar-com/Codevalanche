//! Sabotage probe 2 (27 Nov 2026): with the network cut mid-answer Claude Code
//! retried for minutes and the row said "retrying: unknown". The collector now
//! says how long a dropped connection has been retried, so the run owner can
//! end the turn past its limit.
use codevalanche_claude_adapter::Collector;
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};

static NOW: AtomicU64 = AtomicU64::new(1_000);
fn clock() -> u64 {
    NOW.load(Ordering::SeqCst)
}
fn line(value: serde_json::Value) -> String {
    format!("{value}\n")
}

#[test]
fn a_dropped_connection_is_timed_from_its_first_retry_and_cleared_by_model_output() {
    let mut collector = Collector::with_clock(json!({}), clock);
    assert_eq!(collector.connection_lost_for_ms(), None);
    collector.ingest_stdout(&line(json!({"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":500,"error_status":null,"error":"unknown"})));
    NOW.store(31_000, Ordering::SeqCst);
    collector.ingest_stdout(&line(json!({"type":"system","subtype":"api_retry","attempt":6,"max_retries":10,"retry_delay_ms":16000,"error_status":null,"error":"unknown"})));
    assert_eq!(collector.connection_lost_for_ms(), Some(30_000), "timed from the first retry, not the latest");
    NOW.store(61_000, Ordering::SeqCst);
    assert_eq!(collector.connection_lost_for_ms(), Some(60_000), "the time runs between frames too");

    collector.ingest_stdout(&line(json!({"type":"stream_event","event":{"type":"message_start"}})));
    assert_eq!(collector.connection_lost_for_ms(), None, "the model answered: the connection is back");
}

#[test]
fn a_rate_limit_or_a_typed_refusal_is_not_a_dropped_connection() {
    let mut collector = Collector::with_clock(json!({}), clock);
    collector.ingest_stdout(&line(json!({"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":20000,"error_status":429,"error":"rate_limit"})));
    assert_eq!(collector.connection_lost_for_ms(), None);
    collector.ingest_stdout(&line(json!({"type":"system","subtype":"api_retry","attempt":2,"max_retries":10,"error_status":null,"error":"unknown"})));
    assert!(collector.connection_lost_for_ms().is_some());
    collector.ingest_stdout(&line(json!({"type":"system","subtype":"api_retry","attempt":3,"max_retries":10,"error_status":529,"error":"overloaded"})));
    assert_eq!(collector.connection_lost_for_ms(), None, "the provider answered, so the connection is up");
}
