// n10-S5 (card S5): the conversation's durable prompt queue, which already
// holds the owner's messages sent while a turn works (the composer hands the
// refused start to it). These pin what 87376c610 already does, as regression
// tests: order of sending, a queue that outlives the process, the two moments
// (received / delivered) and files attached to a queued message.
// Deviation, written in the report: the dispatcher folds plain follow-ups
// typed during one turn into one turn (B7/P5, `queue_coalesce`); these tests
// claim rows one by one and do not decide that rule.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::workspace::{
    self,
    ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
    queue_dispatch,
};
use codevalanche_projects::ProjectsResult;
use std::sync::atomic::{AtomicBool, Ordering};

struct QueueGuard;
impl QueueAdmissionGuard for QueueGuard {}
/// The queue's view of the conversation's runs: busy until the test says not.
#[derive(Default)]
struct Owner {
    occupied: AtomicBool,
}
impl QueueRunOwner for Owner {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        Ok(Box::new(QueueGuard))
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(self.occupied.load(Ordering::SeqCst))
    }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(QueueRunStatus::Completed)
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(true)
    }
    fn wake(&self, _: &Scope<'_>) {}
}

struct World {
    _temp: tempfile::TempDir,
    projects: codevalanche_projects::ProjectsContext,
    manifest: Value,
    owner: Owner,
}
const CONV: &str = "conv_s5";
fn world() -> World {
    let (temp, _rt, ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
    let mut projects = ctx.projects.clone();
    projects.owner_id = "fixture-user".into();
    projects.now = "2026-11-14T14:00:00.000Z".into();
    std::fs::create_dir_all(&projects.home_dir).unwrap();
    let manifest = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"S5 queue"}))
        .unwrap()["workspace"]
        .clone();
    World { _temp: temp, projects, manifest, owner: Owner::default() }
}
fn payload(id: &str, body: &str, at: &str, attachments: Value) -> Value {
    let mut payload = json!({"id":id,"conversationId":CONV,"body":body,"createdAt":at,"attachments":attachments,
        "modelId":"opaque/model","reasoningEffort":null,"mode":"write",
        "modelChoice":{"connectionId":"conn","driverId":"gemini","modelId":"opaque/model","harnessId":"gemini-cli"}});
    if let Some(batch) = payload["attachments"][0]["batchId"].as_str().map(str::to_owned) {
        payload["attachmentBatchId"] = json!(batch);
    }
    payload
}
impl World {
    fn read(&self) -> Value {
        workspace::queue::read(&self.projects, &self.manifest, CONV).unwrap()
    }
    fn apply(&mut self, at: &str, mut intent: Value) -> Value {
        self.projects.now = at.into();
        let before = self.read();
        intent["conversationId"] = json!(CONV);
        intent["expectedGeneration"] = before["queueGeneration"].clone();
        intent["expectedSequence"] = before["sequence"].clone();
        workspace::queue::apply(&self.projects, &self.manifest, CONV, &intent, &self.owner).unwrap()
    }
    /// The owner's message handed to the queue while the conversation works.
    fn send(&mut self, id: &str, body: &str, at: &str, attachments: Value) -> String {
        let out = self.apply(at, json!({"kind":"enqueue","idempotencyKey":format!("enqueue-{id}"),"priority":"back","payload":payload(id, body, at, attachments)}));
        out["snapshot"]["rows"].as_array().unwrap().iter().find(|r| r["payload"]["id"] == id).unwrap()["rowId"].as_str().unwrap().to_owned()
    }
    /// The dispatcher's delivery of the head: claim, then bind it to its run.
    fn deliver_head(&mut self, at: &str, run: &str) -> Value {
        let head = self.read()["rows"][0].clone();
        let row = head["rowId"].as_str().unwrap().to_owned();
        let claim = format!("claim-{row}");
        self.apply(at, json!({"kind":"claim","idempotencyKey":format!("claim-{row}"),"claimantId":"backend-prompt-queue","claimId":claim,"rowId":row}));
        let out = self.apply(at, json!({"kind":"start_claim","idempotencyKey":format!("start-{row}"),"claimantId":"backend-prompt-queue","claimId":claim,"serverRunId":run,"serverRunKind":"desktop_agent","rowId":row}));
        out["snapshot"]["claims"].as_array().unwrap().iter().find(|r| r["rowId"] == row.as_str()).unwrap().clone()
    }
    fn finish(&mut self, at: &str, claimed: &Value) {
        let row = claimed["rowId"].as_str().unwrap();
        self.apply(at, json!({"kind":"complete_claim","idempotencyKey":format!("complete-{row}"),"claimantId":"backend-prompt-queue","claimId":claimed["delivery"]["claimId"],"serverRunId":claimed["delivery"]["serverRunId"],"rowId":row}));
    }
}

