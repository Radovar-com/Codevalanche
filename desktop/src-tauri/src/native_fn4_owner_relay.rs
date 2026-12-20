//! FN-4 operations whose owner belongs to another lot. While that owner is
//! not composed, the request relays to Node before the domain acts, exactly
//! as it did before the FN-4 row was on; with the owner present the domain
//! answers natively. No request input can mark an owner present.
use codevalanche_conversations::routes::RouteId;
use serde_json::Value;

/// The owners the profile's native host lacks (`true` = absent).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Missing {
    pub upload_admission: bool,
    pub history_paging: bool,
    pub message_evidence: bool,
    pub goal_evidence: bool,
    pub conversation_mutation: bool,
    pub archive_evidence: bool,
    pub archive_policy: bool,
    pub project_automation: bool,
    pub project_lifecycle: bool,
    pub dialogue: bool,
}
impl Missing {
    #[cfg(test)]
    pub const ALL: Self = Self {
        upload_admission: true,
        history_paging: true,
        message_evidence: true,
        goal_evidence: true,
        conversation_mutation: true,
        archive_evidence: true,
        archive_policy: true,
        project_automation: true,
        project_lifecycle: true,
        dialogue: true,
    };
}

/// Why this request relays before dispatch, or `None` to answer natively.
pub fn before_dispatch(
    missing: &Missing,
    route: RouteId,
    method: &str,
    query: &std::collections::BTreeMap<String, String>,
    body: &[u8],
) -> Option<&'static str> {
    let json = || serde_json::from_slice::<Value>(body).ok();
    match (route, method) {
        (RouteId::ChatAttachments, "POST") if missing.upload_admission => {
            Some("fn4_upload_admission_owner_missing")
        }
        (RouteId::Conversations, "GET" | "HEAD")
            if missing.history_paging
                && (query.contains_key("limit") || query.contains_key("cursor")) =>
        {
            Some("fn4_history_paging_owner_missing")
        }
        (RouteId::ConversationById, "DELETE") if missing.conversation_mutation => {
            Some("fn4_conversation_mutation_owner_missing")
        }
        (RouteId::ConversationById, "PATCH")
            if missing.conversation_mutation
                && json().is_some_and(|v| v.get("archived").is_some_and(Value::is_boolean)) =>
        {
            Some("fn4_conversation_mutation_owner_missing")
        }
        (RouteId::Messages, "POST")
            if missing.message_evidence
                && json().is_some_and(|v| {
                    v.get("messages").and_then(Value::as_array).is_some_and(|rows| {
                        rows.iter().any(|row| {
                            row.get("role").and_then(Value::as_str) == Some("assistant")
                                && row.get("runId").is_some_and(Value::is_string)
                        })
                    })
                }) =>
        {
            Some("fn4_run_evidence_owner_missing")
        }
        (RouteId::Goals, "POST")
            if missing.goal_evidence
                && json().is_some_and(|v| {
                    v.get("action").and_then(Value::as_str) == Some("refresh_evidence")
                        && v.get("runId").and_then(Value::as_str).is_some_and(|run| !run.is_empty())
                }) =>
        {
            Some("fn4_goal_evidence_owner_missing")
        }
        (RouteId::ArchiveDelete, "DELETE") if missing.archive_evidence => {
            Some("fn4_archive_evidence_owner_missing")
        }
        // Without run evidence every workspace would come back unevaluated.
        (RouteId::ArchiveSweep, "GET" | "HEAD") if missing.archive_evidence || missing.archive_policy => {
            Some("fn4_archive_sweep_owner_missing")
        }
        (RouteId::ArchiveWorkspaces, "DELETE")
            if missing.project_lifecycle || missing.project_automation =>
        {
            Some("fn4_project_lifecycle_owner_missing")
        }
        (RouteId::VoiceDialogue, "POST") if missing.dialogue => Some("fn4_voice_dialogue_owner_missing"),
        _ => None,
    }
}

/// Codes a domain answers when an owner it reached is absent.
const OWNER_CODES: &[&str] = &[
    "native_owner_unavailable",
    "fn3_goal_evidence_owner_required",
    "projection_readiness_owner_required",
    "fn3_handoff_owner_required",
    "fn3_voice_dialogue_owner_required",
    "voice_cloud_owner_unbound",
];

/// Whether a refusal the domain gave can still relay: only for a read, which
/// changed nothing, and only for an owner-missing code. A write that reached
/// its owner keeps its native answer: it may already have acted.
pub fn after_dispatch(method: &str, code: &str) -> bool {
    matches!(method, "GET" | "HEAD") && OWNER_CODES.contains(&code)
}

#[cfg(test)]
#[path = "native_fn4_owner_relay_tests.rs"]
mod tests;
