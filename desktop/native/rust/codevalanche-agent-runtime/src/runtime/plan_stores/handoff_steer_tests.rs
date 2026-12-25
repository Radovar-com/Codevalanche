use super::*;
use crate::runtime::receipts::{ReceiptKey, ReceiptStore};
use codevalanche_agent_control::steer::{body_hash, intent_key};

fn owner() -> SteerOwner {
    SteerOwner {
        tenant_id: "t1".into(),
        user_id: "u1".into(),
        workspace_id: "w1".into(),
        conversation_id: "c1".into(),
    }
}
fn scope(intent: &str) -> Value {
    json!({"tenantId":"t1","userId":"u1","workspaceId":"w1","conversationId":"c1","runId":"r1","intentId":intent})
}
fn receipt(intent: &str, message: &str, harness: &str) -> Value {
    let scope = scope(intent);
    json!({"format":"codevalanche.steer_receipt.v1","scope":scope,"key":intent_key(&scope),"bodySha256":body_hash(message),
        "message":message,"materials":[],"attemptId":"5f0c6a2e-8d4b-4c1a-9e3f-2b7d6a1c0e94","phase":"accepted",
        "createdAt":"2026-10-29T10:00:00.000Z","native":{"harnessId":harness,"acceptedAt":"2026-10-29T10:00:01.000Z"},
        "refusal":null,"projection":"pending"})
}
fn meta(evidence: Vec<String>) -> RunMeta {
    RunMeta {
        destination: json!({"harnessId":"claude","connectionId":"cn","driverId":"d"}),
        native_steer_evidence: evidence,
        native_session_key: Some("b".repeat(64)),
        redacted_session_id: None,
    }
}
fn frame(receipt: &Value, key: &str) -> String {
    json!({"format":STEER_DELIVERED_FORMAT,"source":"claude_cli","runId":"r1","messageId":receipt["scope"]["intentId"],
        "provenance":{"scope":receipt["scope"],"intentKey":receipt["key"],"bodySha256":receipt["bodySha256"],"nativeSessionKey":key}})
    .to_string()
}

struct Pages(Vec<(Vec<Value>, Option<String>)>);
impl SteerReceipts for Pages {
    fn list_accepted(
        &self,
        scope: &Value,
        after: Option<&str>,
    ) -> AgentResult<(Vec<Value>, Option<String>)> {
        assert_eq!(scope["runId"], "r1");
        let index = after.map_or(0, |a| a.parse::<usize>().unwrap());
        Ok(self.0[index].clone())
    }
}

#[test]
fn accepted_receipts_become_steer_messages_across_pages() {
    let first = receipt("i1", "go left", "claude");
    let second = receipt("i2", "go right", "claude");
    let pages = Pages(vec![
        (vec![first.clone()], Some("1".into())),
        (vec![second], None),
    ]);
    let messages = steer_messages(
        &pages,
        &owner(),
        &[("r1".into(), meta(vec![frame(&first, &"c".repeat(64))]))],
    )
    .unwrap();
    assert_eq!(
        messages[0],
        json!({"id":"desktop-run-steer:r1:i1","runId":"r1","role":"user","source":"steer","body":"go left",
            "createdAt":"2026-10-29T10:00:01.000Z","destination":{"harnessId":"claude","connectionId":"cn","driverId":"d"},
            "nativeAccepted":true,"nativeSessionKey":"c".repeat(64),"nativeSessionId":null})
    );
    // No matching evidence: the owning run's verified session.
    assert_eq!(messages[1]["nativeSessionKey"], "b".repeat(64));
}

#[test]
fn foreign_harness_or_conflicting_proof_is_a_binding_mismatch() {
    let codex = Pages(vec![(vec![receipt("i1", "x", "codex")], None)]);
    let error = steer_messages(&codex, &owner(), &[("r1".into(), meta(vec![]))]).unwrap_err();
    assert_eq!(error.code, "steer_handoff_native_binding_mismatch");
    let accepted = receipt("i1", "x", "claude");
    let conflicting = vec![
        frame(&accepted, &"c".repeat(64)),
        frame(&accepted, &"d".repeat(64)),
    ];
    assert_eq!(
        match_session(&conflicting, &accepted).unwrap_err().code,
        "steer_handoff_native_binding_mismatch"
    );
    let codex_source = frame(&accepted, &"c".repeat(64)).replace("claude_cli", "codex_cli");
    assert!(match_session(&[codex_source], &accepted).is_err());
    // Another intent's frame is not this receipt's evidence.
    assert_eq!(
        match_session(
            &[frame(&receipt("i2", "y", "claude"), &"c".repeat(64))],
            &accepted
        )
        .unwrap(),
        None
    );
}

