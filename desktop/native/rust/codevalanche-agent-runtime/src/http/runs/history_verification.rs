//! The two native-evidence verdicts the proof card's `verification_command`
//! claim reads, ported from the retained Node owners:
//!
//! - `deriveCodevalancheAgentStudioNativeExternalDiffVerification`
//!   (`codevalancheAgentVerificationDerivation.ts`): only its outcome;
//! - `summarizeCodevalancheAgentStudioNativeCommandEvidence`
//!   (`codevalancheAgentStudioProofCard.ts`): only whether it is non-null,
//!   which needs the non-null predicate of `buildWorkspaceMutationAuditPreview`
//!   (`codevalancheAgentStudioProjectionExternalPreview.ts`).
use super::history::{diff_paths, Diff};
use crate::projection::{array, js_trim, text};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::LazyLock;

/// The ECMAScript `\s` set, spelled out: Rust's `\s` differs at U+0085/U+FEFF.
pub(super) const JS_WS: &str = r"\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";
static GIT_HEADER: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(&format!(r"^diff --git a/([^{JS_WS}]+) b/([^{JS_WS}]+)$")).unwrap()
});
static POWERSHELL: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(&format!(
        r#"^(?:"([^"]+)"|([^{JS_WS}"]+))[{JS_WS}]+(?i:-Command)[{JS_WS}]+(["'])([^"']*)(["'])$"#
    ))
    .unwrap()
});
static UNC: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^\\\\[^\\]+\\[^\\]+").unwrap());
static HUNK: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@").unwrap());
static GEMINI_MODE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$").unwrap());

const EXTERNAL: &str = "external_agent.run";
const PROVIDER: &str = "external-agent";
const DIRECT: &str = "codevalanche.direct_workspace.mutation_audit.v1";
const LEGACY_DIRECT: &str = "creator.direct_workspace.mutation_audit.v1";
const NATIVE_OBSERVATION: &str = "codevalanche.native_workspace_observation.v1";
const HARNESS_DEFAULT: &str = "codevalanche:harness-default";
const ZCODE_MODES: [&str; 5] = ["plan", "build", "edit", "yolo", "auto"];

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn utf16_sorted(mut values: Vec<String>) -> Vec<String> {
    values.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    values
}

fn dedupe(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|v| seen.insert(v.clone()))
        .collect()
}

fn is_ascii_drive(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// `normalizeCodevalancheNativeChangedPaths`: sorted, unique, or null.
fn native_changed_paths<'a>(paths: impl IntoIterator<Item = &'a str>) -> Option<Vec<String>> {
    let mut out = vec![];
    for value in paths {
        let mut n = js_trim(value);
        n = n.strip_prefix('"').unwrap_or(n);
        n = n.strip_suffix('"').unwrap_or(n);
        let mut n = n.replace('\\', "/");
        while let Some(rest) = n.strip_prefix("./") {
            n = rest.to_owned();
        }
        let drive = is_ascii_drive(&n) && n.as_bytes().get(2) == Some(&b'/');
        if n.is_empty() || n.starts_with('/') || drive {
            return None;
        }
        if n
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
        {
            return None;
        }
        out.push(n);
    }
    Some(utf16_sorted(dedupe(out)))
}

/// `parseCodevalancheNativeUnifiedDiffPaths`.
fn native_diff_paths(value: &str) -> Option<Vec<String>> {
    let mut paths: Vec<String> = vec![];
    let (mut open, mut old, mut new, mut hunk) = (false, false, false, false);
    for line in value.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.starts_with("diff --git ") {
            if open && !(old && new && hunk) {
                return None;
            }
            let caps = GIT_HEADER.captures(line)?;
            paths.push(caps[1].to_owned());
            paths.push(caps[2].to_owned());
            (open, old, new, hunk) = (true, false, false, false);
            continue;
        }
        if !open || hunk {
            continue;
        }
        if line.starts_with("--- ") {
            old = true;
        } else if line.starts_with("+++ ") {
            new = true;
        } else if line.starts_with("@@") {
            hunk = true;
        }
    }
    if !open || !(old && new && hunk) {
        return None;
    }
    native_changed_paths(paths.iter().map(String::as_str))
}

pub(super) fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

enum Native {
    NonEvent,
    Invalid,
    Item {
        item_id: String,
        item_type: String,
        details: Map<String, Value>,
    },
}

