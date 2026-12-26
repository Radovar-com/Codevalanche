use super::{assemble, SourceSnapshot};
use crate::messages;

/// The chat hides bookkeeping rows here, by source. What the row says, in any
/// words, never decides it.
#[test]
fn bookkeeping_rows_never_leave_the_engine_whatever_they_say() {
    let row = |id: &str, source: &str| {
        serde_json::json!({"id": id, "workspaceId": "ws", "tenantId": "tenant", "source": source, "actor": "assistant",
            "summary": "Reworded.", "fileChanges": [], "createdAt": "2026-11-24T10:00:00.000Z"})
    };
    let source: SourceSnapshot = serde_json::from_value(serde_json::json!({
        "activity": {"entries": [row("usage", "ai_usage"), row("tool", "agent_tool"), row("save", "file_save")]},
        "agentLoops": {"runs": []}, "assistantHistory": {"turns": []}, "readiness": null, "canonicalEvidence": null
    }))
    .unwrap();
    let entries = assemble("ws", "tenant", messages::RETIRED_GENERAL_ID, &[], &source).unwrap();
    let ids: Vec<String> = entries.iter().map(|e| e.id.to_string()).collect();
    assert_eq!(ids, ["activity:save"]);
}
