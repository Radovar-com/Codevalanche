//! `#183` fork lineage (lib/desktop/chat/codevalancheConversationNativeFork.ts):
//! what a forked conversation's first native turn continues from, decided once
//! from durable records only. The run reads are `createDurableLineageReader`
//! (app/api/codevalanche-desktop/agent/_conversationNativeFork.ts) over the
//! shared [`HandoffSources`] seam.
use super::claude_sessions::{ForkOrigin, ForkResolution};
use super::handoff_delivery::{is_session_key, normalize_delivery};
use super::handoff_sources::HandoffSources;
use crate::projection::{js_string, js_trim, truthy};
use crate::AgentResult;
use serde_json::Value;
use std::collections::HashSet;

/// `CODEVALANCHE_NATIVE_FORK_FORMAT`.
pub const NATIVE_FORK_FORMAT: &str = "codevalanche.native_fork.v1";
/// `CODEVALANCHE_NATIVE_SESSION_FINGERPRINT_FIELD`.
pub const SESSION_FINGERPRINT_FIELD: &str = "codevalanche_session_fingerprint";
const CLAUDE_HARNESS_ID: &str = "claude-code";
const CODEX_HARNESS_ID: &str = "codex";

/// `CodevalancheNativeForkIdentity`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForkIdentity {
    pub workspace_id: String,
    pub conversation_id: String,
    pub workspace_root_ref: String,
    pub actor_id: String,
}

/// `CodevalancheNativeForkFreshReason`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FreshReason {
    NeverAnswered,
    LineageUnreadable,
    OtherHarness,
    SourceSessionUnavailable,
    SourceSessionMissing,
    ForkRefused,
}
impl FreshReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeverAnswered => "never_answered",
            Self::LineageUnreadable => "lineage_unreadable",
            Self::OtherHarness => "other_harness",
            Self::SourceSessionUnavailable => "source_session_unavailable",
            Self::SourceSessionMissing => "source_session_missing",
            Self::ForkRefused => "fork_refused",
        }
    }
}

/// `CodevalancheNativeForkDestination`; the ids are kept as the run carried them.
#[derive(Clone, Debug, PartialEq)]
pub struct Destination {
    pub harness_id: String,
    pub connection_id: Value,
    pub driver_id: Value,
}

/// `origin.codex`: the run's thread and the last turn it completed on it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodexAnchor {
    pub thread_id: String,
    pub last_turn_id: String,
}

/// `CodevalancheNativeForkOrigin`.
#[derive(Clone, Debug, PartialEq)]
pub struct LineageOrigin {
    pub source_conversation_id: String,
    pub source_run_id: String,
    pub destination: Destination,
    /// `(sessionKey, resumeAtEntryId)`.
    pub claude: Option<(String, String)>,
    pub codex: Option<CodexAnchor>,
    pub not_in_memory: usize,
    /// Per harness, in `Object.assign` order (a later run overwrites in place).
    pub failed_attempts: Vec<(String, FreshReason)>,
}
impl LineageOrigin {
    pub fn failed_attempt(&self, harness_id: &str) -> Option<FreshReason> {
        self.failed_attempts
            .iter()
            .find(|(h, _)| h == harness_id)
            .map(|(_, r)| *r)
    }
}

/// `CodevalancheNativeForkResolution`.
#[derive(Clone, Debug, PartialEq)]
pub enum Lineage {
    NotForked,
    Fresh(FreshReason),
    Origin(LineageOrigin),
}

/// `CodevalancheNativeForkRunRecord`: the run.started projection plus the
/// replayed tool calls and evidence.
#[derive(Clone, Debug, PartialEq)]
pub struct RunRecord {
    pub workspace_id: Value,
    pub conversation_id: Value,
    pub workspace_root_ref: Value,
    pub actor_id: Value,
    pub destination: Option<Destination>,
    pub tool_calls: Vec<Value>,
    pub evidence: Vec<Value>,
}

