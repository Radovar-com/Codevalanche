#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{
        self,
        gemini::{build_args, GeminiRun},
        ActorEventSink, ActorOutcome, ActorResources, NativeIdentity,
    },
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
static SERIAL: Mutex<()> = Mutex::new(());
struct Program {
    inner: Arc<dyn ModelReservation>,
    executable: PathBuf,
    mode: String,
}
impl ModelReservation for Program {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.inner.launch_material(args)?;
        material.executable = self.executable.clone();
        material
            .args
            .splice(0..0, ["--fixture-mode".into(), self.mode.clone()]);
        Ok(material)
    }
}
fn start(
    mode: &str,
    resume: bool,
) -> (tempfile::TempDir, Arc<support::Sink>, actors::RunningActor) {
    start_with_retention(mode, resume, false)
}
struct OwnedSink(Arc<support::Sink>);
impl ActorEventSink for OwnedSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: actors::ActorResult) -> AgentResult<()> { self.0.result(result) }
}
fn start_with_retention(
    mode: &str,
    resume: bool,
    retained: bool,
) -> (tempfile::TempDir, Arc<support::Sink>, actors::RunningActor) {
    start_over(false, mode, resume, retained)
}
fn start_over(
    acp: bool,
    mode: &str,
    resume: bool,
    retained: bool,
) -> (tempfile::TempDir, Arc<support::Sink>, actors::RunningActor) {
    let tmp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert(
        "FN3_FIXTURE_LOG".into(),
        tmp.path().join("stdin.txt").to_str().unwrap().into(),
    );
    env.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), tmp.path().join("http-address").to_str().unwrap().into());
    let mut resources = support::resources_with_environment(tmp.path(), runner, sink.clone(), env);
    if retained { resources.sink = Arc::new(OwnedSink(sink.clone())); }
    resources.model = Arc::new(Program {
        inner: resources.model.clone(),
        executable: std::env::var_os("FN3_GEMINI_FIXTURE")
            .expect("FN3_GEMINI_FIXTURE required")
            .into(),
        mode: mode.into(),
    });
    let session = resume.then(|| "11111111-1111-4111-8111-111111111111".into());
    let actor = actors::gemini::spawn(
        resources,
        GeminiRun {
            helper: support::helper(),
            args: build_args(
                &json!({"acp":acp,"model":"future-model","promptViaStdin":true,"resumeSessionId":session}),
            )
            .unwrap(),
            prompt: "literal %PATH% & no shell interpretation".into(),
            run_id: "run-fixture".into(),
            selected_model: "future-model".into(),
            resume_session_id: session,
            known_secrets: if mode == "known-diagnostics" {vec!["f1xtureOpaqueValue42".into(), "f1xture\"Quote\\Slash\nValue42".into()]} else {vec![]},
            environment_overlay: BTreeMap::new(),
            mcp: None,
            acp: acp.then(|| actors::gemini::AcpTurn { cwd: tmp.path().into(), files: vec![], server_name: "server".into() }),
            attachments: None,
        },
        4,
    );
    (tmp, sink, actor)
}

#[test]
fn conversation_owned_gemini_retains_after_result_without_a_task_notice() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (_tmp, sink, actor) = start_with_retention("stop-after-result", false, true);
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["kind"] == "actor_parked"));
    assert!(actor.handle.is_alive());
    assert!(actor.handle.is_retained());
    assert!(actor.completion.try_recv().is_err());
    // n10 NATIV / B2-stop2: after the answer, Stop ends nothing the agent
    // started (as in the CLI); only closing the agent does.
    actor.handle.stop();
    assert!(actor.completion.recv_timeout(Duration::from_secs(1)).is_err(), "dupa raspuns, Stop nu inchide procesul Gemini (regula nativa, regula fara oprire)");
    assert!(actor.handle.is_retained(), "dupa Stop procesul Gemini ramane pastrat (regula nativa)");
    actor.handle.retire();
    let done = finish(&actor);
    assert!(done.closure_confirmed);
    assert!(done.answered_at_stop);
}
fn finish(actor: &actors::RunningActor) -> actors::ActorCompletion {
    match actor.completion.recv_timeout(Duration::from_secs(7)) {
        Ok(done) => done,
        Err(error) => {
            actor.handle.retire();
            let _ = actor.completion.recv_timeout(Duration::from_secs(5));
            panic!("fixture did not settle: {error}")
        }
    }
}