/// `parseBoundCodevalancheCodexNativeEvidence`.
fn bound_native_evidence(evidence: &Value, tool_call_id: &Value) -> Native {
    if !matches!(text(&evidence["kind"]), "artifact" | "stream_json")
        || &evidence["toolCallId"] != tool_call_id
        || evidence["capabilityId"] != EXTERNAL
        || evidence["providerId"] != PROVIDER
    {
        return Native::NonEvent;
    }
    // `JSON.parse(evidence.content)`: a non-string content is coerced; only a
    // string can parse to a record here.
    let Some(content) = evidence["content"].as_str() else {
        return Native::Invalid;
    };
    let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(content) else {
        return Native::Invalid;
    };
    if parsed.get("schema").and_then(Value::as_str) != Some("codevalanche.harness_semantic_event.v1")
        || parsed.get("harnessId").and_then(Value::as_str) != Some("codex")
    {
        return Native::NonEvent;
    }
    let event_type = parsed.get("eventType").and_then(Value::as_str).unwrap_or("");
    let Some(Value::Object(raw)) = parsed.get("raw") else {
        return Native::Invalid;
    };
    if matches!(
        event_type,
        "thread/started" | "turn/started" | "turn/completed" | "turn/failed" | "error"
    ) {
        return Native::NonEvent;
    }
    let Some(Value::Object(item)) = raw.get("item") else {
        return Native::Invalid;
    };
    let item_id = item.get("id").and_then(Value::as_str).map(js_trim).unwrap_or("");
    let raw_type = item.get("type").and_then(Value::as_str).unwrap_or("");
    let item_type = match raw_type {
        "fileChange" => "file_change",
        "commandExecution" => "command_execution",
        other => other,
    };
    if item_id.is_empty() || item_type.is_empty() {
        return Native::Invalid;
    }
    if matches!(event_type, "item/started" | "item/updated") {
        return Native::NonEvent;
    }
    if event_type != "item/completed" {
        return Native::Invalid;
    }
    Native::Item {
        item_id: item_id.to_owned(),
        item_type: item_type.to_owned(),
        details: item.clone(),
    }
}

fn file_change_paths(details: &Map<String, Value>) -> Option<Vec<String>> {
    let changes = details.get("changes").map(array).unwrap_or(&[]);
    if details.get("status").and_then(Value::as_str) != Some("completed")
        || !details.get("changes").is_some_and(Value::is_array)
        || changes.is_empty()
    {
        return None;
    }
    let mut paths = vec![];
    for change in changes {
        let path = change.as_object()?.get("path").and_then(Value::as_str)?;
        let kind = change["kind"].as_str().unwrap_or("");
        if js_trim(path).is_empty() || !matches!(kind, "add" | "update" | "delete") {
            return None;
        }
        paths.push(path.to_owned());
    }
    Some(paths)
}

/// `isExactCodevalancheNativeVerificationCommand`.
fn exact_command(observed: &str, expected: &str) -> bool {
    if observed == expected {
        return true;
    }
    let Some(caps) = POWERSHELL.captures(observed) else {
        return false;
    };
    // `\3`: the closing quote is the opening one.
    if caps.get(3).map(|m| m.as_str()) != caps.get(5).map(|m| m.as_str()) {
        return false;
    }
    let exe = caps
        .get(1)
        .filter(|m| !m.as_str().is_empty())
        .or(caps.get(2))
        .map_or("", |m| m.as_str())
        .replace('/', "\\");
    let base = exe[exe.rfind('\\').map_or(0, |i| i + 1)..].to_lowercase();
    let absolute = (is_ascii_drive(&exe) && exe.as_bytes().get(2) == Some(&b'\\')) || UNC.is_match(&exe);
    absolute && base == "powershell.exe" && caps.get(4).map(|m| m.as_str()) == Some(expected)
}