/// `resolveCodevalancheConversationNativeFork`'s view for the Claude adapter:
/// any lineage error is `fresh` (`lineage_unreadable`).
pub fn resolve(identity: &ForkIdentity, sources: &dyn HandoffSources) -> ForkResolution {
    match resolve_lineage(identity, sources) {
        Ok(Lineage::NotForked) => ForkResolution::NotForked,
        Ok(Lineage::Fresh(_)) | Err(_) => ForkResolution::Fresh,
        Ok(Lineage::Origin(origin)) => ForkResolution::Origin(ForkOrigin {
            claude_attempt_failed: origin.failed_attempt(CLAUDE_HARNESS_ID).is_some(),
            source_conversation_id: origin.source_conversation_id,
            harness_id: origin.destination.harness_id,
            claude: origin.claude,
        }),
    }
}

/// `resolveCodevalancheConversationNativeForkLineage`: the walk itself.
pub fn resolve_lineage(
    identity: &ForkIdentity,
    sources: &dyn HandoffSources,
) -> AgentResult<Lineage> {
    let conversation = sources.conversation()?;
    if !conversation
        .as_ref()
        .is_some_and(|c| truthy(&c["forkedFromConversationId"]))
    {
        return Ok(Lineage::NotForked);
    }
    let messages = sources.messages()?;
    // Copied rows name the conversation their bytes came from; the fork's own rows name none.
    let copied: Vec<&Value> = messages
        .iter()
        .filter(|row| {
            truthy(&row["originConversationId"])
                && row["originConversationId"] != identity.conversation_id.as_str()
        })
        .collect();
    let mut anchor = None;
    for (index, row) in copied.iter().enumerate().rev() {
        if row["role"] != "assistant" || !truthy(&row["runId"]) {
            continue;
        }
        let Some(run) = read_run(sources, &row["runId"])? else {
            continue;
        };
        if !same_scope(&run, identity) || run.conversation_id != row["originConversationId"] {
            continue;
        }
        let Some(destination) = run.destination.clone() else {
            continue;
        };
        let claude = (destination.harness_id == CLAUDE_HARNESS_ID)
            .then(|| read_claude_anchor(&run))
            .flatten();
        let codex = (destination.harness_id == CODEX_HARNESS_ID)
            .then(|| read_codex_anchor(&run))
            .flatten();
        // A failed turn that never reached its harness holds no memory: the answer before it is the anchor.
        if claude.is_none()
            && codex.is_none()
            && (destination.harness_id == CLAUDE_HARNESS_ID
                || destination.harness_id == CODEX_HARNESS_ID)
        {
            continue;
        }
        anchor = Some(LineageOrigin {
            source_conversation_id: js_string(&run.conversation_id),
            source_run_id: js_string(&row["runId"]),
            destination,
            claude,
            codex,
            not_in_memory: copied.len() - index - 1,
            failed_attempts: Vec::new(),
        });
        break;
    }
    let Some(mut origin) = anchor else {
        return Ok(Lineage::Fresh(FreshReason::NeverAnswered));
    };
    let mut seen = HashSet::new();
    for row in &messages {
        if truthy(&row["originConversationId"])
            || !truthy(&row["runId"])
            || !seen.insert(row["runId"].to_string())
        {
            continue;
        }
        let Some(own) = read_run(sources, &row["runId"])? else {
            continue;
        };
        if !same_scope(&own, identity) || own.conversation_id != identity.conversation_id.as_str() {
            continue;
        }
        for (harness, reason) in read_failed_fork_attempts(&own) {
            match origin
                .failed_attempts
                .iter_mut()
                .find(|(h, _)| *h == harness)
            {
                Some(slot) => slot.1 = reason,
                None => origin.failed_attempts.push((harness, reason)),
            }
        }
    }
    Ok(Lineage::Origin(origin))
}

/// `createDurableLineageReader().readRun`: a verified, clean run's record, or
/// `None`. A run log that cannot be read at all is an error.
pub fn read_run(sources: &dyn HandoffSources, run_id: &Value) -> AgentResult<Option<RunRecord>> {
    let Some(run_id) = run_id.as_str() else {
        return Ok(None);
    };
    let Some(events) = sources.run_events(run_id)? else {
        return Ok(None);
    };
    Ok(project_run(&events)?)
}

