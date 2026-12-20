//! Actual native admission and the shell binding. Protocol actors are fixtures,
//! never evidence that a real model ran.
#[path = "support/run_runtime.rs"]
mod support;
#[path = "../../../../src-tauri/src/native_composition/missions_wake_admission.rs"]
mod binding;

use codevalanche_agent_runtime::{runtime::{hosted_runs::HostedStartError, NativeRuntime}, AgentContext};
use codevalanche_missions::Role;
use serde_json::{json, Value};
use std::{sync::Arc, time::{Duration, Instant}};
use codevalanche_agent_runtime::{actors::{ActorCompletion, ActorResources, RunningActor}, runtime::{ActorFactory, NativeActorPlan}, AgentResult};

struct HeldActor;
impl ActorFactory for HeldActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            while !inbox.stop_requested() { std::thread::sleep(Duration::from_millis(2)); }
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn payload(ctx: &AgentContext, conversation: &str) -> (Value, Value) {
    (json!({"action":"start_run","admissionKey":format!("wake-{conversation}"),"serverRunId":format!("run_wake_{conversation}"),
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",ctx.projects.storage_root.display()),"conversationId":conversation},
        "goal":"Agent result waiting for the coordinator","acceptedPrompt":"Agent result waiting for the coordinator"}),
     json!({"toolCallId":"tool_wake","capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Agent result waiting for the coordinator",
        "modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}}))
}

fn settled(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) {
    let until = Instant::now() + Duration::from_secs(10);
    while runtime.execution_status(ctx, run).unwrap().running {
        assert!(Instant::now() < until, "fixture must settle before it releases its owned journal");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn an_admitted_owner_blocks_a_wake_before_the_late_coordinator_prepare_hook() {
    let (_temp, runtime, ctx, owner, log) = support::execution_fixture(Arc::new(support::CompletedActor), false);
    // Owner run.started and tool.requested are durable, but its actor/prepare
    // has not begun. This is the gap reproduced in the installed application.
    let (start, tool) = payload(&ctx, "conversation_fixture");
    let before = log.lock().unwrap().clone();
    let result = binding::start(&runtime, &ctx, Role::Coordinator, &start, &tool);
    if let Ok(run) = &result { settled(&runtime, &ctx, run); }
    assert!(matches!(result, Err(HostedStartError::Start(ref error)) if error.code == "conversation_run_already_running"),
        "an app wake must remain pending instead of racing the already admitted owner");
    assert_eq!(log.lock().unwrap().iter().filter(|line| line.as_str() != "lock").cloned().collect::<Vec<_>>(),
        before.into_iter().filter(|line| line != "lock").collect::<Vec<_>>(), "no model, tool, reservation, or transcript write belongs to the refused wake");
    assert!(runtime.store.read_run("run_wake_conversation_fixture").unwrap().is_empty());
    assert_eq!(runtime.state(&ctx, &owner).unwrap().try_value().unwrap()["status"], "running");
}

#[test]
fn another_worker_conversation_is_not_blocked_by_the_coordinator_owner() {
    let (_temp, runtime, ctx, _, _) = support::execution_fixture(Arc::new(support::CompletedActor), false);
    let (start, tool) = payload(&ctx, "another_worker");
    let run = binding::start(&runtime, &ctx, Role::Agent, &start, &tool).unwrap();
    settled(&runtime, &ctx, &run);
    assert_eq!(runtime.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
}

#[test]
fn another_projects_coordinator_on_the_same_folder_remains_independent() {
    let (_temp, runtime, ctx, _, _) = support::execution_fixture(Arc::new(support::CompletedActor), false);
    let (mut start, tool) = payload(&ctx, "conversation_fixture");
    start["workspace"]["id"] = json!("another_workspace");
    let run = binding::start(&runtime, &ctx, Role::Coordinator, &start, &tool).unwrap();
    settled(&runtime, &ctx, &run);
    assert_eq!(runtime.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
}

#[test]
fn a_wake_can_start_after_the_owner_settles_and_its_retry_is_idempotent() {
    let (_temp, runtime, ctx, owner, log) = support::execution_fixture(Arc::new(support::CompletedActor), false);
    runtime.cancel(&ctx, &owner, "fixture_owner_stopped").unwrap();
    let (start, tool) = payload(&ctx, "conversation_fixture");
    let first = binding::start(&runtime, &ctx, Role::Coordinator, &start, &tool).unwrap();
    settled(&runtime, &ctx, &first);
    assert_eq!(runtime.state(&ctx, &first).unwrap().try_value().unwrap()["status"], "finished");
    let reservations = log.lock().unwrap().iter().filter(|line| line.as_str() == "reserve").count();
    let mut later = ctx.clone();
    later.request_id = "later-owner".into();
    let mut later_start = start.clone();
    later_start["admissionKey"] = json!("later-owner");
    later_start["serverRunId"] = json!("run_later_owner");
    runtime.admit(&later, &later_start).unwrap();
    let reservations = reservations + 1;
    assert_eq!(binding::start(&runtime, &ctx, Role::Coordinator, &start, &tool).unwrap(), first);
    assert_eq!(log.lock().unwrap().iter().filter(|line| line.as_str() == "reserve").count(), reservations);
}

#[test]
fn two_concurrent_background_wakes_reserve_only_one_interval_and_one_model() {
    let (_temp, runtime, ctx, owner, log) = support::execution_fixture(Arc::new(HeldActor), false);
    runtime.cancel(&ctx, &owner, "fixture_owner_stopped").unwrap();
    let before = log.lock().unwrap().clone();
    let gate = Arc::new(std::sync::Barrier::new(2));
    let workers = (0..2).map(|index| {
        let (runtime, ctx, gate) = (runtime.clone(), ctx.clone(), gate.clone());
        std::thread::spawn(move || {
            let (mut start, tool) = payload(&ctx, "conversation_fixture");
            start["admissionKey"] = json!(format!("wake-race-{index}"));
            start["serverRunId"] = json!(format!("run_wake_race_{index}"));
            gate.wait();
            binding::start(&runtime, &ctx, Role::Coordinator, &start, &tool)
        })
    }).collect::<Vec<_>>();
    let results = workers.into_iter().map(|worker| worker.join().unwrap()).collect::<Vec<_>>();
    let accepted = results.iter().filter_map(|result| result.as_ref().ok()).collect::<Vec<_>>();
    assert_eq!(accepted.len(), 1);
    assert_eq!(results.iter().filter(|result| matches!(result, Err(HostedStartError::Start(error)) if error.code == "conversation_run_already_running")).count(), 1);
    let reserve_count = |values: &[String]| values.iter().filter(|line| line.as_str() == "reserve").count();
    assert_eq!(reserve_count(&log.lock().unwrap()), reserve_count(&before) + 1);
    let run = accepted[0];
    let until = Instant::now() + Duration::from_secs(5);
    while !log.lock().unwrap().iter().any(|line| line == "model") {
        assert!(Instant::now() < until, "the single winner must actually acquire its fixture model");
        std::thread::sleep(Duration::from_millis(5));
    }
    runtime.cancel(&ctx, run, "fixture_shutdown").unwrap();
    settled(&runtime, &ctx, run);
    assert_eq!(log.lock().unwrap().iter().filter(|line| line.as_str() == "model").count(), 1);
}

/// Maintainer, 14 Nov 2026 (1.1.69.2): while a coordinator turn (an announcement)
/// executes, the owner's start is refused BEFORE a run exists, so the composer
/// queues it; once the turn ends the same start is admitted.
#[test]
fn an_owner_start_while_a_coordinator_turn_executes_is_refused_before_any_run_and_admitted_after() {
    let (_temp, runtime, ctx, owner, _) = support::execution_fixture(Arc::new(HeldActor), false);
    runtime.cancel(&ctx, &owner, "fixture_owner_stopped").unwrap();
    let (start, tool) = payload(&ctx, "conversation_fixture");
    let wake = binding::start(&runtime, &ctx, Role::Coordinator, &start, &tool).unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    while !runtime.execution_status(&ctx, &wake).unwrap().running {
        assert!(Instant::now() < until, "the announcement turn must be executing");
        std::thread::sleep(Duration::from_millis(5));
    }
    let mut owner_ctx = ctx.clone();
    owner_ctx.request_id = "owner-message".into();
    let mut owner_start = start.clone();
    owner_start["admissionKey"] = json!("owner-message");
    owner_start["serverRunId"] = json!("run_owner_message");
    owner_start["acceptedPrompt"] = json!("What is the status?");
    let refused = runtime.admit(&owner_ctx, &owner_start).err().expect("refused while the turn executes");
    assert_eq!(refused.code, "conversation_run_already_running");
    assert!(runtime.store.read_run("run_owner_message").unwrap().is_empty(), "no run, so nothing ends Blocked");
    runtime.cancel(&ctx, &wake, "fixture_shutdown").unwrap();
    settled(&runtime, &ctx, &wake);
    assert_eq!(runtime.admit(&owner_ctx, &owner_start).unwrap().run_id, "run_owner_message", "admitted once the turn ended");
}
