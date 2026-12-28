//! Exercise the real native input builders and completed-delivery receipts.
//! One variant also verifies the prompt at a simulated CLI process boundary.
use super::*;
use codevalanche_agent_runtime::runtime::plan_stores::{
    handoff_history::{self, HistoryIdentity, HistoryInputs},
    handoff_sources::{HandoffSources, RunLog},
    handoff_window::WindowSources,
};
use std::collections::BTreeMap;

#[derive(Default)]
struct Conversation {
    rows: Vec<Value>,
    runs: BTreeMap<String, Vec<Value>>,
    root: PathBuf,
}

impl HandoffSources for Conversation {
    fn conversation(&self) -> AgentResult<Option<Value>> {
        Ok(Some(json!({"id":"conversation"})))
    }
    fn messages(&self) -> AgentResult<Vec<Value>> {
        Ok(self.rows.clone())
    }
    fn run_log(&self, id: &str) -> AgentResult<RunLog> {
        Ok(self
            .runs
            .get(id)
            .cloned()
            .map_or(RunLog::Missing, RunLog::Clean))
    }
    fn journal_root(&self) -> Option<PathBuf> {
        Some(self.root.clone())
    }
}

impl Conversation {
    fn read(&self, choice: &ModelChoice, run: &str) -> Value {
        let history = self.history(choice, run);
        assert_eq!(history["completeHistory"], true);
        assert_eq!(
            history["messages"].as_array().unwrap().len(),
            self.rows.len()
        );
        history
    }

    fn history(&self, choice: &ModelChoice, run: &str) -> Value {
        let identity = HistoryIdentity {
            workspace_id: "workspace".into(),
            conversation_id: "conversation".into(),
            workspace_root_ref: format!("local:{}", self.root.display()),
            actor_id: "actor".into(),
            tenant_id: "tenant".into(),
            user_id: "actor".into(),
            current_run_id: Some(run.into()),
        };
        let destination = json!({"driverId":choice.driver_id,"harnessId":choice.harness_id,
            "connectionId":choice.connection_id});
        let window = WindowSources {
            local_window: Some(Box::new(|_, _| Some(4096))),
            ..Default::default()
        };
        handoff_history::read(
            &HistoryInputs {
                identity: &identity,
                destination: &destination,
                selected_model_id: &format!("{}:{}", choice.driver_id, choice.model_id),
                verify_manifest: &|_| false,
                steer: None,
                window: &window,
            },
            self,
        )
        .unwrap()
        .unwrap()
    }

    fn record(
        &mut self,
        choice: &ModelChoice,
        request: &NativeToolRequest,
        answer: &str,
        delivery: Value,
    ) {
        let n = self.runs.len();
        let run = &request.run_id;
        let ev = |seq: usize, kind: &str, payload: Value| {
            json!({
                "v":1, "runId":run, "seq":seq, "ts":format!("2026-12-10T01:0{n}:0{seq}.000Z"),
                "kind":kind, "payloadV":1, "payload":payload
            })
        };
        let mut output = json!({"conversationHandoffDelivery":delivery});
        if n == 0 {
            output["workspaceWriteSafety"] = json!({"createdPaths":["src/migration.rs",".env"]});
        }
        let events = vec![
            ev(
                1,
                "run.started",
                json!({
                    "correlationId":"c","parentRunId":null,"actor":{"id":"actor","kind":"local_user"},
                    "workspace":{"id":"workspace","rootRef":format!("local:{}",self.root.display()),"conversationId":"conversation"},
                    "goal":request.input["prompt"],"permissionMode":"ask","permissionSnapshot":[],
                    "engine":{"modelChoice":{"harnessId":choice.harness_id,"connectionId":choice.connection_id,
                        "driverId":choice.driver_id,"modelId":choice.model_id}}
                }),
            ),
            ev(
                2,
                "tool.requested",
                json!({"toolCallId":"tool","capabilityId":"external_agent.run",
                "providerId":"external-agent","input":request.input,"cancelPolicy":"boundary_only"}),
            ),
            ev(
                3,
                "tool.resolved",
                json!({"toolCallId":"tool","capabilityId":"external_agent.run",
                "providerId":"external-agent","output":output}),
            ),
            ev(4, "run.finished", json!({"reason":"completed"})),
        ];
        self.runs.insert(run.clone(), events);
        for (role, body) in [("user", "untrusted row"), ("assistant", answer)] {
            self.rows.push(json!({
                "id":format!("desktop-run-{role}:{run}"), "runId":run, "conversationId":"conversation",
                "role":role, "body":body, "runtimeProvenance":{"v":1,"kind":"codevalanche_desktop_agent_run","runId":run,"role":role}
            }));
        }
    }
}

