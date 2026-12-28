//! Comment threads on a page, kept in `<page>/threads.json` next to its versions and outside Git.
//!
//! The person's actions arrive from the app after a click; the agent's replies arrive through the page
//! tools. Nothing a displayed page posts reaches this module. Every action is idempotent: the app names
//! the thread and comment ids, so a repeated request after a lost answer changes nothing.
use super::{catalog::mutate_existing, id, invalid_issue, missing, open_store, store};
use crate::{fs, ProjectsContext, ProjectsError, ProjectsResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::Path;
use uuid::Uuid;

pub const MAX_THREADS: usize = 500;
const MAX_COMMENTS: usize = 200;
const MAX_TEXT: usize = 4000;

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Anchor {
    pub version: u64,
    pub anchor_id: Option<String>,
    pub selector: String,
    pub quote: Option<String>,
    pub prefix: Option<String>,
    pub suffix: Option<String>,
    pub element_text: Option<String>,
    pub html_excerpt: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_label: Option<String>,
    pub text: String,
    pub at: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sent {
    pub at: String,
    pub conversation_id: String,
    pub turn_id: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AnchoredElement {
    pub tag: String,
    pub anchor: Anchor,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: String,
    pub page_id: String,
    pub tag: String,
    pub anchor: Anchor,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_anchors: Vec<AnchoredElement>,
    pub status: String,
    pub resolved_by: Option<String>,
    pub sent: Option<Sent>,
    pub comments: Vec<Comment>,
}

fn name(page: Uuid) -> String {
    format!("{page}/threads.json")
}

fn load(root: &Path, page: Uuid) -> ProjectsResult<Vec<Thread>> {
    let path = fs::checked_path(root, &name(page), false)?;
    match fs::read_json(&path) {
        Ok(value) => {
            let rows = value["threads"].as_array().ok_or_else(store::corrupt)?;
            // A row an older or damaged writer left behind is skipped, never rewritten into something else.
            Ok(rows
                .iter()
                .filter_map(|row| serde_json::from_value::<Thread>(row.clone()).ok())
                .filter(|t| t.page_id == page.to_string())
                .take(MAX_THREADS)
                .collect())
        }
        Err(e) if e.status == 404 => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

fn save(root: &Path, page: Uuid, threads: &[Thread]) -> ProjectsResult<()> {
    store::save(root, &name(page), &json!({ "threads": threads }))
}

/// Open threads per page, for the page cards.
pub(super) fn open_count(root: &Path, page: Uuid) -> usize {
    load(root, page)
        .map(|rows| rows.iter().filter(|t| t.status == "open").count())
        .unwrap_or(0)
}

fn bad_request() -> ProjectsError {
    invalid_issue("comment_request", "The comment request is not valid.")
}

fn bad_anchor() -> ProjectsError {
    invalid_issue("comment_anchor", "The comment's place on the page is not valid.")
}

fn reply_limit() -> ProjectsError {
    invalid_issue("comment_reply_limit", "This thread has reached its limit of 200 comments.")
}

fn identifier(value: &Value, field: &str) -> ProjectsResult<String> {
    value[field]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 80 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        .map(str::to_owned)
        .ok_or_else(bad_request)
}

fn text(value: &Value) -> ProjectsResult<String> {
    value["text"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= MAX_TEXT)
        .map(str::to_owned)
        .ok_or_else(|| invalid_issue("comment_text", "Write a comment of at most 4000 characters."))
}

fn short(value: &Value, limit: usize) -> ProjectsResult<Option<String>> {
    match value {
        Value::Null => Ok(None),
        Value::String(s) if s.chars().count() <= limit => Ok((!s.is_empty()).then(|| s.clone())),
        _ => Err(bad_anchor()),
    }
}

fn anchor(value: &Value, latest: u64) -> ProjectsResult<Anchor> {
    let version = value["version"].as_u64().filter(|v| *v >= 1 && *v <= latest).ok_or_else(bad_anchor)?;
    let selector = value["selector"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .ok_or_else(bad_anchor)?
        .to_owned();
    let html_excerpt = value["htmlExcerpt"]
        .as_str()
        .filter(|s| s.chars().count() <= 2000)
        .ok_or_else(bad_anchor)?
        .to_owned();
    Ok(Anchor {
        version,
        anchor_id: short(&value["anchorId"], 120)?,
        selector,
        quote: short(&value["quote"], 300)?,
        prefix: short(&value["prefix"], 40)?,
        suffix: short(&value["suffix"], 40)?,
        element_text: short(&value["elementText"], 120)?,
        html_excerpt,
    })
}

fn tag(value: &Value) -> ProjectsResult<String> {
    value["tag"]
        .as_str()
        .filter(|s| {
            let b = s.as_bytes();
            !b.is_empty() && b.len() <= 24 && b[0].is_ascii_lowercase()
                && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
        })
        .map(str::to_owned)
        .ok_or_else(bad_request)
}

// One comment must fit in one page turn (eight elements including its first).
fn additional_anchors(request: &Value, first: &Anchor) -> ProjectsResult<Vec<AnchoredElement>> {
    let Some(value) = request.get("additionalAnchors") else { return Ok(Vec::new()) };
    let rows = value.as_array().filter(|rows| rows.len() < 8).ok_or_else(bad_anchor)?;
    let mut targets: Vec<AnchoredElement> = Vec::new();
    for row in rows {
        let next = anchor(&row["anchor"], first.version)?;
        if next.version != first.version || next.selector == first.selector
            || targets.iter().any(|target| target.anchor.selector == next.selector)
            || next.html_excerpt.starts_with("<!--cv-region ") || first.html_excerpt.starts_with("<!--cv-region ")
        {
            return Err(bad_anchor());
        }
        targets.push(AnchoredElement { tag: tag(row)?, anchor: next });
    }
    Ok(targets)
}

fn find<'a>(threads: &'a mut [Thread], id: &str) -> ProjectsResult<&'a mut Thread> {
    threads.iter_mut().find(|t| t.id == id).ok_or_else(missing)
}

/// Every thread of a page, for the app and for `codevalanche_page_comments`.
pub fn threads(ctx: &ProjectsContext, project: &str, page_id: &str) -> ProjectsResult<Value> {
    let root = open_store(ctx, project)?.ok_or_else(missing)?;
    let page = id(page_id)?;
    let saved = store::page(&root, project, page)?;
    Ok(super::replies::ThreadList {
        ok: super::replies::Yes, page_id: page, latest_version: saved.latest_version,
        threads: load(&root, page)?,
    }.body())
}

/// One action the person took in the app: create, reply, resolve, reopen, delete or mark as sent.
pub fn person_action(
    ctx: &ProjectsContext,
    project: &str,
    page_id: &str,
    request: &Map<String, Value>,
) -> ProjectsResult<Value> {
    let page = id(page_id)?;
    let request = Value::Object(request.clone());
    let at = ctx.timestamp()?;
    mutate_existing(ctx, project, "workspace.edit", |root| {
        let saved = store::page(root, project, page)?;
        let mut rows = load(root, page)?;
        let action = request["action"].as_str().unwrap_or_default();
        match action {
            "create" => {
                let thread_id = identifier(&request, "threadId")?;
                let comment_id = identifier(&request, "commentId")?;
                let first = anchor(&request["anchor"], saved.latest_version)?;
                let fresh = Thread {
                    id: thread_id.clone(),
                    page_id: page.to_string(),
                    tag: tag(&request)?,
                    additional_anchors: additional_anchors(&request, &first)?,
                    anchor: first,
                    status: "open".into(),
                    resolved_by: None,
                    sent: None,
                    comments: vec![Comment { id: comment_id, author: "person".into(), agent_label: None, text: text(&request)?, at: at.clone() }],
                };
                if let Some(existing) = rows.iter().find(|t| t.id == thread_id) {
                    // The same request again after a lost answer; another thread under this id is refused.
                    if existing.anchor != fresh.anchor || existing.additional_anchors != fresh.additional_anchors
                        || existing.comments.first().map(|comment| &comment.text) != Some(&fresh.comments[0].text)
                    {
                        return Err(bad_request());
                    }
                } else {
                    if rows.len() >= MAX_THREADS {
                        return Err(invalid_issue("comment_thread_limit", "This page has reached its limit of 500 comment threads."));
                    }
                    rows.push(fresh);
                }
            }
            "reply" => {
                let comment_id = identifier(&request, "commentId")?;
                let words = text(&request)?;
                let thread = find(&mut rows, &identifier(&request, "threadId")?)?;
                if !thread.comments.iter().any(|c| c.id == comment_id) {
                    if thread.comments.len() >= MAX_COMMENTS {
                        return Err(reply_limit());
                    }
                    thread.comments.push(Comment { id: comment_id, author: "person".into(), agent_label: None, text: words, at: at.clone() });
                    // A new word from the person is something new to send.
                    thread.sent = None;
                    if thread.status == "resolved" {
                        thread.status = "open".into();
                        thread.resolved_by = None;
                    }
                }
            }
            "resolve" | "reopen" => {
                let thread = find(&mut rows, &identifier(&request, "threadId")?)?;
                let resolve = action == "resolve";
                if (thread.status == "resolved") != resolve {
                    thread.status = if resolve { "resolved" } else { "open" }.into();
                    thread.resolved_by = resolve.then(|| "person".to_owned());
                }
            }
            "delete" => {
                let thread_id = identifier(&request, "threadId")?;
                rows.retain(|t| t.id != thread_id);
            }
            "markSent" => {
                let ids = request["threadIds"].as_array().filter(|ids| !ids.is_empty() && ids.len() <= 8)
                    .ok_or_else(bad_request)?;
                let sent = Sent { at: at.clone(), conversation_id: identifier(&request, "conversationId")?, turn_id: identifier(&request, "turnId")? };
                for raw in ids {
                    let thread = find(&mut rows, raw.as_str().unwrap_or_default())?;
                    if thread.sent.is_none() {
                        thread.sent = Some(sent.clone());
                    }
                }
            }
            _ => return Err(bad_request()),
        }
        save(root, page, &rows)?;
        Ok(super::replies::ThreadAction {
            ok: super::replies::Yes, page_id: page, threads: rows,
        }.body())
    })?
    .ok_or_else(missing)
}

/// `codevalanche_page_reply`: the agent answers a thread and may mark it resolved.
pub fn agent_reply(
    ctx: &ProjectsContext,
    project: &str,
    agent: &str,
    page_id: &str,
    arguments: &Map<String, Value>,
) -> ProjectsResult<Value> {
    let page = id(page_id)?;
    let request = Value::Object(arguments.clone());
    let at = ctx.timestamp()?;
    let label: String = agent.chars().take(80).collect();
    mutate_existing(ctx, project, "workspace.edit", |root| {
        store::page(root, project, page)?;
        let mut rows = load(root, page)?;
        let thread = find(&mut rows, &identifier(&request, "threadId")?)?;
        let words = text(&request)?;
        let resolve = request["resolve"].as_bool().unwrap_or(false);
        // Replaying the same reply (same words, last comment from this agent) changes nothing.
        let repeated = thread.comments.last().is_some_and(|c| c.author == "agent" && c.text == words);
        if !repeated {
            if thread.comments.len() >= MAX_COMMENTS {
                return Err(reply_limit());
            }
            thread.comments.push(Comment { id: Uuid::new_v4().simple().to_string(), author: "agent".into(), agent_label: Some(label.clone()), text: words, at: at.clone() });
        }
        if resolve && thread.status == "open" {
            thread.status = "resolved".into();
            thread.resolved_by = Some("agent".into());
        }
        let answer = json!({"ok":true,"pageId":page,"threadId":thread.id,"status":thread.status});
        save(root, page, &rows)?;
        Ok(answer)
    })?
    .ok_or_else(missing)
}

#[cfg(test)]
#[path = "pages_threads_tests.rs"]
mod tests;
