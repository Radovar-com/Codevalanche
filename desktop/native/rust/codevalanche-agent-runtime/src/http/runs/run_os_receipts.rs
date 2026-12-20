//! The retained read receipt set describes only what this observation collected.
use crate::{
    projection::{array, js_trim, text},
    AgentError, AgentResult,
};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
fn add(set: &mut BTreeSet<String>, value: &Value) {
    if let Some(s) = value.as_str().map(js_trim).filter(|s| !s.is_empty()) {
        set.insert(s.into());
    }
}
/// JS `undefined` in a `Set<string>`: `[...set].sort()` places it last and
/// `JSON.stringify` writes it as `null`.
const UNDEFINED: &str = "\u{0}codevalanche:undefined";
/// `set.add(value)` without the reader's trim (a state field added as is).
fn raw(set: &mut BTreeSet<String>, value: &Value) {
    set.insert(match value {
        Value::String(s) => s.clone(),
        Value::Null => UNDEFINED.into(),
        other => crate::projection::js_string(other),
    });
}
fn inputs(
    files: &mut BTreeSet<String>,
    searches: &mut BTreeSet<String>,
    commands: &mut BTreeSet<String>,
    value: &Value,
) {
    add(files, &value["relativePath"]);
    add(searches, &value["query"]);
    add(commands, &value["command"]);
}
fn list(set: BTreeSet<String>) -> Value {
    if set.is_empty() {
        Value::Null
    } else {
        let undefined = set.contains(UNDEFINED);
        let mut values: Vec<_> = set.into_iter().filter(|v| v != UNDEFINED).collect();
        values.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let mut values: Vec<Value> = values.into_iter().map(Value::String).collect();
        if undefined {
            values.push(Value::Null);
        }
        Value::Array(values)
    }
}
fn permission(state: &Value) -> &'static str {
    let permissions = if array(&state["effectivePermissions"]).is_empty() {
        array(&state["permissionSnapshot"])
    } else {
        array(&state["effectivePermissions"])
    };
    if permissions
        .iter()
        .any(|p| p["scope"] == "terminal.exec" && p["grant"] != "deny")
    {
        "full"
    } else if permissions
        .iter()
        .any(|p| p["scope"] == "fs.write" && matches!(text(&p["grant"]), "auto" | "batch"))
    {
        "edit"
    } else if permissions
        .iter()
        .any(|p| matches!(text(&p["scope"]), "fs.write" | "remote.execute"))
    {
        "ask"
    } else if permissions
        .iter()
        .any(|p| matches!(text(&p["scope"]), "fs.read" | "model.invoke"))
    {
        "plan"
    } else {
        "unknown"
    }
}
fn uri(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
fn fingerprint(value: &str) -> String {
    let mut lanes = [0x811c9dc5u32, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
    for unit in value.encode_utf16() {
        for (index, lane) in lanes.iter_mut().enumerate() {
            *lane = (*lane ^ unit as u32 ^ (index as u32 * 0x45d9f3b)).wrapping_mul(0x01000193);
        }
    }
    lanes.iter().map(|lane| format!("{lane:08x}")).collect()
}
fn receipt(
    run: &str,
    kind: &str,
    at: &str,
    generation: &str,
    status: &str,
    reason: Option<&str>,
    fields: Value,
) -> Value {
    let mut body = json!({"runId":run,"kind":kind,"generatedAt":at,"availability":{"status":status,"reason":reason},"source":if status=="available"{"codevalanche_run_context"}else{"not_collected"}});
    for (key, value) in fields.as_object().unwrap() {
        body[key] = value.clone();
    }
    let hash = fingerprint(&codevalanche_projects::fs::json_stringify(&body, false));
    let mut result = Map::new();
    result.insert(
        "receiptId".into(),
        json!(format!("{kind}:{run}:{}:{hash}", uri(generation))),
    );
    for (key, value) in body.as_object().unwrap() {
        result.insert(key.clone(), value.clone());
    }
    Value::Object(result)
}
pub(super) fn build(
    state: &Value,
    events: &[Value],
    run: &str,
    workspace: &str,
    conversation: &str,
    at: &str,
) -> AgentResult<Value> {
    let latest = events.iter().max_by_key(|e| e["seq"].as_u64().unwrap_or(0));
    let generation = format!(
        "{run}:{}:{}",
        latest.map(|e| e["seq"].as_u64().unwrap_or(0)).unwrap_or(0),
        latest
            .and_then(|e| e["ts"].as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(at)
    );
    if generation.encode_utf16().count() > 128
        || generation.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    {
        return Err(AgentError::new(
            500,
            "receipt_generation_id_required",
            "receipt_generation_id_required",
        ));
    }
    let mut files = BTreeSet::new();
    let mut searches = BTreeSet::new();
    let mut commands = BTreeSet::new();
    let mut approvals = BTreeSet::new();
    let mut capabilities = BTreeSet::new();
    for p in array(&state["pendingApprovalIds"]) {
        raw(&mut approvals, p);
    }
    for tool in array(&state["toolCalls"]) {
        raw(&mut capabilities, &tool["capabilityId"]);
        inputs(&mut files, &mut searches, &mut commands, &tool["input"]);
    }
    for decision in array(&state["externalDiffDecisions"]) {
        raw(&mut approvals, &decision["approvalId"]);
        for p in array(&decision["changedPaths"]) {
            raw(&mut files, p);
        }
    }
    for event in events {
        let p = &event["payload"];
        add(&mut capabilities, &p["capabilityId"]);
        add(&mut approvals, &p["approvalId"]);
        inputs(&mut files, &mut searches, &mut commands, &p["input"]);
    }
    let files = list(files);
    let searches = list(searches);
    let commands = list(commands);
    let approvals = list(approvals);
    let capabilities = list(capabilities);
    let model = state["engine"]["selectedModelId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            events
                .iter()
                .find(|e| e["kind"] == "run.started")
                .and_then(|e| e["payload"]["engine"]["selectedModelId"].as_str())
        });
    let known_model = state["engine"]["selectedModelId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or(model);
    Ok(json!({"runId":run,"generatedAt":at,
     "context":receipt(run,"context",at,&generation,if files.is_null()&&searches.is_null()&&commands.is_null(){"placeholder"}else{"available"},if files.is_null()&&searches.is_null()&&commands.is_null(){Some("not_collected")}else{None},json!({"workspaceId":workspace,"conversationId":conversation,"filesUsed":files,"searches":searches,"commands":commands,"tokenPercent":null,"omittedOrTruncated":null,"pinnedOrRemoved":null})),
     "policy":receipt(run,"policy",at,&generation,"placeholder",Some("policy_snapshot_not_collected"),json!({"permissionMode":permission(state),"localCloudBoundary":"unknown","approvals":approvals,"savedGrantsKnown":false,"oneTimeGrantsKnown":false})),
     "capability":receipt(run,"capability",at,&generation,if capabilities.is_null(){"placeholder"}else{"available"},if capabilities.is_null(){Some("not_collected")}else{None},json!({"capabilitiesKnown":!capabilities.is_null(),"capabilities":capabilities,"offlineCloudStatus":"unknown","contextWindow":null})),
     "modelRouting":receipt(run,"model_routing",at,&generation,if known_model.is_some(){"placeholder"}else{"unavailable"},Some("routing_receipt_not_collected"),json!({"selectedModelId":known_model,"routingReason":null,"fallbackChain":null,"codeLeavesDevice":null})),
     "evidence":receipt(run,"evidence",at,&generation,"placeholder",Some("evidence_index_not_collected"),json!({"evidenceIds":[],"evidenceCount":0,"codeBearingFields":["content"],"redacted":true})),
     "verification":receipt(run,"verification",at,&generation,"placeholder",Some("verification_checks_not_collected"),json!({"checks":[]})),
     "diffReview":receipt(run,"diff_review",at,&generation,"placeholder",Some("diff_review_not_collected"),json!({"artifactIds":[],"changedPaths":[],"diffSha256":null,"decision":null,"codeBearingFields":["diff"],"redacted":true})),
     "supportBundle":receipt(run,"support_bundle",at,&generation,"placeholder",Some("support_bundle_not_collected"),json!({"bundleId":format!("support_bundle:{run}"),"format":"codevalanche.run_support_bundle.v1","redactionLevel":"metadata_only","includedAttachmentKinds":[]}))
    }))
}
