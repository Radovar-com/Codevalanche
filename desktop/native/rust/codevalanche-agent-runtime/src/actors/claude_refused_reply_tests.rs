// The provider can announce the switch before the second refusal's message_delta.
// In particular the refused text starts arriving *before* verify sees the assistant.
use super::*;

const SENT: &str = "22222222-2222-4222-8222-222222222222";
const RETRACTED: &str = "33333333-3333-4333-8333-333333333333";
const FABLE: &str = "claude-fable-5";
const OBSERVED: &str = "Museum hours:\n09:00 to 18:00.";
const CODE: &str = "claude_cli_executed_model_mismatch";

fn stream(event: Value) -> Value {
    json!({"type":"stream_event","session_id":SESSION,"parent_tool_use_id":null,"event":event})
}

fn sample() -> Vec<Value> {
    let mut frames = vec![
        json!({"type":"system","subtype":"init","session_id":SESSION,"model":FABLE}),
        json!({"type":"user","uuid":SENT,"isReplay":true,"session_id":SESSION,
            "message":{"role":"user","content":"Museum timetable"}}),
    ];
    for (id, uuid, body) in [
        ("msg_first", "44444444-4444-4444-8444-444444444444", "First note."),
        ("msg_retry", RETRACTED, "Second note."),
        ("msg_other", "55555555-5555-4555-8555-555555555555", OBSERVED),
    ] {
        let other = id == "msg_other";
        let model = if other { OTHER } else { FABLE };
        frames.push(stream(json!({"type":"message_start","message":{
            "id":id,"model":model,"role":"assistant","content":[]}})));
        frames.push(stream(json!({"type":"content_block_start","index":0,
            "content_block":{"type":"text","text":""}})));
        for part in [body.get(..6).unwrap(), &body[6..]] {
            frames.push(stream(json!({"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":part}})));
        }
        let mut answer = json!({"type":"assistant","uuid":uuid,"session_id":SESSION,
            "parent_tool_use_id":null,"message":{"id":id,"model":model,"role":"assistant",
            "content":[{"type":"text","text":body}]}});
        if other { answer["supersedes"] = json!([RETRACTED]); }
        frames.push(answer);
        frames.push(stream(json!({"type":"content_block_stop","index":0})));
        if id == "msg_retry" {
            frames.push(json!({"type":"system","subtype":"model_refusal_fallback",
                "trigger":"refusal","direction":"retry","scope":"session","session_id":SESSION,
                "original_model":FABLE,"fallback_model":OTHER,"request_id":null,
                "retracted_message_uuids":[RETRACTED],"refused_user_message_uuid":SENT}));
        }
        frames.push(stream(json!({"type":"message_delta","delta":{
            "stop_reason":if other {"end_turn"} else {"refusal"}}})));
        frames.push(stream(json!({"type":"message_stop"})));
        if id == "msg_first" {
            frames.push(json!({"type":"user","isSynthetic":true,"session_id":SESSION,
                "refusal_retry":true,"refused_message_id":id,"message":{"role":"user","content":[]}}));
        }
    }
    frames.push(json!({"type":"result","subtype":"success","session_id":SESSION,
        "user_message_uuids":[SENT],"is_error":false,"stop_reason":"end_turn","result":OBSERVED}));
    frames
}

fn observe(frames: Vec<Value>, model: &str, stopped: bool) -> (Value, ActorResult, Value, Vec<Value>) {
    let mut collector = Collector::with_clock(json!({
        "expectedIdentity":{"modelId":model,"sessionId":SESSION},"refusalTurn":SENT
    }), || 1000);
    let mut live = vec![];
    for frame in frames {
        collector.ingest_stdout(&format!("{frame}\n"));
        collector.tick_delta_window();
        live.extend_from_slice(&collector.events()[live.len()..]);
        if collector.has_fatal_projection() { break; }
    }
    collector.finalize();
    live.extend_from_slice(&collector.events()[live.len()..]);
    let snapshot = collector.snapshot();
    let sink = Arc::new(Capture::default());
    let resources = ActorResources {
        accepted_material: None,
        model: Arc::new(Selection(ModelFacts {
            choice: crate::ports::ModelChoice {
                model_id:if model == "codevalanche-harness-default" { String::new() } else { model.into() },
                driver_id:"anthropic-cli".into(),
                harness_id:"claude-code".into(), connection_id:"example".into(),
            },
            account: Value::Null, model: Value::Null, connection: Value::Null,
            bound_usage: crate::ports::BoundUsage::Unknown, credential_generation: String::new(),
        })),
        authority: Arc::new(Unused), runner: Arc::new(Unused), sink:sink.clone(),
    };
    let (_handle, inbox) = control_channel(1);
    private_result(&resources, &inbox, &snapshot, stopped, &[]).unwrap();
    let result = sink.0.lock().unwrap().take().unwrap();
    let detail = sink.1.lock().unwrap().take().unwrap_or(Value::Null);
    (snapshot, result, detail, live)
}