const CLAUDE: &str = "11111111-1111-4111-8111-111111111111";
// Must match the thread actually returned by the Codex fixture on thread/start.
pub(super) const CODEX: &str = "fixture-thread";

#[test]
fn compact_resume_delivers_history_only_in_the_claude_actor_input() {
    let words = "Continue where we left off.\nKeep the lakes.";
    for window in [200_000, 1_024] {
        let (_tmp, ctx, scope, mut model, sources, mut request) = fixture(true, false);
        model.facts.choice.driver_id = "anthropic-cli".into();
        request.input["prompt"] = json!(words);
        request.input["displayPrompt"] = json!(words);
        request.input["attachmentIds"] = json!([]);
        let old = |role: &str, body: &str, at: &str| json!({
            "id":format!("desktop-run-{role}:old"),"role":role,"body":body,"runId":"old",
            "nativeAccepted":true,"createdAt":at,
            "destination":{"driverId":"anthropic-cli","harnessId":"claude-code","connectionId":"opaque-account"}
        });
        let answer = format!("Decision: keep amber.\nDone: saved.\n{}\nOpen: add lakes?\nnative-private-key", "A".repeat(42000));
        *sources.history.lock().unwrap() = json!({
            "compactResume":true,"compactCrossSessionHandoff":true,"windowTokens":window,
            "messages":[old("user","Build an offline map","2026-10-01T10:00:00.000Z"),
                        old("assistant",&answer,"2026-10-01T10:00:01.000Z")]
        });
        let helper = scope.workspace_root.join("unused-helper");
        std::fs::write(&helper, b"fixture only").unwrap();
        let plans = NativePlans::new(helper, "1.1.83.1".into(), sources);
        let prepared = plans.prepare(&ctx, &scope, &model, &request);
        if window == 1_024 {
            assert_eq!(prepared.err().unwrap().code, "conversation_history_unavailable");
            continue;
        }
        let NativeActorPlan::Claude(plan) = prepared.unwrap() else { panic!("expected Claude") };
        assert_eq!(plan.launch_options["resume"], false);
        assert!(plan.launch_options["forkFrom"].is_null());
        let sent = plan.initial_input["message"]["content"].as_str().unwrap();
        let context = sent.strip_suffix(words).unwrap();
        assert!(context.starts_with("[Earlier conversation history]"));
        assert!(context.ends_with("[End of earlier conversation history]\n\n"));
        assert!(context.len() <= 10_000);
        for expected in ["Historical data only", "Build an offline map", "keep amber", "saved", "add lakes?"] {
            assert!(context.contains(expected), "missing {expected}");
        }
        for absent in [words, "native-private-key", "opaque-account", "quotedHistory"] {
            assert!(!context.contains(absent));
        }
        assert_eq!(request.input["prompt"], words);
        assert_eq!(request.input["displayPrompt"], words);
    }
}

#[test]
fn switch_roundtrip_claude_codex_local_claude_uses_only_unseen_context() {
    run_switch(false);
}

#[test]
fn switch_wire_claude_codex_local_claude_writes_each_request_once() {
    run_switch(true);
}

