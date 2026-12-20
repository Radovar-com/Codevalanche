use codevalanche_agent_runtime::http::{
    routes::{route_for, MESSAGE_CONTRACT_REVISION},
    runs::{admission_receipt, edge},
};
use serde_json::{json, Value};

#[test]
fn message_contract_accepts_the_studio_corpus_and_resolves_first_admission() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/contracts/agent-message.json"
    ))
    .unwrap();
    let contract: Value =
        serde_json::from_str(include_str!("../src/http/message_contract.json")).unwrap();
    assert_eq!(contract["revision"], MESSAGE_CONTRACT_REVISION);
    let calls = fixture["calls"].as_array().unwrap();
    for entry in calls {
        let operation = entry["operation"].as_str().unwrap();
        let (path, _) = entry["path"]
            .as_str()
            .unwrap()
            .split_once('?')
            .unwrap_or((entry["path"].as_str().unwrap(), ""));
        let route = route_for(path).unwrap_or_else(|| panic!("{operation}.path"));
        assert_eq!(
            route.definition.action(entry["method"].as_str().unwrap()),
            Some("agent.run"),
            "{operation}.method"
        );
        if let Some(schema) = contract["operations"][operation]["nativeSchema"].as_str() {
            let mut body = json!({});
            if let Some(fields) = entry["fields"].as_object() {
                for (path, value) in fields {
                    let mut target = &mut body;
                    for segment in path.split('.') {
                        target = &mut target[segment];
                    }
                    *target = value.clone();
                }
            }
            let parsed = edge::schema(schema, &body, "Invalid request body", None, &[]);
            assert_eq!(parsed["ok"], true, "{operation}: {parsed}");
        }
    }

    let receipt_oracle: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/admission-receipt-node.json"
    ))
    .unwrap();
    let input = &fixture["start"][0]["input"];
    let workspace = input["workspaceId"].as_str().unwrap();
    let root = input["workspaceRoot"].as_str().unwrap();
    let key = input["admissionKey"].as_str().unwrap();
    for vector in receipt_oracle["derived"].as_array().unwrap() {
        let vector_key = vector["key"].as_str().unwrap();
        let conversation = admission_receipt::derive_conversation_id(
            workspace,
            &format!("run-start:{vector_key}"),
        );
        assert_eq!(
            Some(conversation.as_str()),
            vector["id"].as_str(),
            "{vector_key:?}"
        );
        println!("run-start:{vector_key} -> {conversation}");
    }
    let starts = receipt_oracle["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| (event["runId"].as_str().unwrap(), event));
    assert_eq!(
        admission_receipt::find_receipt(starts, key, workspace, root, None, "fixture-user")
            .as_deref(),
        Some("run_c"),
    );
    let body = json!({"admissionKey":key,"workspaceRoot":root,"conversationId":null});
    assert!(admission_receipt::parse_body(&body).is_ok());
    let mut legacy = body;
    legacy["admissionKey"] = json!("x".repeat(129));
    let issues = admission_receipt::parse_body(&legacy).unwrap_err();
    assert_eq!(issues[0]["path"], json!(["admissionKey"]));
    assert_eq!(
        edge::schema("StartRunBodySchema", &legacy, "invalid", None, &[])["ok"],
        true
    );
}

#[test]
fn start_incident_id_is_optional_and_bounded_at_the_http_edge() {
    let parse = |body: Value| {
        edge::schema(
            "StartRunBodySchema",
            &body,
            "Invalid request body",
            None,
            &[],
        )
    };
    assert_eq!(parse(json!({}))["ok"], true);
    for valid in ["draft_28-xyz".to_owned(), "x".repeat(128)] {
        let parsed = parse(json!({"incidentId":valid}));
        assert_eq!(parsed["ok"], true, "{parsed}");
        assert_eq!(parsed["body"]["incidentId"], valid);
    }
    for invalid in [
        json!(null),
        json!(9),
        json!(""),
        json!("bad/id"),
        json!("with space"),
        json!("x".repeat(129)),
    ] {
        let parsed = parse(json!({"incidentId":invalid}));
        assert_eq!(parsed["ok"], false, "incidentId={invalid}: {parsed}");
        assert_eq!(parsed["body"]["issues"][0]["path"], json!(["incidentId"]));
    }
}
