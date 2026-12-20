//! Replays scripts/fn3/zod-length-oracle.mts for this crate's zod schemas:
//! zod 4 counts string lengths in code points, never UTF-16 units.
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[test]
fn project_schemas_measure_strings_as_zod_does() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/zod-length-node.json")).unwrap();
    let mut wrong = vec![];
    let mut seen = 0;
    for case in fixture["cases"].as_array().unwrap().iter().filter(|c| c["id"].as_str().unwrap().starts_with("projects.")) {
        for v in case["values"].as_array().unwrap() {
            let value = fixture["units"][v["unit"].as_str().unwrap()].as_str().unwrap().repeat(v["count"].as_u64().unwrap() as usize);
            let taken = match case["id"].as_str().unwrap() {
                "projects.git.query.path" => crate::git::validation::validate("GET", &BTreeMap::from([("path".to_owned(), value.clone())]), &Value::Null).is_ok(),
                "projects.model-preference.modelId" => crate::preferences::normalize_model(&json!({"modelId":value,"reasoningEffort":null})).is_ok(),
                "projects.git-settings.branchPrefix" => crate::git::valid_overrides(&json!({"branchPrefix":value})),
                // Past the schema: "invalid_workspace_request"; the bytes fail later checks.
                "projects.start-screenshot.fileName" => crate::registry::attachments::validate(&json!({"fileName":value,"mimeType":"image/png","contentBase64":"aGk="})).err().is_none_or(|e| e.code != "invalid_workspace_request"),
                other => panic!("unreplayed case {other}"),
            };
            seen += 1;
            if taken != (v["ok"] == true) {
                wrong.push(format!("{}: {v}: Rust {taken}", case["id"]));
            }
        }
    }
    assert_eq!(seen, 32);
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