#[test]
fn repeated_cursor_is_invalid() {
    let pages = Pages(vec![(vec![], Some("1".into())), (vec![], Some("1".into()))]);
    let error = steer_messages(&pages, &owner(), &[("r1".into(), meta(vec![]))]).unwrap_err();
    assert_eq!(error.code, "steer_handoff_cursor_invalid");
}

#[test]
fn signed_store_lists_accepted_receipts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let key = || ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap();
    let mut store = ReceiptStore::open(&root, key()).unwrap();
    for (intent, phase) in [("i1", "accepted"), ("i2", "refused")] {
        let mut record = receipt(intent, intent, "claude");
        if phase == "refused" {
            record["phase"] = json!("refused");
            record["native"] = Value::Null;
            record["refusal"] = json!("native_refused");
        }
        store
            .transaction(
                &run_key(&record["scope"]),
                &intent_key(&record["scope"]),
                &mut |_, _| {
                    Ok(ReceiptTransaction {
                        commit: Some(record.clone()),
                        output: Value::Null,
                    })
                },
            )
            .unwrap();
    }
    let authority = Mutex::new(ReceiptAuthority {
        persistence: ReceiptStore::open(&root, key()).unwrap(),
    });
    let pages = ReceiptPages {
        root: &root,
        authority: &authority,
    };
    let messages = steer_messages(&pages, &owner(), &[("r1".into(), meta(vec![]))]).unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["id"], "desktop-run-steer:r1:i1");
    let mut run_scope = scope("x");
    run_scope.as_object_mut().unwrap().remove("intentId");
    assert_eq!(
        pages
            .list_accepted(&run_scope, Some("bad"))
            .unwrap_err()
            .code,
        "steer_cursor_invalid"
    );
    // A receipt signed by another key is refused, not skipped.
    let foreign = Mutex::new(ReceiptAuthority {
        persistence: ReceiptStore::open(
            &root,
            ReceiptKey::new("another-fixture-secret-0123456789abcdef".into()).unwrap(),
        )
        .unwrap(),
    });
    let refused = ReceiptPages {
        root: &root,
        authority: &foreign,
    };
    assert_eq!(
        refused.list_accepted(&run_scope, None).unwrap_err().code,
        "steer_receipt_invalid"
    );
}

#[test]
fn switch_rejects_steer_receipts_from_another_tenant_or_user() {
    for key in ["tenantId", "userId"] {
        let mut foreign = receipt("i1", "other account", "claude");
        foreign["scope"][key] = json!("foreign");
        let pages = Pages(vec![(vec![foreign], None)]);
        let error = steer_messages(&pages, &owner(), &[("r1".into(), meta(vec![]))]).unwrap_err();
        assert_eq!(error.code, "steer_handoff_native_binding_mismatch");
    }
}

/// Given back unread at Stop: the agent never saw it, and it is sent again only by the person.
#[test]
fn a_message_given_back_at_stop_is_not_part_of_the_history() {
    let (kept, returned) = (receipt("i1", "go left", "claude"), receipt("i2", "go right", "claude"));
    let pages = Pages(vec![(vec![kept, returned], None)]);
    let evidence = codevalanche_claude_adapter::steer_withdrawn_envelope("r1", "i2", "2026-10-29T10:00:02.000Z").to_string();
    let another_run = codevalanche_claude_adapter::steer_withdrawn_envelope("r0", "i1", "2026-10-29T10:00:02.000Z").to_string();
    let messages = steer_messages(&pages, &owner(), &[("r1".into(), meta(vec![evidence, another_run]))]).unwrap();
    assert_eq!(messages.iter().map(|m| m["body"].as_str().unwrap()).collect::<Vec<_>>(), ["go left"]);
}
