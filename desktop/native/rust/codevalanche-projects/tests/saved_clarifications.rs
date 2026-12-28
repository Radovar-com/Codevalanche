//! What a project keeps of the questions asked before a run.
use codevalanche_projects::studio::history;
use serde_json::json;

#[test]
fn saved_questions_keep_the_request_and_one_to_four_questions() {
    let at = "2026-10-28T10:34:56.000Z";
    let question = |id: String| json!({"id": id, "category": "scope", "question": "Include the sample?", "rationale": "Confirm scope", "required": true,
        "blocksExecution": true, "options": [{"id": "yes", "label": "Yes"}], "allowOther": false, "allowDecideForMe": false});
    let saved = |count: usize, run: &str| json!({"status": "needs_clarification", "request": {
        "pausedRunId": run, "workspaceId": "sample", "prompt": "Draft", "modelId": "sample", "mode": "plan", "createdAt": at,
        "questions": (0..count).map(|n| question(n.to_string())).collect::<Vec<_>>(),
        "ambiguityReport": {"needsClarification": true, "complexityScore": 10, "ambiguityScore": 30, "affectedSurfaceCount": 1,
            "missingCriticalDecisions": ["scope"], "externalDesignSourceAttached": false, "reasons": ["scope"]},
        "implementationBrief": {"goal": "Draft", "confirmedScope": [], "outOfScope": [], "designSource": "workspace", "fidelity": "close",
            "language": "natural", "executionMode": "direct", "assumptions": [], "userDecisions": {}, "createdAt": at, "runId": "run"}}});
    let read = |clarification| history::normalize("loops", &json!({"workspaceId": "sample", "runs": [{"id": "run", "workspaceId": "sample",
        "prompt": "Draft", "summary": "Asked", "status": "completed", "modelId": "sample", "fallbackUsed": false, "changedPaths": [], "steps": [],
        "readiness": {"overallStatus": "pass", "readyForDeveloperReview": false, "readyForZipHandoff": false, "blockingCount": 0, "warningCount": 0},
        "startedAt": at, "completedAt": at, "durationMs": 0, "clarification": clarification}]})).map(|loops| loops["runs"][0]["clarification"].clone());
    for count in [1, 4] {
        assert_eq!(read(saved(count, "paused")).unwrap(), saved(count, "paused"));
    }
    for raw in [saved(0, "paused"), saved(5, "paused"), saved(1, "")] {
        assert!(read(raw).is_err());
    }
}
