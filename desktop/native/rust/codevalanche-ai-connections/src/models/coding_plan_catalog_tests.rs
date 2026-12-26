//! Public /models projection, with isolated in-memory session observations only.
use super::{fixture, BTreeMap, ModelsService, Value};
use crate::models::{evidence, projection};
use serde_json::json;
use sha2::{Digest, Sha256};

const EXTRA: &str = "zai-plan:glm-99.712";

fn observed() -> evidence::Observation {
    let capabilities = json!({"textChat":true,"externalAgent":true});
    let connection = json!({"providerId":"zai-plan","kind":"runnable","capabilities":capabilities});
    evidence::Observation {
        definition: json!({"id":"zai-plan","kind":"remote_subscription"}),
        config: json!({"enabled":true}),
        runtime: json!({"providerId":"zai-plan","status":"ready","connection":connection,"capabilities":capabilities}),
        status: json!({"status":"ready","connection":connection}),
        discovered: vec![json!({
            "providerId":"zai-plan","id":EXTRA,"label":"GLM-99.712 (Coding Plan)",
            "declaredWindowTokens":314159,"reasoningEfforts":["high"]
        })],
        activation: "enabled".into(),
        effective_enabled: true,
        native_discovery: None,
        catalog_evidence: None,
    }
}

fn answer(item: evidence::Observation, proof: Option<bool>, changed: bool) -> Value {
    let (_dir, ctx) = fixture();
    let service = ModelsService::new();
    let mut declared = service.shipped().unwrap().clone();
    // Contradict the session on the same ID. A prior declaration cannot set its limits.
    declared["models"].as_array_mut().unwrap().push(json!({
        "id":EXTRA, "providerId":"zai-plan", "label":"stale", "declaredWindowTokens":17
    }));
    let mut settings = evidence::Settings::load(&ctx);
    assert!(settings.ready);
    settings.value["defaultModelId"] = json!(EXTRA);
    let mut proofs = BTreeMap::new();
    if let Some(ok) = proof {
        proofs.insert("zcode".into(), json!({"harnessId":"zcode","executable":ok}));
    }
    projection::models(&ctx, &settings, &[item], &declared, changed, None, Some(proofs))
}

fn empty(result: &Value) {
    for field in ["models", "catalogModels", "storedOnlyModels", "localEngineContextWindows"] {
        assert_eq!(result[field], json!([]), "{field}");
    }
    assert_eq!(result["defaultModelId"], "");
    assert!(result["selectedModelChoice"].is_null());
    assert_eq!(result["defaultModelSubstitution"]["reason"], "saved_default_not_offered");
    assert_eq!(result["connections"][0]["driverId"], "zai-plan");
}

#[test]
fn current_session_row_binds_to_the_exact_coding_plan_and_declared_window() {
    let result = answer(observed(), Some(true), false);
    assert_eq!(result["models"].as_array().unwrap().len(), 1);
    let row = &result["models"][0];
    assert_eq!(row["provider"], "zai-plan");
    assert_eq!(row["id"], EXTRA);
    assert_eq!(row["label"], "GLM-99.712 (Coding Plan)");
    assert_eq!(row["source"], "live-discovery");
    assert_eq!(row["modelSource"]["kind"], "subscription");
    assert_eq!(row["providerStatus"], "ready");
    assert_eq!(row["reasoningEfforts"], json!(["high"]));
    assert!(row.get("defaultReasoningEffort").is_none());
    assert_eq!(row["harnessAvailability"], json!([{"harnessId":"zcode","executable":true}]));
    let digest = format!("{:x}", Sha256::digest(b"creator-provider-connection/v1 zai-plan unnamed "));
    let choice = json!({
        "connectionId":&digest[..32],"driverId":"zai-plan","harnessId":"zcode","modelId":"glm-99.712"
    });
    assert_eq!(row["modelChoice"], choice);
    assert_eq!(result["selectedModelChoice"], choice);
    assert_eq!(result["defaultModelId"], EXTRA);
    assert_eq!(result["catalogModels"][0]["modelChoice"], choice);
    assert_eq!(result["localEngineContextWindows"], json!([{
        "format":"codevalanche.local_engine.context_window.v1","selectedModelId":EXTRA,
        "maxTokens":314159,"modelWindowOnly":true,"effectiveTokens":null,
        "effectiveSource":null,"effectiveLimitedBy":null
    }]));
}

#[test]
fn a_runnable_program_cannot_replace_the_missing_session_catalog_with_shipped_models() {
    let mut item = observed();
    item.discovered.clear();
    empty(&answer(item, Some(true), false));
}

#[test]
fn no_coding_plan_choice_without_a_current_executable_harness() {
    for proof in [None, Some(false)] {
        empty(&answer(observed(), proof, false));
    }
    let mut stale = observed();
    stale.runtime["connection"]["kind"] = json!("needs-scope");
    empty(&answer(stale, Some(true), false));
    let mut disabled = observed();
    disabled.effective_enabled = false;
    disabled.activation = "disabled".into();
    empty(&answer(disabled, Some(true), false));
    empty(&answer(observed(), Some(true), true));
}

