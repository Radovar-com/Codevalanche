use codevalanche_browser_cdp::*;
use serde_json::{json, Value};
fn baseline() -> Value {
    serde_json::from_str(include_str!("diagnostics-policy-baseline.json")).unwrap()
}
#[test]
fn diagnostic_bounds_and_policy_verdicts_match_node() {
    let b = baseline();
    for c in b["textCases"].as_array().unwrap() {
        assert_eq!(
            json!(bounded_redacted_text(
                &c["value"],
                c["max"].as_u64().unwrap() as usize
            )),
            c["expected"],
            "text {c}"
        );
    }
    for c in b["urls"].as_array().unwrap() {
        assert_eq!(
            bounded_redacted_url(&c["value"]),
            c["expected"].as_str().unwrap(),
            "URL {c}"
        );
    }
    for c in b["failures"].as_array().unwrap() {
        assert_eq!(
            bounded_request_failure(&c["value"]),
            c["expected"].as_str().unwrap(),
            "failure {c}"
        );
    }
    for c in b["policies"].as_array().unwrap() {
        let v = &c["value"];
        assert_eq!(
            popup_decision(
                &v["policy"],
                &v["url"],
                v["allowedOrigin"].as_str().unwrap(),
                b["stamp"].as_str().unwrap()
            ),
            c["expected"]
        );
    }
    for c in b["downloads"].as_array().unwrap() {
        let v = &c["value"];
        assert_eq!(
            download_decision(
                v.get("authorization"),
                &v["url"],
                v.get("suggestedFilename"),
                b["stamp"].as_str().unwrap()
            ),
            c["expected"]
        );
    }
    let input = &b["disclosure"]["input"];
    let d = side_effect_disclosure(
        input["policyDecisions"].as_array().unwrap(),
        input["dialogs"].as_array().unwrap(),
    );
    assert_eq!(d, b["disclosure"]["expected"]);
    assert_eq!(describe_side_effects(&d), b["disclosure"]["summary"]);
}
#[test]
fn artifact_command_output_redaction_preserves_every_utf16_unit_and_js_whitespace() {
    for c in baseline()["rawRedactionCases"].as_array().unwrap() {
        let input = Utf16String::from_json(c["input"].as_str().unwrap()).unwrap();
        assert_eq!(
            redact_command_output_raw(&input).json_text(),
            c["expected"].as_str().unwrap()
        );
    }
}

#[test]
fn raw_policy_provenance_and_disclosure_match_only_the_actual_source_json() {
    use serde_json::value::RawValue;
    let baseline: Value = serde_json::from_str(include_str!("policy-raw-baseline.json")).unwrap();
    assert_eq!(
        baseline["captured"], true,
        "capture real Source rawpolicy after pause; no native overrides"
    );
    let stamp = baseline["stamp"].as_str().unwrap();
    let origin = baseline["origin"].as_str().unwrap();
    let target = &baseline["target"];
    let mut decisions = vec![];
    for case in baseline["popupCases"].as_array().unwrap() {
        let policy: Box<RawValue> =
            serde_json::from_str(case["inputJson"].as_str().unwrap()).unwrap();
        let decision = popup_decision_json(&policy, target, origin, stamp);
        assert_eq!(decision.get(), case["expectedJson"].as_str().unwrap());
        assert_eq!(
            popup_decision_json(
                &policy,
                &json!("https://outside.test/x?private=value"),
                origin,
                stamp
            )
            .get(),
            case["outsideJson"].as_str().unwrap()
        );
        decisions.push(decision);
    }
    for case in baseline["downloadCases"].as_array().unwrap() {
        let auth: Box<RawValue> =
            serde_json::from_str(case["inputJson"].as_str().unwrap()).unwrap();
        assert_eq!(
            has_download_authorization_json(Some(&auth)),
            case["authorized"].as_bool().unwrap()
        );
        let decision =
            download_decision_json(Some(&auth), target, Some(&json!("fixture.txt")), stamp);
        assert_eq!(decision.get(), case["expectedJson"].as_str().unwrap());
        decisions.push(decision);
    }
    let dialogs: Vec<Box<RawValue>> =
        serde_json::from_str(baseline["dialogsJson"].as_str().unwrap()).unwrap();
    let disclosure = side_effect_disclosure_json(&decisions, &dialogs);
    assert_eq!(
        disclosure.get(),
        baseline["disclosureJson"].as_str().unwrap()
    );
    assert_eq!(
        describe_side_effects_raw(&disclosure).unwrap().json_text(),
        baseline["summaryJson"].as_str().unwrap()
    );
}
