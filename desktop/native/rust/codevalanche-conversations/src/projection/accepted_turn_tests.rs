use super::{assemble, SourceSnapshot};
use crate::messages::Message;
use serde_json::{json, Value};

const AT: &str = "2026-07-13T00:00:00.000Z";

fn message(id: &str, body: &str, run: &str) -> Message {
    serde_json::from_value(json!({"id": id, "conversationId": "chat", "role": "assistant", "title": "",
        "body": body, "createdAt": AT, "modelId": "model", "runId": run}))
    .unwrap()
}
fn run(id: &str, driver: Option<&str>) -> Value {
    json!({"id": id, "driverRunId": driver, "workspaceId": "ws", "conversationId": "chat", "prompt": "Ask",
        "summary": "Answer", "status": "completed", "modelId": "model", "changedPaths": [], "steps": [],
        "startedAt": AT, "completedAt": AT})
}
fn evidence(driver: &str, workspace: &str, repaired: bool) -> Value {
    json!({"state": "available", "snapshot": {
        "identity": {"tenantId": "tenant", "workspaceId": workspace, "conversationId": "chat"},
        "repairedTornTail": repaired,
        "acceptedTurns": [{"runId": "shared", "driverRunId": driver}]
    }})
}
/// The ids of the runs whose rows a person sees.
fn shown(evidence: Value, persisted: &[Message]) -> Vec<String> {
    let source: SourceSnapshot = serde_json::from_value(json!({
        "activity": {"entries": []},
        "agentLoops": {"runs": [run("shared", Some("driver")), run("older", None)]},
        "assistantHistory": {"turns": []}, "readiness": null, "canonicalEvidence": evidence
    }))
    .unwrap();
    let mut runs: Vec<String> = assemble("ws", "tenant", "chat", persisted, &source)
        .unwrap()
        .iter()
        .filter_map(|entry| entry.related_id.as_ref().map(ToString::to_string))
        .collect();
    runs.sort();
    runs.dedup();
    runs
}

#[test]
fn a_shared_run_is_shown_only_after_the_turn_record_accepted_that_very_run() {
    let answer = [message("answer", "Answer", "shared")];
    for persisted in [&[][..], &answer[..]] {
        assert_eq!(shown(evidence("driver", "ws", false), persisted), ["older", "shared"]);
        for refused in [
            json!({"state": "missing"}),
            json!({"state": "unavailable"}),
            evidence("another-driver", "ws", false),
            evidence("driver", "another-project", false),
            evidence("driver", "ws", true),
        ] {
            assert_eq!(shown(refused.clone(), persisted), ["older"], "{refused}");
        }
    }
}

/// Both rows are on disk in files written before the storage kept only one.
#[test]
fn a_finished_turn_has_one_answer_and_it_is_the_one_the_engine_wrote() {
    let source: SourceSnapshot = serde_json::from_value(json!({
        "activity": {"entries": []}, "agentLoops": {"runs": []}, "assistantHistory": {"turns": []},
        "readiness": null, "canonicalEvidence": null
    }))
    .unwrap();
    let engine: Message = serde_json::from_value(json!({
        "id": "desktop-run-assistant:run_1", "conversationId": "chat", "role": "assistant", "title": "",
        "body": "Answer\n\n## Changed files\n- `notes.md`", "createdAt": AT, "modelId": "model", "runId": "run_1",
        "runtimeProvenance": {"v": 1, "kind": "codevalanche_desktop_agent_run", "runId": "run_1", "role": "assistant"}
    }))
    .unwrap();
    let window = message("desktop-assistant-draft_1", "Answer", "run_1");
    for rows in [[engine.clone(), window.clone()], [window, engine]] {
        let entries = assemble("ws", "tenant", "chat", &rows, &source).unwrap();
        let ids: Vec<String> = entries.iter().map(|entry| entry.id.to_string()).collect();
        assert_eq!(ids, ["message:desktop-run-assistant:run_1"]);
        assert_eq!(entries[0].related_id.as_ref().map(ToString::to_string).as_deref(), Some("run_1"));
        assert!(entries[0].body.to_string().contains("## Changed files"));
    }
}
