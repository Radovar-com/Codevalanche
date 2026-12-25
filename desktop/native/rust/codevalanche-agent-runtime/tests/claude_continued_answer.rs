//! A provider's structured final answer is distinct from its live progress.
//! The actual runtime journals every frame, resolves the tool and writes the
//! canonical transcript; only the external provider is a fixture.
include!("support/run_runtime.rs");

const PROGRESS: &str = "Voi citi fișierul și voi verifica rezultatul.";
const FINAL: &str = "Verificat: proiectul este catalog-web-enterprise.\n\n確認済み — nimic de modificat.";

struct AnswerActor {
    frames: Vec<Value>,
}

impl ActorFactory for AnswerActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let frames = self.frames.clone();
        std::thread::spawn(move || {
            for (item, text) in [("progress", PROGRESS), ("final", FINAL)] {
                resources.sink.commit(json!({"kind":"stdout","text":format!("{}\n",json!({"format":"codevalanche.assistant_delta.v1","itemId":item,"text":text}))})).unwrap();
            }
            for frame in frames {
                if frame["kind"] == "steer_picked_up" {
                    resources.sink.commit(frame).unwrap();
                    continue;
                }
                resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"stream_json","content":frame.to_string()}})).unwrap();
            }
            resources.sink.result(ActorResult {
                identity: Some(NativeIdentity::Claude { session_id: "fixture".into() }),
                answer: format!("{PROGRESS}\n\n{FINAL}"), outcome: ActorOutcome::Completed, usage: None, context: None,
            }).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

// finish_actor wakes the queue after committing the terminal state and projecting the transcript.
struct AnswerQueue(Arc<dyn RunQueue>, std::sync::mpsc::Sender<String>);

impl RunQueue for AnswerQueue {
    fn assert_admissible(&self, ctx: &AgentContext, scope: &RunScope, start: &Value) -> AgentResult<()> {
        self.0.assert_admissible(ctx, scope, start)
    }

    fn pause(&self, ctx: &AgentContext, scope: &RunScope) -> AgentResult<()> {
        self.0.pause(ctx, scope)
    }

    fn wake(&self, scope: &RunScope) {
        self.0.wake(scope);
        self.1.send(scope.conversation_id.clone()).unwrap();
    }
}

fn completed(frames: Vec<Value>) -> (Value, Vec<Value>, Vec<String>, String) {
    let (_temp, mut runtime, ctx, run, log) = execution_fixture(Arc::new(AnswerActor { frames }), false);
    let (wake, wakes) = std::sync::mpsc::channel();
    let services = &mut Arc::get_mut(&mut runtime).unwrap().services;
    services.queue = Arc::new(AnswerQueue(services.queue.clone(), wake));
    runtime.execute(&ctx, &run).unwrap();
    let conversation = wakes
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("fixture did not settle");
    assert_eq!(conversation, "conversation_fixture");
    let state = runtime.store.list_runs().unwrap().remove(0);
    assert!(["finished", "failed"].contains(&state["status"].as_str().unwrap_or("")), "{state}");
    assert!(
        log.lock().unwrap().iter().any(|line| line.starts_with("body:assistant:")),
        "terminal transcript was not written"
    );
    let events = runtime.store.read_run(&run).unwrap();
    assert_eq!(state["status"], "finished", "{state}");
    let output = events.iter().find(|event| event["kind"] == "tool.resolved").unwrap()["payload"]["output"].clone();
    let recorded = log.lock().unwrap().clone();
    (output, events, recorded, run)
}

fn message(id: &str, body: &str) -> Value {
    json!({"type":"assistant","parent_tool_use_id":null,"session_id":"fixture",
        "message":{"id":id,"role":"assistant","content":[{"type":"text","text":body}]}})
}

fn resume() -> Value {
    json!({"type":"user","parent_tool_use_id":null,"session_id":"fixture","isSynthetic":true,
        "message":{"role":"user","content":[{"type":"text","text":"Output token limit hit. Resume directly"}]}})
}

fn success(body: &str) -> Value {
    json!({"type":"result","subtype":"success","session_id":"fixture","is_error":false,"result":body})
}

fn assert_saved(frames: Vec<Value>, expected: &str) {
    let (output, events, log, _) = completed(frames);
    assert_eq!(output["assistantMessage"], expected);
    assert_eq!(output["nativeFinalAnswer"]["source"], "claude_result");
    assert!(log.contains(&format!("body:assistant:{expected}")));
    assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
}

#[test]
fn continued_answer_survives_in_the_terminal_conversation() {
    let start = format!("{}Inter", "Part of the plan.\n".repeat(500));
    let mut first = message("a", &start);
    first["message"]["stop_reason"] = json!("max_tokens");
    let mut result = success("section.");
    result["num_turns"] = json!(2);
    assert_saved(vec![
        message("progress", PROGRESS), first, resume(),
        json!({"type":"stream_event","event":{"type":"message_start"}}),
        message("b", "section."), result,
    ], &format!("{start}section."));
}

