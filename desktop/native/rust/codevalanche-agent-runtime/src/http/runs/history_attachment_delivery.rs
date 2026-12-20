use crate::runtime::{
    accepted_material::{delivery_evidence, input_digest, normalize_identity},
    plan_stores::handoff_materials::matches_receipt,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const CHECKPOINT: &str = "codevalanche.attachment_manifest_checkpoint.v1";

fn artifact(event: &Value) -> Option<&str> {
    let payload = &event["payload"];
    if event["kind"] == "evidence.added"
        && payload["kind"] == "artifact"
        && payload["capabilityId"] == "external_agent.run"
    {
        return payload["content"].as_str();
    }
    None
}

pub(super) fn receipt_events(events: Vec<Value>) -> Option<Vec<Value>> {
    if !events
        .iter()
        .filter_map(artifact)
        .any(|content| content.contains(CHECKPOINT))
    {
        return None;
    }
    Some(
        events
            .into_iter()
            .filter(|event| match event["kind"].as_str() {
                Some("run.started") => true,
                Some("tool.requested") => event["payload"]["capabilityId"] == "external_agent.run",
                _ => artifact(event).is_some_and(|content| {
                    content.contains(CHECKPOINT)
                        || content.contains("codevalanche.native_attachments.delivered.v1")
                }),
            })
            .collect(),
    )
}

pub(super) fn confirmed_references(
    run_id: &str,
    events: Vec<Value>,
    verify: &dyn Fn(&Value) -> bool,
) -> Option<Value> {
    let start = &events.iter().find(|event| event["kind"] == "run.started")?["payload"];
    let mut references = Vec::new();
    for (index, event) in events.iter().enumerate() {
        let Some(signed) = artifact(event)
            .filter(|content| content.contains(CHECKPOINT))
            .and_then(|content| serde_json::from_str::<Value>(content).ok())
        else {
            continue;
        };
        let checkpoint = &signed["checkpoint"];
        let snapshot = &checkpoint["snapshot"];
        let scope = &snapshot["scope"];
        let payload = &event["payload"];
        if checkpoint["format"] != CHECKPOINT
            || checkpoint["phase"] != "delivered"
            || event["runId"] != run_id
            || scope["runId"] != run_id
            || scope["messageId"] != payload["toolCallId"]
            || checkpoint["actorId"] != start["actor"]["id"]
            || scope["userId"] != start["actor"]["id"]
            || scope["workspaceId"] != start["workspace"]["id"]
            || scope["conversationId"] != start["workspace"]["conversationId"]
            || checkpoint["workspaceRootRef"] != start["workspace"]["rootRef"]
            || !matches_receipt(snapshot)
        {
            continue;
        }
        let related = |previous: &Value| {
            previous["runId"] == run_id
                && previous["payload"]["toolCallId"] == payload["toolCallId"]
                && previous["payload"]["providerId"] == payload["providerId"]
        };
        let Some(request) = events[..index]
            .iter()
            .rev()
            .find(|previous| previous["kind"] == "tool.requested" && related(previous))
        else {
            continue;
        };
        let input = &request["payload"]["input"];
        let Ok(identity) = normalize_identity(input) else {
            continue;
        };
        let files = snapshot["attachments"]
            .as_array()
            .expect("checked by matches_receipt");
        if scope["batchId"] != identity.batch_id
            || !files
                .iter()
                .map(|file| file["id"].as_str())
                .eq(identity.ids.iter().map(|id| Some(id.as_str())))
            || checkpoint["requestedInputDigest"] != input_digest(input)
        {
            continue;
        }
        let delivery = delivery_evidence(snapshot, true);
        let digest = format!("{:x}", Sha256::digest(delivery.as_bytes()));
        if checkpoint["deliveryEvidenceDigest"] != digest
            || !events[..index]
                .iter()
                .any(|previous| related(previous) && artifact(previous) == Some(delivery.as_str()))
            || !verify(&signed)
        {
            continue;
        }
        for file in files {
            let reference = json!({"id":file["id"],"batchId":file["batchId"]});
            if !references.contains(&reference) {
                references.push(reference);
            }
        }
    }
    (!references.is_empty()).then(|| Value::Array(references))
}
