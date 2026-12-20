//! One run's `changedPaths` as FN-3's handoff history (`readAcceptedHistory`,
//! `_conversationHandoff.ts`) builds it: the diff and write-safety paths of
//! each tool call, the external diff decisions' paths and the files the turn
//! recorded editing (`readCodevalancheAgentRunRecordedFileChanges`), de-duped
//! in first-seen order and kept only when `isCodevalancheWorkspaceAgentReadablePath`
//! (outside any run scope, so a credential or internal path never passes).
use crate::runtime::diffs::parse_paths;
use codevalanche_deepseek_launcher::trim_js;
use codevalanche_projects::files::tree::readable;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// `CODEVALANCHE_AGENT_RUN_RECORDED_FILE_CHANGES_LIMIT`.
const RECORDED_LIMIT: usize = 500;
static SEMANTIC_PREFIX: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"([^"]*)","eventType":"([^"]*)""#).unwrap()
});
static CODEX_CUT_PATH: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#""path":"((?:[^"\\]|\\[^\n\r\u{2028}\u{2029}])*)""#).unwrap()
});
static CLAUDE_CUT_TOOL_USE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#""type":"tool_use","id":"([^"]+)","name":"([A-Za-z]+)","input":\{"(?:file_path|notebook_path)":"((?:[^"\\]|\\[^\n\r\u{2028}\u{2029}])*)""#).unwrap()
});

/// `changedPaths` of one replayed run (`replayCodevalancheAgentRun` shape);
/// `workspace_root` is the run's `workspaceRootRef` without `local:`.
pub fn changed_paths(state: &Value, workspace_root: &str) -> Vec<String> {
    let mut all = Vec::new();
    for call in array(&state["toolCalls"]) {
        let output = &call["output"];
        if let Some(diff) = output["diffArtifact"]["content"].as_str() {
            all.extend(strings(&parse_paths(diff)["paths"]));
        }
        all.extend(strings(&output["diffArtifact"]["omittedCreatedPaths"]));
        let safety = &output["workspaceWriteSafety"];
        for key in [
            "createdPaths",
            "rewrittenPaths",
            "deletedPaths",
            "deletedTrackedPaths",
        ] {
            all.extend(strings(&safety[key]));
        }
    }
    for decision in array(&state["externalDiffDecisions"]) {
        all.extend(strings(&decision["changedPaths"]));
    }
    all.extend(recorded_file_change_paths(
        array(&state["evidence"]),
        array(&state["toolCalls"]),
        workspace_root,
    ));
    let mut seen = HashSet::new();
    all.into_iter()
        .filter(|path| seen.insert(path.clone()))
        .filter(|path| readable(path).is_ok())
        .collect()
}

/// The `.path` values of `readCodevalancheAgentRunRecordedFileChanges`, in
/// its Map order (a later action for a known path keeps its place).
pub fn recorded_file_change_paths(
    evidence: &[Value],
    tool_calls: &[Value],
    root: &str,
) -> Vec<String> {
    let mut recorded = Recorded {
        root,
        order: Vec::new(),
        seen: HashSet::new(),
    };
    let mut pending: HashMap<String, String> = HashMap::new();
    for item in evidence {
        let Some(content) = item["content"].as_str() else {
            continue;
        };
        if item["kind"] != "stream_json" || content.is_empty() {
            continue;
        }
        if let Some(semantic) = SEMANTIC_PREFIX.captures(utf16_prefix(content, 200)) {
            if &semantic[1] != "codex"
                || !matches!(&semantic[2], "item/completed" | "item.completed")
            {
                continue;
            }
            if !content.contains("\"fileChange\"") && !content.contains("\"file_change\"") {
                continue;
            }
            read_codex_file_change(content, &mut recorded);
            continue;
        }
        if content.contains("\"tool_use\"") {
            read_claude_tool_uses(content, &mut pending);
        }
        if content.contains("\"tool_result\"") {
            for (id, failed) in read_claude_tool_results(content) {
                let Some(path) = pending.remove(&id) else {
                    continue;
                };
                if !failed {
                    recorded.record(&path)
                }
            }
        }
    }
    for call in tool_calls {
        let capability = call["capabilityId"].as_str().unwrap_or("");
        if !matches!(capability, "fs.write_file" | "fs.edit_file") || call["status"] != "resolved" {
            continue;
        }
        let path = read_string(&call["input"]["path"]);
        if !path.is_empty() {
            recorded.record(&path)
        }
    }
    recorded.order
}