#[test]
fn the_observed_reply_is_only_in_the_refusal_detail() {
    for selected in [FABLE, "fable", "codevalanche-harness-default"] {
        let (snapshot, result, detail, _) = observe(sample(), selected, false);
        assert_eq!(snapshot["success"], false);
        assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
        assert_eq!(detail["detail"]["observedReply"], OBSERVED, "missing separate reply for {selected}");
        assert_eq!(snapshot["identityFailure"]["code"], CODE);
        assert_eq!(snapshot["modelId"], FABLE);
        let requested = if selected == "codevalanche-harness-default" { "default" } else { selected };
        assert_eq!(detail, json!({"kind":"failure_detail","code":CODE,"detail":{
            "requestedModel":requested,"reportedModel":OTHER,"observedReply":OBSERVED
        }}));
    }
}

#[test]
fn a_refused_stream_never_becomes_an_ordinary_answer() {
    for selected in [FABLE, "fable", "codevalanche-harness-default"] {
        let (snapshot, result, _, live) = observe(sample(), selected, false);
        assert_eq!(snapshot["success"], false);
        assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
        assert!(result.answer.contains("First note."));
        assert!(result.answer.contains("Second note."));
        for text in ["Museum hours", "09:00", "18:00"] {
            assert!(!result.answer.contains(text), "alternate text in assistant answer");
            assert!(!json!(live).to_string().contains(text), "alternate text in live events");
        }
        assert!(!live.iter().any(|e| e["content"]["itemId"] == "msg_other"));
    }
}

#[test]
fn unrelated_frames_and_stopped_turns_cannot_supply_a_reply() {
    let mut base = sample();
    let notice = base.iter().position(|f| f["subtype"] == "model_refusal_fallback").unwrap();
    let other = base.iter().position(|f| f["message"]["id"] == "msg_other").unwrap();
    let start = other - 4;
    for case in 0..15 {
        let mut frames = base.clone();
        match case {
            0 => { frames.remove(notice); }
            1 => frames[notice]["refused_user_message_uuid"] = json!(RETRACTED),
            2 => frames[notice]["original_model"] = json!(ORIGINAL),
            3 => frames[notice]["fallback_model"] = json!("claude-sonnet-5"),
            4 => frames[notice]["scope"] = json!("unknown"),
            5 => frames[notice]["parent_tool_use_id"] = json!("child"),
            6 => frames[other]["session_id"] = json!(RETRACTED),
            7 => frames[other]["supersedes"] = json!([SENT]),
            8 => frames[other]["message"]["id"] = json!("unrelated"),
            9 => frames[other]["message"]["content"].as_array_mut().unwrap().push(json!({"type":"tool_use","id":"other"})),
            10 => frames.insert(notice, base[notice].clone()),
            11 => frames[start]["event"]["message"]["model"] = json!(ORIGINAL),
            12 => frames[start + 2]["event"]["delta"]["text"] = json!("changed"),
            13 => frames[notice + 1]["event"]["delta"]["stop_reason"] = json!("end_turn"),
            _ => frames[other]["message"]["stop_reason"] = json!("refusal"),
        }
        let (s, result, detail, _) = observe(frames, FABLE, false);
        assert_eq!(s["success"], false, "case {case}");
        assert!(matches!(result.outcome, ActorOutcome::Failed(_)));
        assert!(detail["detail"].get("observedReply").is_none(), "case {case}");
    }
    base.truncate(other + 1);
    let (_, _, detail, _) = observe(base, FABLE, true);
    assert!(detail.is_null());
}


#[test]
fn the_observation_requires_the_replayed_send_and_masks_the_session() {
    let mut frames = sample();
    let candidate = frames.iter().position(|f| f["message"]["id"] == "msg_other").unwrap();
    frames[candidate - 1]["event"]["delta"]["text"] = json!(format!(" {SESSION}"));
    frames[candidate]["message"]["content"][0]["text"] = json!(format!("Museum {SESSION}"));
    let (_, _, detail, _) = observe(frames.clone(), FABLE, false);
    let shown = detail["detail"]["observedReply"].as_str().unwrap();
    assert!(shown.contains("Museum"));
    assert!(!shown.contains(SESSION));
    frames[1]["uuid"] = json!(RETRACTED);
    let (_, _, detail, _) = observe(frames, FABLE, false);
    assert!(detail["detail"].get("observedReply").is_none());
}

