use super::{raw::Json, sources::*};
use codevalanche_conversation_import::{
    title_from_text, ExternalConversation, ExternalMessage, JsString,
};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
#[derive(Clone)]
struct Indexed {
    message: ExternalMessage,
    index: usize,
    turn: JsString,
    native: bool,
}
type Key = (JsString, String, JsString, JsString);
fn key(row: &Indexed, anchor: Option<&JsString>) -> Key {
    (
        row.turn.clone(),
        row.message.role.clone(),
        row.message.text.clone(),
        if row.turn == "legacy" && row.message.role == "assistant" {
            anchor.cloned().unwrap_or_default()
        } else {
            JsString::default()
        },
    )
}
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
    let bytes = std::fs::read(path).ok()?;
    let raw = String::from_utf8_lossy(&bytes);
    let mut external = None;
    let mut project = None;
    let mut event = Vec::<Indexed>::new();
    let mut response = Vec::<Indexed>::new();
    let mut turn = JsString::from("legacy");
    for (index, line) in raw.lines().enumerate() {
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
        if row.get("type").eq("turn_context")
            || (row.get("type").eq("event_msg") && p.get("type").eq("task_started"))
        {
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
        let (role, text, native, stream, prefix) = if row.get("type").eq("event_msg") {
            let item = p.get("item");
            let completed = p.get("type").eq("item_completed");
            let native = completed
                && (item.get("type").eq("UserMessage") || item.get("type").eq("AgentMessage"));
            let role = if native {
                if item.get("type").eq("UserMessage") {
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
            (role, text.trim(), native, true, "evt")
        } else if row.get("type").eq("response_item") && p.get("type").eq("message") {
            let role = if p.get("role").eq("user") {
                "user"
            } else if p.get("role").eq("assistant") {
                "assistant"
            } else {
                continue;
            };
            (
                role,
                text_parts(p.get("content"), &["input_text", "output_text"]).trim(),
                false,
                false,
                "res",
            )
        } else {
            continue;
        };
        if text.is_empty()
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
        let row = Indexed {
            message: ExternalMessage {
                role: role.into(),
                text,
                created_at: timestamp,
                external_id: format!("{prefix}:{index}").into(),
                model: None,
            },
            index,
            turn: turn.clone(),
            native,
        };
        if stream {
            event.push(row)
        } else {
            response.push(row)
        }
    }
    let mut ordered = response.iter().chain(event.iter()).collect::<Vec<_>>();
    ordered.sort_by_key(|r| r.index);
    let mut preceding = HashMap::<usize, JsString>::new();
    let mut user = JsString::default();
    for row in ordered {
        if row.message.role == "user" {
            user = row.message.text.clone();
        }
        preceding.insert(row.index, user.clone());
    }
    let mut anchors = HashMap::<usize, JsString>::new();
    for stream in [&response, &event] {
        let mut user = JsString::default();
        for row in stream {
            if row.message.role == "user" {
                user = row.message.text.clone();
            }
            anchors.insert(
                row.index,
                if !user.is_empty() {
                    user.clone()
                } else {
                    preceding.get(&row.index).cloned().unwrap_or_default()
                },
            );
        }
    }
    let mut twins = HashMap::<Key, Vec<usize>>::new();
    for (i, row) in response.iter().enumerate() {
        let k = key(row, anchors.get(&row.index));
        twins.entry(k.clone()).or_default().push(i);
        if row.turn == "legacy" && row.message.role == "assistant" {
            let other = key(row, preceding.get(&row.index));
            if other != k {
                twins.entry(other).or_default().push(i);
            }
        }
    }
    let mut consumed = HashSet::new();
    let mut positions = HashMap::<Key, usize>::new();
    let user_turns = event
        .iter()
        .filter(|r| r.message.role == "user")
        .map(|r| r.turn.clone())
        .collect::<HashSet<_>>();
    let native_indices = event.iter().map(|r| r.index).collect::<HashSet<_>>();
    let mut boundaries = event
        .iter()
        .chain(response.iter())
        .filter(|r| {
            r.turn == "legacy"
                && (r.message.role == "assistant" || native_indices.contains(&r.index))
        })
        .map(|r| r.index)
        .collect::<Vec<_>>();
    boundaries.sort_unstable();
    boundaries.dedup();
    let mut ranges = Vec::<(usize, usize)>::new();
    for row in &mut event {
        let mut k = key(row, anchors.get(&row.index));
        let mut list = twins.get(&k).map(Vec::as_slice).unwrap_or(&[]);
        let mut position = *positions.get(&k).unwrap_or(&0);
        while position < list.len() && consumed.contains(&response[list[position]].index) {
            position += 1;
        }
        if position >= list.len() && row.turn == "legacy" && row.message.role == "assistant" {
            k = key(row, preceding.get(&row.index));
            list = twins.get(&k).map(Vec::as_slice).unwrap_or(&[]);
            position = *positions.get(&k).unwrap_or(&0);
            while position < list.len() && consumed.contains(&response[list[position]].index) {
                position += 1;
            }
        }
        let mut next = position + 1;
        while row.turn == "legacy" && next < list.len() {
            if consumed.contains(&response[list[next]].index) {
                next += 1;
                continue;
            }
            if position >= list.len()
                || response[list[next]].index.abs_diff(row.index)
                    >= response[list[position]].index.abs_diff(row.index)
            {
                break;
            }
            position = next;
            next += 1;
        }
        if let Some(twin) = list.get(position).map(|i| &response[*i]) {
            consumed.insert(twin.index);
            positions.insert(k, position + 1);
            if row.message.role == "user" && row.turn == "legacy" {
                let before = row.index.min(twin.index);
                let low = boundaries.partition_point(|i| *i < before);
                ranges.push((
                    if low == 0 { 0 } else { boundaries[low - 1] + 1 },
                    row.index.max(twin.index),
                ));
            }
            if row.native {
                row.message.external_id = twin.message.external_id.clone();
            }
        }
    }
    ranges.sort_by_key(|r| r.0);
    let mut merged = Vec::<(usize, usize)>::new();
    for range in ranges {
        if let Some(last) = merged.last_mut() {
            if range.0 <= last.1 + 1 {
                last.1 = last.1.max(range.1);
                continue;
            }
        }
        merged.push(range);
    }
    event.extend(response.into_iter().filter(|r| {
        !consumed.contains(&r.index)
            && !(r.message.role == "user"
                && user_turns.contains(&r.turn)
                && (r.turn != "legacy"
                    || merged.iter().any(|(a, b)| *a <= r.index && r.index <= *b)))
    }));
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
    })
}

#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-codex-private.rs"]
mod tests;