#[test]
fn n10_s5_02_two_messages_keep_order() {
    let mut w = world();
    w.owner.occupied.store(true, Ordering::SeqCst);
    let first = w.send("m1", "Primul mesaj", "2026-11-14T14:00:01.000Z", json!([]));
    let second = w.send("m2", "Al doilea mesaj", "2026-11-14T14:00:02.000Z", json!([]));
    let rows: Vec<Value> = w.read()["rows"].as_array().unwrap().iter().map(|r| r["rowId"].clone()).collect();
    assert_eq!(rows, vec![json!(first), json!(second)], "the queue holds them in the order they were sent");
    w.owner.occupied.store(false, Ordering::SeqCst);
    let one = w.deliver_head("2026-11-14T14:01:00.000Z", "run_m1");
    assert_eq!((one["rowId"].as_str(), one["payload"]["body"].as_str()), (Some(first.as_str()), Some("Primul mesaj")));
    w.finish("2026-11-14T14:02:00.000Z", &one);
    let two = w.deliver_head("2026-11-14T14:02:01.000Z", "run_m2");
    assert_eq!((two["rowId"].as_str(), two["payload"]["body"].as_str()), (Some(second.as_str()), Some("Al doilea mesaj")));
}

#[test]
fn n10_s5_03_queue_survives_restart() {
    let mut w = world();
    w.owner.occupied.store(true, Ordering::SeqCst);
    let row = w.send("m1", "Mesaj la coadă", "2026-11-14T14:00:01.000Z", json!([]));
    // A restart: nothing in memory survives; a new context reads the folder.
    let reopened = codevalanche_projects::ProjectsContext { now: "2026-11-14T15:00:00.000Z".into(), ..w.projects.clone() };
    let after = workspace::queue::read(&reopened, &w.manifest, CONV).unwrap();
    assert_eq!(after["rows"][0]["rowId"], json!(row));
    assert_eq!(after["rows"][0]["payload"]["body"], "Mesaj la coadă");
    w.projects = reopened;
    w.owner.occupied.store(false, Ordering::SeqCst);
    let delivered = w.deliver_head("2026-11-14T15:00:01.000Z", "run_after_restart");
    assert_eq!((delivered["rowId"].as_str(), delivered["delivery"]["serverRunId"].as_str()), (Some(row.as_str()), Some("run_after_restart")));
}

#[test]
fn n10_s5_06_received_and_delivered_are_recorded() {
    let mut w = world();
    w.owner.occupied.store(true, Ordering::SeqCst);
    w.send("m1", "Mesaj", "2026-11-14T14:00:01.000Z", json!([]));
    let queued = w.read()["rows"][0].clone();
    assert_eq!(queued["createdAt"], "2026-11-14T14:00:01.000Z", "received");
    assert!(queued["delivery"]["startedAt"].is_null(), "not delivered yet");
    w.owner.occupied.store(false, Ordering::SeqCst);
    let delivered = w.deliver_head("2026-11-14T14:05:00.000Z", "run_m1");
    let received = delivered["createdAt"].as_str().unwrap();
    let handed = delivered["delivery"]["startedAt"].as_str().unwrap();
    assert_eq!((received, handed), ("2026-11-14T14:00:01.000Z", "2026-11-14T14:05:00.000Z"));
    assert!(received < handed, "received before delivered");
}

#[test]
fn n10_s5_07_message_with_attachments_is_queued() {
    let mut w = world();
    w.owner.occupied.store(true, Ordering::SeqCst);
    let file = json!([{"localId":"l1","id":"att_1","batchId":"b1","fileName":"plan.pdf","mimeType":"application/pdf","sizeBytes":10,"kind":"document","previewUrl":null,"status":"ready","error":null}]);
    w.send("m1", "Vezi fișierul", "2026-11-14T14:00:01.000Z", file);
    let row = w.read()["rows"][0].clone();
    assert_eq!(row["payload"]["attachments"][0]["id"], "att_1", "queued with its file");
    // The request the dispatcher starts the turn with still names the file.
    let request = queue_dispatch::prepare_dispatch(&row).unwrap();
    assert_eq!(request["attachmentIds"], json!(["att_1"]));
    assert_eq!(request["attachmentBatchId"], "b1");
}
