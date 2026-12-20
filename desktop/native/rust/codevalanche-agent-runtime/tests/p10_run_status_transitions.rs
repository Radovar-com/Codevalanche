//! P10 T3 (execuția 36), the engine side: the Rust kernel reducer obeys the
//! same table of allowed run-status changes as the client
//! (`lib/agent/codevalancheAgentRunTransitions.ts`), and the two tables are
//! identical.
use codevalanche_agent_runtime::kernel;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const STATUSES: [&str; 9] = [
    "idle", "running", "waiting_approval", "waiting_user_input", "interrupted",
    "cancel_requested", "cancelled", "finished", "failed",
];

fn event(seq: usize, kind: &str, payload: Value) -> Value {
    json!({"v":1,"seq":seq,"runId":"run_p10","kind":kind,"payloadV":1,"ts":format!("2026-12-05T10:00:{:02}.000Z", seq % 60),"payload":payload})
}

/// The event catalogue the walk draws from (one run, one tool, one approval
/// of each kind, one question).
fn catalogue() -> Vec<(&'static str, Value)> {
    let tool = json!({"toolCallId":"t1","capabilityId":"external_agent.run","providerId":"external-agent"});
    let with = |extra: Value| {
        let mut payload = tool.clone();
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        payload
    };
    vec![
        ("tool.requested", with(json!({"input":{},"cancelPolicy":"boundary_only"}))),
        ("tool.started", with(json!({}))),
        ("tool.resolved", with(json!({"output":{}}))),
        ("tool.failed", with(json!({"error":{"code":"tool_broke"}}))),
        ("tool.failed", with(json!({"error":{"code":"external_agent_interrupted_by_runtime_restart"}}))),
        ("approval.requested", json!({"approvalId":"a1","scope":"terminal.exec","toolCallId":"t1"})),
        ("approval.granted", json!({"approvalId":"a1","scope":"terminal.exec","grant":"once"})),
        ("approval.rejected", json!({"approvalId":"a1","scope":"terminal.exec"})),
        ("approval.requested", json!({"approvalId":"a2","scope":"terminal.exec","toolCallId":"t1","nativeRequest":{"title":"Run command"}})),
        ("approval.rejected", json!({"approvalId":"a2","scope":"terminal.exec","nativeRequest":{"title":"Run command"}})),
        ("run.recovery.decision", json!({"uncertainToolCallId":"t1","decision":"continue","verification":"required"})),
        ("run.recovery.decision", json!({"uncertainToolCallId":"t1","decision":"repeat","verification":"required"})),
        ("user_question.requested", json!({"requestId":"q1","toolCallId":"t1","questions":[{"question":"Which?","header":"Pick","options":[{"label":"A"},{"label":"B"}]}]})),
        ("user_question.answered", json!({"requestId":"q1","answers":{"Which?":"A"}})),
        ("run.cancel.requested", json!({"reason":"user"})),
        ("run.cancelled", json!({"reason":"user"})),
        ("run.finished", json!({"reason":"done"})),
        ("run.failed", json!({"reason":"broke"})),
    ]
}

fn status(events: &[Value]) -> Option<String> {
    kernel::replay(events).ok().map(|state| state["status"].as_str().unwrap().to_owned())
}