/// The outcome of `deriveCodevalancheAgentStudioNativeExternalDiffVerification`
/// is `verified`.
pub(super) fn native_verified(state: &Value, diff: &Diff) -> bool {
    let Some(tool) = array(&state["toolCalls"]).iter().find(|t| {
        t["toolCallId"] == Value::String(diff.tool_call_id.clone())
            && t["capabilityId"] == EXTERNAL
            && t["providerId"] == PROVIDER
    }) else {
        return false;
    };
    if tool["status"] != "resolved" {
        return false;
    }
    let unified = tool["output"]["diffArtifact"]["content"].as_str().unwrap_or("");
    let Some(expected) = native_diff_paths(unified).filter(|p| !p.is_empty()) else {
        return false;
    };
    let Some(projected) = native_changed_paths(diff.changed_paths.iter().map(String::as_str)) else {
        return false;
    };
    if expected != projected {
        return false;
    }
    let command = tool["input"]["verificationCommand"]
        .as_str()
        .map(js_trim)
        .filter(|c| !c.is_empty());
    let Some(command) = command else {
        return false;
    };
    let mut file_changes: Vec<(usize, Vec<String>)> = vec![];
    let mut events: Vec<(usize, String, Map<String, Value>)> = vec![];
    let mut seen = HashSet::new();
    for (index, evidence) in array(&state["evidence"]).iter().enumerate() {
        match bound_native_evidence(evidence, &tool["toolCallId"]) {
            Native::NonEvent => continue,
            Native::Invalid => return false,
            Native::Item {
                item_id,
                item_type,
                details,
            } => {
                if !seen.insert(item_id) {
                    return false;
                }
                if item_type == "file_change" {
                    let Some(paths) = file_change_paths(&details) else {
                        return false;
                    };
                    file_changes.push((index, paths));
                }
                events.push((index, item_type, details));
            }
        }
    }
    let Some((final_change, _)) = file_changes.last() else {
        return false;
    };
    let observed = native_changed_paths(
        file_changes
            .iter()
            .flat_map(|(_, paths)| paths.iter().map(String::as_str)),
    );
    if observed.as_ref() != Some(&expected) {
        return false;
    }
    let Some((index, _, details)) = events
        .iter()
        .rev()
        .find(|(_, kind, _)| kind == "command_execution")
    else {
        return false;
    };
    index > final_change
        && details
            .get("command")
            .and_then(Value::as_str)
            .is_some_and(|c| exact_command(js_trim(c), command))
        && details.get("status").and_then(Value::as_str) == Some("completed")
        && details.get("exitCode").and_then(Value::as_f64) == Some(0.0)
}

/// `summarizeCodevalancheAgentStudioNativeCommandEvidence(...) !== null`.
pub(super) fn native_command_evidence(state: &Value, external: Option<&Value>) -> bool {
    let Some(tool) = external else {
        return false;
    };
    if tool["capabilityId"] != EXTERNAL
        || tool["providerId"] != PROVIDER
        || !matches!(text(&tool["status"]), "resolved" | "failed")
        || !audit_preview(tool, state)
    {
        return false;
    }
    let mut seen = HashSet::new();
    for evidence in array(&state["evidence"]) {
        if evidence["toolCallId"] != tool["toolCallId"]
            || evidence["capabilityId"] != EXTERNAL
            || evidence["providerId"] != PROVIDER
            || !matches!(text(&evidence["kind"]), "artifact" | "stream_json")
        {
            continue;
        }
        // `parseCodevalancheAgentStudioJsonRecord`: an empty content is null.
        let Some(Value::Object(parsed)) = evidence["content"]
            .as_str()
            .filter(|c| !c.is_empty())
            .and_then(|c| serde_json::from_str::<Value>(c).ok())
        else {
            continue;
        };
        let schema = parsed.get("schema").and_then(Value::as_str);
        if !matches!(
            schema,
            Some("codevalanche.harness_semantic_event.v1" | "creator.harness_semantic_event.v1")
        ) || parsed.get("harnessId").and_then(Value::as_str) != Some("codex")
            || parsed.get("eventType").and_then(Value::as_str) != Some("item/completed")
        {
            continue;
        }
        let Some(Value::Object(details)) = parsed.get("raw").and_then(|r| r.as_object()).and_then(|r| r.get("item")) else {
            continue;
        };
        if details.get("type").and_then(Value::as_str) != Some("commandExecution") {
            continue;
        }
        let item_id = details.get("id").and_then(Value::as_str).map(js_trim).unwrap_or("");
        if item_id.is_empty() || seen.contains(item_id) {
            continue;
        }
        let command_ok = details
            .get("command")
            .and_then(Value::as_str)
            .is_some_and(|c| !js_trim(c).is_empty());
        let status_ok = matches!(
            details.get("status").and_then(Value::as_str),
            Some("completed" | "failed")
        );
        let exit_ok = details
            .get("exitCode")
            .and_then(Value::as_f64)
            .is_some_and(|c| c.fract() == 0.0 && c.is_finite());
        if !command_ok || !status_ok || !exit_ok {
            continue;
        }
        seen.insert(item_id.to_owned());
    }
    !seen.is_empty()
}