#[test]
fn coding_plan_never_publishes_an_api_key_row_or_another_binding() {
    let mut foreign = observed();
    foreign.discovered[0]["id"] = json!("zai:glm-99.712");
    empty(&answer(foreign, Some(true), false));
    let mut account = observed();
    account.runtime["accountRef"] = json!("other-fixture");
    empty(&answer(account, Some(true), false));
}

#[test]
fn a_hidden_coding_plan_model_is_not_selected_or_substituted() {
    let mut item = observed();
    item.config["hiddenModelIds"] = json!([EXTRA]);
    let result = answer(item, Some(true), false);
    assert_eq!(result["models"], json!([]));
    assert_eq!(result["storedOnlyModels"], json!([]));
    assert_eq!(result["catalogModels"].as_array().unwrap().len(), 1);
    assert_eq!(result["catalogModels"][0]["id"], EXTRA);
    assert!(result["selectedModelChoice"].is_null());
    assert_eq!(result["defaultModelId"], "");
    assert_eq!(result["localEngineContextWindows"], json!([]));
}

fn supplied() -> crate::models::zcode::shared::ConfirmedModel {
    crate::models::zcode::shared::ConfirmedModel {
        native_id: "GLM-99.712".into(),
        model_id: "glm-99.712".into(),
        context_window: 314159,
        max_output_tokens: 2718,
        reasoning_efforts: vec!["high".into()],
        default_reasoning_effort: Some("high".into()),
        native_levels: vec!["high"],
    }
}

#[test]
fn a_confirmed_descriptor_absent_from_the_shipped_catalog_is_offered_without_static_siblings() {
    let (_dir, ctx) = fixture();
    let service = ModelsService::new();
    let shipped = service.shipped().unwrap();
    let static_rows = shipped["models"].as_array().unwrap();
    assert!(static_rows.iter().any(|row| row["providerId"] == "zai-plan"));
    assert!(static_rows.iter().all(|row| row["id"] != EXTRA));
    let mut observation = observed();
    observation.discovered.clear();
    let rows = crate::models::details::coding_plan_rows(&[supplied()]);
    crate::models::details::restore_coding_plan(&mut observation, Some(&rows));
    assert_eq!(observation.status["modelCount"], 1);
    let mut settings = evidence::Settings::load(&ctx);
    assert!(settings.ready);
    settings.value["defaultModelId"] = json!(EXTRA);
    let proofs = BTreeMap::from([("zcode".into(), json!({"harnessId":"zcode","executable":true}))]);
    let result = projection::models(&ctx, &settings, &[observation], shipped, false, None, Some(proofs));
    assert_eq!(result["models"].as_array().unwrap().len(), 1);
    assert_eq!(result["catalogModels"].as_array().unwrap().len(), 1);
    let row = &result["models"][0];
    assert_eq!(row["id"], EXTRA);
    assert_eq!(row["modelChoice"]["modelId"], "glm-99.712");
    assert_eq!(row["harnessAvailability"][0]["executable"], true);
    assert_eq!(row["reasoningEfforts"], json!(["high"]));
    assert_eq!(row["defaultReasoningEffort"], "high");
    assert!(row.get("maxOutputTokens").is_none());
    assert_eq!(result["localEngineContextWindows"][0]["maxTokens"], 314159);
}

#[test]
fn coding_plan_unknown_limits_inconsistent_choices_and_duplicate_ids_do_not_become_rows() {
    use crate::models::details::coding_plan_rows;
    let mut duplicate = supplied();
    duplicate.context_window += 1;
    assert!(coding_plan_rows(&[supplied(), duplicate]).is_empty());
    let mut missing_output = supplied();
    missing_output.max_output_tokens = 0;
    assert!(coding_plan_rows(&[missing_output]).is_empty());
    let mut missing_window = supplied();
    missing_window.context_window = 0;
    assert!(coding_plan_rows(&[missing_window]).is_empty());
    let mut other = supplied();
    other.model_id = "glm-99.713".into();
    assert!(coding_plan_rows(&[other]).is_empty());
    let mut wrong_default = supplied();
    wrong_default.default_reasoning_effort = Some("low".into());
    assert!(coding_plan_rows(&[wrong_default]).is_empty());
    let mut no_effort = supplied();
    no_effort.reasoning_efforts.clear();
    no_effort.default_reasoning_effort = None;
    let rows = coding_plan_rows(&[no_effort]);
    assert!(rows[0].get("reasoningEfforts").is_none());
    assert!(rows[0].get("defaultReasoningEffort").is_none());
}