fn log(kinds: &[(&str, Value)]) -> Vec<Value> {
    let mut events = vec![event(1, "run.started", json!({"permissionSnapshot":[],"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"goal":"g"}))];
    for (kind, payload) in kinds {
        events.push(event(events.len() + 1, kind, payload.clone()));
    }
    events
}

fn find(kind: &str, needle: &str) -> Value {
    catalogue().into_iter().find(|(k, p)| *k == kind && p.to_string().contains(needle)).unwrap().1
}

/// A-2's four rules, one journal each.
#[test]
fn a_stop_and_a_terminal_status_hold_against_later_events() {
    let cases: Vec<(&str, Vec<(&str, Value)>, &str)> = vec![
        ("terminal failed absorbs a later approval request",
            vec![("tool.requested", find("tool.requested", "t1")), ("tool.failed", find("tool.failed", "tool_broke")),
                 ("approval.requested", find("approval.requested", "a1"))], "failed"),
        ("a recovery choice after Stop keeps cancelling",
            vec![("tool.requested", find("tool.requested", "t1")), ("tool.failed", find("tool.failed", "interrupted")),
                 ("run.cancel.requested", find("run.cancel.requested", "")), ("run.recovery.decision", find("run.recovery.decision", "continue"))], "cancel_requested"),
        ("an engine approval request after Stop keeps cancelling",
            vec![("run.cancel.requested", find("run.cancel.requested", "")), ("approval.requested", find("approval.requested", "a1"))], "cancel_requested"),
        ("a tool cut off by Stop keeps cancelling",
            vec![("tool.requested", find("tool.requested", "t1")), ("run.cancel.requested", find("run.cancel.requested", "")),
                 ("tool.failed", find("tool.failed", "tool_broke"))], "cancel_requested"),
        ("and the Stop then ends cancelled",
            vec![("tool.requested", find("tool.requested", "t1")), ("run.cancel.requested", find("run.cancel.requested", "")),
                 ("tool.failed", find("tool.failed", "tool_broke")), ("run.cancelled", find("run.cancelled", ""))], "cancelled"),
    ];
    let mut wrong = vec![];
    for (name, kinds, want) in cases {
        let got = status(&log(&kinds)).unwrap();
        if got != want {
            wrong.push(format!("{name}: {got}, expected {want}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

fn ts_table() -> BTreeMap<String, BTreeSet<String>> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../lib/agent/codevalancheAgentRunTransitions.ts");
    let source = std::fs::read_to_string(path).unwrap();
    let body = source.split("CODEVALANCHE_AGENT_RUN_STATUS_TRANSITIONS = {").nth(1).unwrap().split("} as const").next().unwrap();
    let row = regex::Regex::new(r#"(?m)^\s*([a-z_]+):\s*\[([^\]]*)\]"#).unwrap();
    let item = regex::Regex::new(r#""([a-z_]+)""#).unwrap();
    row.captures_iter(body)
        .map(|c| (c[1].to_owned(), item.captures_iter(&c[2]).map(|i| i[1].to_owned()).collect()))
        .collect()
}

#[test]
fn the_rust_table_is_the_client_table() {
    let ts = ts_table();
    assert_eq!(ts.keys().cloned().collect::<BTreeSet<_>>(), STATUSES.iter().map(|s| s.to_string()).collect());
    for status in STATUSES {
        let rust: BTreeSet<String> = kernel::allowed_next_statuses(status).unwrap().iter().map(|s| s.to_string()).collect();
        assert_eq!(rust, ts[status], "allowed next statuses of {status}");
    }
}

/// Every journal the validator accepts (up to 5 events after the start, drawn
/// from the catalogue) moves the status only along the table.
#[test]
fn every_valid_journal_moves_only_along_the_table() {
    let catalogue = catalogue();
    let mut seen = BTreeSet::new();
    let mut outside = BTreeSet::new();
    let mut valid = 0usize;
    let mut frontier: Vec<Vec<usize>> = vec![vec![]];
    for _depth in 0..5 {
        let mut next = vec![];
        for prefix in &frontier {
            for (index, _) in catalogue.iter().enumerate() {
                let mut path = prefix.clone();
                path.push(index);
                let kinds: Vec<_> = path.iter().map(|i| (catalogue[*i].0, catalogue[*i].1.clone())).collect();
                let events = log(&kinds);
                if kernel::validate_log(&events)["ok"] != true {
                    continue;
                }
                let (Some(before), Some(after)) = (status(&events[..events.len() - 1]), status(&events)) else { continue };
                valid += 1;
                if before != after {
                    let allowed = kernel::allowed_next_statuses(&before).unwrap();
                    if allowed.contains(&after.as_str()) {
                        seen.insert((before, after));
                    } else {
                        outside.insert(format!("{before} -> {after} by {:?}", path.iter().map(|i| catalogue[*i].0).collect::<Vec<_>>()));
                    }
                }
                next.push(path);
            }
        }
        frontier = next;
    }
    println!("P10 walk: {valid} valid journals, {} distinct changes seen", seen.len());
    assert!(valid > 1000, "the walk must reach many valid journals: {valid}");
    assert!(outside.is_empty(), "changes outside the table: {outside:#?}");
}
