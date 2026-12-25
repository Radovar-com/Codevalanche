//! Bounded diagnostic over the actual NativeRuntime/RunSink/signed writer.
//! The producer is a protocol fixture, never evidence of model inference.
#[path = "support/run_runtime.rs"]
mod support;

use codevalanche_agent_runtime::{actors::*, runtime::{ActorFactory, NativeActorPlan, NativeRuntime}, AgentContext, AgentResult};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Stream {
    costs: Arc<Mutex<Vec<u64>>>,
}
impl ActorFactory for Stream {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let costs = self.costs.clone();
        std::thread::spawn(move || {
            for index in 0..32 {
                if inbox.stop_requested() {
                    break;
                }
                for event in [
                    json!({"kind":"stdout","text":format!("{}\n",json!({"format":"codevalanche.assistant_delta.v1","source":"fixture","itemId":"stream","text":format!("fragment {index:02}\n"),"done":false}))}),
                    json!({"kind":"evidence","entry":{"kind":"stream_json","content":json!({"schema":"fixture.native-frame.v1","index":index}).to_string()}}),
                    json!({"kind":"projector_control","control":{"kind":"stream_delta","value":{"index":index}}}),
                ] {
                    let began = Instant::now();
                    resources.sink.commit(event).unwrap();
                    costs.lock().unwrap().push(began.elapsed().as_micros() as u64);
                }
            }
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn admit(runtime: &NativeRuntime, ctx: &AgentContext, suffix: &str, tool: bool) -> String {
    let mut ctx = ctx.clone();
    ctx.request_id = format!("request_{suffix}");
    let id = runtime.admit(&ctx, &json!({"action":"start_run","serverRunId":format!("run_stream_{suffix}"),"workspace":{"id":"workspace_fixture",
        "rootRef":format!("local:{}",ctx.projects.storage_root.display()),"conversationId":format!("conversation_{suffix}")},
        "goal":"Protocol stream cost probe","acceptedPrompt":"Protocol stream cost probe"})).unwrap().run_id;
    if tool {
        runtime.request_tool(&ctx, &id, &json!({"capabilityId":"external_agent.run","providerId":"external-agent",
            "toolInput":{"prompt":"Protocol stream cost probe","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    }
    id
}

fn await_runs(runtime: &NativeRuntime, ctx: &AgentContext, runs: &[String]) {
    let deadline = Instant::now() + Duration::from_secs(120);
    while runs.iter().any(|id| runtime.execution_status(ctx, id).unwrap().running) {
        assert!(Instant::now() < deadline, "bounded stream probe did not settle");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
#[ignore = "disk-throughput benchmark run by hand: streams about 4 MiB of history per case and prints timings"]
fn native_runtime_stream_cost_small_history_large_history_and_parallel_runs() {
    for (label, history_records, parallel) in [("small", 0, 1), ("historical", 64, 1), ("parallel", 64, 2)] {
        let actor = Arc::new(Stream::default());
        let (temp, runtime, ctx, first, _) = support::execution_fixture(actor.clone(), false);
        if history_records > 0 {
            let old = admit(&runtime, &ctx, "history", true);
            let request = runtime.store.read_run(&old).unwrap().into_iter().find(|e| e["kind"]=="tool.requested").unwrap()["payload"].clone();
            // Sixty-four normal-size file-output artifacts: about four MiB,
            // independent of the measured active run's own event count.
            let text = "fixture historical file output line\n".repeat(1873);
            for page in 0..history_records {
                runtime
                    .store
                    .append(
                        &old,
                        "evidence.added",
                        &json!({"kind":"artifact","toolCallId":request["toolCallId"],"capabilityId":"external_agent.run","providerId":"external-agent","content":text,"page":page}),
                        &ctx.now,
                    )
                    .unwrap();
            }
            runtime.api_action(&ctx,&old,&json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"fixture_history_ended"})).unwrap();
        }
        let historical_bytes = std::fs::metadata(runtime.store.journal_root().join("events.jsonl"))
            .unwrap()
            .len();
        let mut runs = vec![first];
        for index in 1..parallel {
            runs.push(admit(&runtime, &ctx, &format!("parallel_{index}"), true));
        }
        let began = Instant::now();
        for id in &runs {
            runtime.execute(&ctx, id).unwrap();
        }
        await_runs(&runtime, &ctx, &runs);
        let elapsed = began.elapsed().as_millis();
        for id in &runs {
            let events = runtime.store.read_run(id).unwrap();
            let chunks: Vec<_> = events.iter().filter(|e| e["kind"] == "tool.stdout").collect();
            assert_eq!(chunks.len(), 32);
            for (index, event) in chunks.iter().enumerate() {
                let frame: Value = serde_json::from_str(event["payload"]["chunk"].as_str().unwrap().trim()).unwrap();
                assert_eq!(frame["text"], format!("fragment {index:02}\n"));
            }
            assert_eq!(events.last().unwrap()["kind"], "run.finished");
            assert!(!events.iter().any(|e| e["kind"] == "run.cancel.requested"));
        }
        let mut costs = actor.costs.lock().unwrap().clone();
        costs.sort_unstable();
        let metric = json!({"label":label,"historicalJournalBytes":historical_bytes,"concurrentRuns":parallel,
            "nativeDeltasPerRun":32,"measuredActorCommits":costs.len(),"totalElapsedMs":elapsed,
            "commitP50Micros":costs[costs.len()/2],"commitP95Micros":costs[costs.len()*95/100],
            "fixtureOnly":true});
        eprintln!("NATIVE_STREAM_COST:{metric}");
        runtime.store.drain_for_shutdown().unwrap();
        drop(runtime);
        drop(temp);
    }
}
