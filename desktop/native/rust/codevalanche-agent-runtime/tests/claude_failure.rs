//! Replays scripts/fn3/claude-failure-oracle.mts: the incumbent's Claude CLI
//! failure classifier, the #152 cold start, the F3/F4 filing, the N1-02 lost
//! session, the Q83 provider ending, the CLI's own failure words, the stderr
//! tail, the whole settled-child verdict and the Q53 sign-in refusal record
//! on real files.
use codevalanche_agent_process::redaction::DiagnosticTail;
use codevalanche_agent_runtime::runtime::claude_failure::{self as cf, ChildReport, ColdStart, CredentialRoute};
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/claude-failure-node.json")).unwrap()
}
fn route(value: &Value) -> Option<CredentialRoute> {
    value.as_str().map(|s| CredentialRoute::parse(s).expect("route"))
}
fn s(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn pair(value: &Value) -> Option<(String, String)> {
    value.is_object().then(|| (s(&value["code"]).to_owned(), s(&value["message"]).to_owned()))
}

#[test]
fn the_cold_start_excuses_one_refusal_per_app_start() {
    let fixture = fixture();
    assert_eq!(fixture["coldStartWindowMs"], cf::COLD_START_WINDOW_MS);
    for sequence in fixture["coldStart"].as_array().unwrap() {
        let tracker = ColdStart::with_uptime(sequence["uptimeMs"].as_u64().unwrap(), false);
        let with_tracker = sequence["signIn"] == true;
        for (step, expected) in sequence["steps"].as_array().unwrap().iter().zip(sequence["results"].as_array().unwrap()) {
            if step["kind"] == "ran" {
                tracker.note_turn_ran();
                continue;
            }
            let got = cf::classify_child_failure(
                s(&step["message"]),
                step["aborted"] == true,
                route(&step["route"]).unwrap(),
                with_tracker.then_some(&tracker),
                step["accountVerified"] == true,
            );
            assert_eq!(got.code, s(&expected["code"]), "{}: {step}", sequence["name"]);
            assert_eq!(got.message, s(&expected["message"]), "{}: {step}", sequence["name"]);
            assert_eq!(got.sign_in_refused, expected["subscriptionSignInRefused"] == true, "{}: {step}", sequence["name"]);
        }
    }
}

/// 23 Dec 2026: work that outlived its turn on the local engine showed the
/// engine's own "409 round_acquisition_terminal" to the person.
#[test]
fn work_after_the_local_model_was_released_ends_in_a_plain_sentence() {
    let words = "API Error: 409 round_acquisition_terminal: This acquisition was released, cancelled or failed. A new run needs a new acquisition ID.";
    let report = cf::ChildReport { collector_failure: Some(words.into()), failure_in_cli_words: true, stream_bound: true, exit_code: 1, ..Default::default() };
    let local = cf::file_settled_child(&report, CredentialRoute::LocalEngine, None, true);
    assert_eq!(local.code, cf::LOCAL_TURN_RELEASED_CODE);
    assert_eq!(local.message, cf::LOCAL_TURN_RELEASED_SENTENCE);
    let cloud = cf::file_settled_child(&report, CredentialRoute::Subscription, None, true);
    assert_eq!(cloud.code, cf::ERROR_RESULT_CODE);
}

/// 23 Dec 2026: an overloaded Claude (529) ended the turn with a bare "The run
/// did not succeed.". The provider being down has a code of its own, whose
/// sentence Studio has in every language; the CLI's words stay with the run.
#[test]
fn a_provider_that_is_down_is_filed_as_down_and_nothing_else_is() {
    let filed = |words: &str, route| {
        let report = cf::ChildReport { collector_failure: Some(words.into()), failure_in_cli_words: true, stream_bound: true, exit_code: 1, ..Default::default() };
        cf::file_settled_child(&report, route, None, true)
    };
    let overloaded = r#"API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#;
    for words in [overloaded, "API Error: 503", "API Error: 500 Internal server error", "API Error: Connection error.", "Unable to connect to API (ECONNREFUSED)"] {
        for route in [CredentialRoute::Subscription, CredentialRoute::AnthropicApiKey] {
            let got = filed(words, route);
            assert_eq!((got.code.as_str(), got.message.as_str()), (cf::PROVIDER_UNAVAILABLE_CODE, words), "{words}");
        }
    }
    for words in ["API Error: 400 prompt is too long: 5000 tokens", "Error in line 503 of the file", "Claude AI usage limit reached|1793280000", "API Error: 429 Too many requests"] {
        assert_eq!(filed(words, CredentialRoute::Subscription).code, cf::ERROR_RESULT_CODE, "{words}");
    }
    assert_eq!(filed("API Error: 503", CredentialRoute::LocalServer).code, "claude_cli_local_server_unavailable");
}