#[test]
fn quiet_productive_child_has_no_post_exit_timeout() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (_tmp, _sink, actor) = start("quiet", false);
    assert!(actor
        .completion
        .recv_timeout(Duration::from_millis(2100))
        .is_err());
    assert!(actor.handle.is_alive());
    let done = finish(&actor);
    assert!(done.failure.is_none(), "{:?}", done);
}
#[test]
fn native_exit_with_inherited_pipe_is_bounded_and_owned_closed() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let start_time = Instant::now();
    let (_tmp, _sink, actor) = start("retained-pipe", false);
    let done = finish(&actor);
    assert!(done.closure_confirmed);
    assert_eq!(
        done.failure.as_deref(),
        Some("gemini_cli_stdio_drain_timeout")
    );
    assert!(start_time.elapsed() < Duration::from_secs(7));
}
#[test]
fn split_utf8_and_no_newline_terminal_are_preserved() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (_tmp, sink, actor) = start("split", false);
    let done = finish(&actor);
    assert!(done.failure.is_none(), "{:?}", done);
    let results = sink.1.lock().unwrap();
    assert_eq!(results.last().unwrap().answer, "oracle € 尾😀 answer");
    assert!(!sink
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|e| e.to_string().contains('\u{fffd}')));
}
#[test]
fn stop_before_and_after_native_result_preserves_answered_stop() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for after in [false, true] {
        let (_tmp, sink, actor) = start(
            if after {
                "stop-after-result"
            } else {
                "stop-before-result"
            },
            false,
        );
        support::wait_until(|| {
            if after {
                sink.0.lock().unwrap().iter().any(|e| {
                    e["text"]
                        .as_str()
                        .is_some_and(|t| t.contains("\"type\":\"result\""))
                })
            } else {
                actor.handle.native_identity().is_some()
            }
        });
        assert_eq!(actor.handle.stop().answered_before_abort, after);
        let done = finish(&actor);
        assert!(done.closure_confirmed);
        assert_eq!(done.failure.is_none(), after, "{:?}", done);
        let results = sink.1.lock().unwrap();
        assert_eq!(
            matches!(results.last().unwrap().outcome, ActorOutcome::Completed),
            after
        );
    }
}
#[test]
fn refused_private_identity_ack_aborts_before_success() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    struct Refuse;
    impl ActorEventSink for Refuse {
        fn commit(&self, _: Value) -> AgentResult<()> {
            Ok(())
        }
        fn result(&self, _: actors::ActorResult) -> AgentResult<()> {
            Err(codevalanche_agent_runtime::AgentError::new(
                507,
                "fixture_disk_refused",
                "fixture_disk_refused",
            ))
        }
    }
    let tmp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let resource = support::resources(tmp.path(), runner, Arc::new(support::Sink::default()));
    let model = Arc::new(Program {
        inner: resource.model.clone(),
        executable: std::env::var_os("FN3_GEMINI_FIXTURE")
            .expect("FN3_GEMINI_FIXTURE required")
            .into(),
        mode: "success".into(),
    });
    let resources = ActorResources {
        accepted_material:None,
        model,
        authority: resource.authority,
        runner: resource.runner,
        sink: Arc::new(Refuse),
    };
    let actor = actors::gemini::spawn(
        resources,
        GeminiRun {
            helper: support::helper(),
            args: vec![],
            prompt: "work".into(),
            run_id: "run".into(),
            selected_model: "future".into(),
            resume_session_id: None,
            known_secrets: vec![],
            environment_overlay: BTreeMap::new(),
            mcp: None,
            acp: None,
            attachments: None,
        },
        4,
    );
    let done = finish(&actor);
    assert!(done.closure_confirmed);
    assert_eq!(
        done.failure.as_deref(),
        Some("gemini_cli_session_store_failed")
    );
}

#[test]
fn known_diagnostics_stay_redacted_in_wire_summary_and_private_outcome() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (_tmp,sink,actor)=start("known-diagnostics",false);
    let done=finish(&actor);
    assert!(done.closure_confirmed);
    let events=sink.0.lock().unwrap();
    assert!(events.iter().any(|e| e["kind"]=="evidence"));
    for event in events.iter() {
        assert!(!event.to_string().contains("f1xture"), "public known-secret leak: {event}");
    }
    assert!(!done.failure.unwrap_or_default().contains("f1xture"));
    for result in sink.1.lock().unwrap().iter() {
        if let ActorOutcome::Failed(error)=&result.outcome {assert!(!error.contains("f1xture"));}
    }
}

