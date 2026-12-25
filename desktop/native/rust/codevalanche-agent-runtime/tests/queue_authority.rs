// The prompt queue's run-binding authority (`verifyWorkspacePromptQueueRunRequestBinding`,
// the binding schema and the queued start's `start_claim`) over the durable ledger.
use codevalanche_agent_runtime::workspace::{self, queue_authority as qa};
use codevalanche_projects::{registry, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, Ordering},
};
use workspace::ports::{ClaimRecoveryEvidence, QueueRunStatus};

fn fixture() -> (tempfile::TempDir, ProjectsContext, Value) {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must locate owned test storage");
    let t = tempfile::tempdir_in(base).unwrap();
    let c = ProjectsContext {
        storage_root: t.path().join("projects"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    };
    std::fs::create_dir_all(&c.home_dir).unwrap();
    let m = registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({"name":"Queue authority"})).unwrap()["workspace"].clone();
    (t, c, m)
}
#[derive(Default)]
struct Owner {
    start_valid: AtomicBool,
}
struct Guard;
impl workspace::ports::QueueAdmissionGuard for Guard {}
impl workspace::ports::QueueRunOwner for Owner {
    fn admission_guard<'a>(&'a self, _: &workspace::ports::Scope<'_>) -> ProjectsResult<Box<dyn workspace::ports::QueueAdmissionGuard + 'a>> {
        Ok(Box::new(Guard))
    }
    fn occupied(&self, _: &workspace::ports::Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &workspace::ports::Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(QueueRunStatus::Unknown)
    }
    fn recovery_evidence(&self, _: &workspace::ports::Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &workspace::ports::Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(self.start_valid.load(Ordering::SeqCst))
    }
    fn wake(&self, _: &workspace::ports::Scope<'_>) {}
}

fn payload(c: &ProjectsContext, harness: &str) -> Value {
    json!({"id":"prompt-1","conversationId":"default","body":"hello","createdAt":c.now,"attachments":[],
        "modelId":"opaque/model","reasoningEffort":null,"mode":"write",
        "modelChoice":{"connectionId":"conn","driverId":"gemini","modelId":"opaque/model","harnessId":harness}})
}
fn request(c: &ProjectsContext, harness: &str) -> Value {
    json!({"prompt":"hello","displayPrompt":"hello","submittedAt":c.now,"modelId":"opaque/model",
        "modelChoice":{"connectionId":"conn","driverId":"gemini","modelId":"opaque/model","harnessId":harness},
        "mode":"write","attachmentIds":[]})
}
/// Enqueue one row and claim it; returns (snapshot after claim, binding).
fn claimed(c: &ProjectsContext, m: &Value, owner: &Owner, payload: Value) -> (Value, Value) {
    let before = workspace::queue::read(c, m, "default").unwrap();
    let enqueue = json!({"kind":"enqueue","conversationId":"default","expectedGeneration":before["queueGeneration"],
        "expectedSequence":before["sequence"],"idempotencyKey":"enqueue-1","priority":"back","payload":payload});
    let enqueued = workspace::queue::apply(c, m, "default", &enqueue, owner).unwrap();
    let row = enqueued["snapshot"]["rows"][0].clone();
    let claim = json!({"kind":"claim","conversationId":"default","expectedGeneration":enqueued["snapshot"]["queueGeneration"],
        "expectedSequence":enqueued["snapshot"]["sequence"],"idempotencyKey":"claim-1","rowId":row["rowId"],
        "claimId":"claim-a","claimantId":"client-a"});
    let claimed = workspace::queue::apply(c, m, "default", &claim, owner).unwrap();
    let binding = json!({"rowId":row["rowId"],"claimantId":"client-a","claimId":"claim-a","snapshotSha256":row["snapshotSha256"]});
    (claimed["snapshot"].clone(), binding)
}

#[test]
fn queue_binding_schema_is_the_strict_four_field_object() {
    let sha = "a".repeat(64);
    let ok = json!({"snapshotSha256":sha,"claimId":"c","claimantId":"d","rowId":"pqr_1-x"});
    let parsed = qa::parse_run_binding(&ok).unwrap();
    assert_eq!(parsed.as_object().unwrap().keys().collect::<Vec<_>>(), ["rowId", "claimantId", "claimId", "snapshotSha256"]);
    for bad in [
        json!({"rowId":"pqr_","claimantId":"d","claimId":"c","snapshotSha256":sha}),
        json!({"rowId":"row_1","claimantId":"d","claimId":"c","snapshotSha256":sha}),
        json!({"rowId":"pqr_1","claimantId":"","claimId":"c","snapshotSha256":sha}),
        json!({"rowId":"pqr_1","claimantId":"d","claimId":"c","snapshotSha256":"A".repeat(64)}),
        json!({"rowId":"pqr_1","claimantId":"d","claimId":"c","snapshotSha256":sha,"extra":1}),
        json!({"rowId":"pqr_1","claimantId":"d".repeat(201),"claimId":"c","snapshotSha256":sha}),
    ] {
        assert!(qa::parse_run_binding(&bad).is_none(), "{bad}");
    }
    // `JSON.stringify` of the parsed binding, hashed (node -e over the same object).
    assert_eq!(
        qa::start_idempotency_key(&parsed),
        format!("desktop-start:{:x}", <sha2::Sha256 as sha2::Digest>::digest(
            format!(r#"{{"rowId":"pqr_1-x","claimantId":"d","claimId":"c","snapshotSha256":"{sha}"}}"#).as_bytes()))
    );
}

#[test]
fn queue_binding_verifies_only_the_claimed_row_with_exact_bytes() {
    let (_t, c, m) = fixture();
    let owner = Owner::default();
    let (snapshot, binding) = claimed(&c, &m, &owner, payload(&c, "gemini-cli"));
    let req = request(&c, "gemini-cli");
    assert!(qa::verify_run_request_binding(&c, &m, "default", &binding, &req).unwrap());
    // Another claimant, another claim id, other bytes, another prompt.
    for (key, value) in [("claimantId", "client-b"), ("claimId", "claim-b"), ("snapshotSha256", &"0".repeat(64)[..])] {
        let mut other = binding.clone();
        other[key] = json!(value);
        assert!(!qa::snapshot_binds_request(&snapshot, &other, &req), "{key}");
    }
    let mut other_prompt = req.clone();
    other_prompt["prompt"] = json!("other");
    assert!(!qa::snapshot_binds_request(&snapshot, &binding, &other_prompt));
    // A paused queue binds nothing.
    let mut paused = snapshot.clone();
    paused["dispatchPaused"] = json!(true);
    assert!(!qa::snapshot_binds_request(&paused, &binding, &req));
    // No harness on the row's model choice: refused.
    let mut no_harness = snapshot.clone();
    no_harness["claims"][0]["payload"]["modelChoice"].as_object_mut().unwrap().remove("harnessId");
    assert!(!qa::snapshot_binds_request(&no_harness, &binding, &req));
}

#[test]
fn queue_binding_requires_a_versioned_native_permission_for_codex_claude_zcode() {
    let (_t, c, m) = fixture();
    let owner = Owner::default();
    let (snapshot, binding) = claimed(&c, &m, &owner, payload(&c, "codex"));
    // An unversioned codex row has no explicit native permission: refused.
    assert!(!qa::snapshot_binds_request(&snapshot, &binding, &request(&c, "codex")));
    assert!(qa::requires_native_permission_selection(Some("claude-code")));
    assert!(qa::requires_native_permission_selection(Some("zcode")));
    assert!(!qa::requires_native_permission_selection(Some("gemini-cli")));
    assert!(!qa::requires_native_permission_selection(None));
}

#[test]
fn queued_start_claim_binds_the_run_through_the_queue_owner() {
    let (_t, c, m) = fixture();
    let owner = Owner::default();
    let (_, binding) = claimed(&c, &m, &owner, payload(&c, "gemini-cli"));
    let refused = qa::NativeQueueRunBinding;
    let error = workspace::queue_authority::QueueRunBinding::start_claim(&refused, &c, &m, "default", &binding, "run-1", &owner).unwrap_err();
    assert_eq!(error.message, "run_binding_mismatch");
    owner.start_valid.store(true, Ordering::SeqCst);
    let started = qa::start_claim(&c, &m, "default", &binding, "run-1", &owner).unwrap();
    assert!(qa::claim_bound_to_run(&started["snapshot"], &binding, "run-1"));
    assert!(!qa::claim_bound_to_run(&started["snapshot"], &binding, "run-2"));
    // The same start again is the same receipt (idempotent), not a second claim.
    let again = qa::start_claim(&c, &m, "default", &binding, "run-1", &owner).unwrap();
    assert_eq!(again["snapshot"]["claims"], started["snapshot"]["claims"]);
}

/// The dispatcher's own request always answers to the row it was made from,
/// also when the words begin or end with a character that JavaScript and Rust
/// disagree about trimming (a pasted byte order mark, a NEL).
#[test]
fn a_waiting_message_with_an_unusual_edge_character_can_start() {
    for (words, references) in [
        ("hello\n", json!([])),
        ("\u{feff}hello", json!([])),
        ("hello\u{85}", json!([])),
        ("\u{feff}hello", json!(["file://src/a.ts"])),
    ] {
        let (_t, c, m) = fixture();
        let owner = Owner::default();
        let mut row = payload(&c, "gemini-cli");
        row["body"] = json!(words);
        row["displayBody"] = json!(words);
        row["references"] = references;
        let (snapshot, binding) = claimed(&c, &m, &owner, row);
        let request = workspace::queue_dispatch::prepare_claim_recovery(&snapshot["claims"][0], &binding).unwrap();
        assert!(qa::snapshot_binds_request(&snapshot, &binding, &request), "{words:?}: {request}");
        let mut other = request.clone();
        other["displayPrompt"] = json!("other");
        assert!(!qa::snapshot_binds_request(&snapshot, &binding, &other));
    }
}
