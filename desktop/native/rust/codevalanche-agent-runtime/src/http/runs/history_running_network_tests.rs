use super::waiting_request;
use serde_json::json;

/// Codex asking for the network and Z Code before WebFetch: the list of
/// running work names their request, as the conversation's own card does.
#[test]
fn a_network_request_is_the_one_the_run_waits_on() {
    for id in ["native_codex_run_1_7", "approval_9"] {
        for scope in ["network", "terminal.exec"] {
            let state = json!({"pendingApprovalIds":[id],"toolCalls":[]});
            let start = json!({"seq":1,"runId":"run_1","kind":"run.started",
                "payload":{"runtimeContractVersion":1,"nativeRunBinding":{"runId":"run_1"}}});
            let events = [start, json!({"seq":4,"runId":"run_1","kind":"approval.requested",
                "payload":{"approvalId":id,"scope":scope,"nativeRequest":{"harnessId":"codex"}}})];
            let (kind, shown, revision) = waiting_request(&state, &events).expect("the request is shown");
            assert_eq!((kind, shown.as_deref()), ("approval", Some(id)), "{scope}");
            assert_eq!(revision, Some(4), "{scope}: the answer names this exact request");
        }
    }
}

/// A finished Codex agent given a new task works again, also when the call that hands it over
/// still names the earlier end.
#[test]
fn a_reused_codex_agent_counts_as_working_in_the_running_list() {
    let journal: serde_json::Value = serde_json::from_str(include_str!("../../../../../../../tests/fixtures/fn3-agent-runtime/codex-later-tasks.json")).unwrap();
    let mut facts = super::Facts::new(None);
    let events = journal["the end the hand-over call reports is the earlier task's"]["events"].as_array().unwrap();
    let (end, before) = events.split_last().unwrap();
    assert_eq!(end["kind"], "run.finished");
    for event in before {
        let mut event = event.clone();
        event["payload"]["stdoutLine"] = json!(true);
        facts.accept(&event);
    }
    assert_eq!(facts.children(), (1, 1), "the later task is at work");
}
