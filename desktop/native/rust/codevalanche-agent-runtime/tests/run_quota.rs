use codevalanche_agent_runtime::runtime::quota;
use serde_json::json;

#[test]
fn redispatch_requires_an_exact_request_and_unchanged_available_effects() {
    let safe = json!({"status":"available","sha256":"a".repeat(64),"fileCount":0,"totalBytes":0});
    let unavailable = json!({"status":"unavailable","reason":"not_observed"});
    let changed = json!({"status":"available","sha256":"b".repeat(64),"fileCount":1,"totalBytes":4});
    assert_eq!(
        quota::resume_policy(false, false, false, true, &safe, &safe),
        "redispatch_same_request"
    );
    assert_eq!(
        quota::resume_policy(false, false, false, true, &safe, &unavailable),
        "user_review_required"
    );
    assert_eq!(
        quota::resume_policy(false, false, false, false, &safe, &safe),
        "user_review_required"
    );
    assert_eq!(
        quota::resume_policy(false, true, false, true, &safe, &safe),
        "user_review_required"
    );
    assert_eq!(
        quota::resume_policy(false, false, true, true, &safe, &safe),
        "user_review_required",
        "partial output alone disallows redispatch"
    );
    assert_eq!(
        quota::resume_policy(false, false, false, true, &safe, &changed),
        "user_review_required",
        "a changed workspace alone disallows redispatch"
    );
    assert_eq!(
        quota::resume_policy(true, true, true, false, &unavailable, &unavailable),
        "continue_exact_inflight"
    );
}

use std::{
    fs,
    path::{Path, PathBuf},
};
const ID: &str = "csq_8b14f604ef3391b1f19af050b4cbbc440dec9b8d";

