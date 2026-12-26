use super::*;
use serde_json::json;

const CONN: &str = "0123456789abcdef0123456789abcdef";

fn report(model: &str, active: u64, window: Value) -> Value {
    json!({"format":"codevalanche.agent.context_occupancy.v1","driverId":qualified(model).unwrap().0,"selectedModelId":model,
        "connectionId":CONN,"activeContextTokens":active,"effectiveWindowTokens":window,"source":"provider_reported","precision":"exact"})
}
fn call(status: &str, output: Value) -> Value {
    json!({"toolCallId":"t","capabilityId":"external_agent.run","status":status,"output":output})
}
fn claude_destination() -> Value {
    json!({"harnessId":"claude-code","connectionId":CONN,"driverId":"anthropic-cli"})
}

#[test]
fn occupancy_report_latest_valid_resolved_wins() {
    let model = "claude:claude-opus-5-5";
    let mut legacy = report(model, 10, json!(300));
    legacy["format"] = json!("creator.agent.context_occupancy.v1");
    let calls = json!([
        call("resolved", json!({"contextOccupancy": report(model, 1, json!(100))})),
        call("resolved", json!({"contextOccupancy": legacy})),
        call("resolved", json!({"contextOccupancy": report("claude:other", 2, json!(200))})),
        call("running", json!({"contextOccupancy": report(model, 3, json!(400))})),
        call("resolved", json!({"contextOccupancy": {"format":"x"}})),
    ]);
    let found = find_latest_occupancy_report(&calls, model).unwrap();
    assert_eq!((found.active_context_tokens, found.effective_window_tokens), (10, Some(300)));
    // The expected id is the run's own spelling: a report bound to `claude:` is not `anthropic-cli:`'s.
    assert_eq!(find_latest_occupancy_report(&calls, "anthropic-cli:claude-opus-5-5"), None);
    // Window null is a report; window 0 or a float or a non-opaque connection is not.
    let null = json!([call("resolved", json!({"contextOccupancy": report(model, 5, Value::Null)}))]);
    assert_eq!(find_latest_occupancy_report(&null, model).unwrap().effective_window_tokens, None);
    for bad in [json!({"effectiveWindowTokens":0}), json!({"activeContextTokens":1.5}), json!({"connectionId":"ABCDEF0123456789abcdef0123456789"}), json!({"source":"catalog"})] {
        let mut r = report(model, 5, json!(9));
        for (k, v) in bad.as_object().unwrap() {
            r[k] = v.clone();
        }
        assert_eq!(find_latest_occupancy_report(&json!([call("resolved", json!({"contextOccupancy": r}))]), model), None, "{bad}");
    }
}

#[test]
fn alias_aware_same_model() {
    assert!(is_same_model_selection("claude:claude-opus-5-5", "anthropic-cli:claude-opus-5-5"));
    assert!(is_same_model_selection(" claude-cli:x ", "anthropic-cli:x"));
    assert!(!is_same_model_selection("anthropic:x", "anthropic-cli:x"));
    assert!(!is_same_model_selection("auto", "auto"));
    assert!(!is_same_model_selection("x", "x"));
}

