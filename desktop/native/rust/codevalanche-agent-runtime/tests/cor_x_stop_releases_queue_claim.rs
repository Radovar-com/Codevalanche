// COR-X (execuție 36, 1.1.78.6 pre-6): after Stop, the conversation never
// started another run. The turn had been started by the prompt queue (a steer
// that arrived just after the previous run ended went to the queue). Stop
// settled the run cancelled while the kept CLI still held the agent's
// background work; the worker then ended with "process tree cleanup
// unconfirmed", which the run owner kept as a publication error. The queue
// owner answered `Unknown` for that cancelled run, so its claim was never
// completed nor released: every later direct start was refused with
// `queue_claim_active` and went to the queue, and the head-recovery branch
// re-fed the cancelled run every wakeup (`input.refused run_terminal`).
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    actors::{ActorCompletion, ActorOutcome, ActorResources, ActorResult, RunningActor},
    runtime::{ActorFactory, NativeActorPlan, NativeRuntime},
    workspace::{
        self,
        ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
    },
    AgentContext, AgentResult,
};
use codevalanche_projects::ProjectsResult;
use serde_json::{json, Value};
use std::sync::Arc;

/// Stop reaches the kept CLI: it answers Stopped and parks with a background
/// task still alive, then its turn ends without a confirmed process-tree
/// closure (the background task outlives the turn, P13).
struct StoppedKeepingBackground;
impl ActorFactory for StoppedKeepingBackground {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            while !inbox.stop_requested() {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            inbox.set_retained(true);
            resources
                .sink
                .result(ActorResult { identity: None, answer: String::new(), outcome: ActorOutcome::Stopped, usage: None, context: None })
                .unwrap();
            resources.sink.commit(json!({"kind":"actor_parked","taskCount":1,"answer":"","answerComplete":false,"result":{"liveTasks":[{"id":"sleep-40","description":"Start-Sleep 40"}]}})).unwrap();
            done.send(ActorCompletion { closure_confirmed: false, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn fixture_scope_manifest(temp: &std::path::Path) -> Value {
    json!({"id":"workspace_fixture","rootDir":temp.display().to_string()})
}

/// The run stopped by the person, once the worker that drove it has ended.
fn stopped_run() -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String) {
    let (temp, runtime, ctx, id, _) = runtime_fixture::execution_fixture(Arc::new(StoppedKeepingBackground), false);
    runtime.execute(&ctx, &id).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !runtime.store.read_run(&id).unwrap().iter().any(|e| e["kind"] == "tool.provider_entered") {
        assert!(std::time::Instant::now() < deadline, "provider never entered");
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    runtime.cancel(&ctx, &id, "user").unwrap();
    let settled = runtime_fixture::wait_settled(&runtime, &ctx, &id);
    // The worker's own end comes after the Stop settled the run.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while runtime.execution_status(&ctx, &id).unwrap().publication_error.is_none() {
        if std::time::Instant::now() > deadline {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let _ = settled;
    assert_eq!(runtime.state(&ctx, &id).unwrap().try_value().unwrap()["status"], "cancelled");
    (temp, runtime, ctx, id)
}

#[test]
fn cor_x_a_stopped_run_whose_kept_cli_holds_background_work_reads_cancelled_to_the_queue() {
    let (temp, runtime, ctx, id) = stopped_run();
    let status = runtime.execution_status(&ctx, &id).unwrap();
    assert_eq!(
        status.publication_error.as_deref(),
        Some("external_agent_process_tree_cleanup_unconfirmed"),
        "the fixture reproduces pre-6: the worker ended unconfirmed after the Stop settled the run"
    );
    let manifest = fixture_scope_manifest(temp.path());
    let scope = Scope { ctx: &ctx.projects, manifest: &manifest, conversation_id: "conversation_fixture" };
    assert_eq!(
        QueueRunOwner::run_status(&*runtime, &scope, &id, "desktop_agent").unwrap(),
        QueueRunStatus::Cancelled,
        "the journal says cancelled: the queue claim of this run must be releasable"
    );
    runtime.revoke(&id).ok();
}

// ---------------------------------------------------------------- the queue

struct Guard;
impl QueueAdmissionGuard for Guard {}
/// The queue's run owner: the runtime's own answer for the run, in the
/// fixture's scope; the conversation is otherwise idle.
struct Owner {
    runtime: Arc<NativeRuntime>,
    projects: codevalanche_projects::ProjectsContext,
    manifest: Value,
}
impl QueueRunOwner for Owner {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        Ok(Box::new(Guard))
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &Scope<'_>, id: &str, kind: &str) -> ProjectsResult<QueueRunStatus> {
        let scope = Scope { ctx: &self.projects, manifest: &self.manifest, conversation_id: "conversation_fixture" };
        QueueRunOwner::run_status(&*self.runtime, &scope, id, kind)
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(true)
    }
    fn wake(&self, _: &Scope<'_>) {}
}

const CONV: &str = "conv_cor_x";

#[test]
fn cor_x_stop_of_a_queue_started_run_releases_its_claim_and_the_next_send_is_admitted() {
    let (temp, runtime, ctx, run) = stopped_run();
    let mut projects = ctx.projects.clone();
    projects.now = "2026-12-05T16:30:11.000Z".into();
    std::fs::create_dir_all(&projects.home_dir).unwrap();
    let manifest = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"COR-X queue"}))
        .unwrap()["workspace"]
        .clone();
    let owner = Owner { runtime: runtime.clone(), projects: ctx.projects.clone(), manifest: fixture_scope_manifest(temp.path()) };
    let apply = |projects: &mut codevalanche_projects::ProjectsContext, at: &str, mut intent: Value| {
        projects.now = at.into();
        let before = workspace::queue::read(projects, &manifest, CONV).unwrap();
        intent["conversationId"] = json!(CONV);
        intent["expectedGeneration"] = before["queueGeneration"].clone();
        intent["expectedSequence"] = before["sequence"].clone();
        workspace::queue::apply(projects, &manifest, CONV, &intent, &owner)
    };
    let payload = |id: &str, body: &str, at: &str| json!({"id":id,"conversationId":CONV,"body":body,"createdAt":at,"attachments":[],
        "modelId":"opaque/model","reasoningEffort":null,"mode":"write",
        "modelChoice":{"connectionId":"conn","driverId":"anthropic-cli","modelId":"opaque/model","harnessId":"claude-code"}});
    // C0-GATA: a steer refused `run_not_live` goes to the queue; the wakeup
    // claims it and binds it to the run it started.
    apply(&mut projects, "2026-12-05T16:30:11.837Z", json!({"kind":"enqueue","idempotencyKey":"enqueue-c0","priority":"back","payload":payload("c0","C0-GATA","2026-12-05T16:30:11.800Z")})).unwrap();
    let row = workspace::queue::read(&projects, &manifest, CONV).unwrap()["rows"][0]["rowId"].as_str().unwrap().to_owned();
    apply(&mut projects, "2026-12-05T16:30:11.917Z", json!({"kind":"claim","idempotencyKey":"claim-c0","claimantId":"backend-prompt-queue","claimId":"claim-c0","rowId":row})).unwrap();
    apply(&mut projects, "2026-12-05T16:30:11.989Z", json!({"kind":"start_claim","idempotencyKey":"start-c0","claimantId":"backend-prompt-queue","claimId":"claim-c0","serverRunId":run,"serverRunKind":"desktop_agent","rowId":row})).unwrap();
    // Escape: the run's Stop pauses the queue.
    apply(&mut projects, "2026-12-05T16:30:20.290Z", json!({"kind":"pause","idempotencyKey":"pause-stop"})).unwrap();
    // The wakeup after the run's end settles this person's claim: complete,
    // then release on `terminal_status_mismatch` (queue_tick.rs).
    let settle = |kind: &str| json!({"kind":kind,"idempotencyKey":format!("{kind}-c0"),"claimantId":"backend-prompt-queue","claimId":"claim-c0","serverRunId":run,"rowId":row});
    let completed = apply(&mut projects, "2026-12-05T16:30:20.500Z", settle("complete_claim")).unwrap_err();
    assert_eq!(completed.message, "terminal_status_mismatch", "a cancelled run is terminal, not completed: {completed:?}");
    let released = apply(&mut projects, "2026-12-05T16:30:20.510Z", settle("release_claim")).expect("the claim of the stopped run is released");
    assert!(released["snapshot"]["claims"].as_array().unwrap().is_empty(), "{released}");
    // The direct start of the next message (PARTIAL-1, 2.4 s later) contends
    // only with claims (`PromptQueueRunQueue::assert_admissible`): none is left.
    let after = workspace::queue::read(&projects, &manifest, CONV).unwrap();
    assert!(after["claims"].as_array().unwrap().is_empty(), "no claim blocks the next direct start: {after}");
    // Nothing was waiting behind the stopped turn, so no Stop pause is left
    // standing over an empty queue (the queue's own orphan rule).
    assert_ne!(after["dispatchPaused"], true, "{after}");
    // Messages sent right after (PARTIAL-1, QUEUED-1 120 ms and QUEUED-1b
    // 270 ms later) that still reach the queue are dispatched in order: the
    // queue is not paused and nothing holds its head.
    for (id, at) in [("p1", "2026-12-05T16:30:22.798Z"), ("q1", "2026-12-05T16:30:22.918Z"), ("q1b", "2026-12-05T16:30:23.068Z")] {
        apply(&mut projects, at, json!({"kind":"enqueue","idempotencyKey":format!("enqueue-{id}"),"priority":"back","payload":payload(id, id, at)})).unwrap();
    }
    let queued = workspace::queue::read(&projects, &manifest, CONV).unwrap();
    assert_ne!(queued["dispatchPaused"], true, "{queued}");
    let head = queued["rows"][0]["rowId"].as_str().unwrap().to_owned();
    assert_eq!(queued["rows"][0]["payload"]["id"], "p1");
    apply(&mut projects, "2026-12-05T16:30:23.200Z", json!({"kind":"claim","idempotencyKey":"claim-p1","claimantId":"backend-prompt-queue","claimId":"claim-p1","rowId":head}))
        .expect("the head after the Stop is claimable");
    runtime.revoke(&run).ok();
}