/// The run.started payload and the replayed run, as `readRun` projects them.
/// Like Node, a start without `workspace` or `actor` is a thrown read.
pub fn project_run(events: &[Value]) -> AgentResult<Option<RunRecord>> {
    let Some(start) = events
        .iter()
        .find(|e| e["kind"] == "run.started")
        .and_then(|e| e.get("payload"))
        .filter(|p| !p.is_null())
    else {
        return Ok(None);
    };
    let workspace = nullish_field(start, "workspace")?;
    if !truthy(&workspace["conversationId"]) {
        return Ok(None);
    }
    let actor = nullish_field(start, "actor")?;
    let state = crate::kernel::replay_for_wire(events)?;
    let state = state.logic_view();
    let choice = &start["engine"]["modelChoice"];
    let destination = truthy(&choice["harnessId"]).then(|| Destination {
        harness_id: js_string(&choice["harnessId"]),
        connection_id: choice["connectionId"].clone(),
        driver_id: choice["driverId"].clone(),
    });
    Ok(Some(RunRecord {
        workspace_id: workspace["id"].clone(),
        conversation_id: workspace["conversationId"].clone(),
        workspace_root_ref: workspace["rootRef"].clone(),
        actor_id: actor["id"].clone(),
        destination,
        tool_calls: state["toolCalls"].as_array().cloned().unwrap_or_default(),
        evidence: state["evidence"].as_array().cloned().unwrap_or_default(),
    }))
}

/// A lineage that cannot be read; the caller answers `fresh`.
fn unreadable(code: &str) -> crate::AgentError {
    crate::AgentError::new(500, code, code)
}

/// `value.key.x` throws in JS when `value.key` is null or undefined.
fn nullish_field<'a>(value: &'a Value, key: &str) -> AgentResult<&'a Value> {
    match value.get(key) {
        None | Some(Value::Null) => Err(unreadable("codevalanche_native_fork_run_unreadable")),
        Some(v) => Ok(v),
    }
}

/// `readCodevalancheClaudeNativeForkAnchor`: the run's session KEY and its
/// last main-chain answer entry. A subagent's frames (`parent_tool_use_id`)
/// and `<synthetic>` notices are never the anchor.
pub fn read_claude_anchor(run: &RunRecord) -> Option<(String, String)> {
    let mut session_key: Option<String> = None;
    let mut resume_at: Option<String> = None;
    for item in &run.evidence {
        if item["kind"] == "artifact" {
            if session_key.is_none() {
                session_key = read_json(&item["content"]).and_then(|v| delivery_key(&v));
            }
            continue;
        }
        if item["kind"] != "stream_json" {
            continue;
        }
        let Some(frame) = read_json(&item["content"]) else {
            continue;
        };
        if !frame["parent_tool_use_id"].is_null() {
            continue;
        }
        if frame["type"] == "system" && frame["subtype"] == "init" {
            if let Some(key) = frame[SESSION_FINGERPRINT_FIELD]
                .as_str()
                .filter(|k| is_session_key(k))
            {
                session_key = Some(key.to_string());
            }
        }
        let model = if frame["message"].is_object() {
            &frame["message"]["model"]
        } else {
            &Value::Null
        };
        if frame["type"] == "assistant" && model != "<synthetic>" {
            if let Some(uuid) = frame["uuid"].as_str().filter(|u| is_chain_entry_id(u)) {
                resume_at = Some(uuid.to_string());
            }
        }
    }
    for call in &run.tool_calls {
        if session_key.is_none() {
            session_key = delivery_key(&call["output"]["conversationHandoffDelivery"]);
        }
    }
    session_key.zip(resume_at)
}

