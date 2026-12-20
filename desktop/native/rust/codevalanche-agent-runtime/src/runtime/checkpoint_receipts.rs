//! FN-3's checkpoint runtime sources: the digest-only Agent receipts a
//! workspace checkpoint bundle records, projected from the canonical journal
//! this runtime holds. Port of `projectCodevalancheCheckpointAgentRuntimeReceipts`
//! (`lib/codevalanche/workspace/workspaceCheckpointAgentRuntime.ts`): the same
//! truth gates, run selection, classification, notes, refs and digests.
use crate::{kernel, AgentResult, RuntimeStore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

const CORRUPT_NOTE: &str =
    "Matching Agent event-log history failed closed validation; no runtime payload was captured.";
const VOLATILE_NOTE: &str =
    "Canonical durable Agent event-log truth is unavailable; volatile runtime events were not captured.";

/// The four projections, each `{state, note, artifacts}` as Node returns them.
#[derive(Debug, Clone, PartialEq)]
pub struct CheckpointReceipts {
    pub tool_approval: Value,
    pub usage_budget: Value,
    pub runtime_generation: Value,
    pub mcp_operations: Value,
}
impl CheckpointReceipts {
    fn uniform(projection: Value) -> Self {
        Self {
            tool_approval: projection.clone(),
            usage_budget: projection.clone(),
            runtime_generation: projection.clone(),
            mcp_operations: projection,
        }
    }
    fn corrupt() -> Self {
        Self::uniform(json!({"state":"corrupt","note":CORRUPT_NOTE,"artifacts":[]}))
    }
    fn unavailable() -> Self {
        Self::uniform(json!({"state":"not-collected","note":VOLATILE_NOTE,"artifacts":[]}))
    }
    /// Node's object, key order as Node writes it (for fixtures).
    pub fn to_value(&self) -> Value {
        json!({
            "toolApproval": self.tool_approval,
            "usageBudget": self.usage_budget,
            "runtimeGeneration": self.runtime_generation,
            "mcpOperations": self.mcp_operations,
        })
    }
}

/// The receipts for `workspace_root` from the runtime's own journal: every
/// committed event (retired runs included, as `listImmutable` returns them)
/// and the opening truth the store carries.
pub fn checkpoint_receipts(store: &RuntimeStore, workspace_root: &str) -> AgentResult<CheckpointReceipts> {
    let truth = store.runtime_truth()?;
    // Owner, 8 Nov 2026 (1.1.36 at 4 GB): only runs that may reference this
    // workspace are read (2.5 GB peak for every run on the owner's journal).
    // `project` still decides from the events; a run whose summary names
    // no root, and every control stream, is read as before.
    let expected = normalize_root(workspace_root).ok_or_else(invalid_root)?;
    let events = store.list_events_for_wire_where(|summary, control| {
        control
            || summary["workspaceRootRef"].as_str().is_none_or(|reference| {
                reference.strip_prefix("local:").and_then(normalize_root).is_none_or(|root| root == expected)
            })
    })?;
    let events = events
        .iter()
        .map(kernel::WireEvent::try_value)
        .collect::<AgentResult<Vec<_>>>()?;
    project(workspace_root, &events, Some(&truth))
}

fn invalid_root() -> crate::AgentError {
    crate::AgentError::new(
        500,
        "checkpoint_agent_runtime_workspace_root_invalid",
        "checkpoint_agent_runtime_workspace_root_invalid",
    )
}

/// The pure projection (`runtimeTruth` optional, as in Node).
pub fn project(workspace_root: &str, events: &[Value], truth: Option<&Value>) -> AgentResult<CheckpointReceipts> {
    let expected = normalize_root(workspace_root).ok_or_else(invalid_root)?;
    if let Some(truth) = truth {
        match truth["truthMode"].as_str() {
            Some("invalid-for-mutation") => return Ok(CheckpointReceipts::corrupt()),
            // A lock timeout learned nothing about the contents: not corrupt.
            Some("volatile-readonly" | "event-log-busy") => return Ok(CheckpointReceipts::unavailable()),
            Some("durable") => {
                let v = &truth["verification"];
                let clean = v["mode"] == "local_hmac_sha256" && v["verified"] == true && v["state"] == "clean";
                if truth["eventLogRootConfigured"] != true || !v.is_object() || !clean {
                    return Ok(CheckpointReceipts::corrupt());
                }
            }
            _ => {}
        }
    }
    let mut runs: Vec<(String, Vec<&Value>)> = Vec::new();
    for event in events {
        let Some(id) = event["runId"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        match runs.iter_mut().find(|(run, _)| run == id) {
            Some((_, list)) => list.push(event),
            None => runs.push((id.to_owned(), vec![event])),
        }
    }
    let mut selected: Vec<(String, Vec<&Value>)> = runs
        .into_iter()
        .filter(|(_, list)| references_workspace(list, &expected))
        .collect();
    selected.sort_by(|a, b| crate::http::runs::locale_compare(&a.0, &b.0));
    let mut receipts = Vec::new();
    let mut corrupt = false;
    for (id, mut list) in selected {
        // A stable sort by `seq`, as `Array.prototype.sort` is.
        list.sort_by(|a, b| seq(a).partial_cmp(&seq(b)).unwrap_or(Ordering::Equal));
        let ordered: Vec<Value> = list.into_iter().cloned().collect();
        if kernel::validate_log(&ordered)["ok"] != true {
            corrupt = true;
            continue;
        }
        receipts.push(classify(&id, &ordered));
    }
    if corrupt {
        return Ok(CheckpointReceipts::corrupt());
    }
    let pick = |f: fn(&Classified) -> bool| receipts.iter().filter(|r| f(r)).map(|r| r.artifact.clone()).collect::<Vec<_>>();
    Ok(CheckpointReceipts {
        tool_approval: projection(
            pick(|r| r.tool_approval),
            "Validated digest-only Agent tool/approval event-log receipts; canonical events remain in the Agent ledger.",
            "No validated Agent tool/approval receipts were observed for this workspace.",
        ),
        usage_budget: projection(
            pick(|r| r.usage_budget),
            "Validated digest-only Agent usage/budget event-log receipts; canonical events remain in the Agent ledger.",
            "No validated Agent usage/budget receipts were observed for this workspace.",
        ),
        runtime_generation: projection(
            pick(|r| r.runtime_generation),
            "Validated digest-only Agent runtime-generation receipts; no process resume authority is captured.",
            "No validated Agent runtime-generation receipts were observed for this workspace.",
        ),
        mcp_operations: projection(
            pick(|r| r.mcp_operations),
            "Validated digest-only Agent MCP operation receipts; canonical events remain in the Agent ledger.",
            "No validated Agent MCP operation receipts were observed for this workspace.",
        ),
    })
}

fn seq(event: &Value) -> f64 {
    event["seq"].as_f64().unwrap_or(f64::NAN)
}

fn references_workspace(events: &[&Value], expected: &str) -> bool {
    events.iter().any(|event| {
        event["kind"] == "run.started"
            && event["payload"]["workspace"]["rootRef"]
                .as_str()
                .and_then(|r| r.strip_prefix("local:"))
                .and_then(normalize_root)
                .is_some_and(|root| root == expected)
    })
}

struct Classified {
    artifact: Value,
    tool_approval: bool,
    usage_budget: bool,
    runtime_generation: bool,
    mcp_operations: bool,
}
fn classify(run_id: &str, events: &[Value]) -> Classified {
    let canonical = canonical_json(&Value::Array(events.to_vec()));
    let kind = |e: &Value| e["kind"].as_str().unwrap_or("").to_owned();
    let tool_approval = events.iter().any(|e| {
        let k = kind(e);
        k.starts_with("tool.") || k.starts_with("approval.") || k == "authority.denied"
    });
    let usage_budget = events.iter().any(|e| kind(e) == "budget.updated");
    let runtime_generation = events.iter().any(|e| {
        let k = kind(e);
        if k == "run.started" {
            return e["payload"]["runtimeContractVersion"].as_f64() == Some(1.0);
        }
        // `payload?.operation !== undefined`: a present key, even null.
        k.starts_with("tool.") && e["payload"].as_object().is_some_and(|p| p.contains_key("operation"))
    });
    let mcp_operations = events.iter().any(|e| {
        kind(e).starts_with("tool.")
            && matches!(e["payload"]["capabilityId"].as_str(), Some("mcp.search" | "mcp.call"))
    });
    Classified {
        artifact: json!({
            "ref": format!("agent-run:{}:event-log", sha256(run_id)),
            "bytes": canonical.len(),
            "sha256": sha256(&canonical),
            "itemCount": events.len(),
        }),
        tool_approval,
        usage_budget,
        runtime_generation,
        mcp_operations,
    }
}

fn projection(mut artifacts: Vec<Value>, captured: &str, absent: &str) -> Value {
    artifacts.sort_by(|a, b| {
        crate::http::runs::locale_compare(a["ref"].as_str().unwrap_or(""), b["ref"].as_str().unwrap_or(""))
    });
    if artifacts.is_empty() {
        json!({"state":"not-collected","note":absent,"artifacts":[]})
    } else {
        json!({"state":"partial","note":captured,"artifacts":artifacts})
    }
}

fn sha256(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

/// `JSON.stringify(canonicalize(value))`: object keys in `localeCompare`
/// order at every depth, written out here so the result never depends on
/// serde_json's map ordering feature.
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}
fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| crate::http::runs::locale_compare(a, b));
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String((*key).clone()).to_string());
                out.push(':');
                write_canonical(&map[*key], out);
            }
            out.push('}');
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

