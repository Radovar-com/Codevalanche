//! 23 Dec 2026: a message Claude took into its running turn and has not read yet waits in Claude's
//! own line, and Claude starts it by itself right after an interrupt. A Stop takes it out first:
//! it never starts, it is handed back once, and the CLI stays for the next message.
#[path = "support/actors.rs"]
mod support;

use codevalanche_agent_runtime::{
    actors::{self, ActorEventSink, ActorOutcome, ControlCommand, ControlReply, UnreadAction},
    ports::*,
    AgentResult,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::{Arc, OnceLock}, time::{Duration, Instant}};

struct Model {
    facts: ModelFacts,
    root: PathBuf,
    env: std::collections::BTreeMap<String, String>,
}
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts { &self.facts }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn admit_turn(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let probe = support::fixture().parent().unwrap().join(format!("fn3_claude_steer_probe{}", std::env::consts::EXE_SUFFIX));
        Ok(LaunchMaterial { executable: probe, args: args.to_vec(), cwd: self.root.clone(), environment: self.env.clone() })
    }
}
/// With a handle, Stop is pressed at the very moment the failed turn is written down.
struct Kept(support::Sink, OnceLock<actors::ActorHandle>);
impl ActorEventSink for Kept {
    fn retain_idle_process(&self) -> bool { true }
    fn result(&self, result: actors::ActorResult) -> AgentResult<()> { self.0.result(result) }
    fn commit(&self, event: Value) -> AgentResult<()> {
        if let Some(handle) = self.1.get().filter(|_| event.to_string().contains("the turn failed")) { handle.stop(); }
        self.0.commit(event)
    }
}
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> { Ok(Box::new(())) }
}
struct Run { temp: tempfile::TempDir, sink: Arc<Kept>, actor: actors::RunningActor }

fn resources(root: &std::path::Path, mode: &str, sink: Arc<Kept>) -> actors::ActorResources {
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut env = support::environment();
    env.insert("FN3_STEER_MODE".into(), mode.into());
    env.insert("FN3_FIXTURE_LOG".into(), root.join("stdin.log").to_string_lossy().into_owned());
    let mut resources = support::resources(root, runner, Arc::new(support::Sink::default()));
    resources.sink = sink;
    resources.model = Arc::new(Model { facts: resources.model.facts().clone(), root: root.into(), env });
    resources
}
fn start(mode: &str) -> Run {
    let temp = support::temporary();
    let sink = Arc::new(Kept(support::Sink::default(), OnceLock::new()));
    let resources = resources(temp.path(), mode, sink.clone());
    let actor = actors::claude::spawn(resources, actors::claude::ClaudeRun {
        helper: support::helper(),
        launch_options: json!({"model":"fixture-model","streamInput":true}),
        collector_options: json!({"replayUserMessages":true}),
        initial_input: json!({"type":"user","message":{"role":"user","content":"initial"}}),
        accepts_effort: false,
        mcp: None,
        parked: None,
        plugin: None,
    }, 4);
    let run = Run { temp, sink, actor };
    support::wait_until(|| events(&run).iter().any(|e| e["type"] == "evidence" && e.to_string().contains("before text")));
    run
}
/// The next message to the CLI the last Stop kept: a turn of its own, with its own Stop.
fn next_turn(run: &mut Run, mode: &str) {
    let sink = Arc::new(Kept(support::Sink::default(), OnceLock::new()));
    let reply = run.actor.handle.submit(ControlCommand::ClaudeHandoff(Box::new(actors::claude::ClaudeHandoff {
        resources: resources(run.temp.path(), mode, sink.clone()),
        authority: Box::new(Transfer),
        initial_input: json!({"type":"user","message":{"role":"user","content":"next"}}),
        collector_options: json!({"replayUserMessages":true}),
        accepts_effort: false,
        mcp: None,
        parked: None,
    }))).unwrap();
    assert_eq!(reply.recv_timeout(Duration::from_secs(5)).unwrap(), ControlReply::Accepted);
    run.sink = sink;
    support::wait_until(|| events(run).iter().any(|e| e.to_string().contains("next text")));
}
fn events(run: &Run) -> Vec<Value> { run.sink.0 .0.lock().unwrap().clone() }
fn steer(run: &Run, id: &str) {
    let reply = run.actor.handle.submit(ControlCommand::Steer {
        text: format!("words of {id}"),
        expected_turn_id: String::new(),
        client_message_id: Some(id.into()),
        attachments: vec![],
    }).unwrap().recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(reply, ControlReply::Accepted);
}
fn stop(run: &Run) -> Duration {
    let pressed = Instant::now();
    run.actor.handle.stop();
    support::wait_until(|| events(run).iter().any(|e| e["kind"] == "actor_parked"));
    let parked = pressed.elapsed();
    support::wait_until(|| !run.actor.handle.stop_unconfirmed());
    parked
}
fn given_back(run: &Run) -> Vec<String> {
    events(run).iter().filter(|e| e["kind"] == "steer_withdrawn")
        .map(|e| e["clientMessageId"].as_str().unwrap().to_owned()).collect()
}
fn started_by_itself(run: &Run) -> bool {
    events(run).iter().any(|e| e.to_string().contains("self-started"))
}
fn requests(run: &Run) -> Vec<String> {
    std::fs::read_to_string(run.temp.path().join("stdin.log")).unwrap().lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|f| f["type"] == "control_request")
        .map(|f| f["request"]["subtype"].as_str().unwrap().to_owned())
        .filter(|s| s == "interrupt" || s == "cancel_async_message").collect()
}
fn close(run: &Run) {
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
}

