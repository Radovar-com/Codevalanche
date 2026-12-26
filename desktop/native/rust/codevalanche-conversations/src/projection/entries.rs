use super::{raw_value, text, visible_path, RawLegacySources, SourceSnapshot};
use crate::{
    imports::raw::Json,
    messages::{self, Message},
    Result,
};
use codevalanche_conversation_import::JsString;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
mod choice;
use choice::{preferred, provider};
struct LegacyRow<'a> {
    raw: &'a Json,
    // Enum/date/prefix inspection only. User text, IDs, and metadata below
    // always come from raw, including equality at canonical driver gates.
    scalar: Value,
}
impl std::ops::Deref for LegacyRow<'_> {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.scalar
    }
}
fn legacy_rows<'a>(document: &'a Json, key: &str) -> Vec<LegacyRow<'a>> {
    document
        .get(key)
        .array()
        .iter()
        .map(|raw| LegacyRow {
            raw,
            scalar: crate::projection_sources::scalar_view(raw),
        })
        .collect()
}
fn raw_string(row: &LegacyRow<'_>, key: &str) -> JsString {
    row.raw.get(key).string().cloned().unwrap_or_default()
}
fn prefixed(prefix: &str, id: &JsString) -> JsString {
    let mut text = JsString::from(prefix);
    text.push(id);
    text
}
fn scope_matches(row: &LegacyRow<'_>, key: &str, cid: &str) -> bool {
    let raw = raw_string(row, key);
    match String::from_utf16(raw.units()) {
        Ok(value) => messages::normalize_id(&value) == cid,
        Err(_) => false,
    }
}
fn raw_array(row: &LegacyRow<'_>, key: &str) -> Vec<Json> {
    row.raw.get(key).array().to_vec()
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Origin {
    pub task_id: String,
    pub provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_title: Option<JsString>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: JsString,
    pub kind: String,
    pub title: JsString,
    pub body: JsString,
    pub status: String,
    pub changed_paths: Vec<JsString>,
    pub changed_files: Vec<Json>,
    pub changed_file_diffs: Vec<Json>,
    pub coordination_file_diffs: Vec<Json>,
    pub related_id: Option<JsString>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<Origin>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steer_segment_lead: Option<JsString>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
/// SOL-24n: the id prefix of a Coordinator correction delivered into a running turn
/// (`missions-delivered:<run>:<intent>`, `steering.rs` in codevalanche-missions).
pub const MISSIONS_DELIVERED: &str = "missions-delivered:";
/// SOL-24n: a Coordinator message waiting for the agent's next turn (`missions-queued:<inbox id>`).
pub const MISSIONS_QUEUED: &str = "missions-queued:";
pub(super) fn from_coordinator(id: &str) -> bool {
    id.starts_with(MISSIONS_DELIVERED) || id.starts_with(MISSIONS_QUEUED)
}
/// The order messages are shown in; `persisted` is the order they were written in. Copied rows of
/// one moment keep the order they were written in: their numbers (`fork-<copy>-10-…`) don't sort.
fn order(rows: &mut [&Message], persisted: &[Message]) {
    let written = persisted
        .iter()
        .enumerate()
        .filter(|(_, m)| m.origin_conversation_id.is_some())
        .map(|(index, m)| ((m.id.as_str(), m.role.as_str()), index))
        .collect::<BTreeMap<_, _>>();
    let place = |m: &Message| {
        written.get(&(m.id.as_str(), m.role.as_str())).copied().unwrap_or(usize::MAX)
    };
    // A run's answer goes right after its question of the same moment. Placing it by the question
    // keeps one order for all rows: comparing the two by role and the rest by id went in circles
    // around a message sent into the run, and a sort that meets a circle panics.
    let mut asked = std::collections::HashMap::<(&str, &str), (usize, &str)>::new();
    for m in rows.iter().copied().filter(|m| m.role == "user") {
        if let Some(run) = &m.run_id {
            let at = (place(m), m.id.as_str());
            let last = asked.entry((m.created_at.as_str(), run.as_str())).or_insert(at);
            *last = at.max(*last);
        }
    }
    rows.sort_by_cached_key(|m| {
        let own = (place(m), m.id.as_str());
        let question = m.run_id.as_deref().filter(|_| m.role != "user")
            .and_then(|run| asked.get(&(m.created_at.as_str(), run)).copied());
        (m.created_at.as_str(), question.unwrap_or(own), question.is_some(), own)
    });
}
/// A conversation's rows as they are shown, for a copy to be cut and written in that order.
pub(super) fn as_shown(rows: Vec<Message>) -> Vec<Message> {
    let mut shown = rows.iter().collect::<Vec<_>>();
    order(&mut shown, &rows);
    // Within one moment `assemble` puts a run's own messages after the others.
    shown.sort_by(|a, b| {
        let of_run = |m: &Message| m.run_id.is_some() && !from_coordinator(&m.id);
        a.created_at.cmp(&b.created_at).then_with(|| of_run(a).cmp(&of_run(b)))
    });
    shown.into_iter().cloned().collect()
}
fn entry(
    id: impl Into<JsString>,
    kind: &str,
    title: JsString,
    body: JsString,
    status: &str,
    related: Option<JsString>,
    created: &str,
) -> Entry {
    Entry {
        id: id.into(),
        kind: kind.into(),
        title,
        body,
        status: status.into(),
        changed_paths: vec![],
        changed_files: vec![],
        changed_file_diffs: vec![],
        coordination_file_diffs: vec![],
        related_id: related,
        origin: None,
        created_at: created.into(),
        steer_segment_lead: None,
        extra: Map::new(),
    }
}
fn paths(values: &Json) -> Vec<JsString> {
    let mut result = Vec::new();
    for p in values.array().iter().filter_map(Json::string) {
        if visible_path(&String::from_utf16_lossy(p.units())) && !result.iter().any(|s| s == p) {
            result.push(p.clone())
        }
    }
    result
}
fn files(values: Vec<Json>) -> Vec<Json> {
    values
        .into_iter()
        .filter(|v| {
            v.get("path")
                .string()
                .is_some_and(|s| visible_path(&String::from_utf16_lossy(s.units())))
        })
        .collect()
}
pub(crate) fn loop_status(status: &str, claim: &str) -> &'static str {
    if claim == "verified" {
        "success"
    } else if matches!(status, "failed" | "cancelled") || claim == "failed" {
        "blocked"
    } else {
        "warning"
    }
}
fn message_status(m: &Message, run: Option<&&LegacyRow<'_>>) -> String {
    let status = if let Some(run) = run {
        loop_status(text(run, "status"), text(&run["claimVerdict"], "verdict"))
    } else if let Some(status) = &m.run_status {
        if status == "completed"
            && m.run_id
                .as_ref()
                .is_some_and(|s| s.starts_with("quick_chat_text_"))
        {
            "success"
        } else {
            loop_status(status, "")
        }
    } else {
        "neutral"
    };
    if status == "neutral" {
        match m.extra.get("status").and_then(Value::as_str) {
            Some("done") => "success",
            Some("error") => "blocked",
            _ => status,
        }
        .into()
    } else {
        status.into()
    }
}
fn normalize_assistant(body: &JsString) -> JsString {
    if ![
        "Run:",
        "Evidence captured:",
        "Tool output:",
        "Tool exited:",
        "Tool resolved:",
        "Recent agent events:",
        "generated a workspace diff",
    ]
    .iter()
    .any(|n| includes_js(body, n))
    {
        return body.clone();
    }
    let lines = split_js(body, "\n");
    let field = |label: &str| {
        lines
            .iter()
            .find_map(|line| strip_js(line, &format!("{label}:")))
            .map(|s| trim_periods(s.trim()))
    };
    let mut result = JsString::from("Codevalanche worked on your request in this project.");
    if let Some(files) = field("Changed files") {
        result.push_str("\nFiles touched: ");
        result.push(&files);
        result.push_str(".");
    }
    result.push_str("\n");
    let status = field("Status").unwrap_or_default().to_lowercase();
    result.push_str(if status == "applied" {
        "The changes were applied to the project."
    } else if status == "rejected" {
        "The changes were rejected."
    } else if status == "failed" {
        "The run did not succeed."
    } else {
        "The changes are ready for review."
    });
    result
}

fn format_prompt(prompt: &JsString) -> JsString {
    let mut units = Vec::new();
    let mut cursor = 0;
    while cursor < prompt.len() {
        let unit = prompt.units()[cursor];
        if unit == 13 {
            units.push(10);
            if prompt.units().get(cursor + 1) == Some(&10) {
                cursor += 1;
            }
        } else {
            units.push(unit);
        }
        cursor += 1;
    }
    let normalized = JsString::from_units(units).trim();
    let lines = split_js(&normalized, "\n");
    let lines = if lines.first().is_some_and(|l| l.starts_with("Page: ")) {
        &lines[1..]
    } else {
        &lines[..]
    };
    if let Some(first) = lines.first() {
        if let Some(label) =
            strip_js(first, "Preview annotation:").or_else(|| strip_js(first, "Page annotation:"))
        {
            if let Some(words) = lines[1..]
                .iter()
                .find_map(|l| strip_js(l, "Requested change:").or_else(|| strip_js(l, "Note:")))
            {
                let mut result = words.trim();
                result.push_str("\n\n[1] ");
                result.push(&label.trim());
                return result;
            }
        }
    }
    prompt.clone()
}
fn accepted(
    source: &SourceSnapshot,
    wid: &str,
    tenant: &str,
    cid: &str,
) -> Result<BTreeMap<JsString, crate::imports::raw::Json>> {
    let fallback;
    let e = match &source.raw_canonical_evidence {
        Some(raw) => raw,
        None => {
            fallback = serde_json::from_str::<crate::imports::raw::Json>(
                &source.canonical_evidence.to_string(),
            )?;
            &fallback
        }
    };
    let snapshot = e.get("snapshot");
    let identity = snapshot.get("identity");
    if !e.get("state").eq("available")
        || snapshot.get("repairedTornTail").bool()
        || !identity.get("tenantId").eq(tenant)
        || !identity.get("workspaceId").eq(wid)
        || messages::normalize_id(&identity.get("conversationId").text().unwrap_or_default()) != cid
    {
        return Ok(BTreeMap::new());
    }
    Ok(snapshot
        .get("acceptedTurns")
        .array()
        .iter()
        .filter_map(|v| v.get("runId").string().map(|id| (id.clone(), v.clone())))
        .collect())
}
fn canonical_mirror(m: &Message, turn: &crate::imports::raw::Json) -> bool {
    let expected = if m.role == "user" {
        turn.get("userMessage")
    } else {
        turn.get("assistantMessage")
    };
    expected
        .get("body")
        .string()
        .is_some_and(|body| &m.body == body)
        && (m.model_id.is_empty()
            || turn
                .get("executed")
                .get("selectedModelId")
                .string()
                .is_some_and(|id| &m.model_id == id)
            || turn
                .get("executed")
                .get("executedModelId")
                .string()
                .is_some_and(|id| &m.model_id == id))
        && (m.run_status.is_none()
            || m.run_status.as_deref()
                == turn.get("executed").get("terminalStatus").text().as_deref())
}
pub fn assemble(
    wid: &str,
    tenant: &str,
    cid: &str,
    persisted: &[Message],
    source: &SourceSnapshot,
) -> Result<Vec<Entry>> {
    assemble_mode(wid, tenant, cid, persisted, source, false, None)
}
pub(crate) fn spine(
    wid: &str,
    tenant: &str,
    cid: &str,
    persisted: &[Message],
    source: &SourceSnapshot,
) -> Result<Vec<(JsString, String)>> {
    Ok(
        assemble_mode(wid, tenant, cid, persisted, source, true, None)?
            .into_iter()
            .map(|e| (e.id, e.created_at))
            .collect(),
    )
}
pub(crate) fn assemble_selected(
    wid: &str,
    tenant: &str,
    cid: &str,
    persisted: &[Message],
    source: &SourceSnapshot,
    ids: &BTreeSet<JsString>,
) -> Result<Vec<Entry>> {
    assemble_mode(wid, tenant, cid, persisted, source, false, Some(ids))
}
fn carry(
    id: &JsString,
    spine: bool,
    ids: Option<&BTreeSet<JsString>>,
    body: impl FnOnce() -> JsString,
) -> JsString {
    if spine || ids.is_some_and(|ids| !ids.contains(id)) {
        JsString::default()
    } else {
        body()
    }
}
fn assemble_mode(
    wid: &str,
    tenant: &str,
    cid: &str,
    persisted: &[Message],
    source: &SourceSnapshot,
    spine: bool,
    ids: Option<&BTreeSet<JsString>>,
) -> Result<Vec<Entry>> {
    let cid = messages::normalize_id(cid);
    let accepted = accepted(source, wid, tenant, &cid)?;
    let fallback;
    let legacy = if let Some(raw) = &source.raw_legacy {
        raw
    } else {
        fallback = RawLegacySources {
            activity: Json::Object(
                [(
                    "entries".into(),
                    Json::Array(source.activity.entries.iter().map(raw_value).collect()),
                )]
                .into_iter()
                .collect(),
            ),
            agent_loops: Json::Object(
                [(
                    "runs".into(),
                    Json::Array(source.agent_loops.runs.iter().map(raw_value).collect()),
                )]
                .into_iter()
                .collect(),
            ),
            assistant_history: Json::Object(
                [(
                    "turns".into(),
                    Json::Array(
                        source
                            .assistant_history
                            .turns
                            .iter()
                            .map(raw_value)
                            .collect(),
                    ),
                )]
                .into_iter()
                .collect(),
            ),
        };
        &fallback
    };
    let loop_rows = legacy_rows(&legacy.agent_loops, "runs");
    let activity_rows = legacy_rows(&legacy.activity, "entries");
    let assistant_rows = legacy_rows(&legacy.assistant_history, "turns");
    let selected = loop_rows
        .iter()
        .filter(|r| scope_matches(r, "conversationId", &cid))
        .collect::<Vec<_>>();
    let mut hidden = BTreeSet::new();
    let runs = selected
        .into_iter()
        .filter(|r| {
            let driver = raw_string(r, "driverRunId").trim();
            let visible = driver.is_empty()
                || accepted
                    .get(&raw_string(r, "id"))
                    .is_some_and(|a| a.get("driverRunId").string() == Some(&driver));
            if !visible {
                hidden.insert(raw_string(r, "id"));
            }
            visible
        })
        .collect::<Vec<_>>();
    let run_map = runs
        .iter()
        .map(|r| (raw_string(r, "id"), *r))
        .collect::<BTreeMap<_, _>>();
    let all_runs = loop_rows
        .iter()
        .map(|r| (raw_string(r, "id"), r))
        .collect::<BTreeMap<_, _>>();
    let run_ids = runs
        .iter()
        .map(|r| raw_string(r, "id"))
        .collect::<BTreeSet<_>>();
    let mut by_id = BTreeMap::<(String, String), &Message>::new();
    for m in persisted
        .iter()
        .filter(|m| messages::normalize_id(&m.conversation_id) == cid)
    {
        let key = (m.id.clone(), m.role.clone());
        if let Some(previous) = by_id.remove(&key) {
            let left = previous
                .run_id
                .as_ref()
                .and_then(|id| accepted.get(&JsString::from(id)));
            let right = m
                .run_id
                .as_ref()
                .and_then(|id| accepted.get(&JsString::from(id)));
            let l = left.is_some_and(|a| canonical_mirror(&previous, a));
            let r = right.is_some_and(|a| canonical_mirror(m, a));
            let chosen = if l != r {
                if r {
                    m
                } else {
                    previous
                }
            } else if left.is_some() != right.is_some() {
                if right.is_some() {
                    m
                } else {
                    previous
                }
            } else {
                preferred(previous, m)
            };
            by_id.insert(key, chosen);
        } else {
            by_id.insert(key, m);
        }
    }
    let mut selected_messages = by_id
        .into_values()
        .filter(|m| {
            m.run_id
                .as_ref()
                .is_none_or(|id| !hidden.contains(&JsString::from(id)))
        })
        .collect::<Vec<_>>();
    order(&mut selected_messages, persisted);
    let mut by_role = indexmap::IndexMap::<String, &Message>::new();
    let mut rows = Vec::new();
    for m in selected_messages {
        // SOL-24n: a Coordinator correction is never one of the run's own
        // messages, so it never stands in for (or is replaced by) the agent's text.
        if from_coordinator(&m.id) {
            rows.push(m);
            continue;
        }
        if let Some(run) = &m.run_id {
            let key = format!("{run}:{}", m.role);
            if let Some(old) = by_role.get(&key).copied() {
                by_role.insert(key, preferred(old, m));
            } else {
                by_role.insert(key, m);
            }
        } else {
            rows.push(m)
        }
    }
    rows.extend(by_role.into_values());
    rows.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    let persisted_runs = rows
        .iter()
        .filter(|m| m.role == "assistant")
        .filter_map(|m| m.run_id.as_ref().map(JsString::from))
        .collect::<BTreeSet<_>>();
    let loop_id =
        regex::Regex::new(r"(?i)\bAgent loop\s+([a-z0-9_-]+)\s+(?:completed|wrote)\b").unwrap();
    let related = |v: &LegacyRow<'_>| -> Option<JsString> {
        let id = raw_string(v, "turnId");
        if !id.is_empty() {
            Some(id)
        } else {
            loop_id
                .captures(text(v, "summary"))
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().into())
        }
    };
    let mut changes = BTreeMap::<JsString, Vec<Json>>::new();
    for activity in &activity_rows {
        if let Some(id) = related(activity) {
            changes
                .entry(id)
                .or_default()
                .extend(files(raw_array(activity, "fileChanges")));
        }
    }
    let mut result = Vec::new();
    for m in &rows {
        let lookup_id = if m.role == "user" {
            None
        } else {
            m.run_id.as_deref()
        };
        let run = lookup_id.and_then(|id| run_map.get(&JsString::from(id)));
        let changed = lookup_id
            .and_then(|id| changes.get(&JsString::from(id)))
            .cloned()
            .unwrap_or_default();
        let changed_paths = if let Some(run) = run {
            paths(run.raw.get("changedPaths"))
        } else {
            paths(&Json::Array(
                changed
                    .iter()
                    .map(|v| v.get("path").clone())
                    .collect::<Vec<_>>(),
            ))
        };
        // SOL-24n: a Coordinator correction taken into the agent's running turn
        // is saved in the agent's chat with role assistant (`post_in`, id
        // `missions-delivered:<run>:<intent>`). It is the Coordinator's words,
        // input to the agent like the task it was given, never the agent's own.
        let from_coordinator = from_coordinator(&m.id);
        let mut e = entry(
            format!("message:{}", m.id),
            if m.role == "user" || from_coordinator {
                "user"
            } else {
                "agent"
            },
            m.title.clone(),
            carry(
                &JsString::from(format!("message:{}", m.id)),
                spine,
                ids,
                || m.body.clone(),
            ),
            &message_status(m, run),
            m.run_id.as_ref().map(JsString::from),
            &m.created_at,
        );
        e.changed_files = changed;
        e.changed_paths = changed_paths;
        let origin = m.origin_conversation_id.as_deref().unwrap_or(&cid);
        let recorded = m
            .run_id
            .as_deref()
            .and_then(|id| all_runs.get(&JsString::from(id)));
        let trusted = m.origin_conversation_id.is_some()
            || m.extra.get("runtimeProvenance").is_some_and(|p| {
                p["kind"] == "codevalanche_desktop_agent_run"
                    && p["runId"] == m.run_id.as_deref().unwrap_or("")
                    && p["role"] == m.role
            });
        let provider = recorded
            .filter(|r| raw_string(r, "conversationId") == origin && trusted)
            .and_then(|r| {
                let executed = text(&r["modelRouting"], "executedModelId");
                provider(if executed.is_empty() {
                    text(r, "modelId")
                } else {
                    executed
                })
            });
        e.origin = Some(Origin {
            task_id: origin.into(),
            provider_id: if from_coordinator { None } else { provider },
            task_title: None,
        });
        if from_coordinator {
            e.extra
                .insert("from".into(), Value::String("coordinator".into()));
        }
        if !spine && ids.is_none_or(|ids| ids.contains(&e.id)) {
            for k in [
                "hasRuntimeGeneratedNormalSuccessReceipt",
                "statusLabel",
                "promptOrigin",
                "promptBodyKind",
                "queueRowId",
            ] {
                if let Some(v) = m.extra.get(k) {
                    e.extra.insert(k.into(), v.clone());
                }
            }
            if m.extra
                .get("attachments")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
            {
                e.extra
                    .insert("attachments".into(), m.extra["attachments"].clone());
            }
            if m.extra
                .get("steerSegments")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
            {
                e.extra
                    .insert("steerSegments".into(), m.extra["steerSegments"].clone());
                if m.extra
                    .get("steerSegmentLead")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    e.steer_segment_lead = m
                        .extra
                        .get("steerSegmentLead")
                        .and_then(Value::as_str)
                        .map(JsString::from);
                }
                if m.steer_segment_lead.as_ref().is_some_and(|s| !s.is_empty()) {
                    e.steer_segment_lead = m.steer_segment_lead.clone();
                }
            }
        }
        result.push(e);
    }
    for activity in &activity_rows {
        let source_name = text(activity, "source");
        // Internal bookkeeping, known by its source: it never leaves the engine as a row.
        if matches!(source_name, "ai_usage" | "agent_tool") {
            continue;
        }
        let turn = raw_string(activity, "turnId");
        if !turn.is_empty() {
            if !run_ids.contains(&turn) {
                continue;
            }
        } else if !messages::is_retired_general(&cid) {
            continue;
        }
        if related(activity)
            .is_some_and(|r| run_ids.contains(&r) || loop_id.is_match(text(activity, "summary")))
        {
            continue;
        }
        let actor = text(activity, "actor");
        let title = activity_title(activity);
        let mut e = entry(
            prefixed("activity:", &raw_string(activity, "id")),
            match actor {
                "assistant" => "agent",
                "user" => "user",
                _ => "system",
            },
            title.into(),
            carry(
                &prefixed("activity:", &raw_string(activity, "id")),
                spine,
                ids,
                || raw_string(activity, "summary"),
            ),
            "neutral",
            if turn.is_empty() { None } else { Some(turn) },
            text(activity, "createdAt"),
        );
        e.changed_files = files(raw_array(activity, "fileChanges"));
        e.changed_paths = e
            .changed_files
            .iter()
            .filter_map(|c| c.get("path").string().cloned())
            .collect();
        e.coordination_file_diffs = files(
            activity
                .raw
                .get("metadata")
                .get("coordination")
                .get("changedFileDiffs")
                .array()
                .to_vec(),
        );
        if e.changed_files.is_empty() && source_name == "agent_coordination" {
            e.changed_paths = coordination_paths(&raw_string(activity, "summary"));
        }
        result.push(e);
    }
    for turn in assistant_rows.iter().filter(|t| {
        scope_matches(t, "conversationId", &cid)
            && !hidden.contains(&raw_string(t, "id"))
            && !persisted_runs.contains(&raw_string(t, "id"))
    }) {
        let id = raw_string(turn, "id");
        let date = text(turn, "createdAt");
        result.push(entry(
            prefixed("assistant-prompt:", &id),
            "user",
            "Prompt".into(),
            carry(&prefixed("assistant-prompt:", &id), spine, ids, || {
                raw_string(turn, "prompt")
            }),
            "neutral",
            Some(id.clone()),
            date,
        ));
        let fallback = turn["fallbackUsed"] == true;
        let mut e = entry(
            prefixed("assistant:", &id),
            "agent",
            if fallback {
                "Assistant fallback turn"
            } else {
                "Assistant turn"
            }
            .into(),
            carry(&prefixed("assistant:", &id), spine, ids, || {
                normalize_assistant(&raw_string(turn, "summary"))
            }),
            if fallback { "warning" } else { "success" },
            Some(id.clone()),
            date,
        );
        e.changed_paths = paths(turn.raw.get("changedPaths"));
        e.changed_files = files(raw_array(turn, "fileChanges"));
        result.push(e);
    }
    for run in runs
        .into_iter()
        .filter(|r| !persisted_runs.contains(&raw_string(r, "id")))
    {
        let id = raw_string(run, "id");
        let prompt = raw_string(run, "displayPrompt").trim();
        let prompt = if prompt.is_empty() {
            raw_string(run, "prompt")
        } else {
            prompt
        };
        result.push(entry(
            prefixed("agent-loop-prompt:", &id),
            "user",
            "Prompt".into(),
            carry(&prefixed("agent-loop-prompt:", &id), spine, ids, || {
                format_prompt(&prompt)
            }),
            "neutral",
            Some(id.clone()),
            text(run, "startedAt"),
        ));
        let summary = raw_string(run, "summary").trim();
        let body = if summary.is_empty() {
            if run["status"] == "failed" {
                JsString::from(
                    "I couldn't complete this request. Please retry or pick another model.",
                )
            } else {
                JsString::from("No answer was produced.")
            }
        } else {
            summary
        };
        let mut e = entry(
            prefixed("agent-loop:", &id),
            "agent",
            if run["fallbackUsed"] == true {
                "Audited agent loop fallback"
            } else {
                "Audited agent loop"
            }
            .into(),
            carry(&prefixed("agent-loop:", &id), spine, ids, || body),
            loop_status(text(run, "status"), text(&run["claimVerdict"], "verdict")),
            Some(id.clone()),
            text(run, "completedAt"),
        );
        e.changed_paths = paths(run.raw.get("changedPaths"));
        e.changed_files = changes.get(&id).cloned().unwrap_or_default();
        result.push(e);
    }
    if let Some(ready) = &source.readiness {
        let status = text(ready, "overallStatus");
        result.push(entry(
            format!("readiness:{}", text(ready, "generatedAt")),
            "artifact",
            "Current delivery readiness".into(),
            format!(
                "{}: {} blockers, {} warnings.",
                status.to_uppercase(),
                ready["blockingCount"],
                ready["warningCount"]
            )
            .into(),
            match status {
                "pass" => "success",
                "blocked" => "blocked",
                _ => "warning",
            },
            None,
            text(ready, "generatedAt"),
        ));
    }
    result.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    if let Some(ids) = ids {
        result.retain(|e| ids.contains(&e.id));
    }
    Ok(result)
}
fn activity_title(v: &Value) -> String {
    if text(v, "source") == "agent_coordination" {
        if text(v, "actor") != "user" {
            return "Workspace revision advisory".into();
        }
        let s = text(v, "summary");
        let label = if s.starts_with("User refreshed context") {
            "Context refreshed"
        } else if s.starts_with("User chose to continue") {
            "Continue on latest"
        } else if s.starts_with("User chose to retry")
            || s.starts_with("User chose to run the paused draft rebased")
        {
            "Retry paused draft"
        } else if s.starts_with("User chose to revise") {
            "Answer in draft"
        } else {
            "Recovery action"
        };
        return format!("Recovery: {label}");
    }
    match text(v, "source") {
        "workspace_create" => "Project created",
        "file_save" => "File edited",
        "assistant_turn" => "Assistant wrote files",
        "snapshot_restore" => "Snapshot restored",
        other => other,
    }
    .into()
}
fn split_js(text: &JsString, separator: &str) -> Vec<JsString> {
    let separator = separator.encode_utf16().collect::<Vec<_>>();
    let mut rows = Vec::new();
    let mut start = 0;
    let mut cursor = 0;
    while cursor + separator.len() <= text.len() {
        if text.units()[cursor..].starts_with(&separator) {
            rows.push(text.slice(start, cursor));
            cursor += separator.len();
            start = cursor;
        } else {
            cursor += 1;
        }
    }
    rows.push(text.slice(start, text.len()));
    rows
}
fn includes_js(text: &JsString, needle: &str) -> bool {
    let units = needle.encode_utf16().collect::<Vec<_>>();
    text.units().windows(units.len()).any(|part| part == units)
}
fn strip_js(text: &JsString, prefix: &str) -> Option<JsString> {
    text.starts_with(prefix)
        .then(|| text.slice(prefix.encode_utf16().count(), text.len()))
}
fn trim_periods(text: JsString) -> JsString {
    let mut end = text.len();
    while end > 0 && text.units()[end - 1] == 46 {
        end -= 1;
    }
    text.slice(0, end)
}
fn coordination_paths(summary: &JsString) -> Vec<JsString> {
    let parts = split_js(summary, "Relevant paths:");
    let Some(tail) = parts.get(1) else {
        return vec![];
    };
    let value = trim_periods(split_js(tail, " Draft:")[0].trim());
    let proxy = String::from_utf16_lossy(value.units());
    let re = regex::Regex::new(r"(?i)\s+and\s+\d+\s+more$").unwrap();
    let end = re
        .find(&proxy)
        .map_or(value.len(), |m| proxy[..m.start()].encode_utf16().count());
    split_js(&value.slice(0, end), ",")
        .into_iter()
        .map(|p| p.trim())
        .filter(|p| visible_path(&String::from_utf16_lossy(p.units())))
        .collect()
}

