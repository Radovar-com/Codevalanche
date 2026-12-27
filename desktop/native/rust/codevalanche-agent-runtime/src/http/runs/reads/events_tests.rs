use super::{
    contract::operation_contract, control, encoded, events, page, page_window, page_wire,
    AFTER_HEAD, BAD_CURSOR, BAD_SIZE, LARGEST, MAX_BYTES, MAX_PAGE_SIZE,
};
use crate::{
    http::{
        response::AgentResponse,
        runs::{probe_plain, service},
    },
    kernel::{empty_state, WireEvent},
    projection_legacy_strings::StringTable,
};
use codevalanche_projects::studio::history::parse_schema;
use serde_json::{json, Value};

fn state() -> Value {
    json!({
        "runId":"r","status":"failed","retryOfRunId":"prior","cancelRequested":true,
        "finishedAt":"end","failedReason":"failure","degradedEvents":[{},{}],
        "toolCalls":[
            {"status":"running","toolCallId":"a"},{"status":"resolved","toolCallId":"b"},
            {"status":"requested","toolCallId":"c"},{"status":"needs_verification","toolCallId":"d"}
        ],
        "pendingApprovalIds":["approval"],
        "externalDiffDecisions":[
            {"status":"requested","approvalId":"diff"},{"status":"resolved","approvalId":"other"}
        ],
        "pendingUserQuestion":{"requestId":"q","toolCallId":"a","status":"requested"},
        "recovery":{"uncertainToolCallId":"d","lastDecision":"verify","handoffRunId":"next"}
    })
}

