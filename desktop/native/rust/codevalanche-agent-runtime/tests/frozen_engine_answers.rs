//! Starting a local model and finding the person's Gemini, against the removed TypeScript's recorded answers.
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
#[macro_use]
#[path = "support/recorded_calls.rs"]
mod recorded_calls;

use codevalanche_agent_runtime::provider_routes::engine::{
    control::{Ownership, Reclamation, Recovery},
    lifecycle::{self, ActionOutcome, InferenceRuntime, LifecycleDeps},
    RuntimeState, StatusRead,
};
use codevalanche_ai_connections::{
    local_ai::{lifecycle_model, LifecycleModel},
    qualification::user_cli_program,
    Context, SecretCustody,
};
use frozen::Frozen;
use recorded_calls::{list, text};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::BTreeMap, path::Path, sync::Arc};

const UNRESOLVED: &str = "codevalanche_local_engine_lock_owner_unresolved";

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err(String::new())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err(String::new())
    }
}
fn context(root: &Path, env: BTreeMap<String, String>) -> Context {
    let transport = codevalanche_ai_connections::transport::NativeTransport::from_environment(&env).unwrap();
    Context::new(root.join("profile"), env, 0, Arc::new(transport), Arc::new(NoCustody)).unwrap()
}

/// The recorded engine: each door answers its next recorded answer (the last one again when they run out).
struct Engine<'a> {
    ctx: &'a Context,
    scenario: &'a Value,
    calls: RefCell<Vec<Value>>,
}
impl Engine<'_> {
    fn next(&self, door: &str, call: Value) -> &Value {
        let before = self.calls.borrow().iter().filter(|made| if door == "sends" { made.is_object() } else { **made == call }).count();
        self.calls.borrow_mut().push(call);
        let answers = list(&self.scenario[door]);
        &answers[before.min(answers.len() - 1)]
    }
}
fn runtime(read: &Value) -> RuntimeState {
    let value = &read["value"];
    if value.is_null() {
        return RuntimeState::stopped(false, StatusRead::Unavailable);
    }
    RuntimeState {
        status: text(&value["status"]).into(), tag: value["tag"].as_str().map(str::to_owned), model_ready: value["modelReady"] == true,
        generation: value["generation"].as_f64().unwrap(), ..RuntimeState::stopped(read["reachable"] == true, StatusRead::Answered)
    }
}
impl LifecycleDeps for Engine<'_> {
    fn model(&self, model_id: &str) -> Option<LifecycleModel> {
        let model = lifecycle_model(self.ctx, model_id)?;
        Some(LifecycleModel { blocked_reason: self.scenario["blocked"].as_str().map(str::to_owned).or(model.blocked_reason.clone()), ..model })
    }
    fn read(&self) -> RuntimeState {
        runtime(self.next("reads", json!("read")))
    }
    fn send_start(&self, tag: &str, replan: bool) -> ActionOutcome {
        let mut send = json!({"action": "start", "modelTag": tag});
        if replan {
            send["replan"] = json!(true);
        }
        let answer = self.next("sends", json!({"send": send}));
        ActionOutcome {
            ok: answer["ok"] == true, status: answer["status"].as_u64().unwrap() as u16, code: answer["code"].as_str().map(str::to_owned),
            message: answer["message"].as_str().map(str::to_owned), runtime: runtime(&answer["runtime"]),
        }
    }
    fn inference_runtime(&self) -> InferenceRuntime {
        let answer = self.next("inference", json!("inference"));
        InferenceRuntime {
            status: ["ready", "missing", "unsupported"].into_iter().find(|status| answer["status"] == *status).unwrap(),
            installable: answer["installable"] == true, reason: answer["reason"].as_str().map(str::to_owned),
        }
    }
    fn recover(&self) -> Recovery {
        self.calls.borrow_mut().push(json!("recover"));
        let answer = &self.scenario["recovery"];
        Recovery {
            recovered: answer["recovered"] == true, message: text(&answer["message"]).into(), error: (answer["error"] == UNRESOLVED).then_some(UNRESOLVED), status: answer["status"].as_u64().unwrap() as u16,
            reclamation: Reclamation { ownership: Ownership::Absent, reclaimed: false, spawnable: true, removal_error: None, next_generation: None },
        }
    }
    fn restart_for_inference_runtime(&self) -> Result<(), String> {
        self.calls.borrow_mut().push(json!("restart"));
        self.scenario["restart"].as_str().map_or(Ok(()), |refused| Err(refused.to_owned()))
    }
}

