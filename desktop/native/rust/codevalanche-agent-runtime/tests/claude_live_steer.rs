//! Native Claude live steer through the real actor and stream-json process.
//! Mirrors the captured incumbent stdin callback (`callbackCases`): the reply
//! is delivery (bytes on stdin), never proof that the model took the message.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    runtime::native_plans::NativeAttachment,
    actors::{self, ActorEventSink, ActorOutcome, ControlCommand, ControlReply},
    ports::*,
    AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

fn probe() -> PathBuf {
    support::fixture().parent().unwrap().join(format!(
        "fn3_claude_steer_probe{}",
        std::env::consts::EXE_SUFFIX
    ))
}
struct SteerModel {
    facts: ModelFacts,
    root: PathBuf,
    env: std::collections::BTreeMap<String, String>,
    admissions: Arc<AtomicUsize>,
    launches: Arc<AtomicUsize>,
}
impl ModelReservation for SteerModel {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn admit_turn(&self) -> AgentResult<()> {
        self.admissions.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.launches.fetch_add(1, Ordering::SeqCst);
        Ok(LaunchMaterial {
            executable: probe(),
            args: args.to_vec(),
            cwd: self.root.clone(),
            environment: self.env.clone(),
        })
    }
}
struct Run {
    _temp: tempfile::TempDir,
    sink: Arc<support::Sink>,
    actor: actors::RunningActor,
    log: PathBuf,
    gate: PathBuf,
    final_gate: PathBuf,
    admissions: Arc<AtomicUsize>,
    launches: Arc<AtomicUsize>,
}
/// The journal refuses the delivery record, as with a full disk.
struct RefusedAck(Arc<support::Sink>);
impl ActorEventSink for RefusedAck {
    fn result(&self, result: actors::ActorResult) -> AgentResult<()> {
        self.0.result(result)
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        if event["kind"] == "steer_ack" {
            return Err(AgentError::new(500, "publish_failed", "publish failed"));
        }
        self.0.commit(event)
    }
}
fn start(mode: &str) -> Run {
    start_with(mode, |sink| sink)
}
fn start_with(mode: &str, journal: impl FnOnce(Arc<support::Sink>) -> Arc<dyn ActorEventSink>) -> Run {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let log = temp.path().join("stdin.log");
    let gate = temp.path().join("replay-ready");
    let final_gate = temp.path().join("final-ready");
    let mut env = support::environment();
    env.insert("FN3_STEER_MODE".into(), mode.into());
    env.insert("FN3_FIXTURE_LOG".into(), log.to_string_lossy().into_owned());
    env.insert(
        "FN3_REPLAY_GATE".into(),
        gate.to_string_lossy().into_owned(),
    );
    env.insert(
        "FN3_REPLAY_FINAL_GATE".into(),
        final_gate.to_string_lossy().into_owned(),
    );
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.sink = journal(sink.clone());
    let admissions = Arc::new(AtomicUsize::new(0));
    let launches = Arc::new(AtomicUsize::new(0));
    resources.model = Arc::new(SteerModel {
        facts: resources.model.facts().clone(),
        root: temp.path().into(),
        env,
        admissions: admissions.clone(),
        launches: launches.clone(),
    });
    let replay = mode != "fallback";
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({"replayUserMessages":replay}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"initial"}}),
            accepts_effort: false,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    Run {
        _temp: temp,
        sink,
        actor,
        log,
        gate,
        final_gate,
        admissions,
        launches,
    }
}
fn events(run: &Run) -> Vec<Value> {
    run.sink.0.lock().unwrap().clone()
}
fn position(events: &[Value], test: impl Fn(&Value) -> bool) -> Option<usize> {
    events.iter().position(test)
}
fn is_delta(event: &Value, text: &str) -> bool {
    event["type"] == "stdout"
        && event["content"]["format"] == "codevalanche.assistant_delta.v1"
        && event["content"]["text"] == text
}
fn steer(run: &Run, id: Option<&str>) -> ControlReply {
    steer_text(run, id, "hello")
}
fn steer_text(run: &Run, id: Option<&str>, text: &str) -> ControlReply {
    steer_files(run, id, text, vec![])
}
fn steer_files(run: &Run, id: Option<&str>, text: &str, attachments: Vec<NativeAttachment>) -> ControlReply {
    run.actor
        .handle
        .submit(ControlCommand::Steer {
            text: text.into(),
            expected_turn_id: String::new(),
            client_message_id: id.map(str::to_owned),
            attachments,
        })
        .unwrap()
        .recv_timeout(Duration::from_secs(5))
        .unwrap()
}
fn finish(run: &Run) -> ActorOutcome {
    let completion = run
        .actor
        .completion
        .recv_timeout(Duration::from_secs(15))
        .unwrap();
    assert!(completion.closure_confirmed, "{completion:?}");
    assert_eq!(completion.failure, None);
    run.sink.1.lock().unwrap().last().unwrap().outcome.clone()
}

