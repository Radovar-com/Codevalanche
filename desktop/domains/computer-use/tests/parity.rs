use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_protocol::*;
use serde_json::Value;
fn js_numbers(v: Value) -> Value {
    match v {
        Value::Number(ref n) if n.as_f64().is_some_and(|n| n.fract() == 0.) => {
            serde_json::json!(n.as_f64().unwrap() as i64)
        }
        Value::Array(values) => Value::Array(values.into_iter().map(js_numbers).collect()),
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(k, v)| (k, js_numbers(v)))
                .collect(),
        ),
        other => other,
    }
}
#[test]
fn native_risky_actions_match_the_source_oracle() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/oracle.json")).unwrap();
    for case in fixture["risks"].as_array().unwrap() {
        let request: ComputerUseRequest = serde_json::from_value(case["request"].clone()).unwrap();
        let observation: Observation = serde_json::from_value(case["observation"].clone()).unwrap();
        let actual = classify_risky_request(
            &request,
            Some(&observation),
            case["appName"].as_str(),
            case["title"].as_str(),
        );
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            case["expected"],
            "{}",
            case["name"]
        );
    }
}
#[test]
fn native_read_only_observation_projection_matches_the_source_oracle() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/oracle.json")).unwrap();
    for case in fixture["projections"].as_array().unwrap() {
        let observation: Observation = serde_json::from_value(case["observation"].clone()).unwrap();
        assert_eq!(
            js_numbers(project_observation(
                Some(&observation),
                case["target"].as_str(),
                500,
                case["includeAccessibility"].as_bool().unwrap()
            )),
            case["expected"],
            "{}",
            case["name"]
        );
    }
}