// Adapt fragments to the shared probe. The service owns the HTTP status, so
// only member writes are faulted and counted here. Exercise the final wire
// writer directly for gaps to avoid re-redacting a huge row on every fault.
fn samples() -> Vec<AgentResponse> {
    let capture = |body| service::reply(200, body, true);
    let mut replies = vec![capture(page("r", &[json!({"seq":1})], 0, 1).unwrap())];
    for journal in [Some("j"), None] {
        let gap = events::Gap::new("r", 3, journal, MAX_BYTES + 1);
        let raw = events::wire(1, 3, 4, &[r#"{"seq":2}"#.into()], Some(gap));
        replies.push(capture(serde_json::from_str(&raw).unwrap()));
    }
    for (after, size) in [(0, 0), (LARGEST + 1, 1), (1, 1)] {
        let raw = page_wire("r", &[], 0, None, after, size).unwrap();
        replies.push(capture(serde_json::from_str(&raw).unwrap()));
    }
    replies.push(capture(control(&state(), 9, 12)));
    replies.push(capture(control(&empty_state(), 0, 0)));
    replies
}

pub(super) fn verify() {
    let (baseline, shapes, keys) = probe_plain(samples, None);
    let op = (operation_contract().export)();
    let schema = &op["policy"]["response"];
    let extension = op["response"]["properties"].as_object().unwrap();
    let mut envelope = json!({"ok":true});
    service::add_native_terminal_outcome(&mut envelope, crate::kernel::RunStatus::read(&state()));
    assert_eq!(extension.len(), 1);
    assert_eq!(
        envelope[extension.keys().next().unwrap().as_str()],
        "failed"
    );
    let decode = |row: &AgentResponse| serde_json::from_slice::<Value>(&row.body).unwrap();
    let bodies: Vec<_> = baseline.iter().map(decode).collect();
    let counts = [8, 15, 14, 2, 2, 2, 26, 20];
    assert_eq!(baseline.len(), counts.len());
    for (i, &count) in counts.iter().enumerate() {
        assert_eq!(
            keys.iter().filter(|(row, _)| *row == i).count(),
            count,
            "sample {i}"
        );
        let exported = match i {
            0..=2 => &schema["pageResult"]["oneOf"][0],
            3..=5 => &schema["pageResult"]["oneOf"][1],
            _ => &schema["control"],
        };
        assert_eq!(&shapes[i], exported);
        assert_eq!(parse_schema(exported, &bodies[i]).unwrap(), bodies[i]);
    }
    assert_eq!(
        bodies[0],
        json!({"ok":true,"page":{"v":1,"afterSeq":0,"nextAfterSeq":1,
        "headSeq":1,"complete":true,"events":[{"seq":1}]}})
    );
    for (i, expected) in [
        (1, r#"{"journalLogId":"j","runId":"r","seq":3}"#),
        (2, r#"{"runId":"r","seq":3}"#),
    ] {
        let page = &bodies[i]["page"];
        assert_eq!(encoded(&page["gap"]["ref"]), expected);
        assert_eq!(page["gap"]["bytes"], MAX_BYTES + 1);
        assert_eq!(page["gap"]["reason"], "detail_required");
        assert_eq!(page["events"], json!([{"seq":2}]));
        assert_eq!(
            (
                page["afterSeq"].as_u64(),
                page["nextAfterSeq"].as_u64(),
                page["headSeq"].as_u64(),
                page["complete"].as_bool()
            ),
            (Some(1), Some(3), Some(4), Some(false))
        );
    }
    for (row, error) in bodies[3..6].iter().zip([BAD_SIZE, BAD_CURSOR, AFTER_HEAD]) {
        assert_eq!(*row, json!({"ok":false,"error":error}));
    }
    assert_eq!(
        bodies[6],
        json!({
            "v":1,"runId":"r","status":"failed","revision":{"eventCount":9,"lastSeq":12},
            "attempt":{"retryOfRunId":"prior","toolCalls":4,"unsettledToolCallIds":["a","c","d"]},
            "pending":{"approvalIds":["approval"],"externalDiffApprovalIds":["diff"],
                "userQuestion":{"requestId":"q","toolCallId":"a","status":"requested"},
                "recovery":{"uncertainToolCallId":"d","lastDecision":"verify","handoffRunId":"next"}},
            "cancelRequested":true,"terminal":true,"finishedAt":"end","failedReason":"failure","degradedEvents":2
        })
    );
    assert_eq!(bodies[7]["pending"]["userQuestion"], Value::Null);
    assert_eq!(bodies[7]["pending"]["recovery"], Value::Null);

    let mut mutations = 0;
    for (index, &(row, key)) in keys.iter().enumerate() {
        for mode in 0..=2 {
            let (changed, original_schema, _) = probe_plain(samples, Some((index, mode)));
            assert_eq!(original_schema, shapes);
            for (i, response) in changed.iter().enumerate() {
                assert_eq!(response.headers, baseline[i].headers);
                assert_eq!(response.status, baseline[i].status);
                if i != row {
                    assert_eq!(response.body, baseline[i].body);
                }
            }
            let actual = decode(&changed[row]);
            assert_ne!(actual, bodies[row], "inactive {row}/{key}/{mode}");
            // An omitted gap or journal can be legal in a different scenario.
            let lost_optional = mode == 1
                && match key {
                    "gap" => actual["page"].get("gap").is_none(),
                    "journalLogId" => actual["page"]["gap"]["ref"].get("journalLogId").is_none(),
                    _ => false,
                };
            assert!(
                lost_optional || parse_schema(&shapes[row], &actual).is_err(),
                "survived {row}/{key}/{mode}"
            );
            mutations += 1;
        }
    }
    assert_eq!(mutations, 267);
}

#[test]
fn events_writers_match_export_and_reject_member_faults() {
    verify();
}

fn wire_event(raw: &str) -> WireEvent {
    let mut table = StringTable::default();
    let value = table.decode(raw).unwrap();
    WireEvent::new(value, table.snapshot())
}

#[test]
fn events_keep_legacy_units_and_cached_page_framing() {
    let row = r#"{"seq":1,"payload":"x\ud800y"}"#;
    let event = wire_event(row);
    let raw = page_wire("r", &[event], 2, None, 0, 1).unwrap();
    let page = r#"{"v":1,"afterSeq":0,"nextAfterSeq":1,"headSeq":2,"complete":false,"events":[{"seq":1,"payload":"x\ud800y"}]}"#;
    assert_eq!(raw, format!(r#"{{"ok":true,"page":{page}}}"#));
    let mut table = StringTable::default();
    let built = table.decode(&raw).unwrap();
    let fragment = crate::projection_legacy_strings::encode(&built["page"], &table.snapshot());
    let response = service::encoded(
        200,
        json!({"requestId":"q","ok":true,"runId":"r"}),
        None,
        &[("page", fragment)],
        true,
    )
    .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.headers.len(), 2);
    assert_eq!(response.headers["content-type"], "application/json");
    assert_eq!(response.headers["cache-control"], "no-store, max-age=0");
    assert_eq!(
        String::from_utf8(response.body).unwrap(),
        format!(r#"{{"requestId":"q","ok":true,"runId":"r","page":{page}}}"#)
    );
}

#[test]
fn events_window_and_wire_agree_on_gap_and_cursor_boundaries() {
    let large = json!({"seq":2,"payload":"x".repeat(MAX_BYTES)});
    let rows = [json!({"seq":1}), large];
    let wire = rows.each_ref().map(|row| wire_event(&encoded(row)));
    for (journal, expected) in [("journal", Some("journal")), ("", None), ("bad\nid", None)] {
        let first =
            json!({"kind":"run.started","payload":{"nativeRunBinding":{"journalLogId":journal}}});
        let first_wire = wire_event(&encoded(&first));
        let raw = page_wire("r", &wire, 2, Some(&first_wire), 0, MAX_PAGE_SIZE).unwrap();
        let response = page_window("r", &rows, 2, Some(&first), 0, MAX_PAGE_SIZE).unwrap();
        assert_eq!(raw, encoded(&response));
        let page = &response["page"];
        assert!(encoded(page).len() <= MAX_BYTES);
        assert_eq!(page["events"], json!([{"seq":1}]));
        assert_eq!(
            page["gap"]["ref"].get("journalLogId"),
            expected.map(Value::from).as_ref()
        );
        assert_eq!(page["gap"]["bytes"], encoded(&rows[1]).len());
        assert_eq!(page["nextAfterSeq"], 2);
        assert_eq!(page["complete"], true);
    }
    for (after, size) in [
        (0, 1),
        (2, 1),
        (3, 1),
        (0, MAX_PAGE_SIZE + 1),
        (LARGEST + 1, 0),
    ] {
        assert_eq!(
            page_wire("r", &wire, 2, None, after, size).unwrap(),
            encoded(&page("r", &rows, after, size).unwrap())
        );
    }
    let head = page_window("r", &[], LARGEST, None, LARGEST, 1).unwrap();
    assert_eq!(head["page"]["nextAfterSeq"], LARGEST);
    assert_eq!(head["page"]["complete"], true);
    assert!(head["page"].get("gap").is_none());
}

#[test]
fn events_historical_control_keeps_unrecognized_data() {
    let old = json!({"runId":9,"status":"later","cancelRequested":1,"pendingApprovalIds":false,
        "pendingUserQuestion":{"requestId":23},"toolCalls":[{"status":"running"}],
        "recovery":{"lastDecision":{"v":2}}});
    let body = control(&old, 1, 1);
    assert_eq!(body["runId"], 9);
    assert_eq!(body["status"], "later");
    assert_eq!(body["cancelRequested"], 1);
    assert_eq!(body["attempt"]["unsettledToolCallIds"], json!([null]));
    assert_eq!(body["pending"]["approvalIds"], false);
    assert_eq!(body["pending"]["userQuestion"]["requestId"], 23);
    assert_eq!(body["pending"]["recovery"]["lastDecision"], json!({"v":2}));
}

#[test]
fn events_exact_budget_and_comma_overflow_defer_whole_rows() {
    let budget = super::page_budget("r", 0, 2, None);
    let sized = |seq: u64, bytes: usize| {
        let overhead = encoded(&json!({"seq":seq,"data":""})).len();
        json!({"seq":seq,"data":"x".repeat(bytes - overhead)})
    };
    for extra in [0, 1] {
        let rows = [sized(1, 50), sized(2, budget - 51 + extra)];
        let wire = rows.each_ref().map(|row| wire_event(&encoded(row)));
        let response = page("r", &rows, 0, 2).unwrap();
        assert_eq!(
            encoded(&response),
            page_wire("r", &wire, 2, None, 0, 2).unwrap()
        );
        assert_eq!(
            response["page"]["events"].as_array().unwrap().len(),
            2 - extra
        );
        assert_eq!(response["page"]["complete"], extra == 0);
        assert!(response["page"].get("gap").is_none());
        assert!(encoded(&response["page"]).len() <= MAX_BYTES);
    }
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.events", &[samples], 267,
    );
}