#[test]
fn a_stop_takes_unread_messages_back_before_it_interrupts() {
    let run = start("line");
    steer(&run, "one");
    steer(&run, "two");
    stop(&run);
    assert_eq!(given_back(&run), ["one", "two"]);
    assert_eq!(requests(&run), ["cancel_async_message", "cancel_async_message", "interrupt"]);
    let all = events(&run);
    let at = |kind: &str| all.iter().position(|e| e["kind"] == kind).unwrap();
    assert!(at("steer_withdrawn") < at("actor_parked"), "the run still takes its record");
    assert!(!support::within(Duration::from_millis(300), || started_by_itself(&run)));
    assert!(run.actor.handle.is_retained(), "the CLI is kept for the next message");
    close(&run);
    assert_eq!(given_back(&run).len(), 2, "closing hands nothing back twice");
}

fn unread(run: &Run, action: UnreadAction, id: &str) -> ControlReply {
    run.actor.handle.submit(ControlCommand::Unread { action, message_id: id.into() }).unwrap()
        .recv_timeout(Duration::from_secs(5)).unwrap()
}

#[test]
fn one_message_is_taken_back_and_the_turn_goes_on() {
    let run = start("line");
    steer(&run, "one");
    steer(&run, "two");
    assert_eq!(unread(&run, UnreadAction::TakeBack, "one"), ControlReply::Accepted);
    // The answer comes after the message is back in sight.
    assert_eq!(given_back(&run), ["one"]);
    assert_eq!(requests(&run), ["cancel_async_message"]);
    assert!(!events(&run).iter().any(|e| e["kind"] == "actor_parked"), "nothing was stopped");
    let refused = ControlReply::Refused("message_not_waiting".into());
    assert_eq!(unread(&run, UnreadAction::TakeBack, "one"), refused);
    assert_eq!(unread(&run, UnreadAction::SendNow, "one"), refused);
    stop(&run);
    assert_eq!(given_back(&run), ["one", "two"], "a Stop still takes the other one back");
    close(&run);
}

