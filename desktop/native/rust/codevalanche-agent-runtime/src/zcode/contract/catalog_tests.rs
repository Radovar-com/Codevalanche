use super::{confirmed_reasoning, confirms_extra, ConfirmedModel, NATIVE_PROVIDER_ID};
use crate::zcode::{admission::{self, Request}, install::Installation, program::ZCodeProgram};
use codevalanche_ai_connections::{json_compat, models::zcode::{shared, Runtime}};
use serde_json::{json, Value};
use std::path::Path;

fn row() -> Value {
    json!({
        "ref":{"providerId":NATIVE_PROVIDER_ID, "modelId":"Fixture-Next"},
        "contextWindow":123456, "maxOutputTokens":3210, "supportsToolCall":true,
        "reasoning":{"defaultLevel":"high","levels":[{"value":"disabled"},{"value":"high"}]}
    })
}

fn descriptor() -> ConfirmedModel {
    shared::confirmed_from_row(&json_compat::from_host(&row())).expect("native fixture descriptor")
}

#[test]
fn catalog_requires_the_exact_id_and_an_offered_effort() {
    let mut model = descriptor();
    let id = model.model_id.clone();
    assert_eq!(confirmed_reasoning(&model, &id, &json!("high")), Some("high"));
    assert_eq!(confirmed_reasoning(&model, &format!("{id}-other"), &json!("high")), None);
    for value in [json!("extra_high"), json!("medium"), json!("high "), json!(""), json!(1)] {
        assert_eq!(confirmed_reasoning(&model, &id, &value), None);
    }
    assert_eq!(confirmed_reasoning(&model, &id, &json!("low")), Some("disabled"));
    model.default_reasoning_effort = None;
    assert_eq!(confirmed_reasoning(&model, &id, &Value::Null), None);
    model.default_reasoning_effort = Some("high".into());
    assert_eq!(confirmed_reasoning(&model, &id, &Value::Null), Some("high"));
    model.native_id = "GLM-5.2".into();
    assert_eq!(confirmed_reasoning(&model, &id, &json!("high")), None);
}

#[test]
fn catalog_requires_a_unique_live_row_beyond_the_selected_model_echo() {
    let model = descriptor();
    let sid = "sess_fixture123";
    let snapshot = json!({
        "session":{"sessionId":sid,"model":row()["ref"]},
        "settings":{"model":{"available":[row()]},"thoughtLevel":{"current":"high"}}
    });
    let accepts = |v: &Value| confirms_extra(v, sid, &model, "high");
    assert!(accepts(&snapshot));
    assert!(!confirms_extra(&snapshot, sid, &model, "max"));
    assert!(!confirms_extra(&snapshot, sid, &model, "disabled"));
    let mut echo = snapshot.clone();
    echo["settings"].as_object_mut().unwrap().remove("model");
    assert!(!accepts(&echo));
    let mut foreign = row();
    foreign["ref"]["providerId"] = json!("other");
    let mut mixed = snapshot.clone();
    mixed["settings"]["model"]["available"] = json!([foreign, row()]);
    assert!(accepts(&mixed));
    let mut alias = row();
    alias["ref"]["modelId"] = json!("fixture-next");
    for (pointer, value) in [
        ("/settings/model/available", json!([row(), alias])),
        ("/settings/model/available/0/supportsToolCall", json!(false)),
        ("/settings/model/available/0/reasoning/defaultLevel", json!("disabled")),
        ("/session/sessionId", json!("sess_another123")),
        ("/session/model/providerId", json!("other")),
        ("/session/model/modelId", json!("other")),
        ("/settings/model/available", json!([])),
        ("/settings/model/available", json!([row(), row()])),
        ("/settings/model/available", json!([foreign])),
        ("/settings/model/available/0/contextWindow", json!(4096)),
        ("/settings/model/available/0/maxOutputTokens", json!(512)),
        ("/settings/model/available/0/reasoning/levels", json!([])),
    ] {
        let mut changed = snapshot.clone();
        *changed.pointer_mut(pointer).unwrap() = value;
        assert!(!accepts(&changed), "{pointer}");
    }
    assert!(accepts(&snapshot));
}

#[test]
fn catalog_reads_the_session_by_identity_without_repeating_the_descriptor() {
    use crate::zcode::protocol::{Client, Inbound};
    let model = descriptor();
    let mut client = Client::new();
    let session_id = "sess_fixture123";
    let (id, line) = client.request("session/read", json!({"sessionId":session_id})).unwrap();
    let request: Value = serde_json::from_slice(&line).unwrap();
    assert_eq!(request["params"], json!({"sessionId":session_id}));
    let snapshot = json!({
        "session":{"sessionId":session_id,"model":row()["ref"]},
        "settings":{"model":{"available":[row()]},"thoughtLevel":{"current":"disabled"}}
    });
    let wire = Client::respond(&json!(id.to_string()), Some(snapshot), None);
    let mut frames = client.feed(&wire).unwrap();
    assert_eq!(frames.len(), 1);
    let Inbound::Response { id: received, method, result: Ok(value) } = frames.remove(0) else {
        panic!("session response required")
    };
    assert_eq!(received, id);
    assert_eq!(method, "session/read");
    assert!(confirms_extra(&value, session_id, &model, "disabled"));
    assert!(!confirms_extra(&value, session_id, &model, "high"));
    assert_eq!(client.pending(), 0);
}

