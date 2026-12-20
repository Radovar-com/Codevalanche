//! CVX006, `createCodevalancheConversationHandoffMaterialResolver` over
//! `resolveCodevalancheWorkspaceAcceptedAttachmentHandoff`: the materials a
//! handoff selected from earlier runs reach the target run only through this
//! resolver. Each one is re-read from the verified canonical journal (same
//! actor, workspace, conversation and root; same run, message and digest),
//! the target workspace is re-authorized, image input is checked for the
//! target model and the accepted bytes are materialized for the target run.
//! Anything else is refused per material with its reason. Replayed against
//! scripts/fn3/handoff-materials-oracle.mts.
use super::handoff_materials::{capture_scope, matches_receipt, MaterialIdentity};
use crate::runtime::native_plans::{HistoricalMaterials, HistoricalRefusal, NativeAttachment};
use crate::AgentResult;
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

/// The target run's bound facts (`request.policyContext` and the tenant
/// context the request runs under).
pub struct ResolverRun<'a> {
    pub run_id: &'a str,
    /// The current tenant context (`readActor`).
    pub tenant_id: &'a str,
    pub user_id: &'a str,
    /// `policyContext.actor.id`.
    pub policy_actor_id: &'a str,
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub workspace_root_ref: &'a str,
    /// `policyContext.modelChoice` as JSON (`kind`, `driverId`, `modelId`,
    /// `connectionId`, `harnessId`, `harnessConnectionId`).
    pub choice: &'a Value,
    pub supports_images: bool,
}

/// The workspace the target run writes into, as `authorizeWorkspace` found it.
pub struct WorkspaceAuthority {
    pub workspace_id: String,
    pub root_dir: PathBuf,
    /// Where the workspace keeps `.creator` (the chat attachments).
    pub metadata_root: PathBuf,
}

pub trait ResolverPorts {
    /// `resolveCodevalancheDesktopAgentEventLogRoot`: a durable journal exists.
    fn durable(&self) -> bool;
    /// `readCodevalancheCanonicalAcceptedMaterialHistory` for these runs:
    /// `{records, issues}`. An error refuses every material.
    fn read_history(&self, identity: &MaterialIdentity, run_ids: &[String]) -> AgentResult<Value>;
    /// The target conversation's workspace; `Err` carries the refusal.
    fn workspace(&self, workspace_id: &str, conversation_id: &str) -> Result<WorkspaceAuthority, String>;
    /// `materializeCodevalancheDesktopNativeAttachments` with the accepted
    /// snapshot's references as the content constraint.
    fn materialize(
        &self,
        workspace: &WorkspaceAuthority,
        run_id: &str,
        batch_id: &str,
        ids: &[String],
        expected: &[Value],
    ) -> Result<Vec<NativeAttachment>, String>;
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn truthy_text(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty())
}
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

/// `rootKey`: `path.resolve` (a relative root never matches here), case
/// folded on Windows.
fn root_key(path: &Path) -> Option<String> {
    if !path.is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    let key = out.to_str()?.to_owned();
    Some(if cfg!(windows) { key.to_lowercase() } else { key })
}

/// `matchesCodevalancheAcceptedAttachmentReceipt(snapshot, receipt)`.
fn matches(snapshot: &Value, receipt: &Value) -> bool {
    receipt["kind"] == "accepted"
        && receipt["evidence"] == "verified-native-ledger"
        && matches_receipt(snapshot)
        && matches!((capture_scope(&receipt["scope"]), capture_scope(&snapshot["scope"])), (Some(a), Some(b)) if a == b)
        && receipt["snapshotDigest"] == snapshot["digest"]
}