#[test]
fn repeated_continuations_keep_whitespace_and_each_block_once() {
    assert_saved(vec![
        message("a", "One"), message("a", "One  "), resume(),
        message("b", "two\n"), resume(), message("c", "  three"), success("three"),
    ], "One  two\n  three");
}

#[test]
fn continuation_requires_the_synthetic_boundary_and_matching_tail() {
    let mut replay = resume();
    replay["isSynthetic"] = json!(false);
    let mut child = resume();
    child["parent_tool_use_id"] = json!("nested");
    let mut unrelated = resume();
    unrelated["message"]["content"][0]["text"] = json!("Unrelated synthetic note");
    let mut ended = message("a", PROGRESS);
    ended["message"]["stop_reason"] = json!("end_turn");
    assert_saved(vec![ended, resume(), message("b", FINAL), success(FINAL)], FINAL);
    let tool = json!({"type":"assistant","message":{"id":"call","role":"assistant",
        "content":[{"type":"tool_use","id":"step","name":"read"}]}});
    for middle in [vec![replay], vec![child], vec![unrelated], vec![resume(), tool], vec![resume(), message("other", "Other")]] {
        let mut frames = vec![message("a", PROGRESS)];
        frames.extend(middle);
        frames.extend([message("b", FINAL), success(FINAL)]);
        assert_saved(frames, FINAL);
    }
    assert_saved(vec![message("a", PROGRESS), resume(), message("b", "Draft"), success(FINAL)], FINAL);
    let structured = json!({"type":"result","is_error":false,"structured_output":{"ok":true},"result":FINAL});
    assert_saved(vec![message("a", PROGRESS), resume(), message("b", FINAL), structured], r#"{"ok":true}"#);
}

#[test]
fn a_follow_up_consumed_in_another_turn_keeps_both_answers() {
    let first = "The first answer.";
    for same_turn in [false, true] {
        let pickup = json!({"kind":"steer_picked_up","pickup":{"messageId":"follow-up",
            "deliveredTurnId":"fixture#1","turnId":if same_turn { "fixture#1" } else { "fixture#2" },
            "sameTurn":same_turn,"evidenceKind":"native_user_message_replay"}});
        let expected = if same_turn { FINAL.to_owned() } else { format!("{first}\n\n{FINAL}") };
        assert_saved(vec![
            message("first", first), success(first), pickup,
            message("next", FINAL), success(FINAL),
        ], &expected);
    }
}

#[test]
fn continuation_cannot_cross_sessions_or_reuse_an_assistant_id() {
    for index in 0..4 {
        let mut frames = vec![message("a", PROGRESS), resume(), message("b", FINAL), success(FINAL)];
        frames[index]["session_id"] = json!("another-session");
        assert_saved(frames, FINAL);
    }
    assert_saved(vec![message("a", PROGRESS), resume(), message("a", FINAL), success(FINAL)], FINAL);
}

#[test]
fn separate_results_require_native_pickup_in_the_same_session() {
    let first = "Earlier answer.";
    let pickup = json!({"kind":"steer_picked_up","pickup":{"messageId":"follow-up",
        "deliveredTurnId":"fixture#1","turnId":"fixture#2",
        "sameTurn":false,"evidenceKind":"native_user_message_replay"}});
    let mut other = success(first);
    other["session_id"] = json!("another-session");
    assert_saved(vec![other, pickup.clone(), message("b", FINAL), success(FINAL)], FINAL);
    assert_saved(vec![success(first), message("b", FINAL), success(FINAL)], FINAL);
}

#[test]
fn the_collector_preserves_continuation_evidence_after_redaction() {
    const SESSION: &str = "11111111-2222-4333-8444-555555555555";
    let mut collector = codevalanche_claude_adapter::Collector::with_clock(json!({
        "expectedIdentity":{"modelId":"fixture-model","sessionId":SESSION}
    }), || 1000);
    collector.frame(json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
    let mut start = message("a", "Inter");
    start["message"]["stop_reason"] = json!("max_tokens");
    for mut frame in [start, resume(), message("b", "section."), success("section.")] {
        frame["session_id"] = json!(SESSION);
        if frame["type"] == "assistant" {
            frame["message"]["model"] = json!("fixture-model");
        }
        collector.frame(frame);
    }
    collector.finalize();
    assert_eq!(collector.snapshot()["success"], true);
    let evidence: Vec<_> = collector.events().iter()
        .filter(|e| e["type"] == "evidence" && e["kind"] == "stream_json")
        .map(|e| e["content"].clone()).collect();
    assert!(!json!(evidence).to_string().contains(SESSION));
    assert_saved(evidence, "Intersection.");
}
