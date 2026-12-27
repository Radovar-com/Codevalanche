//! What Node answered before its own copies left the app (`tests/fixtures/fn4-node`).
#![allow(dead_code)]
use codevalanche_conversations::imports::raw::Json;
use serde_json::Value;
use std::path::Path;

const WORKSPACE: &str = "__WORKSPACE_ID__";
const CONVERSATION: &str = "__CONVERSATION_ID__";

fn text(name: &str) -> &'static str {
    match name {
        "canonical-turns.json" => include_str!("../fixtures/fn4-node/canonical-turns.json"),
        "conversation-summaries.json" => include_str!("../fixtures/fn4-node/conversation-summaries.json"),
        "history-sources.json" => include_str!("../fixtures/fn4-node/history-sources.json"),
        "message-store.json" => include_str!("../fixtures/fn4-node/message-store.json"),
        _ => panic!("no frozen Node answers in {name}"),
    }
}
pub fn json(name: &str) -> Value {
    serde_json::from_str(text(name)).unwrap()
}
/// Keeps isolated UTF-16 units, which `Value` cannot hold.
pub fn raw(name: &str) -> Json {
    serde_json::from_str(text(name)).unwrap()
}
pub fn sha256(text: &str) -> String {
    codevalanche_conversations::canonical_turns::hash_bytes(text.as_bytes())
}
/// Frozen paths start with `__ROOT__`; the platform decides how they are joined.
pub fn rooted(value: &Value, root: &Path) -> Value {
    match value {
        Value::String(s) if s == "__ROOT__" => serde_json::to_value(root).unwrap(),
        Value::String(s) => match s.strip_prefix("__ROOT__/") {
            Some(rest) => {
                serde_json::to_value(rest.split('/').fold(root.to_path_buf(), |p, s| p.join(s))).unwrap()
            }
            None => value.clone(),
        },
        Value::Array(rows) => rows.iter().map(|v| rooted(v, root)).collect(),
        Value::Object(map) => {
            Value::Object(map.iter().map(|(k, v)| (k.clone(), rooted(v, root))).collect())
        }
        _ => value.clone(),
    }
}
/// The summary schema's answer to one stored row: `valid`, then `raw` (what it
/// writes back) and the whole `document` it writes for that row.
pub fn summary(raw: &str, workspace: &str, conversation: &str) -> Value {
    let asked = raw.replace(workspace, WORKSPACE).replace(conversation, CONVERSATION);
    let answers = json("conversation-summaries.json");
    let answer = answers["answers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["raw"] == asked.as_str())
        .unwrap_or_else(|| panic!("Node never read this row, so its answer is not known: {asked}"));
    let here = |v: &Value| {
        v.as_str().map(|s| s.replace(WORKSPACE, workspace).replace(CONVERSATION, conversation))
    };
    serde_json::json!({
        "valid": answer["valid"],
        "raw": here(answer.get("written").unwrap_or(&answer["raw"])),
        "document": here(&answer["document"]),
    })
}
/// `half` is `files` (what lay on disk) or `read` (what Node's readers made of it).
pub fn history(kind: &str, half: &str, workspace: &str) -> Json {
    let frozen = raw("history-sources.json");
    serde_json::from_str(
        &unpack(frozen.get(kind).get(half))
            .stringify(false)
            .replace(WORKSPACE, workspace),
    )
    .unwrap()
}
/// Rows that differ only by a counter are frozen once, with how many there were.
fn unpack(value: &Json) -> Json {
    match value {
        Json::Object(map) => {
            Json::Object(map.iter().map(|(k, v)| (k.clone(), unpack(v))).collect())
        }
        Json::Array(rows) if rows.iter().all(|r| r.get("rows").number().is_some()) => {
            let number = |row: &Json, key: &str| row.get(key).number().unwrap() as usize;
            Json::Array(
                rows.iter()
                    .flat_map(|row| {
                        let (from, wrap) = (number(row, "from"), number(row, "wrap"));
                        let text = row.get("row").stringify(false);
                        (from..from + number(row, "rows"))
                            .map(move |i| {
                                let row = text
                                    .replace("{wrapped}", &(i % wrap).to_string())
                                    .replace("{counter}", &i.to_string());
                                serde_json::from_str(&row).unwrap()
                            })
                            .collect::<Vec<Json>>()
                    })
                    .collect(),
            )
        }
        _ => value.clone(),
    }
}
