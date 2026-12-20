//! Per-run proof of a page read and a compact summary of the person's own edits.
use super::{ModelChoice, ProjectsError, RunScope};
use codevalanche_projects::{pages, ProjectsContext};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, sync::Mutex};

#[path = "agents_tools_pages_changes.rs"]
mod changes;

// A version number can be guessed from page_list. Remember only a digest of a
// successful read, never the source. Eviction or restart just requires a reread.
#[derive(PartialEq)]
pub(super) struct Read([u8; 32]);
static READS: Mutex<VecDeque<Read>> = Mutex::new(VecDeque::new());

impl Read {
    pub(super) fn new(
        project: &ProjectsContext,
        scope: &RunScope,
        choice: &ModelChoice,
        run: &str,
        page: &str,
        version: &Value,
    ) -> Self {
        let key = json!([
            project.owner_id,
            project.tenant_id,
            scope.actor_id,
            scope.workspace_id,
            scope.conversation_id,
            choice.connection_id,
            choice.model_id,
            run,
            page,
            version
        ]);
        let storage = Sha256::digest(project.storage_root.as_os_str().as_encoded_bytes());
        Self(
            Sha256::new()
                .chain_update(storage)
                .chain_update(key.to_string())
                .finalize()
                .into(),
        )
    }

    pub(super) fn remember(self) {
        let mut reads = READS.lock().unwrap_or_else(|e| e.into_inner());
        reads.retain(|entry| entry != &self);
        if reads.len() >= 1024 {
            reads.pop_front();
        }
        reads.push_back(self);
    }

    pub(super) fn require(self) -> Result<(), ProjectsError> {
        if READS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&self)
        {
            return Ok(());
        }
        Err(ProjectsError::new(409, "page_read_required",
            "Call codevalanche_page_read in this turn, apply only the requested change to the returned source and publish with its base_version."))
    }
}

pub(super) fn metadata(
    project: &ProjectsContext,
    workspace: &str,
    page: &str,
    agent: &str,
    detail: &Value,
) -> Value {
    let version = &detail["version"];
    let mut result = json!({
        "page_id":page, "version":version, "base_version":version,
        "latest_version":detail["page"]["latestVersion"], "manual_changes":[],
    });
    let Some(history) = detail["page"]["versions"].as_array() else {
        return result;
    };
    let Some(last) = history.iter().position(|v| v["version"] == *version) else {
        return result;
    };
    let history = &history[..=last];
    let own = history
        .iter()
        .rposition(|v| v["by"]["kind"] == "agent" && v["by"]["agent"] == agent);
    if let Some(i) = own {
        result["last_agent_version"] = history[i]["version"].clone();
    }

    // Only compare runs of human edits with their immediate predecessor. This
    // excludes another agent's contributions and coalesces drafts and undo.
    let mut summary = changes::Summary::empty();
    let mut i = last;
    let mut groups = 0;
    while i > own.unwrap_or(0) {
        if history[i]["by"]["kind"] != "person" {
            i -= 1;
            continue;
        }
        let end = i;
        while i > 0 && history[i]["by"]["kind"] == "person" {
            i -= 1;
        }
        let base = history[i]["version"].as_u64().unwrap_or(0);
        let final_version = history[end]["version"].as_u64().unwrap_or(0);
        groups += 1;
        if groups > 4
            || base.checked_add((end - i) as u64) != Some(final_version)
            || summary.truncated
        {
            summary.truncated = true;
            break;
        }
        let read = |number| {
            let n = u32::try_from(number).ok()?;
            pages::read_version(project, workspace, page, Some(n)).ok()
        };
        let Some(before) = read(base) else {
            summary.truncated = true;
            break;
        };
        let after;
        let html = if end == last {
            detail["source"].as_str().unwrap_or_default()
        } else {
            let Some(source) = read(final_version) else {
                summary.truncated = true;
                break;
            };
            after = source;
            &after
        };
        summary.compare(&before, html, final_version);
    }
    result["manual_changes"] = Value::Array(summary.rows);
    if summary.truncated {
        result["manual_changes_incomplete"] = json!(true);
    }
    result
}
