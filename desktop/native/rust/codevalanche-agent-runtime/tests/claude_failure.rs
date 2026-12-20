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