/// `normalizeCodevalancheNativePermission`, as `(contractId, value)`; the
/// normalized `native` record is derived from those two, so equal pairs mean
/// equal serializations.
fn native_permission(value: &Value, expected_harness: Option<&str>) -> Option<(String, String)> {
    let record = value.as_object()?;
    let contract = record.get("contractId")?.as_str()?;
    let id = record.get("value")?.as_str()?;
    if expected_harness.is_some_and(|h| !h.is_empty() && h != contract) {
        return None;
    }
    let length = utf16_len(id);
    if length == 0 || length > 256 || id != js_trim(id) {
        return None;
    }
    let native = record.get("native")?.as_object()?;
    let same = |field: &str| native.get(field).and_then(Value::as_str) == Some(id);
    let ok = match contract {
        "zcode" => same("mode") && (ZCODE_MODES.contains(&id) || id == HARNESS_DEFAULT),
        "gemini-cli" => same("approvalMode") && (GEMINI_MODE.is_match(id) || id == HARNESS_DEFAULT),
        "codex" => same("permissions"),
        "claude-code" => same("permissionMode"),
        _ => false,
    };
    ok.then(|| (contract.to_owned(), id.to_owned()))
}

fn safe_audit_path(value: &Value) -> bool {
    let Some(value) = value.as_str() else {
        return false;
    };
    if value.is_empty() || utf16_len(value) > 4096 || value.contains('\0') {
        return false;
    }
    let n = value.replace('\\', "/");
    if n.starts_with('/') || is_ascii_drive(&n) {
        return false;
    }
    !n.split('/').any(|segment| segment == "..")
}

fn is_sha256(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

fn non_negative_integer(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0.0 && *n >= 0.0)
}

/// `summarizeUnifiedDiffHunks`.
fn hunk_counts(diff: &str) -> (f64, f64) {
    let parse = |line: &str| {
        HUNK.captures(line).map(|c| {
            let n = |m: Option<regex::Match>| m.map_or(1.0, |m| m.as_str().parse::<f64>().unwrap_or(f64::INFINITY));
            (n(c.get(1)), n(c.get(2)))
        })
    };
    let (mut added, mut deleted) = (0.0, 0.0);
    let mut hunk: Option<(f64, f64)> = None;
    for line in diff.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some((old, new)) = hunk.as_mut() {
            let mut consumed = true;
            if line.starts_with('\\') {
            } else if line.is_empty() || line.starts_with(' ') {
                *old -= 1.0;
                *new -= 1.0;
            } else if line.starts_with('-') {
                deleted += 1.0;
                *old -= 1.0;
            } else if line.starts_with('+') {
                added += 1.0;
                *new -= 1.0;
            } else {
                consumed = false;
            }
            if consumed {
                if *old <= 0.0 && *new <= 0.0 {
                    hunk = None;
                }
                continue;
            }
        }
        hunk = parse(line);
    }
    (added, deleted)
}

/// The non-null half of `readWorkspaceMutationAuditDiffPreview`.
fn audit_diff_preview(audit: &Map<String, Value>) -> bool {
    let get = |k: &str| audit.get(k).unwrap_or(&Value::Null);
    let Some(preview) = get("unifiedDiffPreview").as_str().filter(|p| !js_trim(p).is_empty()) else {
        return false;
    };
    let (Some(added), Some(deleted)) = (
        non_negative_integer(get("addedLineCount")),
        non_negative_integer(get("deletedLineCount")),
    ) else {
        return false;
    };
    let Some(truncated) = get("previewTruncated").as_bool() else {
        return false;
    };
    if !is_sha256(get("unifiedDiffPreviewSha256")) {
        return false;
    }
    let sha = super::history::sha256_hex(preview);
    if get("unifiedDiffPreviewSha256").as_str() != Some(sha.as_str()) {
        return false;
    }
    let preview_paths = diff_paths(preview);
    if preview_paths.is_empty()
        || !preview_paths
            .iter()
            .all(|p| safe_audit_path(&Value::String(p.clone())))
    {
        return false;
    }
    let audited: Vec<&str> = array(get("changedPaths")).iter().map(text).collect();
    let (visible_added, visible_deleted) = hunk_counts(preview);
    if truncated {
        preview_paths.iter().all(|p| audited.contains(&p.as_str()))
            && added >= visible_added
            && deleted >= visible_deleted
    } else {
        get("diffSha256").as_str() == Some(sha.as_str())
            && preview_paths.iter().map(String::as_str).eq(audited.iter().copied())
            && added == visible_added
            && deleted == visible_deleted
    }
}

