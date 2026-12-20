use codevalanche_agent_control::replay;
use serde_json::{json, Value};

fn row(id: &str, delivery: Value) -> Value {
    json!({"rowId":id,"revision":1,"actor":"user","createdAt":"2026-10-10T00:00:00.000Z",
      "updatedAt":"2026-10-10T00:00:00.000Z","snapshotSha256":"a".repeat(64),
      "idempotencyKey":id,"payload":{"id":id,"body":"the person's exact words"},"delivery":delivery})
}
fn queue(intent: Value, status: &str) -> Value {
    replay(
        &json!({"op":"queue_reduce","document":{"conversationId":"conv","queueGeneration":"pqg_0","dispatchPaused":false,
      "rows":[row("pqr_head", json!({"state":"claimed","claimId":"claim","claimantId":"renderer","claimedAt":"2026-10-10T00:00:00.000Z","leaseExpiresAt":"2026-10-10T00:01:00.000Z","startedAt":"2026-10-10T00:00:01.000Z","serverRunId":"run","serverRunKind":"desktop_agent"})),row("pqr_next",json!({"state":"pending"}))]},
      "intent":intent,"now":"2026-10-10T00:02:00.000Z","authoritativeRunStatus":status}),
    )
}
#[test]
fn batch_rotates_three_scopes_and_rejects_duplicates() {
    assert_eq!(
        replay(&json!({"op":"queue_batch","keys":["d","a","c","e","b"],"afterKey":"c"})),
        json!({"ok":true,"selected":["d","e","a"],"lastKey":"a"})
    );
    assert_eq!(
        replay(&json!({"op":"queue_batch","keys":["a","a"]})),
        json!({"ok":false,"error":"queue_dispatch_duplicate_scope"})
    );
}
#[test]
fn cancelled_claim_consumes_only_its_row_and_pauses_followups() {
    let result = queue(
        json!({"kind":"release_claim","rowId":"pqr_head","actor":"user","claimantId":"renderer","claimId":"claim","serverRunId":"run"}),
        "cancelled",
    );
    assert_eq!(result["ok"], true);
    assert_eq!(result["document"]["rows"].as_array().unwrap().len(), 1);
    assert_eq!(result["document"]["rows"][0]["rowId"], "pqr_next");
    assert_eq!(result["document"]["dispatchPaused"], true);
    assert_eq!(result["document"]["queueGeneration"], "pqg_0");
}
#[test]
fn foreign_actor_and_unknown_status_cannot_settle_a_claim() {
    let intent = json!({"kind":"complete_claim","rowId":"pqr_head","actor":"other","claimantId":"renderer","claimId":"claim","serverRunId":"run"});
    assert_eq!(
        queue(intent, "completed"),
        json!({"ok":false,"error":"claim_not_owned"})
    );
    assert_eq!(
        queue(
            json!({"kind":"release_claim","rowId":"pqr_head","actor":"user","claimantId":"renderer","claimId":"claim","serverRunId":"run"}),
            "unknown"
        ),
        json!({"ok":false,"error":"run_not_terminal"})
    );
}
#[test]
fn moving_a_pending_row_leaves_the_claimed_slot_and_payloads_intact() {
    let first = row("pqr_first", json!({"state":"pending"}));
    let held = row("pqr_held", json!({"state":"claimed","claimId":"claim","claimantId":"renderer","claimedAt":"2026-10-10T00:00:00.000Z","leaseExpiresAt":"2026-10-10T00:01:00.000Z"}));
    let last = row("pqr_last", json!({"state":"pending"}));
    let result = replay(&json!({
        "op":"queue_reduce",
        "document":{"conversationId":"conv","queueGeneration":"pqg_0","dispatchPaused":false,"rows":[first,held,last]},
        "intent":{"kind":"move","rowId":"pqr_last","targetIndex":0,"actor":"user"},
        "now":"2026-10-10T00:00:10.000Z"
    }));
    assert_eq!(result["ok"], true);
    assert_eq!(result["document"]["rows"], json!([last, held, first]));
}
#[test]
fn question_choices_render_in_question_order_and_reject_unknown_ids() {
    let question = json!({"id":"q","prompt":"Choose storage","allowOther":true,"multiSelect":false,"options":[{"id":"a","label":"SQLite"}]});
    assert_eq!(
        replay(
            &json!({"op":"question_answer_text","resume":{"requestId":"req","questions":[question.clone()],"answers":{"q":{"selectedOptionIds":["a"],"freeText":" local "}}},"errorPrefix":"codex"})
        ),
        json!({"ok":true,"text":"Choose storage: SQLite; local"})
    );
    assert_eq!(
        replay(
            &json!({"op":"question_valid_answers","questions":[question],"answers":{"q":{"selectedOptionIds":["unknown"]}}})
        ),
        json!({"valid":false})
    );
}
#[test]
fn stop_latches_answer_at_abort_and_never_retroactively_keeps_an_answer() {
    assert_eq!(
        replay(
            &json!({"op":"answered_stop","preAborted":false,"steps":[{"answer":false,"stop":true,"abort":true},{"answer":true,"stop":true,"read":true}]})
        ),
        json!({"reads":[false],"noted":false,"followerAborted":false})
    );
    assert_eq!(
        replay(
            &json!({"op":"answered_stop","preAborted":false,"steps":[{"answer":true,"stop":true,"abort":true},{"answer":false,"stop":false,"read":true}]})
        ),
        json!({"reads":[true],"noted":true,"followerAborted":false})
    );
}
#[test]
fn dispatching_steer_is_never_fresh_again_after_json_restart() {
    let scope = json!({"tenantId":"tenant","userId":"user","workspaceId":"ws","conversationId":"conv","runId":"run","intentId":"intent"});
    let result = replay(
        &json!({"op":"steer","scope":scope,"message":"  Exact\n🔒\u{0000}  ","now":"2026-10-10T00:00:00.000Z","attemptId":"12345678-1234-4234-8234-123456789abc","steps":[{"kind":"claim"},{"kind":"restart"},{"kind":"claim"},{"kind":"claim","message":"changed"}]}),
    );
    assert_eq!(result["results"][0]["fresh"], true);
    assert_eq!(result["results"][1]["fresh"], false);
    assert_eq!(result["results"][1]["receipt"]["phase"], "dispatching");
    assert_eq!(
        result["results"][2]["error"],
        "steer_message_identity_conflict"
    );
}
