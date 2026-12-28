//! #183: what a forked conversation's first turn says, replayed against Node's
//! frozen answers.
use codevalanche_agent_runtime::runtime::fork_announcement::plan;
use codevalanche_agent_runtime::runtime::plan_stores::fork_lineage::{Destination, FreshReason, Lineage, LineageOrigin};
use serde_json::{json, Value};

fn reason(value: &Value) -> FreshReason {
    [
        FreshReason::NeverAnswered,
        FreshReason::LineageUnreadable,
        FreshReason::SourceSessionMissing,
        FreshReason::ForkRefused,
    ]
    .into_iter()
    .find(|reason| *value == reason.as_str())
    .unwrap_or_else(|| panic!("{value}"))
}
/// The recorded resolution as the lineage walk answers it. A conversation whose
/// lineage was never bound is not a fork.
fn lineage(value: &Value) -> Result<Lineage, ()> {
    if value == "throws" {
        return Err(());
    }
    Ok(match value["kind"].as_str() {
        Some("fresh") => Lineage::Fresh(reason(&value["reason"])),
        Some("origin") => {
            let origin = &value["origin"];
            let destination = &origin["destination"];
            Lineage::Origin(LineageOrigin {
                source_conversation_id: origin["sourceConversationId"].as_str().unwrap().into(),
                source_run_id: origin["sourceRunId"].as_str().unwrap().into(),
                destination: Destination {
                    harness_id: destination["harnessId"].as_str().unwrap().into(),
                    connection_id: destination["connectionId"].clone(),
                    driver_id: destination["driverId"].clone(),
                },
                claude: None,
                codex: None,
                not_in_memory: origin["notInMemory"].as_u64().unwrap() as usize,
                failed_attempts: origin["failedAttempts"].as_object().unwrap().iter().map(|(h, r)| (h.clone(), reason(r))).collect(),
            })
        }
        _ => Lineage::NotForked,
    })
}

#[test]
fn a_forked_first_turn_says_what_it_continues_and_what_it_forgot() {
    let recording: Value =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/native-fork-announce-node.json")).unwrap();
    let cases = recording["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 156);
    for case in cases {
        let name = format!("{} {} {} {}", case["harnessId"], case["resolution"], case["source"], case["hasNativeSession"]);
        let resolution = &recording["resolutions"][case["resolution"].as_str().unwrap()];
        let planned = plan(
            case["harnessId"].as_str().unwrap(),
            case["hasNativeSession"] == true,
            || lineage(resolution),
            case["source"] == "launch",
        );
        assert_eq!(json!(planned.as_ref().is_some_and(|p| p.launch)), case["launch"], "{name}");
        for (outcome, refused) in
            [("none", None), ("source_session_missing", Some("source_session_missing")), ("fork_refused", Some("fork_refused"))]
        {
            let said = planned.as_ref().map(|p| p.evidence(refused)).unwrap_or_default();
            assert_eq!(json!(said), case["announced"][outcome], "{name} {outcome}");
        }
    }
}