fn completed(run: &Run) -> Value {
    support::wait_until(|| events(run).iter().any(|e| e["kind"] == "actor_parked"));
    events(run).iter().find(|e| e["kind"] == "actor_parked").unwrap().clone()
}
/// The user lines Claude got, first message left out: words and priority.
fn written(run: &Run) -> Vec<(String, Value)> {
    std::fs::read_to_string(run.temp.path().join("stdin.log")).unwrap().lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|f| f["type"] == "user").skip(1)
        .map(|f| (f["message"]["content"].as_str().unwrap().to_owned(), f["priority"].clone())).collect()
}
fn picks(run: &Run) -> Vec<String> {
    events(run).iter().filter(|e| e["kind"] == "steer_picked_up")
        .map(|e| e["pickup"]["messageId"].as_str().unwrap().to_owned()).collect()
}

/// 29 Dec 2026: while Claude only wrote, "Send now" waited for the end of the answer.
#[test]
fn send_now_while_claude_writes_ends_the_answer_there_and_keeps_it() {
    let run = start("line-write");
    steer(&run, "one");
    let pressed = Instant::now();
    assert_eq!(unread(&run, UnreadAction::SendNow, "one"), ControlReply::Accepted);
    support::wait_until(|| picked_up(&run, "one"));
    assert!(pressed.elapsed() < Duration::from_millis(1_500));
    let parked = completed(&run);
    assert_eq!(parked["answer"], "before text\n\nafter text", "what was written stays");
    assert_eq!(parked["answerComplete"], true);
    assert_eq!(picks(&run), ["one"]);
    assert_eq!(requests(&run), ["cancel_async_message"], "never an interrupt: it ends the helpers too");
    assert_eq!(written(&run), [("words of one".into(), Value::Null), ("words of one".into(), json!("now"))]);
    assert!(given_back(&run).is_empty());
    close(&run);
}

#[test]
fn send_now_passes_the_messages_before_it_and_each_is_read_once() {
    let run = start("line-write");
    for id in ["one", "two", "three"] { steer(&run, id); }
    assert_eq!(unread(&run, UnreadAction::SendNow, "two"), ControlReply::Accepted);
    completed(&run);
    assert_eq!(picks(&run), ["two", "one", "three"]);
    assert!(given_back(&run).is_empty());
    close(&run);
}

#[test]
fn send_now_during_a_command_moves_the_command_and_writes_nothing_twice() {
    let run = start("line-write-command");
    support::wait_until(|| events(&run).iter().any(|e| e.to_string().contains("tool-1")));
    steer(&run, "one");
    assert!(!support::within(Duration::from_millis(200), || picked_up(&run, "one")), "it waits for the command");
    assert_eq!(unread(&run, UnreadAction::SendNow, "one"), ControlReply::Accepted);
    support::wait_until(|| picked_up(&run, "one"));
    assert!(requests(&run).is_empty() && given_back(&run).is_empty(), "no Stop and nothing taken back");
    assert_eq!(written(&run).len(), 1);
    close(&run);
}

#[test]
fn send_now_leaves_the_helper_in_the_background_at_work() {
    let run = start("line-write-background");
    steer(&run, "one");
    assert_eq!(unread(&run, UnreadAction::SendNow, "one"), ControlReply::Accepted);
    let parked = completed(&run);
    assert_eq!(parked["answer"], "before text\n\nafter text", "the turn waited for the message");
    assert_eq!(parked["taskCount"], 1);
    close(&run);
}

