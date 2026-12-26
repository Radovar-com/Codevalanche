use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
static CLOCK: AtomicU64 = AtomicU64::new(1000);
fn now() -> u64 {
    CLOCK.load(Ordering::SeqCst)
}
#[test]
fn evidence_flush_rearms_delta_window_and_keeps_later_tokens_together() {
    CLOCK.store(1000, Ordering::SeqCst);
    let mut c = Collector::with_clock(json!({}), now);
    let delta = |text: &str| json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":text}}});
    // Not a letter a vendor key starts with ("A" is of AKIA and AIza, "D" of dop_v1_): that waits for the next one.
    c.frame(delta("M"));
    CLOCK.store(1040, Ordering::SeqCst);
    c.frame(delta("B"));
    CLOCK.store(1090, Ordering::SeqCst);
    c.frame(json!({"type":"system","subtype":"status","status":"requesting"}));
    CLOCK.store(1100, Ordering::SeqCst);
    c.frame(delta("C"));
    assert!(!c.poll_delta_window());
    CLOCK.store(1130, Ordering::SeqCst);
    c.frame(delta("W"));
    CLOCK.store(1190, Ordering::SeqCst);
    assert!(c.poll_delta_window());
    let text = c
        .events
        .iter()
        .filter(|e| e["content"]["format"] == "codevalanche.assistant_delta.v1")
        .map(|e| text(&e["content"]["text"]))
        .collect::<Vec<_>>();
    assert_eq!(text, ["M", "B", "CW"]);
}
