//! Group commit (1.1.85.3 J) over the actual NativeRuntime/RunSink/signed writer.
//! Under host disk load (0.4-0.7 s per fsync on Linux) a streamed answer was
//! committed one piece at a time, so a 27 s Codex answer took about 18 minutes to
//! reach the window and Stop over 1000 s to confirm. The Codex journal queue now
//! hands everything waiting to `commit_batch`; the run owner commits plain
//! streamed output and evidence together. Terminal events and Stop keep their
//! order: they are committed alone, after every earlier piece is durable.
//! The producer is a protocol fixture, never evidence of model inference.
#[path = "support/run_runtime.rs"]
mod support;

use codevalanche_agent_runtime::{actors::*, runtime::{ActorFactory, NativeActorPlan, NativeRuntime}, AgentContext, AgentResult};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn delta(index: usize) -> Value {
    json!({"kind":"stdout","text":format!("{}\n",json!({"format":"codevalanche.assistant_delta.v1","source":"fixture","itemId":"answer","text":format!("piece {index:03} "),"done":false}))})
}
fn frame(index: usize) -> Value {
    json!({"kind":"evidence","entry":{"kind":"stream_json","content":json!({"schema":"fixture.native-frame.v1","index":index}).to_string()}})
}

/// A Codex-like burst: what the journal queue found waiting after one slow commit.
struct Burst {
    bursts: usize,
    size: usize,
    until_stopped: bool,
    streamed: Arc<Mutex<usize>>,
}
impl ActorFactory for Burst {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let (bursts, size, until_stopped, streamed) = (self.bursts, self.size, self.until_stopped, self.streamed.clone());
        std::thread::spawn(move || {
            let mut index = 0;
            for _ in 0..bursts {
                if inbox.stop_requested() {
                    break;
                }
                let mut burst = Vec::new();
                for _ in 0..size {
                    burst.push(delta(index));
                    if index % 8 == 7 {
                        burst.push(frame(index));
                    }
                    index += 1;
                }
                // A control event in the middle of the queue splits the group.
                burst.push(json!({"kind":"projector_control","control":{"kind":"stream_delta","value":{"index":index}}}));
                resources.sink.commit_batch(burst, &mut |_| {}).unwrap();
                *streamed.lock().unwrap() = index;
            }
            while until_stopped && !inbox.stop_requested() {
                std::thread::sleep(Duration::from_millis(5));
            }
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn settle(runtime: &NativeRuntime, ctx: &AgentContext, id: &str) {
    let deadline = Instant::now() + Duration::from_secs(120);
    while runtime.execution_status(ctx, id).unwrap().running {
        assert!(Instant::now() < deadline, "the run did not settle");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Every streamed piece and frame, in order, with contiguous sequence numbers.
fn assert_stream_in_order(events: &[Value], pieces: usize) {
    for (n, event) in events.iter().enumerate() {
        assert_eq!(event["seq"], n as u64 + 1, "sequence numbers stay contiguous");
    }
    let texts: Vec<String> = events
        .iter()
        .filter(|e| e["kind"] == "tool.stdout")
        .map(|e| serde_json::from_str::<Value>(e["payload"]["chunk"].as_str().unwrap().trim()).unwrap()["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(texts, (0..pieces).map(|i| format!("piece {i:03} ")).collect::<Vec<_>>());
    let frames: Vec<u64> = events
        .iter()
        .filter(|e| e["kind"] == "evidence.added" && e["payload"]["kind"] == "stream_json")
        .filter_map(|e| serde_json::from_str::<Value>(e["payload"]["content"].as_str()?).ok())
        .filter(|f| f["schema"] == "fixture.native-frame.v1")
        .map(|f| f["index"].as_u64().unwrap())
        .collect();
    assert_eq!(frames, (0..pieces as u64).filter(|i| i % 8 == 7).collect::<Vec<_>>());
}

#[test]
fn a_streamed_burst_commits_in_groups_and_the_run_still_finishes_last() {
    let actor = Arc::new(Burst { bursts: 4, size: 40, until_stopped: false, streamed: Default::default() });
    let (temp, runtime, ctx, id, _) = support::execution_fixture(actor, false);
    let before = runtime.store.durable_commits();
    runtime.execute(&ctx, &id).unwrap();
    settle(&runtime, &ctx, &id);
    let events = runtime.store.read_run(&id).unwrap();
    assert_stream_in_order(&events, 160);
    let streamed = events.iter().filter(|e| e["kind"] == "tool.stdout" || e["kind"] == "evidence.added" && e["payload"]["kind"] == "stream_json").count();
    assert_eq!(streamed, 160 + 20);
    let commits = runtime.store.durable_commits() - before;
    eprintln!("GROUP_COMMITS streamed={streamed} commits={commits}");
    // 180 streamed events in 4 bursts: one group each, plus the run's own
    // lifecycle events committed alone (start, tool, controls, finish).
    assert!(
        commits * 4 < streamed as u64,
        "{streamed} streamed events took {commits} durable commits: they were not grouped"
    );
    assert_eq!(events.last().unwrap()["kind"], "run.finished", "the terminal event is still last");
    let terminal = events.iter().position(|e| e["kind"] == "run.finished").unwrap();
    let last_piece = events.iter().rposition(|e| e["kind"] == "tool.stdout").unwrap();
    assert!(last_piece < terminal);
    runtime.store.drain_for_shutdown().unwrap();
    drop(runtime);
    drop(temp);
}

/// One Claude result already carries its stream record and telemetry together.
/// Measure the writer inside the actor so that lifecycle commits do not count.
#[test]
fn claude_result_and_telemetry_share_one_durable_commit_before_the_turn_closes() {
    use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
    use std::sync::OnceLock;

    #[derive(Default)]
    struct ClaudeReply {
        store: OnceLock<Arc<RuntimeStore>>,
        commits: Arc<OnceLock<u64>>,
    }
    impl ActorFactory for ClaudeReply {
        fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
            let (handle, inbox) = controls::control_channel(4);
            let (done, completion) = std::sync::mpsc::channel();
            let store = self.store.get().unwrap().clone();
            let commits = self.commits.clone();
            std::thread::spawn(move || {
                let _inbox = inbox;
                let mut collector = codevalanche_claude_adapter::Collector::new(json!({}));
                collector.ingest_stdout(&format!("{}\n", json!({
                    "type":"result", "subtype":"success", "is_error":false,
                    "session_id":"11111111-1111-4111-8111-111111111111",
                    "result":"done", "num_turns":1, "usage":{"input_tokens":1,"output_tokens":2}
                })));
                let snapshot = collector.snapshot();
                let events = snapshot["events"].as_array().unwrap();
                let pair = events.windows(2).find(|p| {
                    p[0]["content"]["type"] == "result"
                        && p[1]["content"]["format"] == "codevalanche.claude_cli.run_telemetry.v1"
                }).expect("one result frame produces both records");
                let before = store.durable_commits();
                let mut acknowledged = 0;
                resources.sink.commit_batch(pair.to_vec(), &mut |n| acknowledged += n).unwrap();
                assert_eq!(acknowledged, 2);
                commits.set(store.durable_commits() - before).unwrap();
                done.send(ActorCompletion {
                    closure_confirmed: true, answered_at_stop: false, failure: None,
                }).unwrap();
            });
            Ok(RunningActor { handle, completion })
        }
    }

    let actor = Arc::new(ClaudeReply::default());
    let (temp, runtime, ctx, id, _) = support::execution_fixture(actor.clone(), false);
    assert!(actor.store.set(runtime.store.clone()).is_ok());
    runtime.execute(&ctx, &id).unwrap();
    settle(&runtime, &ctx, &id);
    let events = runtime.store.read_run(&id).unwrap();
    let records: Vec<_> = events.iter().filter(|e| e["kind"] == "evidence.added")
        .filter_map(|e| serde_json::from_str::<Value>(e["payload"]["content"].as_str()?).ok())
        .filter(|v| v["type"] == "result" || v["format"] == "codevalanche.claude_cli.run_telemetry.v1")
        .collect();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0]["type"], "result");
    assert_eq!(records[1]["format"], "codevalanche.claude_cli.run_telemetry.v1");
    assert_eq!(events.last().unwrap()["kind"], "run.finished");
    assert_stream_in_order(&events, 0);
    runtime.store.drain_for_shutdown().unwrap();
    assert_eq!(actor.commits.get(), Some(&1), "one frame must need only one durable commit");
    drop(runtime);
    drop(actor);
    let reopened = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: "2026-10-28T13:00:00.000Z".into(),
    }).unwrap();
    assert_eq!(reopened.read_run(&id).unwrap(), events);
    reopened.drain_for_shutdown().unwrap();
}

#[test]
fn stop_during_a_grouped_stream_is_still_committed_after_every_earlier_piece() {
    let streamed = Arc::new(Mutex::new(0));
    let actor = Arc::new(Burst { bursts: 3, size: 24, until_stopped: true, streamed: streamed.clone() });
    let (temp, runtime, ctx, id, _) = support::execution_fixture(actor, false);
    runtime.execute(&ctx, &id).unwrap();
    let deadline = Instant::now() + Duration::from_secs(60);
    while *streamed.lock().unwrap() < 72 {
        assert!(Instant::now() < deadline, "the stream did not reach its end");
        std::thread::sleep(Duration::from_millis(5));
    }
    // The Stop button's path: its receipt is journaled behind the stream.
    runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    settle(&runtime, &ctx, &id);
    let events = runtime.store.read_run(&id).unwrap();
    assert_stream_in_order(&events, 72);
    let cancel = events.iter().position(|e| e["kind"] == "run.cancel.requested").expect("Stop is recorded");
    let last_piece = events.iter().rposition(|e| e["kind"] == "tool.stdout").unwrap();
    assert!(last_piece < cancel, "every piece committed before Stop stays before its receipt");
    let last = events.last().unwrap();
    assert!(
        ["run.cancelled", "run.finished", "run.failed"].contains(&last["kind"].as_str().unwrap()),
        "a terminal event closes the run: {}",
        last["kind"]
    );
    assert!(!events[cancel..].iter().any(|e| e["kind"] == "tool.stdout"), "nothing streams after Stop");
    runtime.store.drain_for_shutdown().unwrap();
    drop(runtime);
    drop(temp);
}
