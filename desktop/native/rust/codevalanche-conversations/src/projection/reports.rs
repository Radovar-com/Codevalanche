use super::{array, raw_value, text, visible_path, Entry, ProjectionOwner, SourceSnapshot};
use crate::imports::raw::Json;
use crate::{conversations, messages, Context, Result};
use codevalanche_conversation_import::JsString;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRequest {
    pub limit: Option<usize>,
    pub before: Option<usize>,
    pub default_limit: Option<usize>,
    pub before_entry_id: Option<String>,
    pub before_entry_created_at: Option<String>,
    pub if_revision: Option<String>,
}
#[derive(Debug, Clone)]
pub struct ReportOptions {
    pub include_readiness: bool,
    pub entry_limit: Option<usize>,
    pub page: Option<PageRequest>,
}
impl Default for ReportOptions {
    fn default() -> Self {
        Self {
            include_readiness: false,
            entry_limit: Some(80),
            page: None,
        }
    }
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub start: usize,
    pub end: usize,
    pub limit: usize,
    pub anchor: String,
}
pub fn window(
    entries: &[(String, String)],
    limit: usize,
    before: usize,
    id: Option<&str>,
    date: Option<&str>,
) -> Window {
    let mut anchor = "offset";
    let mut end = entries.len().saturating_sub(before.min(entries.len()));
    if let Some(index) = id
        .filter(|s| !s.is_empty())
        .and_then(|id| entries.iter().position(|e| e.0 == id))
    {
        anchor = "id";
        end = index
    } else if let Some(date) = date.filter(|d| !d.is_empty()) {
        anchor = "timestamp";
        end = entries
            .iter()
            .position(|e| e.1.as_str() >= date)
            .unwrap_or(entries.len())
    }
    let limit = limit.max(1);
    Window {
        start: end.saturating_sub(limit),
        end,
        limit,
        anchor: anchor.into(),
    }
}
fn raw_window(
    entries: &[(JsString, String)],
    limit: usize,
    before: usize,
    id: Option<&str>,
    date: Option<&str>,
) -> Window {
    let mut anchor = "offset";
    let mut end = entries.len().saturating_sub(before.min(entries.len()));
    if let Some(index) = id
        .filter(|s| !s.is_empty())
        .and_then(|id| entries.iter().position(|e| e.0 == id))
    {
        anchor = "id";
        end = index;
    } else if let Some(date) = date.filter(|d| !d.is_empty()) {
        anchor = "timestamp";
        end = entries
            .iter()
            .position(|e| e.1.as_str() >= date)
            .unwrap_or(entries.len());
    }
    let limit = limit.max(1);
    Window {
        start: end.saturating_sub(limit),
        end,
        limit,
        anchor: anchor.into(),
    }
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_origin: Option<Value>,
    pub workspace_id: String,
    pub workspace_name: String,
    pub template_id: String,
    pub readiness_status: String,
    pub entries: Vec<Entry>,
    pub entry_total: usize,
    pub entry_limit: Option<usize>,
    pub entries_truncated: bool,
    pub prompt_presets: Vec<Value>,
    pub generated_at: String,
    pub model_id: Option<JsString>,
    pub model_preference: Option<Value>,
    pub reasoning_effort: Option<JsString>,
    pub permission_mode: Option<JsString>,
    pub projectless_task: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slice {
    pub selected_conversation_id: String,
    pub selected_conversation_archived: bool,
    pub conversation_report: Report,
    pub agent_loop_history: Vec<Json>,
    pub start_provenance: Option<Value>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SliceAnswer {
    pub slice: Slice,
    pub revision: JsString,
    pub page: Json,
    pub origin: String,
    pub cost: Value,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    forked_from_conversation_id: Option<JsString>,
    model_id: Option<JsString>,
    model_preference: Option<Value>,
    reasoning_effort: Option<JsString>,
    permission_mode: Option<JsString>,
    projectless_task_binding: Option<Value>,
    archived: Option<bool>,
    updated_at: Option<String>,
    last_activity_order: Option<Json>,
    last_run_id: Option<JsString>,
}
fn config(ctx: &Context, wid: &str, cid: &str) -> Result<Option<Config>> {
    conversations::raw_get(ctx, wid, cid)?
        .map(|s| serde_json::from_str(&s).map_err(Into::into))
        .transpose()
}
fn revision(c: Option<&Config>) -> JsString {
    let Some(c) = c else { return "absent".into() };
    let mut revision = JsString::from(c.updated_at.as_deref().unwrap_or(""));
    revision.push_str("~");
    if let Some(order) = &c.last_activity_order {
        if let Some(text) = order.string() {
            revision.push(text);
        } else if !matches!(order, Json::Null) {
            revision.push_str(&order.stringify(false));
        }
    }
    revision.push_str("~");
    if let Some(run) = &c.last_run_id {
        revision.push(run);
    }
    revision
}
fn preset() -> Vec<Value> {
    vec![
        json!({"id":"implement-core","label":"Implement core","intent":"generate","prompt":"Implement the core product behavior for this codebase.\nChoose the stack and file layout that fit the request, then add focused tests or executable verification."}),
        json!({"id":"add-verification","label":"Add verification","intent":"validate","prompt":"Add or improve real verification for the current codebase.\nUse the project's existing test/build tools when present; otherwise add the smallest appropriate check for this stack."}),
        json!({"id":"tighten-handoff","label":"Tighten handoff","intent":"handoff","prompt":"Improve this codebase for developer handoff.\nClarify README usage, scripts, config, and test instructions without changing unrelated behavior."}),
    ]
}
fn related(v: &Value) -> Option<String> {
    let id = text(v, "turnId");
    if !id.is_empty() {
        return Some(id.into());
    }
    let re =
        regex::Regex::new(r"(?i)\bAgent loop\s+([a-z0-9_-]+)\s+(?:completed|wrote)\b").unwrap();
    re.captures(text(v, "summary"))
        .and_then(|c| c.get(1))
        .map(|s| s.as_str().into())
}
fn activity_key(v: &Value) -> String {
    format!(
        "{}:{}:{}",
        text(v, "source"),
        text(v, "createdAt"),
        text(v, "summary")
    )
}
fn raw_activity_key(v: &Json) -> JsString {
    let mut key = JsString::default();
    for (index, name) in ["source", "createdAt", "summary"].into_iter().enumerate() {
        if index > 0 {
            key.push_str(":");
        }
        if let Some(text) = v.get(name).string() {
            key.push(text);
        }
    }
    key
}
fn hydrate(
    ctx: &Context,
    manifest: &Value,
    cid: &str,
    entries: &mut [Entry],
    source: &SourceSnapshot,
) -> Result<usize> {
    let activity_rows = source
        .raw_legacy
        .as_ref()
        .map(|raw| raw.activity.get("entries").array().to_vec())
        .unwrap_or_else(|| source.activity.entries.iter().map(raw_value).collect());
    let activity_keys = activity_rows
        .iter()
        .map(|a| {
            let mut id = JsString::from("activity:");
            if let Some(raw) = a.get("id").string() {
                id.push(raw);
            }
            (id, raw_activity_key(a))
        })
        .collect::<BTreeMap<_, _>>();
    let related_ids = entries
        .iter()
        .filter(|e| !(e.kind == "user" && e.id.starts_with("message:")))
        .filter_map(|e| e.related_id.clone())
        .collect::<BTreeSet<_>>();
    let keys = entries
        .iter()
        .filter_map(|e| activity_keys.get(&e.id).cloned())
        .collect::<BTreeSet<_>>();
    if related_ids.is_empty() && keys.is_empty() {
        return Ok(0);
    }
    let index = codevalanche_projects::snapshots::read_index(&ctx.projects, manifest)?;
    let summaries = array(&index, "snapshots");
    let relevant = |s: &Value| {
        related(s).is_some_and(|id| related_ids.contains(&JsString::from(id)))
            || keys.contains(&JsString::from(activity_key(s)))
    };
    let relevant_snapshots = summaries.iter().filter(|s| relevant(s)).collect::<Vec<_>>();
    let latest = relevant_snapshots
        .iter()
        .map(|s| text(s, "createdAt"))
        .max();
    let relevant_ids = relevant_snapshots
        .iter()
        .map(|s| text(s, "id"))
        .collect::<BTreeSet<_>>();
    let paths = relevant_snapshots
        .iter()
        .flat_map(|s| {
            array(s, "changedPaths")
                .into_iter()
                .filter_map(|p| p.as_str().map(String::from))
                .filter(|p| visible_path(p))
        })
        .collect::<BTreeSet<_>>();
    let selected = summaries
        .iter()
        .filter(|s| {
            relevant_ids.contains(text(s, "id"))
                || latest.is_some_and(|latest| text(s, "createdAt") <= latest)
                    && array(s, "changedPaths")
                        .iter()
                        .any(|p| p.as_str().is_some_and(|p| paths.contains(p)))
        })
        .collect::<Vec<_>>();
    let mut by_activity = BTreeMap::<JsString, Vec<Json>>::new();
    let mut by_related = BTreeMap::<JsString, Vec<Json>>::new();
    let mut content = BTreeMap::<String, Option<String>>::new();
    for summary in &selected {
        super::slice_witness::observe_snapshot(text(summary, "id"));
        let Ok(detail) = codevalanche_projects::snapshots::read_detail(
            &ctx.projects,
            manifest,
            text(summary, "id"),
            false,
        ) else {
            continue;
        };
        let mut diffs = Vec::new();
        for file in array(&detail, "files") {
            let path = text(&file, "path");
            if !visible_path(path) {
                continue;
            }
            let after = file["content"].as_str().map(String::from);
            let before = content.get(path).and_then(|v| v.as_deref());
            diffs.push(raw_value(&codevalanche_projects::compare::file_diff(
                path,
                before,
                after.as_deref(),
                false,
            )));
            content.insert(path.into(), after);
        }
        if relevant_ids.contains(text(&detail, "id")) && !diffs.is_empty() {
            by_activity.insert(activity_key(&detail).into(), diffs.clone());
            if let Some(id) = related(&detail) {
                by_related.entry(id.into()).or_default().extend(diffs);
            }
        }
    }
    for entry in entries {
        if entry.kind != "user" {
            entry.changed_file_diffs = if entry.id.starts_with("activity:") {
                activity_keys
                    .get(&entry.id)
                    .and_then(|k| by_activity.get(k))
                    .cloned()
                    .unwrap_or_default()
            } else {
                entry
                    .related_id
                    .as_ref()
                    .and_then(|r| by_related.get(r))
                    .cloned()
                    .unwrap_or_default()
            };
            if entry.changed_paths.is_empty() && entry.id.starts_with("message:") {
                entry.changed_paths = entry
                    .changed_file_diffs
                    .iter()
                    .filter_map(|d| d.get("path").string().cloned())
                    .collect();
            }
        }
        if let Some(origin) = entry.origin.as_mut() {
            if origin.task_id != cid {
                if let Ok(Some(known)) =
                    conversations::get_import(ctx, text(manifest, "id"), &origin.task_id)
                {
                    let title = known.title.trim();
                    if !title.is_empty() {
                        origin.task_title = Some(title)
                    }
                }
            }
        }
    }
    Ok(selected.len())
}
fn build(
    ctx: &Context,
    wid: &str,
    cid: &str,
    options: &ReportOptions,
    mut source: SourceSnapshot,
    send_prompts: &[messages::CommittedSendPrompt],
) -> Result<(Report, Window, usize)> {
    let manifest = ctx.workspace(wid, "workspace.read")?;
    let cid = messages::normalize_id(cid);
    // Readiness lived only in the retired General chat.
    if !options.include_readiness || !messages::is_retired_general(&cid) {
        source.readiness = None
    }
    let runs: Vec<_> = send_prompts.iter().map(|prompt|
        prompt.message.run_id.as_deref().ok_or_else(|| messages::fail("conversation_message_send_invalid")))
        .collect::<Result<_>>()?;
    // Check the exact rows and their tombstones against the same HEAD. A
    // concurrent durable edit, promotion or removal therefore wins.
    let (mut rows, recorded) = messages::list_with_send_proofs(ctx, wid, &cid, &runs)?;
    if !send_prompts.is_empty() {
        for (prompt, recorded) in send_prompts.iter().zip(recorded) {
            if !recorded {
                if let Some(row) = rows.iter_mut().find(|row|
                    row.role == "user" && row.id == prompt.local_message_id
                    && row.run_id.as_deref().is_none_or(|id| id.trim().is_empty())) {
                    row.run_id = prompt.message.run_id.clone();
                } else {
                    rows.push(prompt.message.clone());
                }
            }
        }
        rows.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    }
    let ids = super::entries::spine(wid, &ctx.projects.tenant_id, &cid, &rows, &source)?;
    let total = ids.len();
    let resolved = if let Some(page) = &options.page {
        raw_window(
            &ids,
            page.limit
                .filter(|n| *n > 0)
                .or(page.default_limit.filter(|n| *n > 0))
                .unwrap_or(80),
            page.before.unwrap_or(0),
            page.before_entry_id.as_deref(),
            page.before_entry_created_at.as_deref(),
        )
    } else {
        let n = options.entry_limit.unwrap_or(total).max(1);
        raw_window(&ids, n, 0, None, None)
    };
    let carried = ids[resolved.start..resolved.end]
        .iter()
        .map(|e| e.0.clone())
        .collect::<BTreeSet<_>>();
    let mut entries = super::entries::assemble_selected(
        wid,
        &ctx.projects.tenant_id,
        &cid,
        &rows,
        &source,
        &carried,
    )?;
    let detail_reads = hydrate(ctx, &manifest, &cid, &mut entries, &source)?;
    let config = config(ctx, wid, &cid).ok().flatten();
    let field = |f: fn(&Config) -> &Option<JsString>| config.as_ref().and_then(|c| f(c).clone());
    let report = Report {
        resume_origin: field(|c| &c.forked_from_conversation_id)
            .filter(|_| cid.starts_with(conversations::RESUME_PREFIX))
            .map(|from| json!({
                "conversationId":cid, "sourceConversationId":from,
                "firstEntryId":rows.iter().find(|m| m.role == "user").map(|m| format!("message:{}", m.id))
            })),
        workspace_id: wid.into(),
        workspace_name: text(&manifest, "name").into(),
        template_id: text(&manifest, "templateId").into(),
        readiness_status: source
            .readiness
            .as_ref()
            .map(|r| text(r, "overallStatus"))
            .unwrap_or("warn")
            .into(),
        entries,
        entry_total: total,
        entry_limit: if options.page.is_some() {
            None
        } else {
            options.entry_limit
        },
        entries_truncated: options.page.is_none() && options.entry_limit.is_some_and(|n| total > n),
        prompt_presets: preset(),
        generated_at: ctx.now()?,
        model_id: field(|c| &c.model_id),
        model_preference: config.as_ref().and_then(|config| config.model_preference.clone()),
        reasoning_effort: field(|c| &c.reasoning_effort),
        permission_mode: field(|c| &c.permission_mode),
        projectless_task: config
            .as_ref()
            .is_some_and(|c| c.projectless_task_binding.is_some()),
    };
    Ok((report, resolved, detail_reads))
}
pub fn report(
    ctx: &Context,
    wid: &str,
    cid: &str,
    options: &ReportOptions,
    owner: &dyn ProjectionOwner,
) -> Result<Report> {
    report_with_send_prompts(ctx, wid, cid, options, owner, &[])
}
pub(crate) fn report_with_send_prompts(
    ctx: &Context, wid: &str, cid: &str, options: &ReportOptions, owner: &dyn ProjectionOwner,
    send_prompts: &[messages::CommittedSendPrompt],
) -> Result<Report> {
    ctx.workspace(wid, "workspace.read")?;
    let source = owner.sources_for_report(ctx, wid, cid, options.include_readiness)?;
    Ok(build(ctx, wid, cid, options, source, send_prompts)?.0)
}
pub fn slice(
    ctx: &Context,
    wid: &str,
    cid: &str,
    page: &PageRequest,
    owner: &dyn ProjectionOwner,
) -> Result<SliceAnswer> {
    slice_with_send_prompts(ctx, wid, cid, page, owner, &[])
}
pub(crate) fn slice_with_send_prompts(
    ctx: &Context, wid: &str, cid: &str, page: &PageRequest, owner: &dyn ProjectionOwner,
    send_prompts: &[messages::CommittedSendPrompt],
) -> Result<SliceAnswer> {
    let start = std::time::Instant::now();
    ctx.workspace(wid, "workspace.read")?;
    let cid = messages::normalize_id(cid);
    let source = owner.sources(ctx, wid, &cid)?;
    let history = source
        .legacy_agent_loop_runs()
        .into_iter()
        .filter(|r| match r.get("conversationId").string() {
            Some(raw) => String::from_utf16(raw.units())
                .is_ok_and(|text| messages::normalize_id(&text) == cid),
            None => false,
        })
        .rev()
        .collect::<Vec<_>>();
    let (report, window, reads) = build(
        ctx,
        wid,
        &cid,
        &ReportOptions {
            include_readiness: false,
            entry_limit: None,
            page: Some(page.clone()),
        },
        source,
        send_prompts,
    )?;
    let config = config(ctx, wid, &cid).ok().flatten();
    let revision = revision(config.as_ref());
    let oldest = report.entries.first();
    let page_value = Json::Object(
        [
            ("total".into(), Json::Number(report.entry_total as f64)),
            ("returned".into(), Json::Number(report.entries.len() as f64)),
            ("olderRemaining".into(), Json::Number(window.start as f64)),
            ("limit".into(), Json::Number(window.limit as f64)),
            ("anchor".into(), Json::String(window.anchor.as_str().into())),
            (
                "oldestEntryId".into(),
                oldest.map_or(Json::Null, |e| Json::String(e.id.clone())),
            ),
            (
                "oldestEntryCreatedAt".into(),
                oldest.map_or(Json::Null, |e| Json::String(e.created_at.as_str().into())),
            ),
            (
                "revisionChanged".into(),
                Json::Bool(
                    page.if_revision
                        .as_ref()
                        .is_some_and(|r| !r.is_empty() && revision != r.as_str()),
                ),
            ),
        ]
        .into_iter()
        .collect(),
    );
    let cost = json!({"entriesIndexed":report.entry_total,"entriesAssembled":report.entries.len(),"snapshotDetailReads":reads,"windowStart":window.start,"windowEnd":window.end,"anchor":window.anchor,"spine":"built","ms":start.elapsed().as_millis()});
    Ok(SliceAnswer {
        slice: Slice {
            selected_conversation_id: cid,
            selected_conversation_archived: config.is_some_and(|c| c.archived == Some(true)),
            conversation_report: report,
            agent_loop_history: history,
            start_provenance: None,
        },
        revision,
        page: page_value,
        origin: "window".into(),
        cost,
    })
}