struct Recorded<'a> {
    root: &'a str,
    order: Vec<String>,
    seen: HashSet<String>,
}
impl Recorded<'_> {
    fn record(&mut self, raw: &str) {
        let Some(relative) = contained_relative_path(raw, self.root) else {
            return;
        };
        if self.seen.contains(&relative) || self.order.len() >= RECORDED_LIMIT {
            return;
        }
        self.seen.insert(relative.clone());
        self.order.push(relative);
    }
}

/// `readCodexFileChange`: the `fileChange` item, else the paths a cut line
/// still shows after `"changes":[`.
fn read_codex_file_change(content: &str, recorded: &mut Recorded) {
    let parsed = parse_record(content);
    let item = parsed
        .as_ref()
        .and_then(|p| p.get("raw"))
        .and_then(Value::as_object)
        .and_then(|r| r.get("item"))
        .and_then(Value::as_object);
    if let Some(item) = item {
        if normalize_key(&read_string(item.get("type").unwrap_or(&Value::Null))) != "filechange" {
            return;
        }
        let status = normalize_key(&read_string(item.get("status").unwrap_or(&Value::Null)));
        if matches!(
            status.as_str(),
            "failed" | "declined" | "cancelled" | "error"
        ) {
            return;
        }
        for change in item
            .get("changes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if !change.is_object() {
                continue;
            }
            // Only the paths matter here: a rename records its old path, then its new one.
            let kind = &change["kind"];
            let mut moved_to = read_string(&kind["move_path"]);
            if moved_to.is_empty() {
                moved_to = read_string(&kind["movePath"]);
            }
            let path = read_string(&change["path"]);
            if path.is_empty() {
                continue;
            }
            recorded.record(&path);
            if !moved_to.is_empty() {
                recorded.record(&moved_to)
            }
        }
        return;
    }
    let Some(at) = content.find("\"changes\":[") else {
        return;
    };
    for found in CODEX_CUT_PATH.captures_iter(&content[at..]) {
        let decoded = decode_json_string(&found[1]);
        if !decoded.is_empty() {
            recorded.record(&decoded)
        }
    }
}

/// `readClaudeToolUses`: `Write`/`Edit`/`MultiEdit`/`NotebookEdit` uses by id.
fn read_claude_tool_uses(content: &str, pending: &mut HashMap<String, String>) {
    let is_file_tool = |name: &str| {
        matches!(
            name.to_lowercase().as_str(),
            "write" | "edit" | "multiedit" | "notebookedit"
        )
    };
    if let Some(parsed) = parse_record(content) {
        if parsed.get("type").and_then(Value::as_str) != Some("assistant") {
            return;
        }
        let blocks = parsed
            .get("message")
            .filter(|m| m.is_object())
            .and_then(|m| m["content"].as_array());
        for block in blocks.into_iter().flatten() {
            if !block.is_object() || block["type"] != "tool_use" {
                continue;
            }
            let id = read_string(&block["id"]);
            let input = &block["input"];
            let mut path = read_string(&input["file_path"]);
            if path.is_empty() {
                path = read_string(&input["notebook_path"]);
            }
            if is_file_tool(&read_string(&block["name"])) && !id.is_empty() && !path.is_empty() {
                pending.insert(id, path);
            }
        }
        return;
    }
    for found in CLAUDE_CUT_TOOL_USE.captures_iter(content) {
        let path = decode_json_string(&found[3]);
        if is_file_tool(&found[2]) && !path.is_empty() {
            pending.insert(found[1].to_owned(), path);
        }
    }
}

