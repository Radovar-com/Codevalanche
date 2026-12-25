use super::*;

fn identity() -> MaterialIdentity {
    MaterialIdentity {
        tenant_id: "t1".into(),
        user_id: "u1".into(),
        workspace_id: "w1".into(),
        conversation_id: "c1".into(),
        workspace_root_ref: "local:/w".into(),
    }
}
fn input() -> Value {
    json!({"prompt":"hi","attachmentBatchId":"b1","attachmentIds":["a1"]})
}
fn start() -> Value {
    json!({"kind":"run.started","payload":{"actor":{"id":"u1"},"workspace":{"id":"w1","conversationId":"c1","rootRef":"local:/w"},
        "engine":{"modelChoice":{"driverId":"d","modelId":"m","connectionId":"cn","harnessId":"claude"}}}})
}
fn request() -> Value {
    json!({"kind":"tool.requested","payload":{"toolCallId":"tc1","capabilityId":"external_agent.run","providerId":"p","input":input()}})
}
fn outcome(kind: &str) -> Value {
    json!({"kind":kind,"payload":{"toolCallId":"tc1"}})
}
fn snapshot() -> Value {
    let scope = json!({"tenantId":"t1","userId":"u1","workspaceId":"w1","conversationId":"c1","runId":"r1","messageId":"tc1",
        "batchId":"b1","driverId":"d","modelId":"m","connectionId":"cn","harnessId":"claude","harnessConnectionId":null});
    let attachments = json!([{"id":"a1","batchId":"b1","fileName":"x.png","mimeType":"image/png","kind":"image","sizeBytes":3,"sha256":"a".repeat(64)}]);
    let mut snapshot = json!({"format":"codevalanche.accepted_attachments.v1","scope":scope,"attachments":attachments});
    snapshot["digest"] = json!(sha(codevalanche_projects::fs::json_stringify(
        &snapshot, false
    )));
    snapshot
}
fn evidence(content: &str) -> Value {
    json!({"kind":"evidence.added","payload":{"kind":"artifact","capabilityId":"external_agent.run","toolCallId":"tc1","providerId":"p","content":content}})
}
fn checkpoint(phase: &str) -> Value {
    let mut checkpoint = json!({"format":"codevalanche.attachment_manifest_checkpoint.v1","snapshot":snapshot(),"actorId":"u1",
        "workspaceRootRef":"local:/w","requestedInputDigest":input_digest(&input()),"phase":phase});
    if phase == "delivered" {
        checkpoint["deliveryEvidenceDigest"] = json!(sha("native-ack"));
        checkpoint["observedAt"] = json!("2026-10-29T10:00:00.000Z");
    }
    evidence(&json!({"checkpoint":checkpoint,"proof":"fixture"}).to_string())
}
fn run(events: Vec<Value>, verified: bool) -> Value {
    read(
        &identity(),
        true,
        &["r1".into(), "r1".into()],
        &|_| Ok(RunLog::Clean(events.clone())),
        &|_| verified,
    )
    .unwrap()
}
fn reasons(result: &Value) -> Vec<&str> {
    result["issues"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["reason"].as_str().unwrap())
        .collect()
}

#[test]
fn verified_delivered_manifest_becomes_a_record() {
    let result = run(
        vec![
            start(),
            request(),
            checkpoint("prepared"),
            evidence("native-ack"),
            checkpoint("delivered"),
            outcome("tool.resolved"),
        ],
        true,
    );
    assert_eq!(reasons(&result), Vec::<&str>::new());
    let record = &result["records"][0];
    assert_eq!(result["records"].as_array().unwrap().len(), 1);
    assert_eq!(record["toolCallId"], "tc1");
    assert_eq!(record["canonicalPrompt"], "hi");
    assert_eq!(record["acceptedAt"], "2026-10-29T10:00:00.000Z");
    assert_eq!(record["snapshot"]["digest"], snapshot()["digest"]);
    assert_eq!(record["receipt"]["evidence"], "verified-native-ledger");
    assert_eq!(record["receipt"]["scope"]["runId"], "r1");
    let keys: Vec<_> = record.as_object().unwrap().keys().cloned().collect();
    assert_eq!(
        keys,
        [
            "snapshot",
            "receipt",
            "acceptedAt",
            "canonicalPrompt",
            "toolCallId"
        ]
    );
}

#[test]
fn delivery_without_its_native_evidence_is_missing_proof() {
    let result = run(
        vec![
            start(),
            request(),
            checkpoint("prepared"),
            checkpoint("delivered"),
            outcome("tool.resolved"),
        ],
        true,
    );
    assert_eq!(
        reasons(&result),
        [
            "attachment_delivery_proof_missing",
            "attachment_delivery_unconfirmed"
        ]
    );
}

#[test]
fn prepared_but_not_delivered_is_unconfirmed() {
    let result = run(
        vec![
            start(),
            request(),
            checkpoint("prepared"),
            outcome("tool.resolved"),
        ],
        true,
    );
    assert!(result["records"].as_array().unwrap().is_empty());
    assert_eq!(
        result["issues"],
        json!([{"runId":"r1","messageId":"tc1","reason":"attachment_delivery_unconfirmed"}])
    );
}

#[test]
fn failed_request_without_manifest_is_refused() {
    assert_eq!(
        reasons(&run(vec![start(), request(), outcome("tool.failed")], true)),
        ["attachment_request_refused"]
    );
    assert_eq!(
        reasons(&run(
            vec![start(), request(), outcome("tool.resolved")],
            true
        )),
        ["attachment_manifest_unavailable"]
    );
    assert_eq!(
        reasons(&run(vec![start(), request()], true)),
        ["attachment_request_pending"]
    );
}

