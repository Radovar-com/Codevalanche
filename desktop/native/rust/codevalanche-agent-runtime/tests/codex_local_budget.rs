//! L5h: the Codex local context budget (the pre-spawn refusal, the estimates,
//! the version calibration check and the exhaustion verdict) against frozen
//! answers of the removed TypeScript code.
use codevalanche_agent_runtime::provider_routes::codex_budget::{self as budget, ExhaustionInput, RefusalInput, TransportFailure};
use serde_json::{json, Value};

/// A prompt as the oracle spells it: text, or `{repeat, count}`.
fn expand(value: &Value) -> String {
    match value.as_str() {
        Some(text) => text.to_owned(),
        None => value["repeat"].as_str().unwrap().repeat(value["count"].as_u64().unwrap() as usize),
    }
}
fn number(value: &Value) -> Option<u64> {
    value.as_u64()
}

#[test]
fn every_frozen_budget_answer_is_the_same() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/codex-local-budget-node.json")).unwrap();
    let verdict = |v: Option<budget::Verdict>| v.map_or(Value::Null, |v| json!({"code": v.code, "message": v.message}));
    let mut out = vec![];
    let mut compare = |case: &Value, frozen: Value, native: Value| {
        if frozen != native {
            out.push(format!("{case}\n  native {native}"));
        }
    };
    let constants = json!({"overhead": budget::HARNESS_PROMPT_OVERHEAD_TOKENS, "headroom": budget::ANSWER_HEADROOM_TOKENS,
        "minimum": budget::MINIMUM_CONTEXT_TOKENS, "calibratedVersion": budget::CALIBRATED_CLI_VERSION});
    compare(&fixture["constants"], fixture["constants"].clone(), constants);
    let cases = |key: &str| fixture[key].as_array().unwrap().iter();
    for case in cases("refusals") {
        let input = &case["input"];
        let native = budget::describe_refusal(&RefusalInput {
            effective_window_tokens: number(&input["effectiveWindowTokens"]),
            max_window_tokens: number(&input["maxWindowTokens"]),
            display_prompt: &expand(&input["displayPrompt"]),
            injected_instructions: &expand(&input["injectedInstructions"]),
            dynamic_tool_definitions: &expand(&input["dynamicToolDefinitions"]),
            model_label: input["modelLabel"].as_str().unwrap(),
        });
        compare(case, case["verdict"].clone(), verdict(native));
    }
    for case in cases("estimates") {
        let (prompt, tools, injected) = (expand(&case["prompt"]), expand(&case["tools"]), expand(&case["injected"]));
        let native = json!([budget::estimate_user_prompt_tokens(&prompt), budget::estimate_prompt_tokens(&prompt, &injected, &tools)]);
        compare(case, json!([case["user"], case["total"]]), native);
    }
    for case in cases("calibration") {
        compare(case, case["calibrated"].clone(), json!(budget::is_calibrated_for(case["version"].as_str())));
    }
    for case in cases("exhaustions") {
        let input = &case["input"];
        let failure = input["failure"].is_object().then(|| TransportFailure {
            status: number(&input["failure"]["status"]),
            code: input["failure"]["code"].as_str().map(str::to_owned),
            reason: input["failure"]["reason"].as_str().unwrap_or_default().to_owned(),
        });
        let native = budget::describe_exhaustion(&ExhaustionInput {
            failure: failure.as_ref(),
            active_context_tokens: number(&input["activeContextTokens"]),
            effective_window_tokens: number(&input["effectiveWindowTokens"]),
            model_label: input["modelLabel"].as_str().unwrap(),
        });
        compare(case, case["verdict"].clone(), verdict(native));
    }
    assert!(out.is_empty(), "{} differences\n{}", out.len(), out.join("\n"));
}

// The plan's refusal applies from the calibrated Codex baseline onward,
// never on `/compact`, and only for a managed local run.
mod plan {
    use codevalanche_agent_runtime::{
        ports::{BoundUsage, LaunchMaterial, LocalEngineContext, ModelChoice, ModelFacts, ModelReservation},
        runtime::codex_local_plan::{context_refusal, prefill_prompt_tokens},
        AgentResult,
    };
    use serde_json::{json, Value};

    struct Model {
        facts: ModelFacts,
        context: Option<LocalEngineContext>,
    }
    impl ModelReservation for Model {
        fn facts(&self) -> &ModelFacts {
            &self.facts
        }
        fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
            unreachable!("the refusal never launches")
        }
        fn assert_current(&self) -> AgentResult<()> {
            Ok(())
        }
        fn local_engine_context(&self) -> Option<LocalEngineContext> {
            self.context.clone()
        }
    }
    fn model(window: Option<u64>) -> Model {
        Model {
            facts: ModelFacts {
                choice: ModelChoice { connection_id: "local".into(), driver_id: "creator-local".into(), model_id: "m".into(), harness_id: "codex".into() },
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: json!({}),
                connection: json!({}),
                credential_generation: "g".into(),
            },
            context: window.map(|w| LocalEngineContext { effective_window_tokens: Some(w), max_window_tokens: Some(262_144), model_label: "Qwen3 27B".into() }),
        }
    }

    #[test]
    fn a_prompt_that_cannot_fit_is_refused_before_the_spawn_with_both_numbers() {
        let input = json!({"displayPrompt": "Fix the failing test."});
        let refused = context_refusal(&model(Some(8_192)), Some("0.154.0"), &input, &[], false, "run-1").unwrap_err();
        assert_eq!((refused.status, refused.code.as_str()), (409, "local_engine_context_too_small_for_codex"));
        assert!(refused.message.starts_with("Codex needs about 12,718 tokens of context for this prompt"), "{}", refused.message);
        assert!(refused.message.contains("Qwen3 27B is loaded with 8,192 on this PC."), "{}", refused.message);
        let newer = context_refusal(&model(Some(8_192)), Some("0.156.1"), &input, &[], false, "run-1").unwrap_err();
        assert_eq!((newer.status, newer.code, newer.message), (refused.status, refused.code, refused.message));
        // Room for it, a pre-baseline Codex build, `/compact` and a run that is
        // not on the managed engine are all admitted.
        assert!(context_refusal(&model(Some(16_384)), Some("0.154.0"), &input, &[], false, "run-1").is_ok());
        assert!(context_refusal(&model(Some(8_192)), Some("0.153.9"), &input, &[], false, "run-1").is_ok());
        assert!(context_refusal(&model(Some(8_192)), None, &input, &[], false, "run-1").is_ok());
        assert!(context_refusal(&model(Some(8_192)), Some("0.154.0"), &input, &[], true, "run-1").is_ok());
        assert!(context_refusal(&model(None), Some("0.154.0"), &input, &[], false, "run-1").is_ok());
    }

    #[test]
    fn the_tool_definitions_count_against_the_window() {
        let tools = vec![json!({"name": "t", "description": "d".repeat(40_000)})];
        let input = json!({"displayPrompt": "hi"});
        assert!(context_refusal(&model(Some(16_384)), Some("0.154.0"), &input, &[], false, "run-1").is_ok());
        assert!(context_refusal(&model(Some(16_384)), Some("0.154.0"), &input, &tools, false, "run-1").is_err());
    }

    #[test]
    fn only_a_managed_local_run_waits_with_a_prompt_estimate() {
        assert_eq!(prefill_prompt_tokens(&model(None), "hello", &[]), None);
        // 9,340 for Codex itself plus ceil(5 / 4) for the prompt.
        assert_eq!(prefill_prompt_tokens(&model(Some(8_192)), "hello", &[]), Some(9_342));
    }
}