/// `readClaudeToolResults`: `(tool_use_id, is_error === true)`; a cut line
/// says nothing.
fn read_claude_tool_results(content: &str) -> Vec<(String, bool)> {
    let Some(parsed) = parse_record(content) else {
        return Vec::new();
    };
    if parsed.get("type").and_then(Value::as_str) != Some("user") {
        return Vec::new();
    }
    let blocks = parsed
        .get("message")
        .filter(|m| m.is_object())
        .and_then(|m| m["content"].as_array());
    blocks
        .into_iter()
        .flatten()
        .filter(|block| block.is_object() && block["type"] == "tool_result")
        .filter_map(|block| {
            let id = read_string(&block["tool_use_id"]);
            (!id.is_empty()).then(|| (id, block["is_error"] == Value::Bool(true)))
        })
        .collect()
}

/// `toContainedRelativePath` over `toProjectRelativePath`.
fn contained_relative_path(raw: &str, root: &str) -> Option<String> {
    let mut relative = project_relative_path(raw, root);
    while let Some(rest) = relative.strip_prefix("./") {
        relative = rest.to_owned();
    }
    let drive = relative.as_bytes();
    if relative.is_empty()
        || relative == "."
        || relative.starts_with('/')
        || (drive.len() >= 2 && drive[0].is_ascii_alphabetic() && drive[1] == b':')
        || relative.split('/').any(|segment| segment == "..")
    {
        return None;
    }
    Some(relative)
}

/// `toProjectRelativePath`: a case-insensitive root prefix is cut off.
fn project_relative_path(path: &str, root: &str) -> String {
    let value = trim_js(path);
    if value.is_empty() {
        return String::new();
    }
    let normalized = plain(&value.replace('\\', "/"));
    // COR-F (execuție 36): the app's project root is canonical on Windows
    // (`\\?\C:\…`), the paths a run names are not (`C:\…`); both are the
    // same folder.
    let base = plain(&trim_js(root).replace('\\', "/"));
    let base = base.trim_end_matches('/');
    if base.is_empty() {
        return normalized;
    }
    let (lower_path, lower_root) = (normalized.to_lowercase(), base.to_lowercase());
    if lower_path == lower_root {
        return ".".into();
    }
    if lower_path.starts_with(&format!("{lower_root}/")) {
        let units: Vec<u16> = normalized.encode_utf16().collect();
        let skip = (base.encode_utf16().count() + 1).min(units.len());
        return String::from_utf16_lossy(&units[skip..]);
    }
    normalized
}

/// A Windows verbatim path (`//?/C:/x`, `//?/UNC/host/x`) as its plain
/// spelling (`C:/x`, `//host/x`); any other path as it is.
fn plain(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("//?/UNC/").or_else(|| path.strip_prefix("//?/unc/")) {
        return format!("//{rest}");
    }
    path.strip_prefix("//?/").unwrap_or(path).to_owned()
}

/// `content.slice(0, 200)` in UTF-16 units.
fn utf16_prefix(value: &str, units: usize) -> &str {
    let mut count = 0;
    for (index, c) in value.char_indices() {
        count += c.len_utf16();
        if count > units {
            return &value[..index];
        }
    }
    value
}

/// `decodeJsonString`: the JSON string body decoded and trimmed, else "".
fn decode_json_string(value: &str) -> String {
    match serde_json::from_str::<Value>(&format!("\"{value}\"")) {
        Ok(Value::String(text)) => trim_js(&text).to_owned(),
        _ => String::new(),
    }
}

fn normalize_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| *c != '_' && *c != '-' && !trim_js(c.encode_utf8(&mut [0; 4])).is_empty())
        .collect::<String>()
        .to_lowercase()
}

fn read_string(value: &Value) -> String {
    value
        .as_str()
        .map(|s| trim_js(s).to_owned())
        .unwrap_or_default()
}

fn parse_record(text: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn strings(value: &Value) -> Vec<String> {
    array(value)
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
#[path = "handoff_paths_tests.rs"]
mod tests;
