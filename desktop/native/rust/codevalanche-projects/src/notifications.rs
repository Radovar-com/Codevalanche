//! Read-only Project notification projections. Runtime-domain providers can supply validated views in-process.
use crate::{fs, readiness, registry, ProjectsContext, ProjectsError, ProjectsResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
#[path = "notifications_sources.rs"]
mod sources;
pub use sources::PersistedSources;
#[cfg(test)]
#[path = "notifications_scan_tests.rs"]
mod scan_tests;
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub updated_at: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub internal_voice_parent_conversation_id: Option<String>,
    #[serde(default)]
    pub last_run_id: Option<String>,
    #[serde(default)]
    pub last_activity_id: Option<String>,
    #[serde(default)]
    pub last_activity_order: Option<String>,
    #[serde(default)]
    pub last_run_failed: bool,
    #[serde(default)]
    pub read_at: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRun {
    pub driver_run_id: String,
    pub conversation_id: Option<String>,
    pub started_at: String,
    pub heartbeat_at: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PausedRun {
    pub paused_run_id: String,
    pub conversation_id: Option<String>,
    pub created_at: String,
    pub state: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalRun {
    pub run_id: String,
    #[serde(default)]
    pub driver_run_id: Option<String>,
    pub conversation_id: Option<String>,
    pub status: String,
    pub summary: String,
    pub started_at: String,
    pub completed_at: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjection {
    pub workspace: Workspace,
    pub conversations: Vec<Conversation>,
    pub active_runs: Vec<ActiveRun>,
    pub paused_runs: Vec<PausedRun>,
    pub terminal_runs: Vec<TerminalRun>,
}
/// Owner seam for canonical Conversations/Agent read projections; never an execution or authentication callback.
pub trait NotificationSources {
    fn conversations(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
    ) -> ProjectsResult<Vec<Conversation>>;
    fn terminal_runs(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
    ) -> ProjectsResult<Vec<TerminalRun>>;
    fn paused_runs(
        &self,
        ctx: &ProjectsContext,
        manifest: &Value,
    ) -> ProjectsResult<Vec<PausedRun>>;
}
fn encode(s: &str, form: bool) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || b"*-._".contains(b) || (!form && b"!'()~".contains(b)) {
            out.push(*b as char)
        } else if form && *b == b' ' {
            out.push('+')
        } else {
            out.push_str(&format!("%{b:02X}"))
        }
    }
    out
}
fn href(w: &str, c: &str, form: bool) -> String {
    format!(
        "/studio?workspaceId={}&conversationId={}",
        encode(w, form),
        encode(c, form)
    )
}
fn unread(w: &Workspace, conversations: &[Conversation]) -> Vec<Value> {
    conversations.iter().filter(|c|!c.archived&&c.deleted_at.is_none()&&c.last_activity_id.as_ref().is_some_and(|s|!s.is_empty())&&c.read_at.is_none()&&c.last_activity_order.as_ref().map(|s|s.split('|').nth(1)==Some("1")).unwrap_or(c.last_run_id.as_ref().is_some_and(|s|!s.is_empty()))).map(|c|json!({"workspaceId":w.id,"conversationId":c.id,"workspaceName":w.name,"title":c.title,"updatedAt":c.updated_at,"lastActivityId":c.last_activity_id,"lastActivityOrder":c.last_activity_order,"href":href(&w.id,&c.id,false)})).collect()
}
pub fn project_unread(workspace: &Value, conversations: &[Value]) -> ProjectsResult<Value> {
    let w: Workspace = serde_json::from_value(workspace.clone())?;
    let c: Vec<Conversation> = serde_json::from_value(json!(conversations))?;
    Ok(json!(unread(&w, &c)))
}
struct Candidate {
    key: String,
    item: Value,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InboxInput {
    #[serde(default)]
    current_workspace_id: Option<String>,
    #[serde(default)]
    current_conversation_id: Option<String>,
    workspaces: Vec<WorkspaceProjection>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    scope: Option<String>,
}
fn candidate(
    p: &WorkspaceProjection,
    c: &Conversation,
    key: String,
    run: Option<&str>,
    driver: Option<&str>,
    status: &str,
    title: &str,
    detail: &str,
    at: &str,
    matches: bool,
) -> Candidate {
    Candidate {
        item: json!({"id":format!("codevalanche-activity-inbox:{key}"),"href":href(&p.workspace.id,&c.id,true),"workspaceId":p.workspace.id,"workspaceName":p.workspace.name,"conversationId":c.id,"conversationTitle":c.title,"runId":run,"driverRunId":driver,"status":status,"title":title,"detail":detail,"occurredAt":at,"lastActivityId":c.last_activity_id,"unread":matches&&c.last_activity_id.as_ref().is_some_and(|s|!s.is_empty())&&c.read_at.is_none()}),
        key,
    }
}
fn in_scope(i: &InboxInput, w: &str, c: &str) -> bool {
    let current = i.current_workspace_id.as_deref() == Some(w)
        && i.current_conversation_id.as_deref() == Some(c);
    if i.scope.as_deref() == Some("selected-conversation") {
        current
    } else {
        !current
    }
}
fn rank(s: &str) -> usize {
    match s {
        "working" => 0,
        "done" => 1,
        "needs_attention" => 2,
        "error" => 3,
        _ => 0,
    }
}
fn order(s: &str) -> usize {
    match s {
        "needs_attention" => 0,
        "working" => 1,
        "error" => 2,
        "done" => 3,
        _ => 3,
    }
}
fn action_priority(item: &Value) -> u8 {
    if item["waitingFor"] == "input" {
        0
    } else if item["status"] == "error" && item["unread"] == true {
        1
    } else {
        2
    }
}
fn activity_started(c: &Conversation) -> bool {
    c.last_activity_order.as_deref().and_then(|order| order.split('|').nth(1)) == Some("0")
}
fn has_unread_activity(c: &Conversation) -> bool {
    c.read_at.is_none() && c.last_activity_id.as_ref().is_some_and(|id| !id.is_empty())
}
fn unread_failed_summary(c: &Conversation) -> bool {
    c.last_run_id.is_some() && c.last_run_failed && has_unread_activity(c) && !activity_started(c)
}
const RECENT_INBOX_CONVERSATIONS: usize = 80;
fn retain_inbox_conversations(
    conversations: &mut Vec<Conversation>,
    paused_runs: &[PausedRun],
    terminal_runs: &[TerminalRun],
) {
    if conversations.len() <= RECENT_INBOX_CONVERSATIONS {
        return;
    }
    let waiting: BTreeSet<&str> = paused_runs
        .iter()
        .filter(|run| run.state == "waiting_for_answers")
        .filter_map(|run| run.conversation_id.as_deref())
        .collect();
    let failed: BTreeSet<(&str, &str)> = terminal_runs
        .iter()
        .filter(|run| run.status == "failed")
        .filter_map(|run| Some((run.conversation_id.as_deref()?, run.run_id.as_str())))
        .collect();
    // The recency window bounds ordinary report rows; action can be older.
    let mut position = 0;
    conversations.retain(|c| {
        position += 1;
        position <= RECENT_INBOX_CONVERSATIONS
            || waiting.contains(c.id.as_str())
            || unread_failed_summary(c)
            || (has_unread_activity(c)
                && c.last_run_id
                    .as_deref()
                    .is_some_and(|run_id| failed.contains(&(c.id.as_str(), run_id))))
    });
}
fn inbox(i: InboxInput) -> Vec<Value> {
    let prioritize_actions = i.scope.as_deref() == Some("other-conversations");
    let mut candidates = vec![];
    for p in &i.workspaces {
        let conversations = p
            .conversations
            .iter()
            .map(|c| (c.id.as_str(), c))
            .collect::<BTreeMap<_, _>>();
        let mut represented = BTreeSet::new();
        for run in &p.active_runs {
            let Some(c) = run
                .conversation_id
                .as_deref()
                .and_then(|id| conversations.get(id))
                .filter(|c| in_scope(&i, &p.workspace.id, &c.id))
            else {
                continue;
            };
            represented.insert(c.id.clone());
            candidates.push(candidate(
                p,
                c,
                format!("driver:{}:{}", p.workspace.id, run.driver_run_id),
                None,
                Some(&run.driver_run_id),
                "working",
                "Task is working",
                "Agent run in progress",
                run.heartbeat_at
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&run.started_at),
                false,
            ));
        }
        for run in &p.paused_runs {
            let Some(c) = run
                .conversation_id
                .as_deref()
                .and_then(|id| conversations.get(id))
                .filter(|c| in_scope(&i, &p.workspace.id, &c.id))
            else {
                continue;
            };
            let latest_run_matches = c.last_run_id.as_deref() == Some(run.paused_run_id.as_str());
            if !prioritize_actions
                || run.state != "resume_in_progress"
                || latest_run_matches
                || !unread_failed_summary(c)
            {
                represented.insert(c.id.clone());
            }
            let mut paused = candidate(
                p,
                c,
                format!("paused:{}:{}", p.workspace.id, run.paused_run_id),
                Some(&run.paused_run_id),
                None,
                "needs_attention",
                if run.state == "resume_in_progress" {
                    "Task is resuming"
                } else {
                    "Task needs attention"
                },
                if run.state == "recovery_required" {
                    "Recovery required"
                } else {
                    "Waiting for your input"
                },
                &run.created_at,
                latest_run_matches || c.last_run_id.is_none(),
            );
            if prioritize_actions && run.state == "waiting_for_answers" {
                paused.item["waitingFor"] = json!("input");
            }
            candidates.push(paused);
        }
        for run in &p.terminal_runs {
            let Some(c) = run
                .conversation_id
                .as_deref()
                .and_then(|id| conversations.get(id))
                .filter(|c| in_scope(&i, &p.workspace.id, &c.id))
            else {
                continue;
            };
            let latest_run_matches = c.last_run_id.as_deref() == Some(&run.run_id);
            if !prioritize_actions || latest_run_matches || !unread_failed_summary(c) {
                represented.insert(c.id.clone());
            }
            let (status, title) = match run.status.as_str() {
                "failed" => ("error", "Task failed"),
                "completed_with_warnings" => ("needs_attention", "Task completed with warnings"),
                _ => ("done", "Task completed"),
            };
            let key = run
                .driver_run_id
                .as_ref()
                .filter(|s| !s.is_empty())
                .map(|id| format!("driver:{}:{id}", p.workspace.id))
                .unwrap_or(format!("run:{}:{}", p.workspace.id, run.run_id));
            candidates.push(candidate(
                p,
                c,
                key,
                Some(&run.run_id),
                run.driver_run_id.as_deref(),
                status,
                title,
                &run.summary,
                &run.completed_at,
                latest_run_matches,
            ));
        }
        for c in &p.conversations {
            let Some(event) = c.last_activity_id.as_ref().filter(|s| !s.is_empty()) else {
                continue;
            };
            if represented.contains(&c.id) || !in_scope(&i, &p.workspace.id, &c.id) {
                continue;
            }
            let started = activity_started(c);
            let (status, title, detail) = if started {
                ("working", "Task is working", "Agent run in progress")
            } else if prioritize_actions && c.last_run_failed {
                ("error", "Task failed", "Conversation updated")
            } else {
                ("done", "New task activity", "Conversation updated")
            };
            candidates.push(candidate(
                p,
                c,
                format!("event:{}:{event}", p.workspace.id),
                c.last_run_id.as_deref(),
                None,
                status,
                title,
                detail,
                &c.updated_at,
                !started,
            ));
        }
    }
    let mut kept: Vec<Candidate> = vec![];
    for c in candidates {
        if let Some(index) = kept.iter().position(|k| k.key == c.key) {
            let previous = &kept[index];
            let a = rank(registry::text(&c.item, "status"));
            let b = rank(registry::text(&previous.item, "status"));
            if a > b
                || (a == b
                    && registry::text(&c.item, "occurredAt")
                        > registry::text(&previous.item, "occurredAt"))
            {
                kept[index] = c;
            }
        } else {
            kept.push(c)
        }
    }
    kept.sort_by(|a, b| {
        let priority = if prioritize_actions {
            action_priority(&a.item).cmp(&action_priority(&b.item))
        } else {
            std::cmp::Ordering::Equal
        };
        priority
            .then_with(|| {
                order(registry::text(&a.item, "status"))
                    .cmp(&order(registry::text(&b.item, "status")))
            })
            .then(b.item["unread"].as_bool().cmp(&a.item["unread"].as_bool()))
            .then_with(|| {
                let left = registry::text(&a.item, "occurredAt");
                let right = registry::text(&b.item, "occurredAt");
                if prioritize_actions {
                    // Match the renderer's ordinal string order before truncating the report.
                    right.encode_utf16().cmp(left.encode_utf16()).then_with(|| {
                        registry::text(&a.item, "conversationId")
                            .encode_utf16()
                            .cmp(registry::text(&b.item, "conversationId").encode_utf16())
                    })
                } else {
                    right.cmp(left)
                }
            })
    });
    kept.into_iter()
        .take(i.limit.unwrap_or(50).clamp(1, 50))
        .map(|c| c.item)
        .collect()
}
pub fn project_inbox(input: &Value) -> ProjectsResult<Value> {
    Ok(json!(inbox(serde_json::from_value(input.clone())?)))
}
fn bounded(q: &BTreeMap<String, String>, name: &str) -> Option<String> {
    q.get(name)
        .filter(|s| s.chars().count() <= 4096)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 160)
        .map(str::to_string)
}
pub fn handle(
    ctx: &ProjectsContext,
    method: &str,
    tail: &str,
    query: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    handle_with_sources(ctx, method, tail, query, body, &PersistedSources)
}
pub fn handle_with_sources(
    ctx: &ProjectsContext,
    method: &str,
    tail: &str,
    query: &BTreeMap<String, String>,
    body: &Value,
    sources: &dyn NotificationSources,
) -> ProjectsResult<Value> {
    handle_with_sources_and_root_guard(ctx, method, tail, query, body, sources, None)
}
/// Ingress supplies its browser root grant separately from canonical workspace
/// authorization. Apply it before reading any Conversations or Runs projection.
pub fn handle_with_sources_and_root_guard(
    ctx: &ProjectsContext,
    method: &str,
    tail: &str,
    query: &BTreeMap<String, String>,
    _: &Value,
    sources: &dyn NotificationSources,
    root_guard: Option<&dyn Fn(&std::path::Path, Option<&str>) -> ProjectsResult<()>>,
) -> ProjectsResult<Value> {
    if method != "GET" {
        return Err(ProjectsError::new(
            405,
            "method_not_allowed",
            "Method not allowed",
        ));
    }
    match tail.trim_matches('/') {
        "unread-notifications" => {
            let mut items = vec![];
            // Speed audit item 8 (2026-11-08): each project used to be opened
            // twice per scan, once by the list and again by `get`, which is
            // about half of the scan's path checks; the list's own manifest
            // now goes through the rest of `get`.
            for (workspace, manifest) in registry::list_with_manifests(ctx)? {
                if let Some(check) = root_guard {
                    if check(&ctx.root(&workspace)?, Some(registry::text(&workspace, "id"))).is_err() {
                        continue;
                    }
                }
                let m = registry::get_read(ctx, registry::text(&workspace, "id"), manifest)?;
                let w: Workspace = serde_json::from_value(workspace)?;
                items.extend(unread(&w, &sources.conversations(ctx, &m)?));
            }
            items
                .sort_by(|a, b| registry::text(b, "updatedAt").cmp(registry::text(a, "updatedAt")));
            Ok(json!({"ok":true,"unreadCount":items.len(),"items":items}))
        }
        "activity-inbox" => (|| -> ProjectsResult<Value> {
            let w = bounded(query, "currentWorkspaceId");
            let c = bounded(query, "currentConversationId");
            let limit = query
                .get("limit")
                .filter(|s| s.chars().count() <= 32)
                .and_then(|s| js_number(s))
                .filter(|n| {
                    n.is_finite() && n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0
                })
                .map(|n| n as usize)
                .unwrap_or(50)
                .clamp(1, 50);
            let scope = match query.get("scope").map(String::as_str) {
                Some("other-conversations") => "other-conversations",
                _ => "selected-conversation",
            };
            let mut projections = vec![];
            if let Some(id) = &w {
                if let Some(check) = root_guard {
                    let m = registry::read_manifest_raw(ctx, id)?;
                    ctx.authorize_workspace(&m, "workspace.read")?;
                    check(&ctx.root(&m)?, Some(id))?;
                }
                let m = registry::get(ctx, id)?;
                let mut conversations = sources.conversations(ctx, &m)?;
                if scope != "other-conversations" {
                    conversations.truncate(RECENT_INBOX_CONVERSATIONS);
                }
                let active_runs = serde_json::from_value(readiness::list_active_runs(ctx, &m)?)?;
                let paused_runs = sources.paused_runs(ctx, &m)?;
                let terminal_runs = sources.terminal_runs(ctx, &m)?;
                if scope == "other-conversations" {
                    retain_inbox_conversations(&mut conversations, &paused_runs, &terminal_runs);
                }
                projections.push(WorkspaceProjection {
                    workspace: serde_json::from_value(m.clone())?,
                    conversations,
                    active_runs,
                    paused_runs,
                    terminal_runs,
                });
            }
            let items = inbox(InboxInput {
                current_workspace_id: w,
                current_conversation_id: c,
                workspaces: projections,
                limit: Some(limit),
                scope: Some(scope.into()),
            });
            let count = items.iter().filter(|i| i["unread"] == true).count();
            Ok(
                json!({"ok":true,"unreadCount":count,"truncated":items.len()>=limit,"items":items,"generatedAt":ctx.timestamp()?}),
            )
        })().map_err(|_| ProjectsError::new(500,"","Failed to load Activity inbox.")),
        _ => Err(ProjectsError::new(
            404,
            "projects_route_not_found",
            "Projects route not found.",
        )),
    }
}
fn js_number(s: &str) -> Option<f64> {
    let s = s.trim();
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(s) = s.strip_prefix(prefix) {
            return u64::from_str_radix(s, radix).ok().map(|n| n as f64);
        }
    }
    s.parse().ok()
}
