//! The historical materials a conversation handoff selects: what the resolver
//! delivered or refused, and how the built handoff settles them (split out of
//! native_plans.rs).
use super::{text, NativeAttachment};
use serde_json::{json, Value};
/// One selected historical material the resolver refused for this run, with
/// its stable refusal code. Refused bytes are never delivered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HistoricalRefusal {
    pub message_id: String,
    pub reason: String,
}
/// The re-authorized historical files plus explicit per-message refusals. A
/// subset is a valid answer for an ordinary run; only a required full
/// continuation demands every selected material.
#[derive(Default)]
pub struct HistoricalMaterials {
    pub attachments: Vec<NativeAttachment>,
    pub refused: Vec<HistoricalRefusal>,
}
impl HistoricalMaterials {
    /// Every selected material refused with one reason.
    pub fn refused_all(selected: &[Value], reason: &str) -> Self {
        Self {
            attachments: vec![],
            refused: selected
                .iter()
                .map(|m| HistoricalRefusal {
                    message_id: text(&m["messageId"]).into(),
                    reason: reason.into(),
                })
                .collect(),
        }
    }
    /// No bound resolver: nothing is delivered and nothing is covered.
    pub fn resolver_unavailable(selected: &[Value]) -> Self {
        Self::refused_all(selected, "attachment_handoff_resolver_unavailable")
    }
}
/// Refusals the same target session would repeat on every later turn. The
/// material's text and metadata already crossed, so it is settled (covered)
/// with its issue kept explicit; every other refusal stays uncovered.
const SETTLED_MATERIAL_REFUSALS: [&str; 6] = [
    "attachment_image_modality_unsupported",
    "attachment_material_unavailable",
    "attachment_receipt_mismatch",
    "attachment_scope_invalid",
    "attachment_snapshot_conflict",
    "attachment_handoff_target_unsupported",
];
pub fn is_settled_material_refusal(reason: &str) -> bool {
    SETTLED_MATERIAL_REFUSALS.contains(&reason)
}
/// The incumbent settlement: delivered and permanently refused materials gain
/// coverage, transient refusals are omitted and offered again.
pub(super) fn settle_materials(built: &mut Value, selected: &[Value], refused: &[HistoricalRefusal]) {
    let mut reasons: Vec<(String, String)> = vec![];
    for item in refused {
        if let Some(slot) = reasons.iter_mut().find(|(id, _)| *id == item.message_id) {
            slot.1 = item.reason.clone();
        } else {
            reasons.push((item.message_id.clone(), item.reason.clone()));
        }
    }
    let reason = |id: &str| reasons.iter().find(|(r, _)| r == id).map(|(_, v)| v.as_str());
    let id = |m: &Value| text(&m["messageId"]).to_string();
    let delivered = selected
        .iter()
        .filter(|m| reason(&id(m)).is_none())
        .map(id)
        .collect::<Vec<_>>();
    let settled = selected
        .iter()
        .filter(|m| reason(&id(m)).is_some_and(is_settled_material_refusal))
        .map(id)
        .collect::<Vec<_>>();
    let retry = reasons
        .iter()
        .map(|(id, _)| id.clone())
        .filter(|id| !settled.contains(id))
        .collect::<Vec<_>>();
    let push = |built: &mut Value, key: &str, ids: &[String]| {
        if !built[key].is_array() {
            built[key] = json!([]);
        }
        let list = built[key].as_array_mut().unwrap();
        list.extend(ids.iter().map(|id| json!(id)));
    };
    push(built, "coveredMessageIds", &delivered);
    push(built, "coveredMessageIds", &settled);
    push(built, "omittedMessageIds", &retry);
    built["omittedMessages"] = json!(built["omittedMessages"].as_u64().unwrap_or(0) + retry.len() as u64);
    if let Some(object) = built.as_object_mut() {
        object.remove("materialMessageIds");
    }
    if !delivered.is_empty() {
        built["materialMessageIds"] = json!(delivered);
    }
    if !reasons.is_empty() {
        let issues = selected
            .iter()
            .filter_map(|m| {
                reason(&id(m)).map(|r| json!({"runId":m["runId"],"messageId":m["messageId"],"reason":r}))
            })
            .collect::<Vec<_>>();
        push(built, "materialIssues", &[]);
        built["materialIssues"].as_array_mut().unwrap().extend(issues);
    }
    built["selectedMaterials"] = json!(selected
        .iter()
        .filter(|m| reason(&id(m)).is_none())
        .cloned()
        .collect::<Vec<_>>());
}