#[test]
fn a_local_model_starts_as_recorded() {
    let fixture = recorded!("engine-lifecycle-node.json");
    let temp = tempfile::tempdir().unwrap();
    let ctx = context(temp.path(), BTreeMap::new());
    let mut out = Frozen::default();
    for case in list(&fixture["catalogModels"]) {
        let model = lifecycle_model(&ctx, text(&case["reference"]));
        let native = model.map(|m| json!([m.tag, m.model_id, m.label, m.size_bytes, m.blocked_reason]));
        out.row(text(&case["reference"]), &json!([case["tag"], case["modelId"], case["label"], case["sizeBytes"], case["blockedReason"]]), &json!(native));
    }
    for case in list(&fixture["unknownReferences"]) {
        out.row(&format!("no model {:?}", text(&case["reference"])), &case["resolved"], &json!(lifecycle_model(&ctx, text(&case["reference"])).is_some()));
    }
    for case in list(&fixture["lifecycleCases"]) {
        let (scenario, result) = (&case["scenario"], &case["result"]);
        let engine = Engine { ctx: &ctx, scenario, calls: RefCell::default() };
        let done = lifecycle::start_model(text(&scenario["modelId"]), scenario["replan"] == true, &engine);
        let state = done.runtime.to_json();
        let state: Value = result["runtime"].as_object().unwrap().keys().map(|key| (key.clone(), state[key].clone())).collect::<serde_json::Map<_, _>>().into();
        // The compatibility question is asked with the model itself today, not through a door of its own.
        let calls: Vec<_> = list(&case["calls"]).iter().filter(|call| call["compatibility"].is_null()).cloned().collect();
        out.row(text(&scenario["name"]), &json!([calls, result]),
            &json!([*engine.calls.borrow(), {"ok": done.ok, "status": done.status, "message": done.message, "error": done.error, "runtime": state}]));
    }
    // The picture reader that comes with the model is part of its download, so it is counted too.
    out.same_except(&[("creator-local:gemma4:26b-a4b", "the size also counts the model's 1194828160-byte picture reader")]);
}

#[test]
fn a_computer_can_run_local_models_as_recorded() {
    let mut out = Frozen::default();
    for case in list(&recorded!("engine-lifecycle-node.json")["inferenceCases"]) {
        let env: BTreeMap<String, String> = serde_json::from_value(case["env"].clone()).unwrap();
        let (platform, arch, resources) = (text(&case["platform"]), text(&case["arch"]), case["resourcesPath"].as_str());
        let native = lifecycle::inference_runtime_state(&env, (platform, arch), &|_| false, resources.map(Path::new));
        out.row(&format!("{platform}-{arch} {} {}", case["env"], case["resourcesPath"]), &json!([case["status"], case["installable"], case["reason"]]),
            &json!([native.status, native.installable, native.reason]));
    }
    const ARM: &str = "Windows on ARM has a runtime of its own now, so it can be installed there";
    let rows: Vec<String> = ["{}", r#"{"CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE":"   "}"#, r#"{"CODEVALANCHE_DESKTOP_USER_DATA_DIR":"<ROOT>/user-data"}"#, r#"{"CODEVALANCHE_DESKTOP_USER_DATA_DIR":"  "}"#]
        .iter().map(|env| format!("win32-arm64 {env} null")).collect();
    let mac: Vec<String> = ["{}", r#"{"CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE":"   "}"#, r#"{"CODEVALANCHE_DESKTOP_USER_DATA_DIR":"<ROOT>/user-data"}"#, r#"{"CODEVALANCHE_DESKTOP_USER_DATA_DIR":"  "}"#]
        .iter().map(|env| format!("darwin-arm64 {env} \"<ROOT>/resources\"")).collect();
    const MAC: &str = "a packaged engine on a Mac is not checked by this build, so it is refused with that reason";
    let named: Vec<(&str, &str)> = rows.iter().map(|row| (row.as_str(), ARM)).chain(mac.iter().map(|row| (row.as_str(), MAC))).collect();
    out.same_except(&named);
}

#[cfg(unix)]
#[test]
fn the_persons_gemini_is_found_as_recorded() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(temp.path()).unwrap();
    for file in ["first/gemini", "second/gemini", "only-second/gemini", "own/gemini-custom"] {
        std::fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
        std::fs::write(root.join(file), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(root.join(file), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::create_dir(root.join("empty")).unwrap();
    std::fs::create_dir_all(root.join("a-directory-named-gemini/gemini")).unwrap();
    let mut out = Frozen::default();
    for case in list(&recorded!("cli-launch-node.json")["runs"]) {
        let path = std::env::join_paths(list(&case["path"]).iter().map(|folder| root.join(text(folder)))).unwrap().into_string().unwrap();
        // The recording had no npm of the person's; a folder with none in it says the same.
        let mut env = BTreeMap::from([("PATH".to_owned(), path), ("npm_config_prefix".to_owned(), root.join("empty").display().to_string())]);
        if let Some(own) = case["override"].as_str() {
            env.insert("CODEVALANCHE_GEMINI_CLI_PATH".into(), own.replace("<root>", root.to_str().unwrap()));
        }
        let found = user_cli_program(&context(&root, env), "gemini")
            .map(|program| program.strip_prefix(&root).unwrap().to_str().unwrap().to_owned());
        // A program that is not there was named anyway and failed when it was started; today it is no launch at all.
        let expected = &case["expected"];
        out.row(text(&case["name"]), &if expected["resolvedOnDisk"] == true { expected["command"].clone() } else { Value::Null }, &json!(found));
    }
    out.same_except(&[]);
}
