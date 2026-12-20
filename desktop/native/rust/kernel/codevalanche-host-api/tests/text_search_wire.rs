//! Serde half of the TextSearch / Matches compatibility corpus.
//!
//! The generated TypeScript validator may only be as strict as these types: an
//! omitted `maxMatches`, a `null` one, an omitted `wholeWord` and an omitted
//! literal `caseInsensitive` all mean what Serde makes of them, and a field
//! these structs do not name is ignored rather than refused. The case list is
//! shared with `tests/codevalanche-host-api-contracts.test.mts`, which grades
//! the same JSON against the generated validator, so the two verdicts cannot
//! drift apart without one of the two suites going red.
//!
//! Runs in a plain `cargo test`: it needs Serde, not the `contract-schema`
//! feature.

use codevalanche_host_api::request::WireNeedle;
use codevalanche_host_api::response::{ResponseEnvelope, ResponseOutcome};
use codevalanche_host_api::{HostRequest, HostResponse};
use serde_json::Value;

const COMPAT_FIXTURES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../../tests/fixtures/contracts/host-api-text-search-compat.json"
));

const HOST_CORPUS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../../tests/fixtures/contracts/host-api-text-search-host-corpus.json"
));

fn as_text_search(json: &Value) -> Option<HostRequest> {
    match serde_json::from_value::<HostRequest>(json.clone()) {
        Ok(request @ HostRequest::TextSearch { .. }) => Some(request),
        _ => None,
    }
}

fn as_matches(json: &Value) -> Option<HostResponse> {
    let envelope = serde_json::from_value::<ResponseEnvelope>(json.clone()).ok()?;
    match envelope.outcome {
        ResponseOutcome::Ok { response: response @ HostResponse::Matches { .. } } => Some(response),
        _ => None,
    }
}

fn assert_expected_defaults(id: &str, request: &HostRequest, expect: &Value) {
    let HostRequest::TextSearch { needle, max_matches, whole_word, .. } = request else {
        panic!("{id}: not a text search");
    };
    let case_insensitive = match needle {
        WireNeedle::Literal { case_insensitive, .. }
        | WireNeedle::Regex { case_insensitive, .. } => *case_insensitive,
    };
    let expected_max = expect["maxMatches"].as_u64().map(|value| value as usize);
    assert_eq!(*max_matches, expected_max, "{id}: maxMatches");
    assert_eq!(Some(*whole_word), expect["wholeWord"].as_bool(), "{id}: wholeWord");
    assert_eq!(
        Some(case_insensitive),
        expect["caseInsensitive"].as_bool(),
        "{id}: caseInsensitive"
    );
}

#[test]
fn every_compat_case_gets_the_serde_verdict_the_fixture_records() {
    let fixtures: Value = serde_json::from_str(COMPAT_FIXTURES).expect("fixture json");
    let cases = fixtures["cases"].as_array().expect("cases");
    assert!(cases.len() >= 20, "the corpus shrank to {} cases", cases.len());
    for case in cases {
        let id = case["id"].as_str().expect("id");
        let accepted = match case["direction"].as_str() {
            Some("request") => {
                let parsed = as_text_search(&case["json"]);
                if let (Some(request), Some(expect)) = (&parsed, case.get("expect")) {
                    assert_expected_defaults(id, request, expect);
                }
                parsed.is_some()
            }
            Some("response") => as_matches(&case["json"]).is_some(),
            other => panic!("{id}: unknown direction {other:?}"),
        };
        let expected = case["serde"].as_str().expect("serde verdict");
        assert_eq!(if accepted { "accept" } else { "reject" }, expected, "{id}");
    }
}

#[test]
fn text_search_defaults_whole_word_off_for_older_clients() {
    let request: HostRequest = serde_json::from_str(
        r#"{"type":"textSearch","subject":"abc","needle":{"kind":"literal","text":"a","caseInsensitive":false}}"#,
    )
    .expect("deserialize");
    match request {
        HostRequest::TextSearch { whole_word, .. } => assert!(!whole_word),
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn every_reply_a_supported_host_produced_reads_back_as_matches() {
    let corpus: Value = serde_json::from_str(HOST_CORPUS).expect("corpus json");
    let entries = corpus["entries"].as_array().expect("entries");
    assert!(!entries.is_empty(), "the host corpus is empty");
    for entry in entries {
        let id = entry["id"].as_str().expect("id");
        assert!(as_text_search(&entry["request"]).is_some(), "{id}: request");
        let reply = &entry["reply"];
        let response = as_matches(reply).unwrap_or_else(|| panic!("{id}: reply"));
        // Serialize direction: every field this type owns is on the wire, and
        // the reply is exactly what the type would write back.
        let reserialized = serde_json::to_value(ResponseEnvelope::ok(
            codevalanche_host_api::RequestId(reply["id"].as_u64().expect("id")),
            response,
        ))
        .expect("serialize");
        assert_eq!(&reserialized, reply, "{id}: the host reply is not the type's own encoding");
    }
}
