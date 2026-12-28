use super::{ArchiveEvidence, ArchivePolicy, ArchiveSettings, AutomationRun};
use crate::{
    imports::{raw::Json, wire},
    Context, Result,
};
use codevalanche_conversation_import::JsString;
use serde::Serialize;
use std::collections::HashSet;
const DAY: i64 = 86_400_000;
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Eligible {
    pub workspace_id: String,
    pub workspace_name: String,
    pub workspace_root_dir: String,
    pub conversation_id: String,
    pub title: JsString,
    pub projectless: bool,
    pub last_activity_at: String,
    pub inactive_days: i64,
    pub expected_updated_at: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub workspace_id: String,
    pub conversation_id: String,
    pub title: JsString,
    pub reason: String,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub evaluated_at: String,
    pub threshold_days: u32,
    pub eligible: Vec<Eligible>,
    pub skipped: Vec<Skipped>,
    pub eligible_count: usize,
}
fn str_field(row: &Json, key: &str) -> String {
    row.get(key).text().unwrap_or_default()
}
fn owned(row: &Json, runs: &[AutomationRun]) -> bool {
    // Canonical provenance wins; bounded run evidence only backfills legacy null rows.
    let p = row.get("automationProvenance");
    if matches!(
        p.get("kind").text().as_deref(),
        Some("standalone" | "dedicated" | "heartbeat")
    ) {
        return true;
    }
    let id = str_field(row, "id");
    runs.iter()
        .any(|r| r.conversation_id.as_deref().is_some_and(|c| c.trim() == id))
}
fn activity(row: &Json) -> Option<(String, i64)> {
    let order = str_field(row, "lastActivityOrder");
    let first = order.trim().split('|').next().unwrap_or("");
    chrono::DateTime::parse_from_rfc3339(first)
        .or_else(|_| chrono::DateTime::parse_from_rfc3339(&str_field(row, "createdAt")))
        .ok()
        .map(|d| {
            (
                d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                d.timestamp_millis(),
            )
        })
}
pub fn skip_reason(
    row: &Json,
    now: i64,
    threshold: u32,
    active: bool,
    pending: bool,
    queued: bool,
    automation_owned: bool,
) -> Option<&'static str> {
    if row.get("archived").bool() {
        Some("already_archived")
    } else if row.get("deletedAt").string().is_some_and(|s| !s.is_empty()) {
        Some("deleted")
    } else if active {
        Some("active_run")
    } else if pending {
        Some("pending_decision")
    } else if queued {
        Some("queued_prompts")
    } else if row
        .get("lastActivityId")
        .string()
        .is_some_and(|s| !s.is_empty())
        && matches!(row.get("readAt"), Json::Null)
    {
        Some("unread")
    } else if row.get("pinned").bool() {
        Some("pinned")
    } else if automation_owned {
        Some("automation_owned")
    } else if activity(row).is_none_or(|(_, at)| now - at < (threshold as i64) * DAY) {
        Some("not_inactive_long_enough")
    } else {
        None
    }
}
pub fn build(
    ctx: &Context,
    settings: &ArchiveSettings,
    evidence: &dyn ArchiveEvidence,
    policy: &dyn ArchivePolicy,
) -> Result<(Plan, Vec<String>)> {
    let now = ctx.now()?;
    let now_ms = chrono::DateTime::parse_from_rfc3339(&now)
        .expect("Context timestamp validated")
        .timestamp_millis();
    let mut plan = Plan {
        evaluated_at: now,
        threshold_days: settings.archive_after_days,
        eligible: Vec::new(),
        skipped: Vec::new(),
        eligible_count: 0,
    };
    let mut unevaluated = Vec::new();
    for workspace in codevalanche_projects::registry::list(&ctx.projects)? {
        let wid = workspace["id"].as_str().unwrap_or("");
        let reads = (|| -> Result<_> {
            let raw = crate::conversations::raw_list(ctx, wid, "exclude")?;
            let rows = serde_json::from_str::<Json>(&raw)?;
            let active = evidence
                .active_conversation_ids(ctx, &workspace)?
                .into_iter()
                .collect::<HashSet<_>>();
            let runs = policy.automation_runs(ctx, &workspace)?;
            let pending = runs
                .iter()
                .filter(|r| r.waiting_review || r.pending_diff_approval)
                .filter_map(|r| r.conversation_id.clone())
                .collect::<HashSet<_>>();
            let ids = rows
                .array()
                .iter()
                .map(|r| str_field(r, "id"))
                .collect::<Vec<_>>();
            let queued = if settings.auto_archive_inactive_conversations {
                evidence
                    .queued_conversation_ids(ctx, &workspace, &ids)?
                    .into_iter()
                    .collect::<HashSet<_>>()
            } else {
                HashSet::new()
            };
            Ok((rows, active, runs, pending, queued))
        })();
        let (rows, active, runs, pending, queued) = match reads {
            Ok(v) => v,
            Err(_) => {
                unevaluated.push(wid.into());
                continue;
            }
        };
        if !settings.auto_archive_inactive_conversations {
            continue;
        }
        let judged = rows.array().iter().map(|row| {
            let cid = str_field(row, "id");
            let reason = skip_reason(
                row,
                now_ms,
                settings.archive_after_days,
                active.contains(&cid),
                pending.contains(&cid),
                queued.contains(&cid),
                owned(row, &runs),
            );
            (row, cid, reason)
        }).collect::<Vec<_>>();
        // A damaged list can hold a conversation twice. It is in the plan once,
        // and one row that says to keep it is enough to keep it.
        let kept = judged.iter().filter(|(_, _, reason)| reason.is_some()).map(|(_, cid, _)| cid.clone()).collect::<HashSet<_>>();
        let mut planned = HashSet::new();
        for (row, cid, reason) in judged {
            if (reason.is_none() && kept.contains(&cid)) || !planned.insert(cid.clone()) {
                continue;
            }
            let title = row.get("title").string().cloned().unwrap_or_default();
            if let Some(reason) = reason {
                plan.skipped.push(Skipped {
                    workspace_id: wid.into(),
                    conversation_id: cid,
                    title,
                    reason: reason.into(),
                });
                continue;
            }
            let (at, ms) = activity(row).expect("eligible rows have activity");
            let binding = row.get("projectlessTaskBinding");
            let projectless = binding.get("managed").bool()
                && binding
                    .get("workspaceId")
                    .string()
                    .is_some_and(|s| !s.trim().is_empty())
                && binding
                    .get("conversationId")
                    .string()
                    .is_some_and(|s| !s.trim().is_empty());
            plan.eligible.push(Eligible {
                workspace_id: wid.into(),
                workspace_name: workspace["name"].as_str().unwrap_or("").into(),
                workspace_root_dir: workspace["rootDir"].as_str().unwrap_or("").into(),
                conversation_id: cid,
                title,
                projectless,
                last_activity_at: at,
                inactive_days: (now_ms - ms) / DAY,
                expected_updated_at: str_field(row, "updatedAt"),
            });
        }
    }
    plan.eligible_count = plan.eligible.len();
    Ok((plan, unevaluated))
}
pub fn response(
    ctx: &Context,
    preview: bool,
    preview_days: Option<u32>,
    evidence: &dyn ArchiveEvidence,
    policy: &dyn ArchivePolicy,
) -> Result<String> {
    response_wire(ctx, preview, preview_days, evidence, policy).map(wire::Encoded::text)
}
pub(super) fn response_wire(
    ctx: &Context, preview: bool, preview_days: Option<u32>,
    evidence: &dyn ArchiveEvidence, policy: &dyn ArchivePolicy,
) -> Result<wire::Encoded<wire::ArchiveSweep>> {
    let persisted = policy.settings(ctx)?;
    let settings = if preview {
        ArchiveSettings {
            auto_archive_inactive_conversations: true,
            archive_after_days: preview_days
                .filter(|n| *n > 0)
                .unwrap_or(persisted.archive_after_days),
        }
    } else {
        persisted.clone()
    };
    let (plan, unevaluated_workspace_ids) = build(ctx, &settings, evidence, policy)?;
    let confirmation = wire::Confirmation {
        requires_confirmation: plan.eligible_count > 0,
        eligible_count: plan.eligible_count,
        threshold_days: plan.threshold_days,
        project_count: plan
            .eligible
            .iter()
            .map(|e| &e.workspace_id)
            .collect::<HashSet<_>>()
            .len(),
        plan: &plan,
    };
    wire::ArchiveSweep::encode(wire::Sweep {
        ok: wire::Success,
        plan: &plan,
        unevaluated_workspace_ids,
        confirmation,
        settings: persisted,
    })
}

#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-archive-sweep-private.rs"]
mod tests;
