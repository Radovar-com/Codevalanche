//! Check of 1.1.57 (11 Nov 2026): every local run, Claude Code and Codex alike,
//! ended `local_round_lease_binding_unavailable`. The engine was ready, but
//! the run could not read its window from the receipt the one fixed
//! llama-server command publishes (no `planned`, no `version`, no observation
//! `source`), so it had no instance binding to hold a round with.
use codevalanche_agent_runtime::provider_routes::engine::{self, StatusRead};
use serde_json::{json, Value};

/// The receipt engine-control served on the reference system (1.1.57, Gemma 4).
fn published_receipt() -> Value {
    json!({
        "accepted": {"contextPerSlot": 32768, "kvCacheType": "f16"},
        "artifactSha256": "3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d",
        "observed": {"contextPerSlot": 32768, "thinkingSwitch": {"probeMs": 13, "settingHandler": "model_setting_v1", "source": "native_template_renderer_v1", "supported": true}},
        "planId": "16cfe21f91906e86058147d723ca289bc128d01f53024ff9805988f6d8126b52",
        "requestBudgetCapabilities": {"contextShift": false, "nativeContextStop": true, "serverPredictionLimit": -1, "source": "host_launch_argv_b12977", "version": 1},
        "runtimeDescriptorSha256": "e63e9d8ee19e35e2420e55a689de76b87e49d0a8b2e8bc8c278b3d4024ef2248",
        "runtimeVersion": "b12977"
    })
}

fn ready(receipt: Value) -> Value {
    json!({"status": "ready", "modelReady": true, "modelLoaded": true, "tag": "gemma4:26b-a4b", "generation": 355,
        "modelGeneration": 6, "planVersion": "16cfe21f91906e86058147d723ca289bc128d01f53024ff9805988f6d8126b52",
        "contextWindowTokens": 32768, "executionReceipt": receipt})
}

fn binding(receipt: Value) -> Option<engine::Binding> {
    engine::read_binding(&engine::normalize(Some(&ready(receipt)), true, StatusRead::Answered))
}

#[test]
fn a_ready_engine_s_receipt_from_the_one_fixed_command_gives_the_run_its_binding() {
    let held = binding(published_receipt()).expect("the run holds a round on the ready engine");
    assert_eq!((held.engine_generation, held.model_generation, held.context_window_tokens), (355, 6, 32768));
}

#[test]
fn the_full_receipt_still_reads_and_a_receipt_that_disagrees_gives_no_binding() {
    let mut full = published_receipt();
    full["version"] = json!(1);
    full["planned"] = json!({"contextPerSlot": 32768});
    full["observed"]["source"] = json!("llama_startup_stderr");
    assert_eq!(binding(full.clone()).map(|b| b.context_window_tokens), Some(32768));

    let disagree = |edit: &dyn Fn(&mut Value)| {
        let mut receipt = published_receipt();
        edit(&mut receipt);
        binding(receipt)
    };
    assert!(disagree(&|r| r["observed"]["contextPerSlot"] = json!(16384)).is_none(), "observed differs from accepted");
    assert!(disagree(&|r| r["planned"] = json!({"contextPerSlot": 16384})).is_none(), "a stated plan differs");
    assert!(disagree(&|r| r["version"] = json!(2)).is_none(), "an unknown version");
    assert!(disagree(&|r| r["observed"]["source"] = json!("guess")).is_none(), "an unknown observation source");
    assert!(disagree(&|r| r["planId"] = json!("not-a-digest")).is_none(), "no plan id");
}
