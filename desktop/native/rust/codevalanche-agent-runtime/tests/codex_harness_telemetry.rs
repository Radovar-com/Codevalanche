//! L5h: the harness telemetry lines of a managed local Codex run against
//! Node's real builders, poller and loading notice
//! (`scripts/fn3/codex-harness-telemetry-oracle.mts`). Scripted, synthetic.
use codevalanche_agent_runtime::provider_routes::{
    engine::{acquire::Progress, StatusRead},
    harness_telemetry::{generation_speed_envelope, loading_envelope, waiting_envelope, GenerationProgress, LoadingNotice, Next},
    hold_local::progress_url,
};
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-harness-telemetry-node.json")).unwrap()
}
fn count(value: &Value) -> Option<u64> {
    value.as_u64()
}

#[test]
fn the_poll_goes_to_the_engine_s_own_loopback_only() {
    let fx = fixture();
    let id = fx["opaqueRunId"].as_str().unwrap();
    for case in fx["origins"].as_array().unwrap() {
        let got = progress_url(case["baseUrl"].as_str().unwrap(), id);
        assert_eq!(got.as_deref(), case["urls"].get(0).and_then(Value::as_str), "{case}");
    }
}
