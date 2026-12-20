use codevalanche_claude_adapter::Collector;
use serde_json::json;

const SESSION: &str = "0d6f1d1e-1111-4bd9-9d54-3a3d4c2a1f00";

fn collector() -> Collector {
    Collector::new(json!({"expectedIdentity": {"sessionId": SESSION, "modelId": "claude-haiku-5-5"}}))
}
fn line(value: serde_json::Value) -> String { format!("{value}\n") }

#[test]
fn a_frame_newer_clis_add_before_init_is_control_plane_and_the_run_binds() {
    // Claude CLI, Nov 2026: `command_lifecycle` arrives before `system/init`
    // and refused every run on 1.1.72.22 ("emitted a command_lifecycle frame").
    let mut c = collector();
    c.ingest_stdout(&line(json!({"type":"command_lifecycle","state":"started","session_id":SESSION})));
    c.ingest_stdout(&line(json!({"type":"command_lifecycle","state":"started"})));
    c.ingest_stdout(&line(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"claude-haiku-5-5"})));
    assert!(c.snapshot()["identityFailure"].is_null(), "{}", c.snapshot()["identityFailure"]);
}

#[test]
fn a_new_control_frame_naming_a_foreign_session_is_still_refused() {
    let mut c = collector();
    c.ingest_stdout(&line(json!({"type":"command_lifecycle","session_id":"ffffffff-2222-4bd9-9d54-3a3d4c2a1f00"})));
    assert_eq!(c.snapshot()["identityFailure"]["code"], "claude_cli_session_id_mismatch");
}

#[test]
fn model_output_before_init_is_still_refused_and_named() {
    for frame in [json!({"type":"stream_event","event":{"type":"content_block_delta"}}), json!({"type":"assistant","message":{"model":"claude-haiku-5-5"}}), json!({"subtype":"x"})] {
        let mut c = collector();
        c.ingest_stdout(&line(frame));
        assert_eq!(c.snapshot()["identityFailure"]["code"], "claude_cli_stream_identity_required");
    }
}