#[test]
fn a_control_request_or_an_unfinished_stream_has_no_observation() {
    let mut frames = sample();
    let candidate = frames.iter().position(|f| f["message"]["id"] == "msg_other").unwrap();
    frames.truncate(candidate);
    for control in [false, true] {
        if control {
            frames.push(json!({"type":"control_request","request_id":"test-call",
                "session_id":SESSION,"request":{"subtype":"can_use_tool","tool_name":"Read"}}));
        }
        let (snapshot, result, detail, live) = observe(frames.clone(), FABLE, false);
        assert_eq!(snapshot["success"], false);
        assert!(detail["detail"].get("observedReply").is_none());
        assert!(!result.answer.contains("Museum hours"));
        assert!(!json!(live).to_string().contains("test-call"));
    }
}

#[test]
fn an_embedded_notice_and_a_replayed_answer_cannot_supply_a_reply() {
    for noisy in [false, true] {
        let mut collector = Collector::with_clock(json!({
            "expectedIdentity":{"modelId":FABLE,"sessionId":SESSION},"refusalTurn":SENT
        }), || 1000);
        for mut frame in sample() {
            let prefix = if noisy && frame["subtype"] == "model_refusal_fallback" { "log: " } else { "" };
            if !noisy && frame["message"]["id"] == "msg_other" {
                frame["isReplay"] = json!(true);
            }
            collector.ingest_stdout(&format!("{prefix}{frame}\n"));
            if collector.has_fatal_projection() { break; }
        }
        collector.finalize();
        let snapshot = collector.snapshot();
        assert_eq!(snapshot["success"], false);
        assert!(snapshot.get("observedReply").is_none());
        assert!(!snapshot["answer"].as_str().unwrap().contains("Museum hours"));
    }
}

// The process is synthetic. Journal, run sink, failure classifier and replay are real.
mod history {
    use crate as codevalanche_agent_runtime;
    include!("../../tests/support/run_runtime.rs");

    struct Provider;
    impl ActorFactory for Provider {
        fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
            let (handle, _inbox) = crate::actors::controls::control_channel(4);
            let (done, completion) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let (snapshot, result, detail, live) = super::observe(super::sample(), super::FABLE, false);
                let mut emitted = 0;
                crate::actors::claude::commit_events(&live, &mut emitted, resources.sink.as_ref()).unwrap();
                assert_eq!(emitted, live.len());
                resources.sink.result(result).unwrap();
                resources.sink.commit(detail).unwrap();
                let identity = &snapshot["identityFailure"];
                let report = crate::runtime::claude_failure::ChildReport {
                    identity_failure: Some((identity["code"].as_str().unwrap().into(),
                        identity["message"].as_str().unwrap().into())),
                    stream_bound: true, has_terminal_result: false, ..Default::default()
                };
                use crate::runtime::claude_failure::{file_settled_child, CredentialRoute};
                let code = file_settled_child(&report, CredentialRoute::Subscription, None, true).code;
                assert_eq!(code, super::CODE);
                done.send(ActorCompletion {
                    closure_confirmed: true, answered_at_stop: false, failure: Some(code),
                }).unwrap();
            });
            Ok(RunningActor { handle, completion })
        }
    }

    #[test]
    fn only_the_failed_detail_reopens_with_the_alternate_reply() {
        let (temp, runtime, ctx, id, log) = execution_fixture(Arc::new(Provider), false);
        runtime.execute(&ctx, &id).unwrap();
        let status = wait_settled(&runtime, &ctx, &id);
        assert!(status.publication_error.is_none());
        drop(runtime);
        let reopened = RuntimeStore::open(JournalConfig {
            root_dir: temp.path().join("journal"), owner_id: "fixture-owner".into(),
            external_key: None, created_at: ctx.now.clone(),
        }).unwrap();
        let events = reopened.read_run(&id).unwrap();
        assert_eq!(crate::kernel::validate_log(&events)["ok"], true);
        let restored = crate::kernel::replay(&events).unwrap();
        assert_eq!(restored["status"], "failed");
        assert_eq!(restored["failedReason"], super::CODE);
        assert_eq!(restored["failedDetail"], json!({
            "requestedModel":super::FABLE, "reportedModel":super::OTHER, "observedReply":super::OBSERVED
        }));
        assert!(!events.iter().any(|e| e["kind"] == "run.finished"));
        let failed = events.iter().find(|e| e["kind"] == "tool.failed").unwrap();
        let body = failed["payload"]["output"]["assistantMessage"].as_str().unwrap();
        assert!(body.contains("First note.") && body.contains("Second note."));
        assert!(!body.contains("Museum hours"));
        let recorded = log.lock().unwrap();
        assert_eq!(recorded.iter().filter(|s| s.starts_with("body:assistant:")).count(), 1);
        assert!(recorded.contains(&format!("body:assistant:{body}")));
        assert!(!recorded.iter().any(|s| s.contains("Museum hours")));
    }
}