fn installation(dir: &Path) -> Installation {
    let path = |name: &str| {
        let file = dir.join(name);
        std::fs::write(&file, b"fixture").unwrap();
        file
    };
    Installation {
        ready: true, reason: None, bundle_path: path("fixture.cjs"),
        provider_config_path: path("fixture.json"), builtin_provider_config_path: path("catalog.json"),
        version: "0.16.9".into(), from_bundle: true,
        runtime: Some(Runtime { executable: path("fixture"), electron: false }),
    }
}

#[test]
fn catalog_admission_uses_only_the_current_native_observation() {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("isolated test storage");
    let temp = tempfile::tempdir_in(root).unwrap();
    let dir = temp.path();
    let installation = installation(dir);
    let model = descriptor();
    let connection = admission::expected_connection_id();
    let env = [("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), dir.to_string_lossy().into_owned())].into();
    let policy = json!({"workspace":{"id":"fixture","conversationId":"fixture"},
        "modelChoice":{"connectionId":connection,"driverId":"zai-plan","harnessId":"zcode","modelId":model.model_id}});
    let input = json!({"selectedModelId":format!("zai-plan:{}", model.model_id), "workspaceRoot":dir,
        "prompt":"fixture", "reasoningEffort":"high", "contextWindow":1, "available":[row()]});
    let request = Request { input:&input, policy_context:&policy, run_id:Some("fixture"), workspace:dir, env:&env };
    let inspect = || installation.clone();
    let unread = |_: &Path| -> Result<String, String> { panic!("no admission") };
    let missing = |_: &Installation, _: &str| None;
    let lookup = |source: &Installation, id: &str| {
        assert_eq!(source.bundle_path, installation.bundle_path);
        assert_eq!(id, model.model_id);
        Some(descriptor())
    };
    assert_eq!(admission::admit(&request, &inspect, &unread).unwrap_err().code, "zcode_native_model_unsupported");
    assert_eq!(admission::admit_with_catalog(&request, &inspect, &unread, Some(&missing)).unwrap_err().code,
        "zcode_native_model_unsupported");
    let mut wrong = input.clone();
    wrong["selectedModelId"] = json!(format!("zai:{}", model.model_id));
    let foreign = Request { input: &wrong, ..request };
    assert_eq!(admission::admit_with_catalog(&foreign, &|| panic!("wrong driver"), &unread, Some(&lookup))
        .unwrap_err().code, "zcode_native_exact_binding_required");
    let mut builtin_input = input.clone();
    builtin_input["selectedModelId"] = json!("zai-plan:glm-5.2");
    let mut builtin_policy = policy.clone();
    builtin_policy["modelChoice"]["modelId"] = json!("glm-5.2");
    let builtin = Request { input: &builtin_input, policy_context: &builtin_policy, ..request };
    let established = admission::admit_with_catalog(&builtin, &inspect, &|_| Ok("fixture".into()),
        Some(&|_, _| panic!("the built-in model does not require discovery"))).unwrap();
    assert!(established.extra_model().is_none());
    assert_eq!(established.model_id, "GLM-5.2");
    let old = || Installation { version: "0.15.2".into(), ..installation.clone() };
    assert_eq!(admission::admit_with_catalog(&request, &old, &unread,
        Some(&|_, _| panic!("version refused"))).unwrap_err().code, "zcode_protocol_incompatible");
    let run = admission::admit_with_catalog(&request, &inspect, &|_| Ok("fixture".into()), Some(&lookup)).unwrap();
    assert_eq!(run.model_id, model.native_id);
    assert_eq!(run.context_window(), Some(model.context_window));
    assert_eq!(run.reasoning_level, Ok("high"));
    let config = shared::personal_provider_config_with_extra("fixture", run.extra_model());
    let rules = config["config"]["modelConfigRules"]["providerModelRules"].as_array().unwrap();
    let selected = rules.iter().find(|r| r["modelId"] == run.model_id).unwrap();
    assert_eq!(selected["providerId"], NATIVE_PROVIDER_ID);
    assert_eq!(selected["config"]["properties"]["contextWindow"], model.context_window);
    assert_eq!(selected["config"]["optionSpecs"]["maxOutputTokens"]["max"], model.max_output_tokens);
    assert!(ZCodeProgram::open(&run).is_ok());
    let mut next = run.clone();
    let sid = "sess_fixture123";
    next.session_id = Some(sid.into());
    assert!(run.same_catalog_session(&next, sid));
    assert!(!run.same_catalog_session(&next, "sess_another123"));
    let mut different = next.clone();
    different.installation.builtin_provider_config_path = dir.join("other");
    assert!(!run.same_catalog_session(&different, sid));
    std::fs::write(&installation.provider_config_path, b"changed fixture").unwrap();
    assert!(ZCodeProgram::open(&run).is_err());
    assert!(!run.same_catalog_session(&next, sid));
    let changing = |source: &Installation, _: &str| {
        std::fs::write(&source.provider_config_path, b"changed during observation").unwrap();
        Some(descriptor())
    };
    assert_eq!(admission::admit_with_catalog(&request, &inspect, &unread, Some(&changing))
        .unwrap_err().code, "zcode_native_model_unsupported");
    let changed_read = |path: &Path| {
        std::fs::write(path, b"changed after observation").unwrap();
        Ok("fixture".to_owned())
    };
    assert_eq!(admission::admit_with_catalog(&request, &inspect, &changed_read, Some(&lookup))
        .unwrap_err().code, "zcode_native_model_unsupported");
}
