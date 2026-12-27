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

/// The window words its own copies by the same cases
/// (`tests/contracts/technical-assistant-bodies.test.mts`).
#[test]
fn a_technical_report_reads_as_the_window_words_it() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/contracts/technical-assistant-bodies.json"
    ))
    .unwrap();
    for case in cases {
        let source: SourceSnapshot = serde_json::from_value(serde_json::json!({
            "activity": {"entries": []}, "agentLoops": {"runs": []}, "readiness": null, "canonicalEvidence": null,
            "assistantHistory": {"turns": [{"id": "turn", "conversationId": messages::RETIRED_GENERAL_ID, "workspaceId": "ws", "tenantId": "tenant", "prompt": "Go",
                "summary": case["body"], "changedPaths": [], "createdAt": "2026-11-24T10:00:00.000Z"}]}
        }))
        .unwrap();
        let entries = assemble("ws", "tenant", messages::RETIRED_GENERAL_ID, &[], &source).unwrap();
        let answer = entries.iter().find(|e| e.id.to_string() == "assistant:turn").unwrap();
        let expected = case.get("readable").unwrap_or(&case["body"]);
        assert_eq!(serde_json::json!(answer.body), *expected, "{}", case["name"]);
    }
}