#[test]
fn unverified_proof_or_tampered_material_is_reported() {
    assert_eq!(
        reasons(&run(
            vec![start(), request(), checkpoint("prepared")],
            false
        )),
        [
            "attachment_manifest_proof_invalid",
            "attachment_request_pending"
        ]
    );
    let mut tampered = snapshot();
    tampered["attachments"][0]["sizeBytes"] = json!(4);
    let mut event = checkpoint("prepared");
    let mut signed: Value =
        serde_json::from_str(event["payload"]["content"].as_str().unwrap()).unwrap();
    signed["checkpoint"]["snapshot"] = tampered;
    event["payload"]["content"] = json!(signed.to_string());
    assert_eq!(
        reasons(&run(vec![start(), request(), event], true)),
        [
            "attachment_manifest_material_invalid",
            "attachment_request_pending"
        ]
    );
}

#[test]
fn foreign_run_is_skipped() {
    let mut foreign = start();
    foreign["payload"]["workspace"]["conversationId"] = json!("other");
    let result = run(vec![foreign, request(), outcome("tool.failed")], true);
    assert_eq!(result, json!({"records":[],"issues":[]}));
}

#[test]
fn unverified_journal_and_authorization() {
    let read_with = |log: fn() -> RunLog| {
        read(&identity(), true, &["r1".into()], &|_| Ok(log()), &|_| true).unwrap()
    };
    assert_eq!(
        read_with(|| RunLog::Unverified { has_events: true })["issues"],
        json!([{"runId":"r1","messageId":null,"reason":"attachment_history_journal_unverified"}])
    );
    assert_eq!(
        read_with(|| RunLog::Unverified { has_events: false })["issues"],
        json!([])
    );
    assert_eq!(read_with(|| RunLog::Missing)["issues"], json!([]));
    let refused = read(
        &identity(),
        false,
        &["r1".into()],
        &|_| panic!("not read"),
        &|_| true,
    )
    .unwrap();
    assert_eq!(
        refused,
        json!({"records":[],"issues":[{"runId":"","messageId":null,"reason":"attachment_history_not_authorized"}]})
    );
}

#[test]
fn material_history_uses_the_final_outcome_and_all_matching_evidence_in_the_same_read() {
    let mut events = vec![start(), request(), checkpoint("prepared"), checkpoint("delivered")];
    assert_eq!(reasons(&run(events.clone(), true)), ["attachment_request_pending", "attachment_delivery_unconfirmed"]);
    events.push(outcome("tool.failed"));
    assert_eq!(reasons(&run(events.clone(), true)), ["attachment_request_failed", "attachment_delivery_unconfirmed"]);
    events.push(outcome("tool.resolved"));
    let mut unrelated = evidence("native-ack");
    unrelated["payload"]["capabilityId"] = json!("another.tool");
    events.push(unrelated);
    assert_eq!(reasons(&run(events.clone(), true)), ["attachment_delivery_proof_missing", "attachment_delivery_unconfirmed"]);
    // Only checkpoints must be artifacts. A later matching acknowledgement may be text.
    let mut late = evidence("native-ack");
    late["payload"]["kind"] = json!("text");
    events.push(late);
    let accepted = run(events.clone(), true);
    assert_eq!(accepted["records"].as_array().unwrap().len(), 1);
    assert_eq!(accepted["issues"], json!([]));
    let mut replacement = request();
    replacement["payload"]["providerId"] = json!("different");
    events.push(replacement);
    assert_eq!(run(events, true)["records"], json!([]));
}

/// The same events, sent on "Automatic": the choice and the bound scope name no model.
fn on_automatic(event: Value) -> Value {
    let mut event = event;
    if event["kind"] == "run.started" {
        event["payload"]["engine"]["modelChoice"] = json!({"kind":"agent_default","driverId":"d","connectionId":"cn","harnessId":"claude"});
    }
    if let Some(mut signed) = event["payload"]["content"].as_str().and_then(|c| serde_json::from_str::<Value>(c).ok()) {
        let mut snapshot = signed["checkpoint"]["snapshot"].take();
        snapshot["scope"]["modelId"] = Value::Null;
        snapshot.as_object_mut().unwrap().remove("digest");
        snapshot["digest"] = json!(sha(codevalanche_projects::fs::json_stringify(&snapshot, false)));
        signed["checkpoint"]["snapshot"] = snapshot;
        event["payload"]["content"] = json!(signed.to_string());
    }
    event
}
#[test]
fn a_file_delivered_on_automatic_is_a_record_and_belongs_to_no_named_model() {
    let events = || vec![start(), request(), checkpoint("prepared"), evidence("native-ack"), checkpoint("delivered"), outcome("tool.resolved")];
    let automatic = run(events().into_iter().map(on_automatic).collect(), true);
    assert_eq!(automatic["records"].as_array().unwrap().len(), 1, "{automatic}");
    assert!(reasons(&automatic).is_empty(), "{automatic}");
    // The files of a run on a named model are not the ones of "Automatic", nor the reverse.
    for mixed in [0, 2] {
        let mut events = events();
        for (at, event) in events.iter_mut().enumerate() {
            if (at == 0) == (mixed == 0) {
                *event = on_automatic(event.take());
            }
        }
        let refused = run(events, true);
        assert!(refused["records"].as_array().unwrap().is_empty(), "{refused}");
        assert!(reasons(&refused).contains(&"attachment_manifest_proof_invalid"), "{refused}");
    }
}
