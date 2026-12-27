use super::*;
use std::fs;

const RUN: &str = "run-1";

fn scope() -> RunScope {
    RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: "workspace".into(),
        workspace_root: std::env::temp_dir(),
        conversation_id: "conversation".into(),
    }
}
fn request(run: &str, model: Value) -> NativeToolRequest {
    NativeToolRequest {
        run_id: run.into(),
        tool_call_id: "tool-1".into(),
        capability_id: "agent.run".into(),
        provider_id: "external-agent".into(),
        input: json!({ "selectedModelId": model }),
        operation: Value::Null,
        policy_context: json!({}),
        user_question_resume: None,
        effective_effort: None,
        quota_replay: None,
        accepted_material: None,
    }
}
fn choice(driver: &str) -> ModelChoice {
    ModelChoice { connection_id: "c".into(), driver_id: driver.into(), model_id: "chosen".into(), harness_id: "h".into() }
}
fn result(outcome: ActorOutcome, usage: Option<Value>) -> ActorResult {
    ActorResult { identity: None, answer: String::new(), outcome, usage, context: None }
}
fn of(driver: &str, outcome: ActorOutcome, usage: Option<Value>) -> Option<Value> {
    event(&scope(), &request(RUN, json!("model-1")), &choice(driver), &result(outcome, usage), 1_798_000_000_000)
}
fn claude(input: u64) -> Value {
    json!({"inputTokens":input,"outputTokens":5,"totalTokens":null,"cacheReadInputTokens":10,"cacheCreationInputTokens":2,"reasoningOutputTokens":3.0})
}
fn lines(root: &Path) -> Vec<Value> {
    let folder = root.join("tenants/local-dev");
    let mut files: Vec<_> = fs::read_dir(folder).unwrap().map(|file| file.unwrap().path()).collect();
    files.sort();
    files.iter().flat_map(|file| fs::read_to_string(file).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect::<Vec<Value>>()).collect()
}

#[test]
fn a_line_carries_the_agent_s_own_counts() {
    let line = of("anthropic-cli", ActorOutcome::Completed, Some(claude(100))).unwrap();
    assert_eq!((&line["provider"], &line["modelId"], &line["usageStatus"]), (&json!("anthropic-cli"), &json!("model-1"), &json!("complete")));
    // Claude leaves the cached prompt out of its input; the ledger does not.
    assert_eq!((&line["inputTokens"], &line["outputTokens"], &line["totalTokens"]), (&json!(112), &json!(5), &json!(117)));
    assert_eq!((&line["cachedInputTokens"], &line["cacheCreationInputTokens"], &line["reasoningOutputTokens"]), (&json!(10), &json!(2), &json!(3)));

    // Its helpers count too, when Claude Code says how much they used.
    let mut usage = claude(100);
    usage["withHelpers"] = json!({"inputTokens":500,"outputTokens":50,"cacheReadInputTokens":10,"cacheCreationInputTokens":2});
    assert_eq!(of("anthropic-cli", ActorOutcome::Completed, Some(usage)).unwrap()["totalTokens"], 562);

    let codex = json!({"input_tokens":100,"cached_input_tokens":60,"output_tokens":7,"reasoning_output_tokens":1});
    assert_eq!(of("codex", ActorOutcome::Completed, Some(codex.clone())).unwrap()["totalTokens"], 107);
    // A local model's tokens are the ones its own engine counted.
    assert_eq!(of("creator-local", ActorOutcome::Completed, Some(codex)).unwrap()["provider"], "creator-local");
}

#[test]
fn an_agent_that_says_nothing_leaves_no_zeros_to_be_believed() {
    for agent in ["acp", "muse"] {
        let line = of(agent, ActorOutcome::Completed, None).unwrap();
        assert_eq!((&line["usageStatus"], &line["tokenCompleteness"], &line["usageSource"]), (&json!("unavailable"), &json!("none"), &json!("unavailable")));
        assert_eq!((&line["provider"], &line["metadata"]["requestIdAnchor"]), (&json!("unknown"), &json!(format!("worker:{agent}:{RUN}"))));
    }
    assert_eq!(of("codex", ActorOutcome::Observed, None), None, "a session named before its answer");
    assert_eq!(of("codex", ActorOutcome::Failed("x".into()), None), None, "a run that never answered");
    assert_eq!(of("codex", ActorOutcome::Failed("x".into()), Some(claude(1))).unwrap()["usageStatus"], "failed");
}