/// Node's `normalizeWorkspaceRoot`: `windows:` lower-cased with forward
/// slashes for drive and UNC roots, `posix:` for absolute POSIX paths,
/// `None` for anything else.
pub fn normalize_root(value: &str) -> Option<String> {
    let trimmed = js_trim(value);
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    if drive || trimmed.starts_with("\\\\") {
        let normalized = win32_normalize(trimmed)?;
        return Some(format!("windows:{}", normalized.replace('\\', "/").to_lowercase()));
    }
    if trimmed.starts_with('/') {
        return Some(format!("posix:{}", posix_normalize(trimmed)));
    }
    None
}
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}
fn resolve_segments<'a>(parts: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut out: Vec<&str> = Vec::new();
    for part in parts {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            p => out.push(p),
        }
    }
    out
}
/// `path.posix.normalize` of an absolute path, trailing slashes removed.
fn posix_normalize(path: &str) -> String {
    let segments = resolve_segments(path.split('/'));
    format!("/{}", segments.join("/"))
}
/// `path.win32.normalize` of a drive-absolute or UNC path, trailing
/// separators removed beyond the root.
fn win32_normalize(path: &str) -> Option<String> {
    let unified = path.replace('/', "\\");
    if let Some(rest) = unified.strip_prefix("\\\\") {
        let mut parts = rest.split('\\').filter(|p| !p.is_empty());
        let server = parts.next()?;
        let share = parts.next()?;
        let root = format!("\\\\{server}\\{share}\\");
        let tail = resolve_segments(parts);
        return Some(if tail.is_empty() {
            root
        } else {
            format!("{root}{}", tail.join("\\"))
        });
    }
    let (drive, rest) = unified.split_at(2);
    let tail = resolve_segments(rest.split('\\'));
    Some(format!("{drive}\\{}", tail.join("\\")))
}

#[cfg(test)]
#[path = "checkpoint_receipts_tests.rs"]
mod tests;
