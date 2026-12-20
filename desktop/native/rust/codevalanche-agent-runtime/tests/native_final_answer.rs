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
                resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"stream_json","content":frame.to_string()}})).unwrap();
            }
            resources.sink.result(ActorResult {
                identity: Some(NativeIdentity::Codex { thread_id: "thread_root".into(), turn_id: "turn_root".into() }),
                answer: format!("{PROGRESS}\n\n{FINAL}"), outcome: ActorOutcome::Completed, usage: None, context: None,
            }).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn codex_item(phase: Value, text: &str) -> Value {
    json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":"item/completed",
        "raw":{"type":"item/completed","threadId":"thread_root","turnId":"turn_root","item":{"id":"final","type":"agentMessage","phase":phase,"text":text}}})
}

fn completed(frames: Vec<Value>) -> (Value, Vec<Value>, Vec<String>, String) {
    let (_temp, runtime, ctx, run, log) = execution_fixture(Arc::new(AnswerActor { frames }), false);
    runtime.execute(&ctx, &run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let state = loop {
        let state = runtime.store.list_runs().unwrap().remove(0);
        if ["finished", "failed"].contains(&state["status"].as_str().unwrap_or("")) {
            break state;
        }
        assert!(std::time::Instant::now() < deadline, "fixture did not settle");
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
    // The journal can settle just before the terminal conversation projection.
    while !log.lock().unwrap().iter().any(|line| line.starts_with("body:assistant:")) {
        assert!(std::time::Instant::now() < deadline, "terminal transcript was not written");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let events = runtime.store.read_run(&run).unwrap();
    assert_eq!(state["status"], "finished", "{state}");
    let output = events.iter().find(|event| event["kind"] == "tool.resolved").unwrap()["payload"]["output"].clone();
    let recorded = log.lock().unwrap().clone();
    (output, events, recorded, run)
}

#[test]
fn codex_final_phase_projects_exact_final_facts_and_keeps_progress_in_history() {
    let child = json!({"format":"codevalanche.codex_subagent_thread_event.v1","method":"item/completed",
        "params":{"item":{"id":"child","type":"agentMessage","phase":"final_answer","text":"Child answer is not the parent's result."}}});
    let (output, events, log, run) = completed(vec![codex_item(json!("commentary"), PROGRESS), codex_item(json!("final_answer"), FINAL), child]);
    assert_eq!(output["assistantMessage"], FINAL);
    assert_eq!(output["assistantTranscript"], format!("{PROGRESS}\n\n{FINAL}"));
    assert_eq!(output["nativeFinalAnswer"]["schema"], "codevalanche.native_final_answer.v1");
    assert_eq!(output["nativeFinalAnswer"]["source"], "codex_final_answer");
    assert!(output["nativeFinalAnswer"]["evidenceSeq"].as_u64().unwrap() > 0);
    assert_eq!(output["nativeFinalAnswer"]["toolCallId"], events.iter().find(|event| event["kind"] == "tool.requested").unwrap()["payload"]["toolCallId"]);
    assert!(log.contains(&format!("body:assistant:{FINAL}")), "the canonical desktop-run-assistant row gets only the final answer: {log:?}");
    assert!(log.contains(&format!("persist:assistant:desktop-run-assistant:{run}")));
    assert!(events.iter().any(|event| event["kind"] == "tool.stdout" && event["payload"]["chunk"].as_str().is_some_and(|text| text.contains(PROGRESS))), "live progress stays journaled");
    assert_eq!(events.iter().filter(|event| event["kind"] == "evidence.added" && event["payload"]["kind"] == "stream_json").count(), 3, "all native evidence is retained");
    assert_eq!(codevalanche_agent_runtime::kernel::validate_log(&events)["ok"], true);
}

#[test]
fn claude_successful_result_selects_final_text_without_adopting_a_child_result() {
    let (output, _, log, _) = completed(vec![
        json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":"progress","content":[{"type":"text","text":PROGRESS}]}}),
        json!({"type":"result","is_error":false,"result":FINAL}),
        json!({"type":"result","is_error":false,"parent_tool_use_id":"child","result":"Child result must not replace the parent."}),
    ]);
    assert_eq!(output["assistantMessage"], FINAL);
    assert_eq!(output["nativeFinalAnswer"]["source"], "claude_result");
    assert!(log.contains(&format!("body:assistant:{FINAL}")));
}

#[test]
fn missing_native_final_proof_preserves_the_whole_existing_answer() {
    for frames in [
        vec![codex_item(Value::Null, FINAL)],
        vec![codex_item(json!("commentary"), FINAL)],
        vec![json!({"type":"result","is_error":true,"result":"This error is not a final answer."})],
        vec![json!({"type":"result","is_error":false,"origin":{"kind":"task-notification"},"num_turns":0,"result":"Housekeeping is not an owner answer."})],
        vec![json!({"type":"result","is_error":false,"result":""})],
    ] {
        let (output, _, log, _) = completed(frames);
        let full = format!("{PROGRESS}\n\n{FINAL}");
        assert_eq!(output["assistantMessage"], full);
        assert!(output.get("nativeFinalAnswer").is_none());
        assert!(log.contains(&format!("body:assistant:{full}")));
    }
}