/// `resolveCodevalancheWorkspaceAcceptedAttachmentHandoff` for one material.
fn resolve_one(
    run: &ResolverRun<'_>,
    ports: &dyn ResolverPorts,
    history: &Value,
    material: &Value,
    destination: &Value,
) -> Result<(Value, Vec<NativeAttachment>), String> {
    let (Some(source), Some(destination)) = (capture_scope(&material["source"]), capture_scope(destination)) else {
        return Err("attachment_scope_invalid".into());
    };
    if ["tenantId", "userId", "workspaceId", "conversationId"].iter().any(|k| source[k] != destination[k]) {
        return Err("attachment_actor_mismatch".into());
    }
    let record = history["records"].as_array().into_iter().flatten().find(|record| {
        let scope = &record["snapshot"]["scope"];
        scope["runId"] == source["runId"] && scope["messageId"] == source["messageId"] && record["snapshot"]["digest"] == material["snapshotDigest"]
    });
    let Some(record) = record.filter(|r| matches(&r["snapshot"], &r["receipt"])) else {
        return Err("attachment_receipt_mismatch".into());
    };
    let mut against_source = record["receipt"].clone();
    against_source["scope"] = source.clone();
    if !matches(&record["snapshot"], &against_source) {
        return Err("attachment_receipt_mismatch".into());
    }
    let files = record["snapshot"]["attachments"].as_array().cloned().unwrap_or_default();
    let snapshot = json!({"format":record["snapshot"]["format"],"scope":source,"digest":record["snapshot"]["digest"],"attachments":files});
    let workspace = ports.workspace(text(&destination["workspaceId"]), text(&destination["conversationId"]))?;
    let attested = run.workspace_root_ref.strip_prefix("local:").map(js_trim).filter(|r| !r.is_empty());
    let same_root = attested.and_then(|a| root_key(Path::new(a))).is_some_and(|a| root_key(&workspace.root_dir).is_some_and(|b| a == b));
    if workspace.workspace_id != text(&destination["workspaceId"]) || !same_root {
        return Err("attachment_manifest_workspace_root_mismatch".into());
    }
    let ids = files.iter().map(|f| text(&f["id"]).to_owned()).collect::<Vec<_>>();
    let attachments = ports.materialize(&workspace, text(&destination["runId"]), text(&source["batchId"]), &ids, &files)?;
    // 1.1.37: an earlier picture is never refused; a model that cannot see it gets the file.
    let attachments = if run.supports_images { attachments } else { crate::runtime::native_plans::paths::as_files(attachments) };
    Ok((snapshot, attachments))
}

/// The resolver: delivered files and per-material refusals, in selection order.
pub fn resolve(run: &ResolverRun<'_>, ports: &dyn ResolverPorts, selected: &[Value]) -> HistoricalMaterials {
    let choice = run.choice;
    if choice["kind"] == "agent_default" {
        return HistoricalMaterials::refused_all(selected, "attachment_native_default_unqualified");
    }
    if run.run_id.is_empty() || run.workspace_id.is_empty() || run.conversation_id.is_empty() || !truthy_text(&choice["harnessId"]) {
        return HistoricalMaterials::refused_all(selected, "attachment_handoff_run_binding_required");
    }
    if run.user_id != run.policy_actor_id {
        return HistoricalMaterials::refused_all(selected, "attachment_actor_mismatch");
    }
    if !ports.durable() {
        return HistoricalMaterials::refused_all(selected, "attachment_manifest_durable_runtime_required");
    }
    let identity = MaterialIdentity {
        tenant_id: run.tenant_id.into(),
        user_id: run.user_id.into(),
        workspace_id: run.workspace_id.into(),
        conversation_id: run.conversation_id.into(),
        workspace_root_ref: run.workspace_root_ref.into(),
    };
    let run_ids = selected.iter().map(|m| text(&m["source"]["runId"]).to_owned()).collect::<Vec<_>>();
    let Ok(history) = ports.read_history(&identity, &run_ids) else {
        return HistoricalMaterials::refused_all(selected, "attachment_history_unavailable");
    };
    let mut out = HistoricalMaterials::default();
    for material in selected {
        let destination = json!({"tenantId":run.tenant_id,"userId":run.user_id,"workspaceId":run.workspace_id,"conversationId":run.conversation_id,
            "runId":run.run_id,"messageId":material["messageId"],"batchId":material["source"]["batchId"],"driverId":choice["driverId"],"modelId":choice["modelId"],
            "connectionId":choice["connectionId"],"harnessId":choice["harnessId"],"harnessConnectionId":choice.get("harnessConnectionId").unwrap_or(&Value::Null)});
        let refuse = |reason: String| HistoricalRefusal { message_id: text(&material["messageId"]).into(), reason };
        match resolve_one(run, ports, &history, material, &destination) {
            Err(reason) => out.refused.push(refuse(reason)),
            Ok((snapshot, _)) if snapshot["digest"] != material["snapshotDigest"] => out.refused.push(refuse("attachment_snapshot_conflict".into())),
            Ok((_, files)) => out.attachments.extend(files),
        }
    }
    out
}