#[cfg(test)]
mod internal_row_tests {
    use super::*;

    /// The chat hides bookkeeping rows here, by source. What the row says, in any
    /// words, never decides it.
    #[test]
    fn bookkeeping_rows_never_leave_the_engine_whatever_they_say() {
        let row = |id: &str, source: &str| {
            serde_json::json!({"id": id, "workspaceId": "ws", "tenantId": "tenant", "source": source, "actor": "assistant",
                "summary": "Reworded.", "fileChanges": [], "createdAt": "2026-11-24T10:00:00.000Z"})
        };
        let source: SourceSnapshot = serde_json::from_value(serde_json::json!({
            "activity": {"entries": [row("usage", "ai_usage"), row("tool", "agent_tool"), row("save", "file_save")]},
            "agentLoops": {"runs": []}, "assistantHistory": {"turns": []}, "readiness": null, "canonicalEvidence": null
        }))
        .unwrap();
        let entries = assemble("ws", "tenant", messages::RETIRED_GENERAL_ID, &[], &source).unwrap();
        let ids: Vec<String> = entries.iter().map(|e| e.id.to_string()).collect();
        assert_eq!(ids, ["activity:save"]);
    }
}

#[cfg(test)]
mod sol_24n_from_coordinator_tests {
    use super::*;

