use super::{raw::Json, sources::*};
use codevalanche_conversation_import::{
    title_from_text, ExternalConversation, ExternalMessage, JsString,
};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
};
#[derive(Clone)]
struct Indexed {
    message: ExternalMessage,
    index: usize,
    turn: JsString,
    exchange: usize,
}
type Key = (JsString, String, JsString, usize);
fn key(row: &Indexed) -> Key {
    (
        row.turn.clone(),
        row.message.role.clone(),
        row.message.text.clone(),
        row.exchange,
    )
}
fn project_instructions<'a>(
    text: &JsString,
    project: Option<&JsString>,
    turn: &JsString,
    mut following: impl Iterator<Item = (usize, &'a str)>,
) -> bool {
    let Ok(value) = String::from_utf16(text.units()) else { return false };
    let Some((header, body)) = value.split_once('\n') else { return false };
    let Some(folder) = header.trim_end().strip_prefix("# AGENTS.md instructions for ") else {
        return false;
    };
    if folder.trim().is_empty() || body.trim().is_empty() {
        return false;
    }
    if let Some(instructions) = body.trim().strip_prefix("<INSTRUCTIONS>") {
        return instructions.strip_suffix("</INSTRUCTIONS>").is_some_and(|inner| {
            !inner.trim().is_empty() && !inner.contains("</INSTRUCTIONS>")
        });
    }
    // Some rollouts omit the delimiters. Require the complete setup frame
    // for the same project and turn, or keep the possible user quotation.
    if !project.is_some_and(|cwd| cwd == folder) {
        return false;
    }
    let mut next = || serde_json::from_str::<Json>(following.next()?.1.trim()).ok();
    let (Some(world), Some(context)) = (next(), next()) else { return false };
    let payload = context.get("payload");
    world.get("type").eq("world_state")
        && world.get("payload").get("full").bool()
        && context.get("type").eq("turn_context")
        && payload.get("cwd").eq(folder)
        && payload.get("turn_id").string() == Some(turn)
}

mod rollout_text;
use rollout_text::response_text;