/// `readCodevalancheCodexNativeForkAnchor`: the run's own thread and the last
/// turn it completed on it.
pub fn read_codex_anchor(run: &RunRecord) -> Option<CodexAnchor> {
    let thread_id = run.tool_calls.iter().rev().find_map(|call| {
        let id = call["output"]["codex"]["threadId"]
            .as_str()
            .filter(|_| call["capabilityId"] == "external_agent.run")?;
        Some(js_trim(id)).filter(|s| !s.is_empty())
    })?;
    let mut last_turn = None;
    for item in &run.evidence {
        if item["kind"] != "stream_json" {
            continue;
        }
        let Some(event) = read_json(&item["content"]) else {
            continue;
        };
        let raw = &event["raw"];
        if event["eventType"] != "turn/completed" || !raw.is_object() || !raw["turn"].is_object() {
            continue;
        }
        if raw["threadId"].as_str().is_some_and(|t| t != thread_id) {
            continue;
        }
        if let Some(turn) = raw["turn"]["id"]
            .as_str()
            .map(js_trim)
            .filter(|s| !s.is_empty())
        {
            last_turn = Some(turn.to_string());
        }
    }
    Some(CodexAnchor {
        thread_id: thread_id.to_string(),
        last_turn_id: last_turn?,
    })
}

/// `readFailedForkAttempts`: fork attempts on this run that fell back, or that
/// forked and then ended before the new session existed (`FORK_ATTEMPT_FAILURES`).
pub fn read_failed_fork_attempts(run: &RunRecord) -> Vec<(String, FreshReason)> {
    let mut failed: Vec<(String, FreshReason)> = Vec::new();
    let mut set =
        |harness: &str, reason: FreshReason| match failed.iter_mut().find(|(h, _)| h == harness) {
            Some(slot) => slot.1 = reason,
            None => failed.push((harness.to_string(), reason)),
        };
    for item in &run.evidence {
        if item["kind"] != "artifact" {
            continue;
        }
        let Some(receipt) = read_json(&item["content"]) else {
            continue;
        };
        let Some(harness) = receipt["harnessId"]
            .as_str()
            .filter(|_| receipt["format"] == NATIVE_FORK_FORMAT)
        else {
            continue;
        };
        if receipt["outcome"] == "fresh" {
            let reason = match receipt["reason"].as_str() {
                Some("source_session_missing") => Some(FreshReason::SourceSessionMissing),
                Some("fork_refused") => Some(FreshReason::ForkRefused),
                _ => None,
            };
            if let Some(reason) = reason {
                set(harness, reason);
                continue;
            }
        }
        if receipt["outcome"] != "forked" {
            continue;
        }
        let code = run.tool_calls.iter().find_map(|call| {
            if call["capabilityId"] != "external_agent.run" {
                return None;
            }
            attempt_failure(harness, call["error"]["code"].as_str()?)
        });
        if let Some(reason) = code {
            set(harness, reason);
        }
    }
    failed
}

/// `FORK_ATTEMPT_FAILURES[harnessId][code]`.
fn attempt_failure(harness_id: &str, code: &str) -> Option<FreshReason> {
    match (harness_id, code) {
        (CLAUDE_HARNESS_ID, "claude_cli_session_not_found") => {
            Some(FreshReason::SourceSessionMissing)
        }
        (CLAUDE_HARNESS_ID, "claude_cli_stream_identity_required") => {
            Some(FreshReason::ForkRefused)
        }
        (CODEX_HARNESS_ID, "codex_cli_thread_not_found") => Some(FreshReason::SourceSessionMissing),
        _ => None,
    }
}

/// `sameScope`: same workspace, root and actor.
fn same_scope(run: &RunRecord, identity: &ForkIdentity) -> bool {
    run.workspace_id == identity.workspace_id.as_str()
        && run.workspace_root_ref == identity.workspace_root_ref.as_str()
        && run.actor_id == identity.actor_id.as_str()
}

/// `normalizeCodevalancheConversationHandoffDelivery(value)?.nativeSessionId`.
fn delivery_key(value: &Value) -> Option<String> {
    normalize_delivery(value).and_then(|d| d["nativeSessionId"].as_str().map(str::to_string))
}

/// `isChainEntryId`: `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`.
pub fn is_chain_entry_id(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// `readJson`: a JSON object from a string, else `None`.
fn read_json(content: &Value) -> Option<Value> {
    let value: Value = serde_json::from_str(content.as_str()?).ok()?;
    value.is_object().then_some(value)
}

#[cfg(test)]
#[path = "fork_lineage_tests.rs"]
mod tests;