/// What Node's quota checkpoint writer left on disk at every stage, every fault
/// boundary and for the legacy history, frozen in `tests/fixtures/fn3-quota-oracle`
/// when Node left the product (L9b): a ledger an earlier version wrote must
/// still reopen.
fn oracle_root() -> PathBuf {
    if let Some(path) = std::env::var_os("FN3_QUOTA_ORACLE_ROOT") {
        return path.into();
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-quota-oracle")
}

fn copy_tree(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let out = dst.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &out);
        } else {
            fs::copy(entry.path(), out).unwrap();
        }
    }
}
fn copy_metadata_snapshot(src: &Path, dst: &Path) {
    copy_tree(src, dst);
    // Git cannot store the empty locks/anchors directories present before the
    // first WAL publication. Restore only those in this owned test copy; never
    // rewrite the signed fixture bytes or change the runtime's lock behavior.
    fs::create_dir_all(dst.join("subscription-quota/locks")).unwrap();
    fs::create_dir_all(dst.join("subscription-quota/anchors")).unwrap();
}
fn fixture(stage: &str) -> (tempfile::TempDir, PathBuf, PathBuf) {
    let oracle = oracle_root();
    let test_root =
        PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"));
    let temp = tempfile::Builder::new()
        .prefix("quota-")
        .tempdir_in(test_root)
        .unwrap();
    let snapshot = oracle.join("snapshots").join(stage);
    let metadata = temp.path().join("metadata");
    copy_metadata_snapshot(&snapshot.join("metadata"), &metadata);
    let parent = snapshot
        .join("authority")
        .join("subscription-quota-authority");
    let source = fs::read_dir(parent)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let authority = temp.path().join("authority");
    copy_tree(&source, &authority);
    (temp, metadata, authority)
}
fn checkpoint_dir(metadata: &Path) -> PathBuf {
    metadata.join("subscription-quota/checkpoints").join(ID)
}
#[test]
fn reopens_actual_node_signed_ledger() {
    let (_temp, metadata, authority) = fixture("completed");
    let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
    let state = ledger.read().unwrap().unwrap();
    assert_eq!(state["lifecycle"]["state"], "completed");
    assert_eq!(state["workspaceId"], "synthetic-workspace");
}
#[test]
fn rejects_corrupt_state_and_wrong_authority() {
    let (_temp, metadata, authority) = fixture("paused");
    let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
    let pointer: serde_json::Value = serde_json::from_slice(
        &fs::read(checkpoint_dir(&metadata).join("state-pointer.json")).unwrap(),
    )
    .unwrap();
    fs::write(
        checkpoint_dir(&metadata).join(pointer["state"]["path"].as_str().unwrap()),
        b"forged",
    )
    .unwrap();
    assert!(ledger.read().is_err());
    let (_temp2, metadata2, authority2) = fixture("paused");
    fs::write(
        authority2.join("authority.key"),
        format!("{}\n", "0".repeat(64)),
    )
    .unwrap();
    assert!(
        quota::QuotaLedger::open(&metadata2, &authority2, ID)
            .unwrap()
            .read()
            .is_err()
    );
}
#[test]
fn replays_an_authenticated_interrupted_first_wal() {
    let (_temp, metadata, authority) = fixture("paused");
    let dir = checkpoint_dir(&metadata);
    let event: serde_json::Value = serde_json::from_str(
        fs::read_to_string(dir.join("journal.jsonl"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    let anchor_path = metadata
        .join("subscription-quota/anchors")
        .join(format!("{ID}.jsonl"));
    let anchor: serde_json::Value =
        serde_json::from_str(fs::read_to_string(&anchor_path).unwrap().trim()).unwrap();
    let authority_path = authority.join(format!("{ID}.jsonl"));
    let auth: serde_json::Value =
        serde_json::from_str(fs::read_to_string(&authority_path).unwrap().trim()).unwrap();
    let state_path = dir.join(event["state"]["path"].as_str().unwrap());
    let content = fs::read_to_string(&state_path).unwrap();
    let wal = json!({"format":"codevalanche-workspace-subscription-quota-wal/v1","previousJournalHeadSha256":"0".repeat(64),"stateContent":content,"event":event,"anchor":anchor,"authority":auth});
    fs::write(
        dir.join("transaction.wal.json"),
        serde_json::to_vec_pretty(&wal).unwrap(),
    )
    .unwrap();
    for file in [
        dir.join("journal.jsonl"),
        dir.join("state-pointer.json"),
        anchor_path,
        authority_path,
        state_path,
    ] {
        fs::remove_file(file).unwrap();
    }
    let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
    assert_eq!(
        ledger.read().unwrap().unwrap()["lifecycle"]["state"],
        "paused_quota"
    );
    assert!(!dir.join("transaction.wal.json").exists());
    assert_eq!(
        ledger.read().unwrap().unwrap()["lifecycle"]["state"],
        "paused_quota"
    );
}
#[test]
fn node_generation_lock_is_respected_without_replacing_live_owner() {
    let (_temp, metadata, authority) = fixture("paused");
    let lock = metadata
        .join("subscription-quota/locks")
        .join(format!("{ID}.lock"));
    fs::create_dir(&lock).unwrap();
    let owner = json!({"format":"codevalanche-process-generation-lock/v1","pid":std::process::id(),"processStartFingerprint":codevalanche_projects::recovery::process_fingerprint(std::process::id()).unwrap(),"nonce":"00000000-0000-4000-8000-000000000001","createdAt":"2026-07-15T09:00:00.000Z"});
    fs::write(lock.join("owner.json"), serde_json::to_vec(&owner).unwrap()).unwrap();
    assert!(
        quota::QuotaLedger::open(&metadata, &authority, ID)
            .unwrap()
            .read()
            .is_err()
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&fs::read(lock.join("owner.json")).unwrap())
            .unwrap(),
        owner
    );
}
#[test]
fn quota_lock_publishes_node_owner_directory() {
    let (_temp, metadata, _authority) = fixture("paused");
    let lock = metadata
        .join("subscription-quota/locks")
        .join(format!("{ID}.lock"));
    let guard = quota::QuotaLock::take(&lock).unwrap();
    let owner: serde_json::Value =
        serde_json::from_slice(&fs::read(lock.join("owner.json")).unwrap()).unwrap();
    assert_eq!(owner["format"], "codevalanche-process-generation-lock/v1");
    assert_eq!(owner["pid"], std::process::id());
    drop(guard);
    assert!(!lock.exists());
}

/// A lock folder that could not be deleted when it was released (another program still has a
/// file in it) does not keep this process out until the app restarts; one still held does.
#[test]
fn a_lock_left_behind_by_its_own_release_can_be_taken_again() {
    let (_temp, metadata, _authority) = fixture("paused");
    let lock = metadata
        .join("subscription-quota/locks")
        .join(format!("{ID}.lock"));
    let guard = quota::QuotaLock::take(&lock).unwrap();
    assert!(quota::QuotaLock::take(&lock).is_err(), "still held by this process");
    fs::write(lock.join("in-use"), b"x").unwrap();
    drop(guard);
    assert!(lock.exists(), "the folder could not be deleted");
    drop(quota::QuotaLock::take(&lock).expect("its owner has let it go"));
    assert!(!lock.exists());
}

#[test]
fn claim_start_resume_complete_is_durable_and_prevents_duplicate_claim() {
    let (_temp, metadata, authority) = fixture("paused");
    let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
    let evidence = "synthetic readiness";
    let evidence_hash = codevalanche_agent_control::sha256_text(
        &codevalanche_agent_control::canonical_json(&json!(evidence)),
    );
    let readiness = json!({"format":"codevalanche-workspace-subscription-quota-readiness/v1","provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","subscriptionIdentitySha256":"a".repeat(64),"status":"ready","observedAt":"2026-07-15T10:00:01.000Z","resetAt":"2026-07-15T10:00:00.000Z","evidence":evidence,"evidenceSha256":evidence_hash});
    let now = "2026-07-15T10:00:01.000Z";
    let claimed = ledger.claim(&readiness, now, 30000).unwrap();
    assert_eq!(claimed["lifecycle"]["state"], "claimed");
    assert!(ledger.claim(&readiness, now, 30000).is_err());
    let token = claimed["lifecycle"]["claimToken"].as_str().unwrap();
    assert!(ledger.start("wrong", now).is_err());
    let before_reset = "2026-07-15T09:59:59.999Z";
    assert!(ledger.start(token, before_reset).is_err());
    assert_eq!(
        ledger.start(token, now).unwrap()["lifecycle"]["state"],
        "started"
    );
    assert!(ledger.mark_resumed(token, "early", before_reset).is_err());
    assert_eq!(
        ledger.mark_resumed(token, "dispatch-1", now).unwrap()["lifecycle"]["state"],
        "resumed"
    );
    let terminal = json!({"providerTerminalReceipt":{"stopReason":"end_turn"},"output":{"text":"done"},"effectLedger":{"entries":[]},"toolLedger":{"entries":[]},"continuity":null,"completedAt":now});
    assert_eq!(
        ledger.complete(token, &terminal, now).unwrap()["lifecycle"]["state"],
        "completed"
    );
    assert_eq!(
        quota::QuotaLedger::open(&metadata, &authority, ID)
            .unwrap()
            .read()
            .unwrap()
            .unwrap()["lifecycle"]["state"],
        "completed"
    );
}
#[test]
fn creates_signed_pause_with_exact_request_and_reopens() {
    let root = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"));
    let temp = tempfile::Builder::new()
        .prefix("new-quota-")
        .tempdir_in(root)
        .unwrap();
    let metadata = temp.path().join("metadata");
    let authority = temp.path().join("authority");
    fs::create_dir(&metadata).unwrap();
    fs::create_dir(&authority).unwrap();
    let quota = json!({"provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","resetAt":"2026-07-15T10:00:00.000Z","rateLimitType":"five_hour","observedAt":"2026-07-15T09:00:00.000Z","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null});
    let effect = json!({"status":"available","sha256":"a".repeat(64),"fileCount":0,"totalBytes":0});
    let request = json!({"modelId":"claude:fixture","prompt":"synthetic request","systemInstruction":null,"responseFormat":"text","jsonSchema":null,"reasoningEffort":null,"temperature":null,"maxOutputTokens":null});
    let (ledger, state) = quota::QuotaLedger::pause(
        &metadata,
        &authority,
        "synthetic-workspace",
        "synthetic-run",
        &json!({"prompt":"synthetic request"}),
        &request,
        &quota,
        &effect,
        &effect,
        "2026-07-15T09:00:00.000Z",
    )
    .unwrap();
    assert_eq!(state["lifecycle"]["state"], "paused_quota");
    assert_eq!(state["resumePolicy"], "redispatch_same_request");
    assert_eq!(ledger.read().unwrap().unwrap(), state);
    assert!(
        quota::QuotaLedger::pause(
            &metadata,
            &authority,
            "synthetic-workspace",
            "synthetic-run",
            &json!({"prompt":"synthetic request"}),
            &request,
            &quota,
            &effect,
            &effect,
            "2026-07-15T09:00:00.000Z"
        )
        .is_err()
    );
    fs::remove_file(authority.join("authority.key")).unwrap();
    assert!(
        quota::QuotaLedger::pause(
            &metadata,
            &authority,
            "synthetic-workspace",
            "synthetic-run",
            &json!({"prompt":"synthetic request"}),
            &request,
            &quota,
            &effect,
            &effect,
            "2026-07-15T09:00:00.000Z"
        )
        .is_err()
    );
    assert!(!authority.join("authority.key").exists());
}
#[test]
fn recovery_releases_expired_preboundary_but_marks_dead_dispatched_owner_ambiguous() {
    let (_temp, metadata, authority) = fixture("claimed");
    let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
    assert_eq!(
        ledger.recover("2026-07-15T10:01:00.000Z").unwrap()["lifecycle"]["state"],
        "paused_quota"
    );
    let (_temp2, metadata2, authority2) = fixture("resumed");
    let ledger2 = quota::QuotaLedger::open(&metadata2, &authority2, ID).unwrap();
    let recovered = ledger2.recover("2026-07-15T10:01:00.000Z").unwrap();
    assert_eq!(recovered["lifecycle"]["state"], "ambiguous");
    assert_eq!(
        recovered["lifecycle"]["reason"],
        "crash_after_provider_boundary_without_terminal_receipt"
    );
}
#[test]
fn a_second_quota_hit_after_dispatch_extends_the_same_checkpoint() {
    let (_temp, metadata, authority) = fixture("resumed");
    let quota = json!({"provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","resetAt":"2026-07-15T10:00:00.000Z","rateLimitType":"five_hour","observedAt":"2026-07-15T09:00:00.000Z","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null});
    let effect = json!({"status":"available","sha256":"a".repeat(64),"fileCount":0,"totalBytes":0});
    let request = json!({"modelId":"claude:fixture","prompt":"synthetic request","systemInstruction":null,"responseFormat":"text","jsonSchema":null,"reasoningEffort":null,"temperature":null,"maxOutputTokens":null});
    let (ledger, state) = quota::QuotaLedger::pause(
        &metadata,
        &authority,
        "synthetic-workspace",
        "synthetic-run",
        &json!({"prompt":"synthetic request"}),
        &request,
        &quota,
        &effect,
        &effect,
        "2026-07-15T10:00:02.000Z",
    )
    .unwrap();
    assert_eq!(state["attempts"].as_array().unwrap().len(), 2);
    assert_eq!(state["claimGeneration"], 1);
    assert_eq!(state["lifecycle"]["state"], "paused_quota");
    assert_eq!(ledger.read().unwrap().unwrap(), state);
}
#[test]
fn tampered_wal_is_rejected_before_publishing_any_state() {
    let (_temp, metadata, authority) = fixture("paused");
    let dir = checkpoint_dir(&metadata);
    let event: serde_json::Value = serde_json::from_str(
        fs::read_to_string(dir.join("journal.jsonl"))
            .unwrap()
            .trim(),
    )
    .unwrap();
    let anchor_path = metadata
        .join("subscription-quota/anchors")
        .join(format!("{ID}.jsonl"));
    let mut anchor: serde_json::Value =
        serde_json::from_str(fs::read_to_string(&anchor_path).unwrap().trim()).unwrap();
    anchor["recordedAt"] = json!("2026-01-01T00:00:00.000Z");
    let auth_path = authority.join(format!("{ID}.jsonl"));
    let auth: serde_json::Value =
        serde_json::from_str(fs::read_to_string(&auth_path).unwrap().trim()).unwrap();
    let state_path = dir.join(event["state"]["path"].as_str().unwrap());
    let content = fs::read_to_string(&state_path).unwrap();
    let wal = json!({"format":"codevalanche-workspace-subscription-quota-wal/v1","previousJournalHeadSha256":"0".repeat(64),"stateContent":content,"event":event,"anchor":anchor,"authority":auth});
    fs::write(
        dir.join("transaction.wal.json"),
        serde_json::to_vec(&wal).unwrap(),
    )
    .unwrap();
    for file in [
        dir.join("journal.jsonl"),
        dir.join("state-pointer.json"),
        anchor_path,
        auth_path,
        state_path,
    ] {
        fs::remove_file(file).unwrap();
    }
    let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
    assert!(ledger.read().is_err());
    assert!(!dir.join("state-pointer.json").exists());
    assert!(dir.join("transaction.wal.json").exists());
}

#[test]
fn concurrent_claims_have_exactly_one_winner() {
    let (_temp, metadata, authority) = fixture("paused");
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let evidence = "race";
    let evidence_hash = codevalanche_agent_control::sha256_text(
        &codevalanche_agent_control::canonical_json(&json!(evidence)),
    );
    let readiness = json!({"format":"codevalanche-workspace-subscription-quota-readiness/v1","provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","subscriptionIdentitySha256":"a".repeat(64),"status":"ready","observedAt":"2026-07-15T10:00:01.000Z","resetAt":"2026-07-15T10:00:00.000Z","evidence":evidence,"evidenceSha256":evidence_hash});
    let mut threads = vec![];
    for _ in 0..2 {
        let (m, a, b, r) = (
            metadata.clone(),
            authority.clone(),
            barrier.clone(),
            readiness.clone(),
        );
        threads.push(std::thread::spawn(move || {
            let ledger = quota::QuotaLedger::open(&m, &a, ID).unwrap();
            b.wait();
            ledger.claim(&r, "2026-07-15T10:00:01.000Z", 30000)
        }));
    }
    barrier.wait();
    let wins = threads
        .into_iter()
        .map(|t| t.join().unwrap())
        .filter(|r| r.is_ok())
        .count();
    assert_eq!(wins, 1);
    assert_eq!(
        quota::QuotaLedger::open(&metadata, &authority, ID)
            .unwrap()
            .read()
            .unwrap()
            .unwrap()["lifecycle"]["state"],
        "claimed"
    );
}
#[test]
fn ambiguous_second_pause_does_not_publish_an_unreadable_history() {
    let (_temp, metadata, authority) = fixture("resumed");
    let mut quota = json!({"provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","resetAt":"2026-07-15T10:00:00.000Z","rateLimitType":"five_hour","observedAt":"2026-07-15T09:00:00.000Z","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null});
    quota["partialOutput"] = json!(true);
    let effect = json!({"status":"available","sha256":"a".repeat(64),"fileCount":0,"totalBytes":0});
    let request = json!({"modelId":"claude:fixture","prompt":"synthetic request","systemInstruction":null,"responseFormat":"text","jsonSchema":null,"reasoningEffort":null,"temperature":null,"maxOutputTokens":null});
    assert!(
        quota::QuotaLedger::pause(
            &metadata,
            &authority,
            "synthetic-workspace",
            "synthetic-run",
            &json!({"prompt":"synthetic request"}),
            &request,
            &quota,
            &effect,
            &effect,
            "2026-07-15T10:00:02.000Z"
        )
        .is_err()
    );
    assert_eq!(
        quota::QuotaLedger::open(&metadata, &authority, ID)
            .unwrap()
            .read()
            .unwrap()
            .unwrap()["lifecycle"]["state"],
        "resumed"
    );
}
#[test]
fn recovers_node_wal_at_every_durable_boundary() {
    let oracle = oracle_root();
    let root = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"));
    for boundary in [
        "after_wal_fsync",
        "after_state_object_fsync",
        "after_journal_fsync",
        "after_pointer_rename",
        "after_anchor_fsync",
        "after_authority_fsync",
    ] {
        let temp = tempfile::Builder::new()
            .prefix("wal-fault-")
            .tempdir_in(&root)
            .unwrap();
        let source = oracle.join("faults").join(boundary);
        let metadata = temp.path().join("metadata");
        copy_metadata_snapshot(&source.join("workspace/.creator"), &metadata);
        let authority = temp.path().join("authority");
        let authority_parent = source.join("data/subscription-quota-authority");
        let from = fs::read_dir(authority_parent)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        copy_tree(&from, &authority);
        let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
        let state = ledger
            .read()
            .unwrap_or_else(|e| panic!("{boundary}: {e}"))
            .unwrap();
        assert_eq!(state["lifecycle"]["state"], "paused_quota", "{boundary}");
        assert!(
            !checkpoint_dir(&metadata)
                .join("transaction.wal.json")
                .exists()
        );
    }
}
#[test]
fn readiness_refusals_distinguish_reset_and_claim_state() {
    let (_temp, metadata, authority) = fixture("paused");
    let ledger = quota::QuotaLedger::open(&metadata, &authority, ID).unwrap();
    let evidence = "test";
    let evidence_hash = codevalanche_agent_control::sha256_text(
        &codevalanche_agent_control::canonical_json(&json!(evidence)),
    );
    let mut receipt = json!({"format":"codevalanche-workspace-subscription-quota-readiness/v1","provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","subscriptionIdentitySha256":"a".repeat(64),"status":"ready","observedAt":"2026-07-15T09:59:59.000Z","resetAt":"2026-07-15T10:00:00.000Z","evidence":evidence,"evidenceSha256":evidence_hash});
    assert_eq!(
        ledger
            .claim(&receipt, "2026-07-15T09:59:59.000Z", 30000)
            .unwrap_err(),
        "workspace_subscription_quota_reset_not_reached"
    );
    receipt["observedAt"] = json!("2026-07-15T10:00:01.000Z");
    assert_eq!(
        ledger
            .claim(&receipt, "2026-07-15T10:00:01.000Z", 0)
            .unwrap_err(),
        "workspace_subscription_quota_claim_lease_invalid"
    );
    assert_eq!(
        ledger
            .claim(&receipt, "2026-07-15T10:00:01.000Z", u64::MAX)
            .unwrap_err(),
        "workspace_subscription_quota_claim_lease_invalid"
    );
    ledger
        .claim(&receipt, "2026-07-15T10:00:01.000Z", 30000)
        .unwrap();
    assert_eq!(
        ledger
            .claim(&receipt, "2026-07-15T10:00:01.000Z", 30000)
            .unwrap_err(),
        "workspace_subscription_quota_claim_state_invalid"
    );
}
#[test]
fn unavailable_changed_effect_watermark_requires_review_with_node_reason() {
    let root = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required"));
    let temp = tempfile::Builder::new()
        .prefix("quota-effect-")
        .tempdir_in(root)
        .unwrap();
    let metadata = temp.path().join("metadata");
    let authority = temp.path().join("authority");
    fs::create_dir(&metadata).unwrap();
    fs::create_dir(&authority).unwrap();
    let q = json!({"provider":"anthropic-cli","modelId":"claude:fixture","authRoute":"claude_subscription","resetAt":null,"rateLimitType":null,"observedAt":"2026-07-15T09:00:00.000Z","promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null});
    let changed = json!({"status":"unavailable","reason":"workspace_changed_since_turn_start"});
    let (_, state) = quota::QuotaLedger::pause(
        &metadata,
        &authority,
        "workspace",
        "run",
        &json!({}),
        &json!({"prompt":"x"}),
        &q,
        &changed,
        &changed,
        "2026-07-15T09:00:00.000Z",
    )
    .unwrap();
    assert_eq!(
        state["lifecycle"]["reason"],
        "quota_after_workspace_effect_without_exact_continuation"
    );
}

#[test]
fn node_lock_unknown_file_stays_busy_and_is_not_quarantined() {
    let (_temp, metadata, authority) = fixture("paused");
    let lock = metadata
        .join("subscription-quota/locks")
        .join(format!("{ID}.lock"));
    fs::write(&lock, b"unknown lock bytes").unwrap();
    assert!(
        quota::QuotaLedger::open(&metadata, &authority, ID)
            .unwrap()
            .read()
            .is_err()
    );
    assert_eq!(fs::read(&lock).unwrap(), b"unknown lock bytes");
}
#[test]
fn stale_node_lock_is_quarantined_before_recovery() {
    let (_temp, metadata, authority) = fixture("paused");
    let path = metadata
        .join("subscription-quota/locks")
        .join(format!("{ID}.lock"));
    fs::create_dir(&path).unwrap();
    let nonce = "00000000-0000-4000-8000-000000000001";
    let owner = json!({"format":"codevalanche-process-generation-lock/v1","pid":4294967295u64,"processStartFingerprint":"a".repeat(64),"nonce":nonce,"createdAt":"2026-07-15T09:00:00.000Z"});
    fs::write(path.join("owner.json"), serde_json::to_vec(&owner).unwrap()).unwrap();
    let state = quota::QuotaLedger::open(&metadata, &authority, ID)
        .unwrap()
        .read()
        .unwrap()
        .unwrap();
    assert_eq!(state["lifecycle"]["state"], "paused_quota");
    let quarantine = metadata
        .join("subscription-quota/locks")
        .join(format!("{ID}.lock.stale.{nonce}"));
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(
            &fs::read(quarantine.join("owner.json")).unwrap()
        )
        .unwrap(),
        owner
    );
}
#[test]
fn stored_legacy_request_tags_are_projected_to_current_vocabulary() {
    let legacy = json!({"format":"creator-workspace-subscription-quota-request/v1","logicalRequest":{"format":"creator-desktop-agent-run-quota-request/v1","runId":"run"},"providerRequest":{"prompt":"unchanged"}});
    let projected = quota::canonical_request(&legacy);
    assert_eq!(
        projected["format"],
        "codevalanche-workspace-subscription-quota-request/v1"
    );
    assert_eq!(
        projected["logicalRequest"]["format"],
        "codevalanche-desktop-agent-run-quota-request/v1"
    );
    assert_eq!(projected["providerRequest"], legacy["providerRequest"]);
}

#[test]
fn coordinated_metadata_rollback_cannot_hide_the_authority_history() {
    let (_temp, metadata, authority) = fixture("completed");
    let dir = checkpoint_dir(&metadata);
    let journal = dir.join("journal.jsonl");
    let anchor = metadata
        .join("subscription-quota/anchors")
        .join(format!("{ID}.jsonl"));
    let first_event = fs::read_to_string(&journal)
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_owned();
    let first_anchor = fs::read_to_string(&anchor)
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_owned();
    let event: serde_json::Value = serde_json::from_str(&first_event).unwrap();
    fs::write(&journal, format!("{first_event}\n")).unwrap();
    fs::write(&anchor, format!("{first_anchor}\n")).unwrap();
    fs::write(dir.join("state-pointer.json"),serde_json::to_vec(&json!({"format":"codevalanche-workspace-subscription-quota-pointer/v1","state":event["state"]})).unwrap()).unwrap();
    assert!(
        quota::QuotaLedger::open(&metadata, &authority, ID)
            .unwrap()
            .read()
            .is_err()
    );
}

/// The oracle's `.creator` folders are the recovered ledgers themselves; the
/// repository-wide `.creator/` ignore must not keep them out of git (p16).
#[test]
fn quota_oracle_creator_fixtures_are_not_ignored_by_git() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-quota-oracle");
    for path in ["faults/after_journal_fsync/workspace/.creator/x", "faults/after_pointer_rename/workspace/.creator/quota.json"] {
        let out = std::process::Command::new("git").current_dir(&root).args(["check-ignore", "-q", "--no-index", path]).status().unwrap();
        assert_eq!(out.code(), Some(1), "{path} is ignored by git");
    }
    let other = std::process::Command::new("git").current_dir(&root).args(["check-ignore", "-q", "--no-index", "../../../.creator/x"]).status().unwrap();
    assert_eq!(other.code(), Some(0), "the app's own .creator folder stays ignored");
}
