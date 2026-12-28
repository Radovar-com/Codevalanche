//! Engine inventory and dialogue transactions already produce owned JSON.
//! Move it into closed wire records at the HTTP boundary. No stored model,
//! job or session format depends on these records.
use super::*;
use serde_json::{Map, Number};

record!(Variant {
    id: String => "id", label: String => "label", summary: String => "summary", repo: String => "repo",
    file: String => "file", size_bytes: u64 => "sizeBytes", approximate_size_label: String => "approximateSizeLabel",
    sha256: Option<String> => "sha256", digest_status: String => "digestStatus", language_notes: String => "languageNotes",
    speed_note: String => "speedNote", recommended: bool => "recommended",
});
record!(Installed {
    model_id: String => "modelId", size_bytes: u64 => "sizeBytes", installed_at: String => "installedAt",
});
record!(Job {
    model_id: String => "modelId", phase: String => "phase", received_bytes: u64 => "receivedBytes",
    total_bytes: u64 => "totalBytes", percent: Number => "percent", bytes_per_second: Option<Number> => "bytesPerSecond",
    eta_seconds: Option<Number> => "etaSeconds", error: Option<String> => "error", resumable: bool => "resumable",
});
record!(Local {
    available: bool => "available", label: Option<String> => "label", reason: Option<String> => "reason",
});
record!(Keys { groq: bool => "groq", openai: bool => "openai", });
record!(EngineStatus {
    ok: Flag<true> => "ok", variants: Vec<Variant> => "variants", installed: Vec<Installed> => "installed",
    jobs: Vec<Job> => "jobs", provider_route_available: bool => "providerRouteAvailable",
    residency: String => "localEngineResidency", selected: Option<String> => "selectedModelId",
    available: bool => "available", label: Option<String> => "engineLabel", kind: Option<String> => "engineKind",
    reason: Option<String> => "unavailableReason", active: Option<String> => "activeModelId",
    code: Option<String> => "unavailableCode", destination: Option<String> => "destination",
    local: Local => "localEngine", keys: Keys => "cloudKeys",
});
record!(ActionFailure { ok: Flag<false> => "ok", error: String => "error", reason: String => "reason", });
http!(EngineGet, "no-store, max-age=0", { Status(EngineStatus), });
http!(EnginePost, "no-store, max-age=0", {
    Status(EngineStatus), Failed(ActionFailure), Method(Failure),
});

record!(Issue { code: String => "code", path: Vec<String> => "path", message: String => "message", });
record!(BadBody { ok: Flag<false> => "ok", error: String => "error", issues: Vec<Issue> => "issues", });
record!(Choice {
    connection_id: String => "connectionId", driver_id: String => "driverId",
    model_id: String => "modelId", harness_id: String => "harnessId",
} optional { options: Map<String, Value> => "options", });
record!(Prepared {
    ok: Flag<true> => "ok", session_id: String => "sessionId", workspace_id: String => "workspaceId",
    parent: String => "parentConversationId", conversation_id: String => "conversationId",
    workspace_root: Option<String> => "workspaceRoot", selected: String => "selectedModelId",
    choice: Choice => "modelChoice", utterance_id: String => "utteranceId",
    prompt: Option<String> => "prompt", display_prompt: Option<String> => "displayPrompt",
});
record!(FollowUp { kind: String => "kind", text: String => "text", });
record!(Completed {
    ok: Flag<true> => "ok", session_id: String => "sessionId", utterance_id: String => "utteranceId",
    reply_id: Option<String> => "replyId", text: Option<String> => "text",
} optional { follow_up: FollowUp => "followUp", });
http!(Dialogue, "no-store", {
    Prepared(Prepared), Completed(Completed), Done(Ack), Invalid(BadBody), Failed(Failure),
});

impl Dialogue {
    pub(in crate::voice) fn success(value: Value) -> crate::Result<Self> {
        Ok(if value.get("workspaceId").is_some() {
            Self::Prepared(serde_json::from_value(value)?)
        } else if value.get("replyId").is_some() {
            Self::Completed(serde_json::from_value(value)?)
        } else {
            Self::Done(serde_json::from_value(value)?)
        })
    }
}