/// Claude Code 2.1.357 sends the cut answer's result first and then says it started on the message.
/// The other order must not end the turn at that result: the answer to the message would be lost.
#[test]
fn the_answer_to_an_urgent_message_is_kept_in_either_order() {
    let modes = ["line-write-uuids", "line-write-uuids-early", "line-write-uuids-background", "line-write-uuids-early-background"];
    for (mode, sent, read) in modes.into_iter().flat_map(|m| [(m, vec!["two"], vec!["two"]), (m, vec!["one", "two"], vec!["two", "one"])]) {
        let run = start(mode);
        for id in &sent { steer(&run, id); }
        assert_eq!(unread(&run, UnreadAction::SendNow, "two"), ControlReply::Accepted, "{mode}");
        let parked = completed(&run);
        let answers = parked["answer"].as_str().unwrap().split("\n\n").collect::<Vec<_>>();
        assert_eq!(answers, [vec!["before text"], vec!["after text"; sent.len()]].concat(), "{mode}: one answer for each message");
        assert_eq!(picks(&run), read, "{mode}");
        assert!(given_back(&run).is_empty(), "{mode}");
        assert_eq!(parked["taskCount"], u64::from(mode.ends_with("background")), "{mode}");
        close(&run);
    }
}

#[test]
fn a_message_claude_started_on_meanwhile_is_not_written_again() {
    let run = start("line-write-read");
    steer(&run, "one");
    assert_eq!(unread(&run, UnreadAction::SendNow, "one"), ControlReply::Refused("message_not_waiting".into()));
    completed(&run);
    assert_eq!((picks(&run), written(&run).len()), (vec!["one".to_owned()], 1));
    close(&run);
}

#[test]
fn a_stop_right_after_send_now_gives_the_message_back_or_shows_it_read() {
    for round in 0..24u64 {
        let run = start("line-write");
        steer(&run, "one");
        let reply = run.actor.handle.submit(ControlCommand::Unread { action: UnreadAction::SendNow, message_id: "one".into() }).unwrap();
        std::thread::park_timeout(Duration::from_millis(round));
        run.actor.handle.stop();
        support::wait_until(|| events(&run).iter().any(|e| e["kind"] == "actor_parked"));
        let _ = reply.recv_timeout(Duration::from_secs(5));
        assert_eq!(given_back(&run).len() + picks(&run).len(), 1, "round {round}");
        assert!(written(&run).len() <= 2, "round {round}");
        close(&run);
    }
}

#[test]
fn a_message_claude_has_read_is_neither_pushed_nor_taken_back() {
    let run = start("line-read");
    steer(&run, "one");
    support::wait_until(|| picked_up(&run, "one"));
    for action in [UnreadAction::SendNow, UnreadAction::TakeBack] {
        assert_eq!(unread(&run, action, "one"), ControlReply::Refused("message_not_waiting".into()));
    }
    close(&run);
}

/// The answer ends while Claude is asked: nothing else would come to end the turn.
#[test]
fn a_message_taken_back_as_the_answer_ends_leaves_no_turn_open() {
    let run = start("line-ends");
    steer(&run, "one");
    assert_eq!(unread(&run, UnreadAction::TakeBack, "one"), ControlReply::Accepted);
    let result = run.actor.completion.recv_timeout(Duration::from_secs(10));
    assert!(result.is_ok(), "the turn ended by itself");
    let outcome = run.sink.0 .1.lock().unwrap().last().unwrap().outcome.clone();
    if let ActorOutcome::Failed(reason) = &outcome { panic!("a whole answer ended as failed: {reason}"); }
    assert!(outcome == ActorOutcome::Completed);
}

/// 29 Dec 2026: Claude ended before it read the message, which was neither given back nor shown as read.
#[test]
fn a_message_claude_never_read_comes_back_when_claude_ends_by_itself() {
    for (mode, urgent) in [("line-dies", false), ("line-write-dies", true), ("line-dies-read", false)] {
        let run = start(mode);
        steer(&run, "one");
        if urgent { assert_eq!(unread(&run, UnreadAction::SendNow, "one"), ControlReply::Accepted); }
        run.actor.completion.recv_timeout(Duration::from_secs(30)).unwrap();
        let read = mode == "line-dies-read";
        assert_eq!((given_back(&run).len(), picks(&run).len()), if read { (0, 1) } else { (1, 0) }, "{mode}");
    }
}