fn http(address: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address.parse().unwrap(), Duration::from_millis(200)) else { return false };
    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    if stream.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").is_err() { return false }
    let mut response = String::new();
    stream.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}

/// n10 NATIV / B2-stop3 (native rule, no-kill rule): Stop during a Gemini
/// turn ends only the Gemini CLI, as Ctrl+C does in a terminal. The server the
/// turn started keeps running until the agent is closed, and the turn ends as
/// stopped (never as a complete answer).
#[test]
fn n10_nativ_gemini_stop_mid_turn_ends_only_the_cli_and_keeps_the_server() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (tmp, sink, actor) = start_with_retention("server-before-result", false, true);
    let file = tmp.path().join("http-address");
    support::wait_until(|| std::fs::read_to_string(&file).is_ok_and(|a| a.parse::<std::net::SocketAddr>().is_ok()));
    let address = std::fs::read_to_string(&file).unwrap();
    support::wait_until(|| http(&address));
    // The last letter waits for the next chunk: it can be the start of a key.
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["text"].as_str().is_some_and(|t| t.contains("partial answe"))));
    let pressed = std::time::Instant::now();
    assert!(!actor.handle.stop().answered_before_abort);
    while pressed.elapsed() < Duration::from_secs(3) {
        assert!(http(&address), "dupa Stop, serverul pornit de agent trebuie sa ruleze in continuare (regula nativa: Stop = Ctrl+C, regula fara oprire)");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "dupa Stop, ce a pornit agentul ramane pana la inchiderea agentului (regula nativa)");
    assert!(actor.handle.is_retained(), "dupa Stop, containerul agentului este pastrat (regula nativa)");
    assert!(sink.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Stopped), "dupa Stop, tura se incheie ca oprita (regula nativa)");
    assert!(sink.0.lock().unwrap().iter().filter(|e| e["kind"] == "actor_parked").all(|e| e["answerComplete"] == false), "o tura oprita nu este un raspuns complet (regula nativa)");
    actor.handle.retire();
    let done = finish(&actor);
    assert!(done.closure_confirmed, "{done:?}");
    assert!(!done.answered_at_stop);
    support::wait_until(|| !http(&address));
}

#[path = "support/stop_trace.rs"]
mod stop_trace;

#[test]
fn p27_gemini_stop_reaches_the_owned_cli_without_a_wire_frame() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    traced_cli_stop(false);
}

#[test]
fn p27_gemini_stop_while_the_actor_is_starting() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    traced_cli_stop(true);
}

fn traced_cli_stop(during_start: bool) {
    let (_tmp, sink, actor) = start_with_retention("stop-before-result", false, true);
    support::wait_until(|| actor.handle.native_identity().is_some());
    let _owner = stop_trace::press_at(&actor.handle, "gemini", "end_cli", "exit_observed", during_start);
    support::wait_until(|| sink.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Stopped));
    actor.handle.retire();
    assert!(finish(&actor).closure_confirmed);
}

fn sent(tmp: &tempfile::TempDir) -> Vec<Value> {
    std::fs::read_to_string(tmp.path().join("stdin.txt")).unwrap_or_default().lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}
fn stdout(sink: &support::Sink) -> String {
    sink.0.lock().unwrap().iter().filter(|e| e["kind"] == "stdout").map(|e| e["text"].as_str().unwrap().to_owned()).collect()
}

