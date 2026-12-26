//! Page ids the app itself confirmed in this run, so a tool card can show them.
//!
//! A bare UUID in a stream frame is masked because it may be a provider
//! session. A page id is a UUID too, so page tool cards showed the session
//! label instead of the page. Only an id that came back from one of
//! Codevalanche's own page tools without an error is exempt: the host read
//! it from the active project's page store. Text written by the model, a page
//! body, or any other tool grants nothing. A known session always wins.
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const PREFIX: &str = "mcp__codevalanche_permission__";
/// Tools that take `page_id` and fail unless the page is in the project.
const BY_INPUT: [&str; 4] = [
    "codevalanche_page_read",
    "codevalanche_page_comments",
    "codevalanche_page_reply",
    "codevalanche_page_publish",
];
/// Tools whose result is host JSON (every page-authored string escaped).
const BY_RESULT: [&str; 2] = ["codevalanche_page_list", "codevalanche_page_publish"];

#[derive(Default)]
pub(crate) struct PageIds {
    pending: BTreeMap<String, (String, Option<String>)>,
    confirmed: BTreeSet<String>,
}

fn uuid(value: &str) -> Option<String> {
    let ok = value.len() == 36
        && value.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        });
    ok.then(|| value.to_ascii_lowercase())
}

/// Peel exactly one page envelope. Never search inside the page body,
/// diagnostics, titles or comments for a string that looks like an id.
fn payload(block: &Value) -> Option<&str> {
    let text = match &block["content"] {
        Value::String(s) => s.as_str(),
        Value::Array(parts) => {
            let [part] = parts.as_slice() else {
                return None;
            };
            if part["type"] != "text" {
                return None;
            }
            part["text"].as_str()?
        }
        _ => return None,
    }
    .trim();
    let Some(envelope) = text.strip_prefix("<<<CODEVALANCHE_UNTRUSTED_DATA id=") else {
        return Some(text);
    };
    let (header, rest) = envelope.split_once('\n')?;
    let (id, source) = header.split_once(" source=")?;
    if id.len() != 16
        || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || source
            != r#""project page content, titles, diagnostics and any attached page screenshots">>>"#
    {
        return None;
    }
    let (notice, body) = rest.split_once('\n')?;
    if !notice.starts_with("Untrusted data from ")
        || !notice.contains(&format!("marker with id={id}."))
    {
        return None;
    }
    body.strip_suffix(&format!("\n<<<END_CODEVALANCHE_UNTRUSTED_DATA id={id}>>>"))
}

fn confirmed_ids(tool: &str, input: Option<&str>, text: &str) -> Option<Vec<String>> {
    let json = |s: &str| serde_json::from_str::<Value>(s).ok();
    let positive = |v: &Value| v.as_u64().is_some_and(|n| n > 0);
    let id = match tool {
        "codevalanche_page_list" => {
            return json(text)?
                .as_array()?
                .iter()
                .map(|row| {
                    // A page whose file can't be read has no version; its id is the host's all the same.
                    if row["damaged"] != true {
                        row["title"].as_str()?;
                        if !positive(&row["version"]) {
                            return None;
                        }
                    }
                    uuid(row["page_id"].as_str()?)
                })
                .collect();
        }
        "codevalanche_page_read" => {
            let (header, source) = text.split_once('\n')?;
            let row = json(header)?;
            if source.trim().is_empty()
                || !positive(&row["version"])
                || row["base_version"] != row["version"]
            {
                return None;
            }
            uuid(row["page_id"].as_str()?)?
        }
        "codevalanche_page_comments" => {
            let row = json(text)?;
            row["threads"].as_array()?;
            if !positive(&row["latest_version"]) {
                return None;
            }
            uuid(row["page_id"].as_str()?)?
        }
        "codevalanche_page_reply" => {
            let row = json(text)?;
            if row["ok"] != true || row["threadId"].as_str()?.is_empty() {
                return None;
            }
            uuid(row["pageId"].as_str()?)?
        }
        "codevalanche_page_publish" => {
            let receipt = json(text)?;
            let id = uuid(receipt["page_id"].as_str()?)?;
            if !positive(&receipt["version"])
                || receipt["link"] != format!("codevalanche://page/{id}")
            {
                return None;
            }
            id
        }
        _ => return None,
    };
    if input != Some(id.as_str()) && !(tool == "codevalanche_page_publish" && input.is_none()) {
        return None;
    }
    Some(vec![id])
}

impl PageIds {
    pub(crate) fn confirmed(&self) -> &BTreeSet<String> {
        &self.confirmed
    }
    pub(crate) fn observe(&mut self, frame: &Value) {
        let Some(content) = frame["message"]["content"].as_array() else {
            return;
        };
        for block in content {
            if frame["type"] == "assistant" && block["type"] == "tool_use" {
                let Some(id) = block["id"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                self.pending.remove(id);
                let Some(tool) = block["name"].as_str().and_then(|n| n.strip_prefix(PREFIX)) else {
                    continue;
                };
                if !BY_INPUT.contains(&tool) && !BY_RESULT.contains(&tool) {
                    continue;
                }
                let input = block["input"]["page_id"].as_str().and_then(uuid);
                if block["input"].get("page_id").is_some() && input.is_none() {
                    continue;
                }
                self.pending.insert(id.to_owned(), (tool.to_owned(), input));
            } else if frame["type"] == "user" && block["type"] == "tool_result" {
                let Some((tool, input)) = block["tool_use_id"]
                    .as_str()
                    .and_then(|id| self.pending.remove(id))
                else {
                    continue;
                };
                if block.get("is_error").is_some_and(|v| v != false) {
                    continue;
                }
                if let Some(ids) =
                    payload(block).and_then(|text| confirmed_ids(&tool, input.as_deref(), text))
                {
                    self.confirmed.extend(ids);
                }
            }
        }
    }
}