/// The Stop came when the turn had already failed: nobody asked Claude for the message back.
#[test]
fn a_stop_pressed_as_the_turn_fails_still_brings_the_message_back() {
    for stops in [false, true] {
        let run = start("line-refused");
        if stops { assert!(run.sink.1.set(run.actor.handle.clone()).is_ok()); }
        steer(&run, "one");
        run.actor.completion.recv_timeout(Duration::from_secs(30)).unwrap();
        assert!(events(&run).iter().any(|e| e.to_string().contains("the turn failed")));
        assert_eq!(given_back(&run), ["one"], "Stop pressed: {stops}");
    }
}

fn picked_up(run: &Run, id: &str) -> bool {
    events(run).iter().any(|e| e["kind"] == "steer_picked_up" && e["pickup"]["messageId"] == id)
}

#[test]
fn many_stops_at_different_moments_start_nothing_and_lose_nothing() {
    for round in 0..40u64 {
        let run = start("line");
        steer(&run, "one");
        std::thread::park_timeout(Duration::from_millis(round * 7 % 60)); // Another moment of the turn each round.
        if round % 3 == 0 { steer(&run, "two"); }
        stop(&run);
        assert!(!support::within(Duration::from_millis(40), || started_by_itself(&run)), "round {round}");
        assert_eq!(given_back(&run).len(), if round % 3 == 0 { 2 } else { 1 }, "round {round}");
        close(&run);
    }
}

/// 27 Dec 2026: Claude's loop asks several times a round whether Stop was pressed. One pressed
/// between two of those readings sent the interrupt without asking the message back first, and
/// Claude started it by itself. Here the Stop arrives right after each reading in turn.
#[cfg(debug_assertions)]
#[test]
fn a_stop_right_after_any_reading_of_it_takes_the_message_back_first() {
    for reading in 1..=12 {
        let run = start("line");
        steer(&run, "one");
        assert!(run.actor.handle.wait_for_stop_reading(reading), "reading {reading}");
        stop(&run);
        assert!(!support::within(Duration::from_millis(40), || started_by_itself(&run)), "reading {reading}");
        assert_eq!(given_back(&run), ["one"], "reading {reading}");
        assert_eq!(requests(&run), ["cancel_async_message", "interrupt"], "reading {reading}");
        close(&run);
    }
}

#[test]
fn a_message_the_stopped_turn_had_read_stays_sent() {
    let run = start("line-read");
    steer(&run, "one");
    support::wait_until(|| events(&run).iter().any(|e| e["kind"] == "steer_picked_up"));
    stop(&run);
    assert!(given_back(&run).is_empty());
    assert_eq!(requests(&run), ["interrupt"]);
    close(&run);
}

/// Without the request nothing can be promised about the message: it stays as sent, and the Stop is not held up.
#[test]
fn an_older_claude_still_stops_at_once() {
    let run = start("line-old");
    steer(&run, "one");
    assert!(stop(&run) < Duration::from_millis(900));
    assert!(given_back(&run).is_empty());
    close(&run);
}

#[test]
fn a_late_answer_never_holds_the_stop_and_still_counts() {
    let run = start("line-late");
    steer(&run, "one");
    let parked = stop(&run);
    assert!(parked < Duration::from_millis(1_450), "{parked:?}");
    support::wait_until(|| given_back(&run) == ["one"]);
    assert!(!started_by_itself(&run));
    close(&run);
    assert_eq!(given_back(&run), ["one"]);
}

/// The CLI outlives a Stop: each turn it takes later has a Stop of its own.
#[test]
fn every_stop_of_a_kept_claude_takes_unread_messages_back() {
    let mut run = start("line");
    stop(&run);
    for id in ["one", "two"] {
        next_turn(&mut run, "line");
        steer(&run, id);
        stop(&run);
        assert!(!support::within(Duration::from_millis(200), || started_by_itself(&run)), "{id}");
        assert_eq!(given_back(&run), [id]);
    }
    close(&run);
}