#[test]
fn claude_native_replay_is_the_pickup_evidence() {
    let run = start("replay");
    support::wait_until(|| {
        std::fs::read_to_string(&run.log).is_ok_and(|log| log.contains("initial"))
    });
    support::wait_until(|| {
        events(&run)
            .iter()
            .any(|e| e["type"] == "evidence" && e.to_string().contains("before text"))
    });
    assert_eq!(steer(&run, Some("m1")), ControlReply::Accepted);
    assert!(finish(&run) == ActorOutcome::Completed);
    let all = events(&run);
    let pickup = position(&all, |e| e["kind"] == "steer_picked_up").expect("pickup recorded");
    assert_eq!(
        all[pickup]["pickup"],
        json!({"messageId":"m1","deliveredTurnId":"11111111-1111-4111-8111-111111111111#1","turnId":"11111111-1111-4111-8111-111111111111#1","sameTurn":true,"outputsAfterDelivery":0,"evidenceKind":"native_user_message_replay"})
    );
    let ack = position(&all, |e| e["kind"] == "steer_ack").unwrap();
    assert!(ack < pickup);
}

/// The words, the picture's own bytes and the file's reference in one message, read as one.
#[test]
fn a_picture_and_a_file_reach_the_working_agent_with_their_words() {
    let run = start("replay");
    wait_initial(&run);
    let file = |kind: &str, name: &str, mime: &str, bytes: Option<Vec<u8>>| NativeAttachment {
        kind: kind.into(), file_name: name.into(), absolute_path: name.into(), workspace_relative_path: name.into(), mime_type: mime.into(), bytes,
    };
    let files = vec![file("image", "one.png", "image/png", Some(b"picture".to_vec())), file("document", "my notes.txt", "text/plain", None)];
    assert_eq!(steer_files(&run, Some("m1"), "hello", files), ControlReply::Accepted);
    assert!(finish(&run) == ActorOutcome::Completed);
    let pickup = events(&run).into_iter().find(|e| e["kind"] == "steer_picked_up").expect("read, files and all");
    assert_eq!(pickup["pickup"]["messageId"], "m1");
    let log = std::fs::read_to_string(&run.log).unwrap();
    let sent = log.lines().filter_map(|line| line.find('{').and_then(|at| serde_json::from_str::<Value>(&line[at..]).ok()))
        .find(|frame| frame["uuid"].is_string() && frame["type"] == "user").expect("written to Claude");
    assert_eq!(sent["message"]["content"], json!([
        {"type":"text","text":"hello\n\n@\"my notes.txt\""},
        {"type":"image","source":{"type":"base64","media_type":"image/png","data":"cGljdHVyZQ=="}}
    ]));
}

#[test]
fn claude_missing_native_replay_drains_input_without_inventing_a_pickup() {
    let run = start("missing-replay");
    support::wait_until(|| {
        std::fs::read_to_string(&run.log).is_ok_and(|log| log.contains("initial"))
    });
    support::wait_until(|| {
        events(&run)
            .iter()
            .any(|e| e["type"] == "evidence" && e.to_string().contains("before text"))
    });
    assert_eq!(steer(&run, Some("m1")), ControlReply::Accepted);
    // The completed result plus the bounded ACK wait close stdin; the harness
    // then exits 0 and the drained result is the run's terminal answer.
    assert!(finish(&run) == ActorOutcome::Completed);
    let all = events(&run);
    assert!(all.iter().any(|e| e["kind"] == "steer_ack"));
    assert!(!all.iter().any(|e| e["kind"] == "steer_picked_up"));
}

fn wait_initial(run: &Run) {
    support::wait_until(|| {
        events(run)
            .iter()
            .any(|e| e["type"] == "evidence" && e.to_string().contains("before text"))
    });
}
fn wait_background_result(run: &Run) {
    support::wait_until(|| {
        events(run)
            .iter()
            .any(|e| e["type"] == "evidence" && e["content"]["type"] == "result")
    });
}

