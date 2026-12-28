//! The key a run was given is masked in the text its agent writes, and nothing
//! else of a JSON line changes: not its identity, numbers, key names or repeats.
use codevalanche_agent_process::redaction::owner;

fn masked(text: &str, key: &str) -> String {
    owner(text, &[key.to_owned()])
}

#[test]
fn a_known_key_leaves_a_text_field_and_the_frame_keeps_its_identity() {
    assert_eq!(
        masked(r#"{"type":"turn.failed","id":"false-native-id","status":401,"message":"credential false-key-r08 was rejected"}"#, "false-key-r08"),
        r#"{"type":"turn.failed","id":"false-native-id","status":401,"message":"credential [REDACTED] was rejected"}"#
    );
}

#[test]
fn a_numeric_key_changes_no_number_key_name_or_repeated_field() {
    let source = "{ \"401\":\"ordinary\", \"id\":\"false-native-id\", \"status\":401, \"seq\":900719925474099312345, \"weight\":1e3, \"text\":\"credential 401 rejected\", \"same\":1, \"same\":2 }\r\n";
    assert_eq!(masked(source, "401"), source.replace("credential 401 rejected", "credential [REDACTED] rejected"));
}

#[test]
fn an_escaped_key_is_found_by_what_it_says() {
    for (key, written) in [("false\"quoted\\key", r#""false\"quoted\\key""#), ("401", r#""\u0034\u0030\u0031""#)] {
        let source = format!(r#"{{ "id":"false-native-id", "status":401, "text":{written} }}"#);
        assert_eq!(masked(&source, key), source.replace(written, r#""[REDACTED]""#));
    }
}

#[test]
fn a_known_key_in_plain_text_is_masked_and_the_rest_stays() {
    assert_eq!(masked("failed with false-key-r08; ordinary source remains", "false-key-r08"), "failed with [REDACTED]; ordinary source remains");
}