fn bound_native_observation(state: &Value, tool: &Value, audit: &Map<String, Value>) -> bool {
    let run = js_trim(text(&state["runId"]));
    let workspace = js_trim(text(&state["workspace"]["id"]));
    let harness_value = &state["engine"]["modelChoice"]["harnessId"];
    let harness = harness_value.as_str();
    let get = |k: &str| audit.get(k).unwrap_or(&Value::Null);
    let audit_mode = native_permission(get("executionMode"), harness);
    let input_mode = native_permission(&tool["input"]["nativePermission"], harness);
    let artifact = &tool["output"]["diffArtifact"];
    if run.is_empty()
        || workspace.is_empty()
        || !crate::projection::truthy(harness_value)
        || tool["status"] != "resolved"
        || tool["capabilityId"] != EXTERNAL
        || tool["providerId"] != PROVIDER
        || get("artifactId").as_str() != Some(format!("native-observation:{run}").as_str())
        || get("workspaceId").as_str() != Some(workspace)
        || audit_mode.is_none()
        || audit_mode != input_mode
        || !artifact.is_object()
        || artifact["format"] != "unified_diff"
        || !artifact["content"].is_string()
        || artifact["unavailable"] == true
    {
        return false;
    }
    let content = text(&artifact["content"]);
    let omitted: Vec<String> = array(&artifact["omittedCreatedPaths"])
        .iter()
        .filter_map(|p| p.as_str().map(str::to_owned))
        .collect();
    let diff = dedupe(diff_paths(content).into_iter().chain(omitted.iter().cloned()));
    let audited: Vec<&str> = array(get("changedPaths")).iter().map(text).collect();
    if get("status") == "captured" {
        return !diff.is_empty()
            && get("diffSha256").as_str() == Some(super::history::sha256_hex(content).as_str())
            && audited.iter().copied().eq(diff.iter().map(String::as_str));
    }
    js_trim(content).is_empty() && omitted.is_empty() && get("diffSha256").is_null() && audited.is_empty()
}

/// `buildWorkspaceMutationAuditPreview(toolCall, state) !== null`.
pub(super) fn audit_preview(tool: &Value, state: &Value) -> bool {
    if !matches!(text(&tool["status"]), "resolved" | "failed") {
        return false;
    }
    let Some(audit) = tool["output"]["workspaceMutationAudit"].as_object() else {
        return false;
    };
    let get = |k: &str| audit.get(k).unwrap_or(&Value::Null);
    let format = get("format").as_str().unwrap_or("");
    let bound = match format {
        DIRECT | LEGACY_DIRECT => {
            let run = js_trim(text(&state["runId"]));
            !run.is_empty()
                && !js_trim(text(&state["workspace"]["id"])).is_empty()
                && tool["capabilityId"] == EXTERNAL
                && tool["providerId"] == PROVIDER
                && get("artifactId").as_str() == Some(format!("direct-workspace:{run}").as_str())
        }
        NATIVE_OBSERVATION => bound_native_observation(state, tool, audit),
        _ => false,
    };
    let sha = get("diffSha256");
    let paths = get("changedPaths");
    if !bound
        || !get("artifactId").is_string()
        || !(sha.is_null() || sha.is_string())
        || !paths.is_array()
        || !array(paths).iter().all(safe_audit_path)
    {
        return false;
    }
    let shape = match text(get("status")) {
        "captured" => is_sha256(sha) && !array(paths).is_empty(),
        "no_changes" => sha.is_null() && array(paths).is_empty(),
        _ => false,
    };
    if !shape {
        return false;
    }
    let has_preview_field = [
        "unifiedDiffPreview",
        "unifiedDiffPreviewSha256",
        "previewTruncated",
        "addedLineCount",
        "deletedLineCount",
    ]
    .iter()
    .any(|k| audit.contains_key(*k));
    !has_preview_field || audit_diff_preview(audit)
}