#[test]
fn run_window_reads_claude_report_across_the_alias() {
    let state = json!({"engine":{"selectedModelId":"claude:claude-opus-5-5"},"finishedAt":"2026-10-01T00:00:00.000Z",
        "toolCalls":[call("resolved", json!({"contextOccupancy": report("claude:claude-opus-5-5", 42_000, json!(1_000_000))}))]});
    let choice = json!({"harnessId":"claude-code","connectionId":CONN,"driverId":"anthropic-cli","modelId":"claude-opus-5-5"});
    let (entry, observed) = run_window(&state, &choice, &claude_destination(), "anthropic-cli:claude-opus-5-5", "key", "2026-10-01T00:00:00.000Z", window_label(&claude_destination())).unwrap();
    assert_eq!(entry, json!({"nativeSessionId":"key","observedAt":"2026-10-01T00:00:00.000Z","activeContextTokens":42_000,"windowTokens":1_000_000}));
    assert_eq!(serde_json::to_string(&entry).unwrap(), r#"{"nativeSessionId":"key","observedAt":"2026-10-01T00:00:00.000Z","activeContextTokens":42000,"windowTokens":1000000}"#);
    assert_eq!(observed, Some(1_000_000));
    // Another model: the occupancy still counts, its window does not.
    let (entry, observed) = run_window(&state, &choice, &claude_destination(), "anthropic-cli:claude-sonnet-5-5", "key", "t", window_label(&claude_destination())).unwrap();
    assert_eq!((entry["windowTokens"].clone(), entry["activeContextTokens"].clone(), observed), (Value::Null, json!(42_000), None));
    // A report from another connection: nothing.
    let mut other = claude_destination();
    other["connectionId"] = json!("fedcba9876543210fedcba9876543210");
    let mut other_choice = choice.clone();
    other_choice["connectionId"] = other["connectionId"].clone();
    assert_eq!(run_window(&state, &other_choice, &other, "anthropic-cli:claude-opus-5-5", "key", "t", window_label(&other)), None);
    // No engine id: the choice's own `${driverId}:${modelId}` names the run's model.
    let bare = json!({"toolCalls":[call("resolved", json!({"contextOccupancy": report("anthropic-cli:claude-opus-5-5", 1, json!(7))}))]});
    assert_eq!(run_window(&bare, &choice, &claude_destination(), "claude:claude-opus-5-5", "key", "t", window_label(&claude_destination())).unwrap().1, Some(7));
}

fn codex_output(thread: &str, model: &str, capacity: Option<Value>) -> Value {
    let mut window = json!({"status":"exact","source":"thread_token_usage_last","selectedModelId":model,"connectionId":CONN,"threadId":thread,"activeContextTokens":1234});
    if let Some(capacity) = capacity {
        window["modelContextWindowTokens"] = capacity;
    }
    json!({"codex":{"format":"codevalanche.codex_cli.run_telemetry.v1","threadId":thread,"contextWindow":window}})
}

#[test]
fn codex_telemetry_fallback() {
    let destination = json!({"harnessId":"codex","connectionId":CONN,"driverId":"codex"});
    let choice = json!({"harnessId":"codex","connectionId":CONN,"driverId":"codex","modelId":"gpt-5.5"});
    let key = session_key("thread-1");
    let state = json!({"engine":{"selectedModelId":"codex:gpt-5.5"},"toolCalls":[
        call("resolved", codex_output("thread-1", "codex:gpt-5.5", Some(json!(258_400)))),
        call("resolved", codex_output("thread-2", "codex:gpt-5.5", Some(json!(1)))),
    ]});
    let (entry, observed) = run_window(&state, &choice, &destination, "codex:gpt-5.5", &key, "t", window_label(&destination)).unwrap();
    assert_eq!(entry, json!({"nativeSessionId":key,"observedAt":"t","activeContextTokens":1234,"windowTokens":258_400}));
    assert_eq!(observed, Some(258_400));
    // A null capacity is a reading without a window; a missing one is no reading.
    let null = json!({"engine":{"selectedModelId":"codex:gpt-5.5"},"toolCalls":[call("resolved", codex_output("thread-1", "codex:gpt-5.5", Some(Value::Null)))]});
    let (entry, observed) = run_window(&null, &choice, &destination, "codex:gpt-5.5", &key, "t", window_label(&destination)).unwrap();
    assert_eq!((entry["windowTokens"].clone(), observed), (Value::Null, None));
    let missing = json!({"engine":{"selectedModelId":"codex:gpt-5.5"},"toolCalls":[call("resolved", codex_output("thread-1", "codex:gpt-5.5", None))]});
    assert_eq!(run_window(&missing, &choice, &destination, "codex:gpt-5.5", &key, "t", window_label(&destination)), None);
    // The telemetry's model is compared verbatim with the run's own id.
    let aliased = json!({"engine":{"selectedModelId":"codex:gpt-5.5"},"toolCalls":[call("resolved", codex_output("thread-1", "openai:gpt-5.5", Some(json!(9))))]});
    assert_eq!(run_window(&aliased, &choice, &destination, "codex:gpt-5.5", &key, "t", window_label(&destination)), None);
    // Only Codex has the fallback.
    let claude_choice = json!({"harnessId":"claude-code","connectionId":CONN,"driverId":"anthropic-cli","modelId":"m"});
    assert_eq!(run_window(&state, &claude_choice, &claude_destination(), "anthropic-cli:m", &key, "t", window_label(&claude_destination())), None);
}

#[test]
fn gateway_window_is_labelled_and_never_observed() {
    let destination = json!({"harnessId":"claude-code","connectionId":CONN,"driverId":"deepseek"});
    let choice = json!({"harnessId":"claude-code","connectionId":CONN,"driverId":"deepseek","modelId":"deepseek-v4"});
    let state = json!({"toolCalls":[call("resolved", json!({"contextOccupancy": report("deepseek:deepseek-v4", 5, json!(200_000))}))]});
    let (entry, observed) = run_window(&state, &choice, &destination, "deepseek:deepseek-v4", "k", "t", window_label(&destination)).unwrap();
    assert_eq!(entry["windowSource"], "harness_default");
    assert_eq!(entry["windowTokens"], 200_000);
    assert_eq!(observed, None);
    assert_eq!(window_label(&json!({"harnessId":"codex","driverId":"grok"})), Some("harness_default"));
    assert_eq!(window_label(&json!({"harnessId":"codex","driverId":"deepseek"})), None);
    assert_eq!(window_label(&claude_destination()), None);
    assert!(observes_model(&json!({"harnessId":"claude-code","driverId":"claude"})));
    assert!(observes_model(&json!({"harnessId":"codex","driverId":"openai"})));
    assert!(!observes_model(&json!({"harnessId":"codex","driverId":"anthropic"})));
    assert!(!observes_model(&json!({"harnessId":"gemini-cli","driverId":"gemini"})));
}

#[test]
fn observe_keeps_the_latest() {
    let mut slot = None;
    observe(&mut slot, "2026-10-02", Some(5));
    observe(&mut slot, "2026-10-01", Some(6));
    observe(&mut slot, "2026-10-03", None);
    assert_eq!(slot, Some(("2026-10-02".into(), 5)));
    observe(&mut slot, "2026-10-02", Some(7));
    assert_eq!(slot, Some(("2026-10-02".into(), 7)));
}

fn resolve_with(model: &str, harness: &str, observed: Option<u64>, native: Option<u64>, store: Option<&Path>) -> HandoffWindow {
    let sources = WindowSources {
        learned_store: store.map(Path::to_path_buf),
        local_window: native.map(|n| Box::new(move |_: &str, _: &str| Some(n)) as Box<dyn Fn(&str, &str) -> Option<u64> + Send + Sync>),
        ..Default::default()
    };
    resolve(&sources, model, &json!({"harnessId":harness,"connectionId":CONN,"driverId":qualified(model).map(|q| q.0)}), observed)
}

#[test]
fn resolver_precedence_and_estimated_flag() {
    let dir = tempfile::tempdir().unwrap();
    let store = dir.path().join(model_window::LEARNED_STORE);
    std::fs::write(&store, json!({"format":"codevalanche.desktop.learned_model_windows.v1","entries":[
        {"harnessId":"claude-code","modelId":"anthropic-cli:claude-opus-5-5","windowTokens":900_000,"maxOutputTokens":null,"observedAt":"2026-10-01T00:00:00.000Z"},
        {"harnessId":"codex","modelId":"codex:gpt-5.5","windowTokens":333_000,"maxOutputTokens":64_000,"observedAt":"2026-10-01T00:00:00.000Z"},
        {"harnessId":"codex","modelId":"codex:gpt-5.4","windowTokens":1,"observedAt":"2026-10-01T00:00:00.000Z"},
    ]}).to_string()).unwrap();
    let store = Some(store.as_path());
    let w = |window_tokens, estimated, harness_default, _source: WindowOrigin| HandoffWindow { window_tokens, estimated, harness_default };
    // native beats everything.
    assert_eq!(resolve_with("creator-local:qwen", "claude-code", Some(5), Some(32_768), store), w(Some(32_768), false, false, WindowOrigin::Native));
    // This conversation's observation beats the learned store; the store answers through the alias.
    assert_eq!(resolve_with("claude:claude-opus-5-5", "claude-code", Some(777), None, store), w(Some(777), false, false, WindowOrigin::Learned));
    assert_eq!(resolve_with("claude:claude-opus-5-5", "claude-code", None, None, store), w(Some(900_000), false, false, WindowOrigin::Learned));
    // Learned outranks Codex's bundled catalog; an entry with no maxOutputTokens field is dropped.
    assert_eq!(resolve_with("codex:gpt-5.5", "codex", None, None, store), w(Some(333_000), false, false, WindowOrigin::Learned));
    assert_eq!(resolve_with("codex:gpt-5.4", "codex", None, None, store), w(Some(258_400), false, true, WindowOrigin::Native));
    assert_eq!(resolve_with("codex:gpt-daybreak-red-latest", "codex", None, None, None), w(Some(353_400), false, false, WindowOrigin::Native));
    // The harness's own naming.
    assert_eq!(resolve_with("anthropic-cli:claude-fable-5-1[1m]", "claude-code", None, None, None), w(Some(1_000_000), false, false, WindowOrigin::Native));
    assert_eq!(resolve_with("gemini:gemma-4-31b-it", "gemini-cli", None, None, None), w(Some(256_000), false, false, WindowOrigin::Native));
    assert_eq!(resolve_with("gemini:gemini-3.1-pro", "gemini-cli", None, None, None), w(Some(1_048_576), false, false, WindowOrigin::Native));
    // Catalog: an estimate; reached across the two Anthropic routes.
    assert_eq!(resolve_with("anthropic:claude-sonnet-5-5", "claude-code", None, None, None), w(Some(1_000_000), true, false, WindowOrigin::Catalog));
    assert_eq!(resolve_with("zai:glm-5.2", "claude-code", None, None, None), w(Some(1_000_000), true, false, WindowOrigin::Catalog));
    // Harness default: not an estimate, labelled.
    let gateway = resolve_with("deepseek:deepseek-v4", "claude-code", None, None, None);
    assert_eq!(gateway, w(Some(200_000), false, true, WindowOrigin::HarnessDefault));
    assert_eq!(Value::Object(gateway.plan_fields()), json!({"windowTokens":200_000,"estimatedWindow":false,"windowSource":"harness_default"}));
    assert_eq!(resolve_with("grok:grok-5", "codex", None, None, None), w(Some(258_400), false, true, WindowOrigin::HarnessDefault));
    // A local route with no loaded window: the estimate.
    let local = resolve_with("lmstudio:qwen", "codex", None, None, None);
    assert_eq!(local, w(None, true, false, WindowOrigin::Estimate));
    assert_eq!(Value::Object(local.plan_fields()), json!({"windowTokens":null,"estimatedWindow":true}));
}

#[test]
fn sources_from_user_data_dir() {
    let profile = if cfg!(windows) { Path::new("C:/data") } else { Path::new("/data") };
    assert_eq!(WindowSources::from_user_data_dir(Some(profile)).learned_store, Some(profile.join(model_window::LEARNED_STORE)));
    assert_eq!(WindowSources::from_user_data_dir(Some(Path::new("relative"))).learned_store, None);
    // The local reading is asked only for a local route.
    let sources = WindowSources { local_window: Some(Box::new(|driver, _| (driver == "lmstudio").then_some(4096))), ..Default::default() };
    let lmstudio = json!({"harnessId":"codex","connectionId":CONN,"driverId":"lmstudio"});
    assert_eq!(resolve(&sources, "lmstudio:qwen", &lmstudio, None), HandoffWindow { window_tokens: Some(4096), estimated: false, harness_default: false });
    let codex = json!({"harnessId":"codex","connectionId":CONN,"driverId":"codex"});
    assert_eq!(resolve(&sources, "codex:unknown-slug", &codex, None), HandoffWindow { window_tokens: Some(258_400), estimated: false, harness_default: true });
}

/// The model list says 258 400 for GPT-5.4 on the person's own OpenAI key (it
/// runs through Codex); the handoff kept its own list, which said 400 000.
#[test]
fn an_openai_key_model_has_the_window_the_model_list_shows() {
    assert_eq!(resolve_with("openai:gpt-5.4", "codex", None, None, None).window_tokens, Some(258_400));
    assert_eq!(resolve_with("openai:gpt-5.5", "codex", None, None, None).window_tokens, Some(258_400));
}