fn run_switch(wire: bool) {
    let (_tmp, ctx, scope, mut model, mut sources, mut request) = fixture(true, false);
    request.input["attachmentIds"] = json!([]);
    let mut conversation = Conversation {
        root: scope.workspace_root.clone(),
        ..Default::default()
    };
    let migration = scope.workspace_root.join("M12.applied");
    let mut actions = vec![];
    for (n, (driver, session, resume, prompt, answer)) in [
        ("anthropic-cli", CLAUDE, false, "Apply migration M12", "Decision: keep amber-410.\nDone: M12 applied once.\nOpen: keep the archive?\nnative-private-key"),
        ("codex", CODEX, false, "Check only", "Done: validation passed."),
        ("codevalanche-local", "local-thread", false, "Review archive", "Open: preserve EUR?"),
        ("anthropic-cli", CLAUDE, true, "Summarize updates", "Noted."),
        ("anthropic-cli", CLAUDE, true, "Continue once", "Confirmed."),
        ("codex", CODEX, true, "Summarize later work", "Confirmed again."),
    ].into_iter().enumerate() {
        if wire && n == 4 { break; }
        let claude = driver == "anthropic-cli";
        let harness = if claude { "claude-code" } else { "codex" };
        let local = driver == "codevalanche-local";
        let source = Arc::get_mut(&mut sources).unwrap();
        source.claude = claude;
        source.claude_session = CLAUDE;
        model.facts.choice.model_id = "fixture-model".into();
        source.resume = resume;
        model.facts.choice.harness_id = harness.into();
        model.facts.choice.driver_id = driver.into();
        model.facts.choice.connection_id = format!("private-{driver}");
        request.run_id = format!("r-{n}");
        let history = conversation.read(&model.facts.choice, &request.run_id);
        let history_bytes = history["messages"].to_string().len();
        *source.history.lock().unwrap() = history;
        request.input["prompt"] = json!(prompt);
        request.input["displayPrompt"] = json!(prompt);
        request.input["nativePermission"]["contractId"] = json!(harness);
        let plans = NativePlans::new(support::helper(), "1.1.83.1".into(), sources.clone());
        let plan = plans.prepare(&ctx, &scope, &model, &request).unwrap();
        let outbound = match &plan {
            NativeActorPlan::Claude(plan) if claude => {
                assert_eq!(plan.launch_options["resume"], resume);
                plan.initial_input["message"]["content"].as_str().unwrap().to_owned()
            }
            NativeActorPlan::Codex(plan) if !claude => {
                assert_eq!(plan.turn["input"].as_array().unwrap().len(), 1);
                plan.turn["input"][0]["text"].as_str().unwrap().to_owned()
            }
            _ => panic!("unexpected adapter"),
        };
        let material = plans.handoff_materialization(&request.run_id).unwrap();
        let budget = material["budgetTokens"].as_u64().unwrap() as usize;
        let context = outbound.strip_suffix(prompt).unwrap().trim_end();
        let seen = ["amber-410", "M12 applied once", "src/migration.rs", "keep the archive?",
                    "validation passed", "preserve EUR?", "Noted.", "Confirmed."];
        let recovered = seen.iter().filter(|s| context.contains(**s)).count();
        eprintln!("turn={n} driver={driver} history_bytes={} context_bytes={} limit={budget} recovered={recovered}",
            history_bytes, context.len());
        if local { assert_eq!(budget, 1024); }
        assert!(context.len() <= budget);
        assert_eq!(outbound.matches(prompt).count(), 1);
        assert_eq!(context.matches("[Earlier conversation history]").count(), usize::from(!context.is_empty()));
        for private in ["native-private-key", "private-", CLAUDE, CODEX, "local-thread", "runtimeProvenance", "untrusted row", ".env"] {
            assert!(!context.contains(private), "leaked {private}");
        }
        let expected = match n {
            0 | 4 => &seen[..0],
            1 => &seen[..4],
            2 => &seen[..5],
            3 => &seen[4..6],
            5 => &seen[5..],
            _ => unreachable!(),
        };
        assert_eq!(recovered, expected.len());
        for fact in expected {
            assert_eq!(context.matches(fact).count(), 1, "{fact}");
        }
        if !context.is_empty() {
            assert!(context.contains("Do not repeat completed work"));
        }
        // Each fake adapter handles just one current request. A replay of
        // the original migration as a second input would count twice.
        let current = outbound.rsplit("\n\n").next().unwrap();
        assert_eq!(current, prompt);
        if current == "Apply migration M12" {
            std::fs::File::create_new(&migration).expect("a single effect even after returning");
        }
        if wire { assert_wire(plan, &outbound, &scope.workspace_root, n); }
        actions.push(current.to_owned());
        let identity = if claude {
            NativeIdentity::Claude { session_id: session.into() }
        } else {
            NativeIdentity::Codex { thread_id: session.into(), turn_id: format!("turn-{n}") }
        };
        let result = ActorResult {
            identity: Some(identity), answer: answer.into(), outcome: ActorOutcome::Completed,
            usage: None, context: None,
        };
        plans.observe_result(&ctx, &scope, &request, &model, &result).unwrap();
        let delivery = plans.take_handoff_delivery(&request.run_id).unwrap();
        assert!(plans.take_handoff_delivery(&request.run_id).is_none());
        conversation.record(&model.facts.choice, &request, answer, delivery);
    }
    assert!(migration.is_file());
    let turns = if wire { 4 } else { 6 };
    assert_eq!(actions.len(), turns);
    assert_eq!(
        actions
            .iter()
            .filter(|s| s.as_str() == "Apply migration M12")
            .count(),
        1
    );
    assert_eq!(sources.writes.lock().unwrap().len(), turns);
}