#[test]
fn background_result_cannot_park_before_an_accepted_follow_up_replays() {
    let run = start("background-replay");
    wait_initial(&run);
    assert_eq!(steer(&run, Some("m1")), ControlReply::Accepted);
    wait_background_result(&run);
    // This control is an actor-loop barrier after the native result. It must
    // still reach the same child; parking would return NextTurn instead.
    let second = steer_text(
        &run,
        Some("m2"),
        "Second owner correction — keep π and 日本語",
    );
    let prematurely_parked = events(&run).iter().any(|e| e["kind"] == "actor_parked");
    std::fs::write(&run.gate, b"ready").unwrap();
    let outcome = finish(&run);
    assert_eq!(
        second,
        ControlReply::Accepted,
        "pending replay must keep live intake and its collector"
    );
    assert!(
        !prematurely_parked,
        "a pending owner message cannot be detached by a background release"
    );
    assert!(outcome == ActorOutcome::Completed);
    let all = events(&run);
    let pickups = all
        .iter()
        .filter(|e| e["kind"] == "steer_picked_up")
        .collect::<Vec<_>>();
    assert_eq!(
        pickups.len(),
        2,
        "one pickup per accepted message, with no resend or replacement run"
    );
    assert_eq!(
        pickups
            .iter()
            .map(|p| p["pickup"]["messageId"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["m1", "m2"]
    );
    assert!(pickups
        .iter()
        .all(|p| p["pickup"]["evidenceKind"] == "native_user_message_replay"));
    assert_eq!(
        pickups[0]["pickup"]["deliveredTurnId"],
        "11111111-1111-4111-8111-111111111111#1"
    );
    assert_eq!(
        pickups[0]["pickup"]["turnId"],
        "11111111-1111-4111-8111-111111111111#2"
    );
    assert_eq!(
        pickups[0]["pickup"]["sameTurn"], false,
        "a later provider turn must remain honestly labelled"
    );
    let input = std::fs::read_to_string(&run.log).unwrap();
    assert_eq!(
        input
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|v| v["type"] == "user")
            .count(),
        3
    );
    assert!(input
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .any(|v| v["message"]["content"] == "Second owner correction — keep π and 日本語"));
    assert_eq!(run.sink.1.lock().unwrap().len(), 1);
    assert_eq!(run.admissions.load(Ordering::SeqCst), 1);
    assert_eq!(run.launches.load(Ordering::SeqCst), 1);
}

#[test]
fn genuine_background_hold_without_pending_input_still_parks() {
    let run = start("background-no-pending");
    support::wait_until(|| events(&run).iter().any(|e| e["kind"] == "actor_parked"));
    assert_eq!(steer(&run, Some("not-written")), ControlReply::NextTurn);
    assert_eq!(
        steer(&run, None),
        ControlReply::Refused("run_not_live_or_identity_missing".into())
    );
    std::fs::write(&run.gate, b"ready").unwrap();
    assert!(finish(&run) == ActorOutcome::Completed);
    assert!(!events(&run)
        .iter()
        .any(|e| e["kind"] == "steer_ack" || e["kind"] == "steer_picked_up"));
}

#[test]
fn a_claude_code_that_only_waits_for_a_background_command_takes_a_picked_mode() {
    let run = start("background-pick");
    support::wait_until(|| events(&run).iter().any(|e| e["kind"] == "actor_parked"));
    let picked_choice = ModelChoice {
        connection_id: "fixture-account".into(),
        driver_id: "fixture-driver".into(),
        model_id: "fixture-model".into(),
        harness_id: "fixture-harness".into(),
    };
    let reply = run.actor.handle.submit(ControlCommand::Permission { picked_choice, mode: "plan".into() }).unwrap();
    assert_eq!(reply.recv_timeout(Duration::from_secs(5)).unwrap(), ControlReply::Accepted);
    support::wait_until(|| run.actor.handle.may_be_in_mode(Some("plan")) && !run.actor.handle.may_be_in_mode(None));
    assert!(finish(&run) == ActorOutcome::Completed);
}

#[test]
fn the_actor_hears_the_mode_claude_code_changed_by_itself() {
    let run = start("own-mode");
    assert!(finish(&run) == ActorOutcome::Completed);
    assert!(!run.actor.handle.may_be_in_mode(None));
    assert!(run.actor.handle.may_be_in_mode(Some("acceptEdits")));
}

#[test]
fn a_native_pickup_waits_for_the_corrected_turn_result_before_finalizing() {
    let run = start("background-single-replay");
    wait_initial(&run);
    assert_eq!(steer(&run, Some("single")), ControlReply::Accepted);
    wait_background_result(&run);
    std::fs::write(&run.gate, b"ready").unwrap();
    support::wait_until(|| {
        events(&run)
            .iter()
            .any(|e| e["kind"] == "steer_picked_up" || e["kind"] == "actor_parked")
    });
    // Claude rejects this unrelated control locally. It is only a same-actor
    // loop barrier after pickup and cannot write, steer, stop or create a run.
    assert_eq!(
        run.actor
            .handle
            .submit(ControlCommand::Subagent {
                stop: false,
                child_id: "unused".into(),
                message: String::new(),
                message_id: String::new()
            })
            .unwrap()
            .recv_timeout(Duration::from_secs(5))
            .unwrap(),
        ControlReply::NextTurn
    );
    let before_final = events(&run);
    std::fs::write(&run.final_gate, b"ready").unwrap();
    assert!(finish(&run) == ActorOutcome::Completed);
    assert!(
        !before_final.iter().any(|e| e["kind"] == "actor_parked"),
        "the prior result cannot finalize newly picked-up work"
    );
    assert_eq!(
        events(&run)
            .iter()
            .filter(|e| e["kind"] == "steer_picked_up" && e["pickup"]["messageId"] == "single")
            .count(),
        1
    );
    assert_eq!(run.sink.1.lock().unwrap().len(), 1);
    assert_eq!(
        run.sink.1.lock().unwrap()[0].answer,
        "before text\n\nafter text"
    );
}

#[test]
fn missing_background_replay_still_drains_without_inventing_pickup() {
    let run = start("background-missing-replay");
    wait_initial(&run);
    assert_eq!(steer(&run, Some("owed")), ControlReply::Accepted);
    assert!(finish(&run) == ActorOutcome::Completed);
    assert!(!events(&run).iter().any(|e| e["kind"] == "steer_picked_up"));
    assert_eq!(
        events(&run)
            .iter()
            .filter(|e| e["kind"] == "steer_ack")
            .count(),
        1
    );
}

#[test]
fn stop_can_end_foreground_while_a_background_replay_is_pending() {
    let run = start("background-replay");
    wait_initial(&run);
    assert_eq!(steer(&run, Some("owed")), ControlReply::Accepted);
    wait_background_result(&run);
    let stopped = run.actor.handle.stop();
    support::wait_until(|| events(&run).iter().any(|e| e["kind"] == "actor_parked"));
    let before_late_native_replay = events(&run);
    let foreground_outcome = run.sink.1.lock().unwrap()[0].outcome.clone();
    let user_inputs_before_release = std::fs::read_to_string(&run.log)
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|value| value["type"] == "user")
        .count();
    std::fs::write(&run.gate, b"ready").unwrap();
    let _ = finish(&run);
    assert!(
        !stopped.answered_before_abort,
        "owed input is not an already-completed foreground answer"
    );
    assert!(foreground_outcome == ActorOutcome::Stopped);
    assert_eq!(
        user_inputs_before_release, 2,
        "only the original input and its already-written correction"
    );
    assert_eq!(
        run.admissions.load(Ordering::SeqCst),
        1,
        "Stop never admits replacement work"
    );
    assert_eq!(
        run.launches.load(Ordering::SeqCst),
        1,
        "Stop never restarts the CLI"
    );
    assert_eq!(
        std::fs::read_to_string(&run.log)
            .unwrap()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|value| value["type"] == "user")
            .count(),
        2,
        "late evidence cannot cause resending"
    );
    assert!(events(&run)
        .iter()
        .any(|e| e["kind"] == "actor_parked" && e["reason"] == "foreground_stopped"));
    assert!(!before_late_native_replay
        .iter()
        .any(|e| e["kind"] == "steer_picked_up"));
    assert_eq!(
        events(&run)
            .iter()
            .filter(|e| e["kind"] == "steer_ack")
            .count(),
        1
    );
}

/// `publication-failed`: the words reached Claude, but the journal did not take
/// the record. The person is never told the message was not delivered, and it is
/// never sent a second time.
#[test]
fn a_delivered_follow_up_the_journal_refused_is_unknown_and_sent_once() {
    let run = start_with("replay", |sink| Arc::new(RefusedAck(sink)));
    wait_initial(&run);
    assert_eq!(steer(&run, Some("m1")), ControlReply::Indeterminate);
    let completion = run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(completion.closure_confirmed, "{completion:?}");
    assert!(completion.failure.is_some(), "{completion:?}");
    let sent = std::fs::read_to_string(&run.log).unwrap();
    assert_eq!(sent.matches("hello").count(), 1, "{sent}");
    assert!(!events(&run).iter().any(|e| e["kind"] == "steer_picked_up"));
}
