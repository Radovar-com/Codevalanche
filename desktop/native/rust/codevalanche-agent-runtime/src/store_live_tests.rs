//! Replays tests/fixtures/fn3-agent-runtime/live-overlay-node.json: what the open chat may still show
//! unmasked after the journal kept it masked, and for how long.
use super::{LiveOriginals, GRACE_MS, MAX_CHARS, MAX_RUNS};
use serde_json::{json, Value};

#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;

#[test]
fn every_frozen_original_is_shown_or_masked_the_same() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/live-overlay-node.json")).unwrap();
    let masked = &fixture["cases"][2]["resultChunk"];
    let event = |run: &str, chunk: &Value| json!({"runId": run, "seq": 1, "kind": "tool.stdout", "payload": {"chunk": chunk}});
    let text = |event: &Value| codevalanche_projects::fs::json_stringify(event, false);
    let mut out = frozen::Frozen::default();
    for case in fixture["cases"].as_array().unwrap() {
        let mode = case["mode"].as_str().unwrap();
        let mut live = LiveOriginals::default();
        let secret = match mode {
            "oversized" => json!(format!("password=fixture-secret{}", "x".repeat(MAX_CHARS))),
            _ => json!("password=fixture-secret"),
        };
        let persisted = event("run_fixture", masked);
        live.remember(&event("run_fixture", &secret), &persisted, 1);
        // The run ended ten milliseconds after the clock's start.
        if matches!(mode, "grace_boundary" | "expired") {
            let ended = json!({"runId": "run_fixture", "seq": 2, "kind": "run.finished", "payload": {}});
            live.remember(&ended, &ended, 10);
        }
        if mode == "run_limit" {
            for other in 0..MAX_RUNS {
                let run = format!("run_{other}");
                live.remember(&event(&run, &secret), &event(&run, masked), 1);
            }
        }
        let mut read = persisted;
        match mode {
            "changed_persisted" => read["payload"]["chunk"] = json!("changed on disk"),
            "changed_kind" => read["kind"] = json!("tool.stderr"),
            _ => {}
        }
        let original = live.encode(&read, &text(&read), case["now"].as_u64().unwrap());
        out.row(&format!("{mode} restored"), &case["restored"], &json!(original.is_some()));
        // The oversized text itself was left out of the recording.
        if mode != "oversized" {
            let shown: Value = original.map_or(read, |original| serde_json::from_str(&original).unwrap());
            out.row(mode, &case["resultChunk"], &shown["payload"]["chunk"]);
        }
    }
    assert_eq!(GRACE_MS, 120_000);
    out.same();
}