    fn message(id: &str, role: &str, body: &str, at: &str, run: Option<&str>) -> Message {
        let mut row = serde_json::json!({
            "id": id, "conversationId": "agent-chat", "role": role, "title": "", "body": body,
            "createdAt": at, "modelId": "claude-opus"
        });
        if let Some(run) = run {
            row["runId"] = serde_json::json!(run);
        }
        serde_json::from_value(row).unwrap()
    }

    /// SOL-24n: the Coordinator's correction taken into the agent's running turn
    /// reads in the report as the Coordinator's input, never as the agent's text.
    #[test]
    fn sol_24n_a_correction_delivered_into_the_run_reads_as_the_coordinators() {
        let source: SourceSnapshot = serde_json::from_value(serde_json::json!({
            "activity": {"entries": []}, "agentLoops": {"runs": []}, "assistantHistory": {"turns": []},
            "readiness": null, "canonicalEvidence": null
        }))
        .unwrap();
        // As `post_in` writes it (no run id), and, defensively, with the run's id.
        for correction_run in [None, Some("run_missions_1")] {
            let rows = vec![
                message(
                    "task-1",
                    "user",
                    "Do the task",
                    "2026-11-24T10:00:00.000Z",
                    Some("run_missions_1"),
                ),
                message(
                    "reply-1",
                    "assistant",
                    "Working on it",
                    "2026-11-24T10:00:01.000Z",
                    Some("run_missions_1"),
                ),
                message(
                    "missions-delivered:run_missions_1:intent_1",
                    "assistant",
                    "partea ta: P5",
                    "2026-11-24T10:00:02.000Z",
                    correction_run,
                ),
                message(
                    "reply-2",
                    "assistant",
                    "Done, kept the name",
                    "2026-11-24T10:00:03.000Z",
                    Some("run_missions_2"),
                ),
                message(
                    "missions-queued:7",
                    "assistant",
                    "After this, add tests.",
                    "2026-11-24T10:00:04.000Z",
                    None,
                ),
            ];
            let entries = assemble("ws", "tenant", "agent-chat", &rows, &source).unwrap();
            let find = |id: &str| {
                entries
                    .iter()
                    .find(|e| e.id.to_string() == format!("message:{id}"))
                    .unwrap_or_else(|| panic!("{id}: {entries:?}"))
            };
            let correction = find("missions-delivered:run_missions_1:intent_1");
            assert_eq!(correction.kind, "user");
            assert_eq!(
                correction.extra.get("from"),
                Some(&Value::String("coordinator".into()))
            );
            assert!(correction
                .origin
                .as_ref()
                .is_none_or(|o| o.provider_id.is_none()));
            let reply = find("reply-1");
            assert_eq!(reply.kind, "agent");
            assert!(reply.extra.get("from").is_none());
            assert_eq!(find("task-1").kind, "user");
            // Nothing the agent wrote is lost, and the order is kept.
            assert_eq!(find("reply-2").kind, "agent");
            // SOL-24n 0012: a message waiting for the next turn is the Coordinator's too.
            assert_eq!(find("missions-queued:7").kind, "user");
            let order: Vec<String> = entries
                .iter()
                .filter(|e| e.id.to_string().starts_with("message:"))
                .map(|e| e.id.to_string())
                .collect();
            assert_eq!(
                order,
                [
                    "message:task-1",
                    "message:reply-1",
                    "message:missions-delivered:run_missions_1:intent_1",
                    "message:reply-2",
                    "message:missions-queued:7",
                ],
                "{correction_run:?}"
            );
        }
    }
}