#[test]
fn one_launch_is_one_entry_and_a_new_launch_of_the_run_is_another() {
    let first = request(RUN, Value::Null);
    let mut answered = first.clone();
    answered.user_question_resume = Some(json!({"answers": 1}));
    assert_eq!(launch_id(&first), launch_id(&first.clone()));
    assert_ne!(launch_id(&first), launch_id(&answered));
    assert_ne!(launch_id(&first), launch_id(&request("run-2", Value::Null)));
}

#[test]
fn the_same_news_is_written_once_and_never_takes_counts_away() {
    let root = tempfile::tempdir().unwrap();
    let mut ledger = Ledger::new(root.path().into());
    let stopped = of("anthropic-cli", ActorOutcome::Stopped, None).unwrap();
    let mut counted = of("anthropic-cli", ActorOutcome::Observed, Some(claude(100))).unwrap();
    counted["createdAt"] = json!("2027-01-01T00:00:00.000Z");
    for line in [&stopped, &counted, &counted, &stopped] {
        ledger.write(line.clone()).unwrap();
    }
    let written = lines(root.path());
    assert_eq!(written.iter().map(|line| line["usageStatus"].as_str().unwrap()).collect::<Vec<_>>(), ["unavailable", "partial_aborted"]);
    assert_eq!(written[0]["createdAt"], written[1]["createdAt"], "an answer stays on the day it was given");
}

#[test]
fn a_line_cut_by_a_crash_does_not_spoil_the_file() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("ledger.jsonl");
    for (torn, kept) in [("{\"a\":1}\n{\"b\":", "{\"a\":1}\n{\"c\":3}\n"), ("{\"a\":1}\n{\"b\":2}", "{\"a\":1}\n{\"b\":2}\n{\"c\":3}\n"), ("{\"b", "{\"c\":3}\n")] {
        fs::write(&path, torn).unwrap();
        append(&path, "{\"c\":3}").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), kept);
    }
}

#[test]
fn a_tenant_that_is_no_folder_name_is_refused() {
    let root = tempfile::tempdir().unwrap();
    let mut line = of("codex", ActorOutcome::Completed, Some(claude(1))).unwrap();
    line["tenantId"] = json!("../elsewhere");
    assert!(Ledger::new(root.path().into()).write(line).is_err());
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
}

/// Lines as the app writes them, for the Usage page's own test
/// (`proxy::http_ingress::kernel_release_tests`).
pub(crate) fn write_answers(root: &Path) {
    let stop = |usage| (RUN, "anthropic-cli", ActorOutcome::Stopped, usage);
    // Two processes: the second one tells the stopped run's end again.
    for answers in [
        vec![stop(None), (RUN, "anthropic-cli", ActorOutcome::Observed, Some(claude(100))), ("run-2", "acp", ActorOutcome::Completed, None)],
        vec![stop(Some(claude(100))), stop(None)],
    ] {
        let mut ledger = Ledger::new(root.into());
        for (run, driver, outcome, usage) in answers {
            let line = event(&scope(), &request(run, json!("model-1")), &choice(driver), &result(outcome, usage), super::super::agents_owners_computer::now_ms());
            ledger.write(line.unwrap()).unwrap();
        }
    }
}

/// Settings > Usage and a project's own Usage page say the same of one turn,
/// whatever the agent's spelling and with the helpers Claude Code started.
/// The project's page left the helpers out.
#[test]
fn settings_and_the_projects_page_count_a_turn_the_same() {
    let mut with_helpers = claude(100);
    with_helpers["withHelpers"] = json!({"inputTokens":500,"outputTokens":50,"cacheReadInputTokens":10,"cacheCreationInputTokens":2});
    for usage in [
        claude(100),
        with_helpers,
        json!({"input_tokens":100,"cached_input_tokens":60,"output_tokens":7}),
        json!({"total":{"inputTokens":900,"outputTokens":9},"last":{"inputTokens":50,"outputTokens":5}}),
        json!({"totalTokens":30,"inputTokens":20,"outputTokens":10,"cachedTokens":4}),
        json!({"totalTokens":30}),
    ] {
        let settings = of("codex", ActorOutcome::Completed, Some(usage.clone())).unwrap();
        let project = super::super::missions::usage_record(&scope(), RUN, Some("model-1"), Some(&usage), 0).unwrap();
        let (input, output) = (project.input.unwrap_or(0), project.output.unwrap_or(0));
        assert_eq!((&settings["inputTokens"], &settings["outputTokens"], &settings["totalTokens"]), (&json!(input), &json!(output), &json!(project.total)), "{usage}");
        assert_eq!((&settings["cachedInputTokens"], &settings["cacheCreationInputTokens"]), (&json!(project.cache_read), &json!(project.cache_write)), "{usage}");
    }
}