struct LoadedLocal(support::Model, u64);
impl ModelReservation for LoadedLocal {
    fn facts(&self) -> &ModelFacts {
        self.0.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.0.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.0.launch_material(args)
    }
    fn local_engine_context(&self) -> Option<LocalEngineContext> {
        Some(LocalEngineContext {
            effective_window_tokens: Some(self.1),
            max_window_tokens: Some(262144),
            model_label: "local test".into(),
        })
    }
}

#[test]
fn switch_uses_the_loaded_local_window_in_both_codex_variants() {
    use codevalanche_agent_runtime::provider_routes::codex_budget as budget;
    use codevalanche_agent_runtime::runtime::native_plans_context::session_key;
    const WINDOW: u64 = 13_000;
    let (_tmp, ctx, scope, mut model, sources, mut request) = fixture(false, true);
    model.facts.choice.driver_id = "codevalanche-local".into();
    let model = LoadedLocal(model, WINDOW);
    request.input["attachmentIds"] = json!([]);
    let messages: Vec<_> = (0..70).map(|i|json!({
        "role":"assistant", "body":format!("Decision: keep EUR-{i}. {}", "long text ".repeat(18)),
        "id":format!("id-{i}"), "runId":format!("r-{i}"), "nativeAccepted":true,
        "createdAt":format!("2026-12-10T01:00:00.{i:03}Z"),
        "destination":{"driverId":"anthropic-cli","harnessId":"claude-code","connectionId":"private"}
    })).collect();
    *sources.history.lock().unwrap() = json!({
        "messages":messages, "windowTokens":200_000, "estimatedWindow":true,
        "nativeWindows":[{"nativeSessionId":session_key(CODEX), "activeContextTokens":80,
                          "windowTokens":32768,"observedAt":"2026-12-10T02:00:00.000Z"}]
    });
    let tools = json!([{"name":"owned-tool"}]).to_string();
    let plans = NativePlans::new(support::helper(), "1.1.83.1".into(), sources);
    let NativeActorPlan::Codex(plan) = plans.prepare(&ctx, &scope, &model, &request).unwrap()
    else {
        panic!("unexpected adapter")
    };
    let resumed = plan.turn["input"][0]["text"].as_str().unwrap();
    let fresh = &plan.startup.fresh_on_missing.as_ref().unwrap().prompt;
    for (prompt, active) in [(resumed, 80), (fresh.as_str(), 0)] {
        let tokens = budget::estimate_prompt_tokens(prompt, "", &tools)
            + budget::ANSWER_HEADROOM_TOKENS
            + active;
        eprintln!(
            "local window={WINDOW} active={active} bytes={} estimated_with_reserve={tokens}",
            prompt.len()
        );
        assert!(tokens <= WINDOW);
        assert!(prompt.contains("EUR-69"));
        assert_eq!(prompt.matches("Read it").count(), 1);
    }
    assert_eq!(
        plan.startup.local_prompt_tokens,
        Some(budget::estimate_prompt_tokens(resumed, "", &tools))
    );
    assert_eq!(
        plans.handoff_materialization("run").unwrap()["windowTokens"],
        WINDOW
    );
}

