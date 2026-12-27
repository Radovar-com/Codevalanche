//! The bridge and the window judge the same pages of a run's events
//! (`tests/contracts/event-page-shared-cases.test.mts`).
use codevalanche_phone_bridge::events::paging::{
    read_bridge_run_event_detail, read_bridge_run_events_page, EventRef, ExpectedDetail, ExpectedPage, MAX_PAGE_BYTES,
};
use serde_json::{json, Value};

fn shared() -> Value {
    // "<fill>" stands for a text as large as a whole page may be.
    let text = include_str!("../../../../../tests/fixtures/contracts/event-page-cases.json")
        .replace("<fill>", &"x".repeat(MAX_PAGE_BYTES));
    serde_json::from_str(&text).unwrap()
}

fn verdicts(cases: &Value, read: impl Fn(&Value) -> Result<(), &'static str>) {
    let mut wrong = vec![];
    for case in cases.as_array().unwrap() {
        let answer = read(case);
        if answer.is_ok() != case["accepted"] {
            wrong.push(format!("{}: {answer:?}", case["name"]));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn the_bridge_relays_exactly_the_pages_the_window_accepts() {
    let shared = shared();
    let asked = &shared["asked"];
    let expected = ExpectedPage {
        run_id: asked["runId"].as_str().unwrap(),
        after_seq: asked["afterSeq"].as_u64().unwrap(),
        page_size: asked["pageSize"].as_u64().unwrap(),
    };
    verdicts(&shared["pages"], |case| {
        read_bridge_run_events_page(&json!({"ok":true,"page":case["page"]}).to_string(), &expected).map(drop)
    });
}

#[test]
fn the_bridge_relays_exactly_the_parts_of_an_event_the_window_accepts() {
    let shared = shared();
    let asked = &shared["askedDetail"];
    let reference = EventRef {
        run_id: asked["ref"]["runId"].as_str().unwrap().into(),
        seq: asked["ref"]["seq"].as_u64().unwrap(),
        journal_log_id: None,
    };
    let expected = ExpectedDetail {
        reference: &reference,
        bytes: asked["bytes"].as_u64(),
        offset: asked["offset"].as_u64().unwrap(),
        sha256: asked["sha256"].as_str(),
        allow_returned_journal: false,
    };
    verdicts(&shared["details"], |case| {
        read_bridge_run_event_detail(&json!({"ok":true,"detail":case["detail"]}).to_string(), &expected).map(drop)
    });
}