/// Over ACP the CLI stays open after its answer; the turn still ends, with the
/// same lines as a headless one, and a tool that asks is not run.
#[test]
fn an_acp_turn_is_told_as_a_headless_one_and_ends_with_its_answer() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for resume in [false, true] {
        let (tmp, sink, actor) = start_over(true, "success", resume, false);
        let done = finish(&actor);
        assert!(done.failure.is_none() && done.closure_confirmed, "{done:?}");
        let methods: Vec<_> = sent(&tmp).iter().filter_map(|f| f["method"].as_str().map(str::to_owned)).collect();
        assert_eq!(methods, ["initialize", if resume { "session/load" } else { "session/new" }, "session/prompt"]);
        let shown = stdout(&sink);
        // The answer may reach the screen in pieces: the mask holds back what could begin a key.
        let answer: String = shown.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|line| line["format"] == "codevalanche.assistant_delta.v1").map(|line| line["text"].as_str().unwrap().to_owned()).collect();
        assert_eq!(answer, "oracle answer", "{shown}");
        assert!(!shown.contains("an earlier answer"), "{shown}");
        assert!(shown.contains("\"tool_name\":\"write_file\"") && !shown.contains("jsonrpc"), "{shown}");
    }
}

#[test]
fn an_acp_session_that_is_gone_says_so() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (_tmp, _sink, actor) = start_over(true, "session-gone", true, false);
    assert_eq!(finish(&actor).failure.as_deref(), Some("gemini_cli_session_not_found"));
}

/// A kept conversation: the CLI ends after its answer, or at Stop, and what
/// the agent started is held as after a headless turn.
#[test]
fn a_kept_acp_turn_ends_its_cli_after_the_answer_and_at_stop() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for mode in ["success", "stop-before-result"] {
        let (tmp, sink, actor) = start_over(true, mode, false, true);
        support::wait_until(|| sent(&tmp).iter().any(|f| f["method"] == "session/prompt"));
        if mode != "success" {
            actor.handle.stop();
        }
        support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["kind"] == "actor_parked"));
        assert!(actor.handle.is_retained(), "{mode}");
        assert!(actor.completion.try_recv().is_err(), "{mode}");
        actor.handle.retire();
        assert!(finish(&actor).closure_confirmed, "{mode}");
    }
}

#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
/// Whole Gemini turns, as the removed TypeScript provider ran them: what was shown, kept and answered.
#[test]
fn a_gemini_turn_ends_as_recorded() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/gemini-provider-node.json")).unwrap();
    // The answer may arrive in more pieces today (its last letters wait for the key mask), so its words are joined.
    let shown = |events: &[Value]| {
        let (mut words, mut lines, mut kept, mut said) = (String::new(), vec![], vec![], String::new());
        for event in events {
            match event["kind"].as_str() {
                Some("stdout") => for line in event["text"].as_str().unwrap().lines() {
                    let mut frame: Value = serde_json::from_str(line).unwrap();
                    // The scripted program ends a failed turn without the recorded one's words about why.
                    frame.as_object_mut().unwrap().remove("error");
                    if frame["format"] == "codevalanche.assistant_delta.v1" {
                        words += frame["text"].as_str().unwrap();
                    } else if frame["type"] != "message" {
                        lines.push(frame);
                    }
                },
                Some("stderr") => said += event["text"].as_str().unwrap(),
                Some("evidence") => kept.push(serde_json::from_str::<Value>(event["entry"]["content"].as_str().unwrap()).unwrap()),
                _ => {}
            }
        }
        json!({"words": words, "lines": lines, "evidence": kept, "stderr": said})
    };
    let mut out = frozen::Frozen::default();
    for case in fixture["cases"].as_array().unwrap() {
        let (mode, resume) = (case["mode"].as_str().unwrap(), case["resume"] == true);
        let (_tmp, sink, actor) = start(mode, resume);
        let done = finish(&actor);
        let results = sink.1.lock().unwrap();
        let last = results.last();
        let output = &case["result"]["output"];
        let recorded = json!([shown(case["events"].as_array().unwrap()), case["result"]["error"]["code"],
            if case["result"]["ok"] == true { json!([output["assistantMessage"].as_str().unwrap_or_default(), output["gemini"]["usage"], output["providerSession"]["sessionId"]]) } else { Value::Null }]);
        let native = json!([shown(&sink.0.lock().unwrap()), done.failure,
            if done.failure.is_none() { last.map(|r| json!([r.answer, r.usage, match &r.identity { Some(NativeIdentity::Gemini { session_id }) => json!(session_id), _ => Value::Null }])) } else { None }]);
        if mode == "mismatch" {
            assert_eq!(native[0]["words"], "", "another session's words are never shown");
        }
        out.row(mode, &recorded, &native);
    }
    out.same_except(&[("mismatch", "the refused turn ends without its summary of the person's CLI")]);
}