fn fallback(path: &Path) -> JsString {
    let name = path_js(Path::new(path.file_stem().unwrap_or_default()));
    let u = name.units();
    if u.len() >= 36 {
        let tail = &u[u.len() - 36..];
        if tail.iter().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                *c == 45
            } else {
                matches!(c,48..=57|65..=70|97..=102)
            }
        }) {
            return JsString::from_units(tail.to_vec());
        }
    }
    name
}
pub fn parse(path: &Path, mtime: &str) -> Option<ExternalConversation> {
    parse_bytes(path, &std::fs::read(path).ok()?, mtime)
}
pub(super) fn parse_bytes(path: &Path, bytes: &[u8], mtime: &str) -> Option<ExternalConversation> {
    let raw = String::from_utf8_lossy(bytes);
    let mut external = None;
    let mut project = None;
    let mut event = Vec::<Indexed>::new();
    let mut response = Vec::<Indexed>::new();
    let mut turn = JsString::from("legacy");
    let mut setup = false;
    let mut after_developer = false;
    let mut previous_role = None;
    let mut exchange = 0;
    let mut lines = raw.lines().enumerate();
    while let Some((index, line)) = lines.next() {
        let Ok(row) = serde_json::from_str::<Json>(line.trim()) else {
            continue;
        };
        let p = row.get("payload");
        if p.object().is_none() {
            continue;
        }
        let timestamp = row
            .get("timestamp")
            .string()
            .filter(|s| valid_date(s))
            .and_then(|s| String::from_utf16(s.units()).ok())
            .unwrap_or_else(|| mtime.into());
        let starting = row.get("type").eq("event_msg") && p.get("type").eq("task_started");
        if row.get("type").eq("turn_context") || starting {
            setup = starting;
            after_developer = false;
            if let Some(id) = p
                .get("turn_id")
                .string()
                .or_else(|| p.get("turnId").string())
                .filter(|s| !s.is_empty())
            {
                turn = id.clone();
            } else if row.get("type").eq("event_msg") {
                turn = format!("turn:{index}").into();
            }
        }
        if row.get("type").eq("session_meta") {
            // Codevalanche's own conversations are already in Codevalanche;
            // importing them back from the shared Codex history duplicates them.
            if p
                .get("originator")
                .text()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case("codevalanche"))
            {
                return None;
            }
            if external.is_none() {
                external = p
                    .get("id")
                    .string()
                    .filter(|s| !s.is_empty())
                    .or_else(|| p.get("session_id").string().filter(|s| !s.is_empty()))
                    .cloned();
            }
            if project.is_none() {
                project = p
                    .get("cwd")
                    .string()
                    .filter(|s| !s.trim().is_empty())
                    .cloned();
            }
            continue;
        }
        let (role, text, stream, prefix) = if row.get("type").eq("event_msg") {
            let item = p.get("item");
            let completed = p.get("type").eq("item_completed");
            let kind = item.get("type");
            let user = kind.eq("UserMessage") || kind.eq("userMessage");
            let native = completed && (user || kind.eq("AgentMessage") || kind.eq("agentMessage"));
            let role = if native {
                if user {
                    "user"
                } else {
                    "assistant"
                }
            } else if p.get("type").eq("user_message") {
                "user"
            } else if p.get("type").eq("agent_message") {
                "assistant"
            } else {
                continue;
            };
            let text = if native {
                item.get("text").string().cloned().unwrap_or_else(|| {
                    let mut out = JsString::default();
                    let mut first = true;
                    for part in item.get("content").array() {
                        if let Some(s) = part.get("text").string() {
                            if !first {
                                out.push_str("\n\n");
                            }
                            out.push(s);
                            first = false;
                        }
                    }
                    out
                })
            } else {
                p.get("message").string().cloned().unwrap_or_default()
            };
            (role, text.trim(), true, "evt")
        } else if row.get("type").eq("response_item") && p.get("type").eq("message") {
            if setup && p.get("role").eq("developer") {
                after_developer = true;
                continue;
            }
            let role = if p.get("role").eq("user") {
                "user"
            } else if p.get("role").eq("assistant") {
                "assistant"
            } else {
                continue;
            };
            (
                role,
                response_text(p.get("content"), role),
                false,
                "res",
            )
        } else {
            continue;
        };
        // Codex writes its project instructions as a user response in the
        // task's developer prelude, before turn_context and the first prompt.
        // A quotation in the actual conversation is still a user message.
        let preamble = after_developer
            && !stream
            && role == "user"
            && p.get("content").array().len() == 1
            && project_instructions(&text, project.as_ref(), &turn, lines.clone());
        setup = false;
        after_developer = false;
        if preamble
            || text.is_empty()
            || [
                "<environment_context>",
                "<user_instructions>",
                "<turn_context>",
                "<command-name>",
            ]
            .iter()
            .any(|s| text.starts_with(s))
        {
            continue;
        }
        // Even in one turn, a reply between two questions distinguishes a
        // repeated question from a second representation of the first.
        if previous_role != Some(role) {
            previous_role = Some(role);
            exchange = index;
        }
        let row = Indexed {
            message: ExternalMessage {
                role: role.into(),
                text,
                created_at: timestamp,
                external_id: format!("{prefix}:{index}").into(),
                paired_external_id: None,
                model: None,
            },
            index,
            turn: turn.clone(),
            exchange,
        };
        if stream {
            event.push(row)
        } else {
            response.push(row)
        }
    }
    // Pair one occurrence from each stream, in source order. Appending
    // another identical occurrence must not steal an earlier match.
    let mut twins = HashMap::<Key, VecDeque<&Indexed>>::new();
    for row in &response {
        twins.entry(key(row)).or_default().push_back(row);
    }
    let mut consumed = HashSet::new();
    for row in &mut event {
        if let Some(twin) = twins.get_mut(&key(row)).and_then(VecDeque::pop_front) {
            consumed.insert(twin.index);
            // A read may end between these two lines. Keep the identity,
            // timestamp and order that were visible on the first read.
            if twin.index < row.index {
                row.message.paired_external_id = Some(row.message.external_id.clone());
                row.message.external_id = twin.message.external_id.clone();
                row.message.created_at.clone_from(&twin.message.created_at);
                row.index = twin.index;
            } else {
                row.message.paired_external_id = Some(twin.message.external_id.clone());
            }
        }
    }
    // An event for one question says nothing about another question in
    // the same turn that was recorded only as a response.
    event.extend(response.into_iter().filter(|r| !consumed.contains(&r.index)));
    event.sort_by_key(|r| r.index);
    let messages = event.into_iter().map(|r| r.message).collect::<Vec<_>>();
    if messages.is_empty() {
        return None;
    }
    let title = title_from_text(
        &messages
            .iter()
            .find(|m| m.role == "user")
            .map(|m| m.text.clone())
            .unwrap_or_default(),
    );
    Some(ExternalConversation {
        source_id: "codex".into(),
        external_id: external.unwrap_or_else(|| fallback(path)),
        legacy_external_id: None,
        identity_message_ids: None,
        title: if title.is_empty() {
            "Codex session".into()
        } else {
            title
        },
        project_dir: project,
        created_at: Some(messages.first()?.created_at.clone()),
        updated_at: Some(messages.last()?.created_at.clone()),
        messages,
        source_path: absolute_source_path(path),
        branches: None,
    })
}

#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-codex-private.rs"]
mod tests;