#[test]
fn only_confirmed_empty_is_an_answer_missing_evidence_is_checking() {
    for confirmed in [true, false] {
        let mut item = observed();
        item.discovered.clear();
        let held: Option<&[Value]> = if confirmed { Some(&[]) } else { None };
        crate::models::details::restore_coding_plan(&mut item, held);
        let result = answer(item, Some(true), false);
        empty(&result);
        let expected = if confirmed { "runnable" } else { "checking" };
        assert_eq!(result["connections"][0]["status"]["kind"], expected);
    }
}

fn current_without_rows(status: Value) -> Value {
    let mut observation = observed();
    observation.discovered.clear();
    observation.runtime["connection"] = status.clone();
    observation.status["connection"] = status.clone();
    if status["kind"] != "runnable" {
        observation.runtime["capabilities"] = json!({"textChat":false,"externalAgent":false});
        observation.runtime["status"] = json!("not_signed_in");
        observation.status["status"] = json!("not_signed_in");
    }
    let current = answer(observation, Some(false), false);
    empty(&current);
    assert_eq!(current["connections"][0]["status"], status);
    assert_ne!(current["revalidating"], true);
    assert_eq!(current["degraded"], false);
    current
}

#[test]
fn coding_plan_a_current_empty_catalog_or_refusal_cannot_be_replaced_by_yesterdays_choice() {
    let before = answer(observed(), Some(true), false);
    assert_eq!(before["models"][0]["modelChoice"]["driverId"], "zai-plan");
    for status in [
        json!({"providerId":"zai-plan","kind":"needs-scope","missingScopes":[],"plan":{"state":"absent"}}),
        json!({"providerId":"zai-plan","kind":"runnable","capabilities":{"textChat":true,"externalAgent":true}}),
        json!({"providerId":"zai-plan","kind":"needs-auth"}),
        json!({"providerId":"zai-plan","kind":"not-installed"}),
        json!({"providerId":"zai-plan","kind":"unavailable","error":{"code":"provider_config_invalid"}}),
    ] {
        let current = current_without_rows(status);
        let (held, shown) = crate::models::cache::coding_plan_cache_test(
            &before, current.clone(), "stale-snapshot",
        );
        assert_eq!(held["connections"], current["connections"]);
        assert_eq!(shown["connections"], current["connections"]);
        empty(&held);
        empty(&shown);
    }
}

fn only_history(shown: &Value) {
    assert_eq!(shown["models"], json!([]));
    let row = &shown["catalogModels"][0];
    assert_eq!(row["id"], EXTRA);
    assert_eq!(row["label"], "GLM-99.712 (Coding Plan)");
    assert_eq!(row["providerStatus"], "degraded");
    assert_eq!(row["source"], "static-snapshot");
    assert_eq!(row["harnessAvailability"][0]["executable"], false);
    assert!(row.get("modelChoice").is_none());
    assert!(row.get("capabilities").is_none());
    assert!(shown["selectedModelChoice"].is_null());
    assert_eq!(shown["defaultModelId"], "");
    assert_eq!(shown["localEngineContextWindows"], json!([]));
    assert_ne!(shown["connections"][0]["status"]["kind"], "runnable");
    assert_eq!(shown["revalidating"], true);
}

#[test]
fn coding_plan_a_transient_read_retains_history_but_does_not_confirm_a_model() {
    let before = answer(observed(), Some(true), false);
    for status in [
        json!({"providerId":"zai-plan","kind":"checking","reason":"probe-in-flight"}),
        json!({"providerId":"zai-plan","kind":"unavailable","error":{"code":"protocol_probe_failed"}}),
    ] {
        let current = current_without_rows(status);
        let (held, shown) = crate::models::cache::coding_plan_cache_test(
            &before, current, "stale-snapshot",
        );
        assert_eq!(held["catalogModels"][0]["id"], EXTRA);
        only_history(&shown);
    }
}

#[test]
fn coding_plan_stale_presentation_is_private_to_the_screen_and_to_this_driver() {
    let before = answer(observed(), Some(true), false);
    for source in ["stale-snapshot", "stale-memory"] {
        let (held, shown) = crate::models::cache::coding_plan_cache_test(&before, before.clone(), source);
        assert_eq!(*held, before);
        only_history(&shown);
    }
    for source in ["memory", "compute"] {
        let (_, shown) = crate::models::cache::coding_plan_cache_test(&before, before.clone(), source);
        assert_eq!(shown["models"], before["models"]);
        assert_eq!(shown["selectedModelChoice"], before["selectedModelChoice"]);
    }
    let mut mixed = before.clone();
    let control = json!({"id":"zai:glm-99.712","provider":"zai","providerStatus":"ready",
        "modelChoice":{"driverId":"zai","modelId":"glm-99.712"}});
    for field in ["models", "catalogModels"] {
        mixed[field].as_array_mut().unwrap().push(control.clone());
    }
    let (_, shown) = crate::models::cache::coding_plan_cache_test(&before, mixed, "stale-memory");
    assert_eq!(shown["models"], json!([control]));
    assert_eq!(shown["catalogModels"][1], control);
}