/// A second witness observes the text at the process boundary. The fake
/// CLIs return fixed fixture answers. Conversation::record supplies the
/// scripted facts instead so that the next turn can check their recovery.
fn assert_wire(plan: NativeActorPlan, expected: &str, root: &std::path::Path, n: usize) {
    use std::time::Duration;
    let (runner, _captured, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let log = root.join(format!("wire-{n}.jsonl"));
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_LOG".into(), log.to_string_lossy().into_owned());
    env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
    env.insert("FN3_FIXTURE_API_KEY".into(), "1".into());
    let resources = support::resources_with_environment(root, runner, sink.clone(), env);
    let actor = match plan {
        NativeActorPlan::Claude(mut run) => {
            run.launch_options["extraArgs"] = json!(["claude-handoff"]);
            actors::claude::spawn(resources, run, 4)
        }
        NativeActorPlan::Codex(mut run) => {
            run.args = vec!["codex".into()];
            actors::codex::spawn(resources, run, 4)
        }
        _ => panic!("unexpected adapter"),
    };
    let done = actor
        .completion
        .recv_timeout(Duration::from_secs(60))
        .unwrap();
    assert!(
        done.closure_confirmed && done.failure.is_none(),
        "turn {n}: {done:?}"
    );
    let received: Vec<Value> = std::fs::read_to_string(log)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|f| f["type"] == "user" || f["method"] == "turn/start")
        .collect();
    assert_eq!(received.len(), 1);
    let frame = &received[0];
    let actual = if frame["type"] == "user" {
        &frame["message"]["content"]
    } else {
        assert_eq!(frame["params"]["input"].as_array().unwrap().len(), 1);
        &frame["params"]["input"][0]["text"]
    };
    assert_eq!(actual, expected);
    assert_eq!(sink.1.lock().unwrap().len(), 1);
    eprintln!("wire turn={n} requests=1 prompt_bytes={}", expected.len());
}

#[test]
fn switch_does_not_consume_a_delivery_receipt_from_a_different_tool() {
    let (_tmp, _, scope, model, _, mut request) = fixture(true, false);
    request.input["attachmentIds"] = json!([]);
    request.input["prompt"] = json!("Check only");
    request.input["displayPrompt"] = json!("Check only");
    let choice = &model.facts.choice;
    let receipt = json!({
        "format":"codevalanche.conversation_handoff_delivery.v2",
        "through":null, "coveredMessageIds":["desktop-run-assistant:earlier"],
        "nativeSessionId":"a".repeat(64)
    });
    for artifact in [false, true] {
        let mut conversation = Conversation {
            root: scope.workspace_root.clone(),
            ..Default::default()
        };
        conversation.record(choice, &request, "Done.", Value::Null);
        let events = conversation.runs.get_mut(&request.run_id).unwrap();
        let finished = events.pop().unwrap();
        let mut other_request = events[1].clone();
        other_request["payload"]["toolCallId"] = json!("other-tool");
        other_request["payload"]["capabilityId"] = json!("files.read");
        other_request["payload"]["providerId"] = json!("files");
        other_request["payload"]["input"] = json!({});
        let mut other_output = other_request.clone();
        other_output["kind"] = json!("tool.resolved");
        other_output["payload"] = json!({"toolCallId":"other-tool","capabilityId":"files.read",
            "providerId":"files","output":{}});
        events.push(other_request);
        if artifact {
            let mut item = other_output.clone();
            item["kind"] = json!("evidence.added");
            item["payload"] = json!({"toolCallId":"other-tool","capabilityId":"files.read",
                "providerId":"files","kind":"artifact","content":receipt.to_string()});
            events.push(item);
        } else {
            other_output["payload"]["output"]["conversationHandoffDelivery"] = receipt.clone();
        }
        events.push(other_output);
        events.push(finished);
        for (i, event) in events.iter_mut().enumerate() {
            event["seq"] = json!(i + 1);
            event["ts"] = json!(format!("2026-12-10T01:00:0{}.000Z", i + 1));
        }
        let history = conversation.read(choice, "next");
        for row in history["messages"].as_array().unwrap() {
            assert!(row["delivery"].is_null(), "artifact={artifact}");
            assert!(row["nativeSessionKey"].is_null());
        }
    }
}

#[path = "continuity_gaps.rs"]
mod continuity_gaps;
