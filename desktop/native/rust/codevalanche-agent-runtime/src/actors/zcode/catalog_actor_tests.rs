//! Exercise the real child protocol with the existing isolated, scripted probe.
//! A successful create is deliberately less informative than an independent read.
use crate::{
    actors::{self, controls::ControlCommand, zcode::ZCodeRun, ActorEventSink, ActorOutcome, ActorResult},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    zcode::{admission::{self, Admitted, Request}, install::Installation, session},
    AgentResult,
};
use codevalanche_ai_connections::{json_compat, models::zcode::{shared, Runtime}};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}, sync::Arc, time::Duration};

mod support {
    use crate as codevalanche_agent_runtime;
    include!("../../../tests/support/actors.rs");
}

struct Reservation {
    inner: Arc<dyn ModelReservation>,
    admitted: Admitted,
    dir: PathBuf,
}
impl ModelReservation for Reservation {
    fn facts(&self) -> &ModelFacts { self.inner.facts() }
    fn assert_current(&self) -> AgentResult<()> { self.inner.assert_current() }
    fn zcode(&self) -> Option<&Admitted> { Some(&self.admitted) }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut launch = self.inner.launch_material(args)?;
        launch.executable = self.admitted.installation.runtime.as_ref().unwrap().executable.clone();
        for (key, name) in [
            ("FN3_ZCODE_SCRIPT", "script.json"), ("FN3_FIXTURE_LOG", "frames.log"),
            ("FN3_FIXTURE_NATIVE_LAUNCHES", "launches.txt"),
        ] {
            launch.environment.insert(key.into(), self.dir.join(name).display().to_string());
        }
        Ok(launch)
    }
}
struct Keep(Arc<support::Sink>);
impl ActorEventSink for Keep {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.0.result(result) }
}
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> { Ok(Box::new(())) }
}

const SID: &str = "sess_scripted_0001";
fn offered() -> Value {
    json!({
        "ref":{"providerId":shared::NATIVE_PROVIDER_ID,"modelId":"Fixture-Next"},
        "contextWindow":123456,"maxOutputTokens":3210,"supportsToolCall":true,
        "reasoning":{"defaultLevel":"high","levels":[{"value":"disabled"},{"value":"high"}]}
    })
}

/// `version`: a ZCode of the 0.16 line, or one that carries its own list.
fn admit(dir: &Path, version: &str) -> Admitted {
    let workspace = dir.join("work");
    let installation = Installation {
        ready: true, reason: None, bundle_path: dir.join("zcode.cjs"),
        provider_config_path: dir.join("config.json"), builtin_provider_config_path: dir.join("builtin.json"),
        version: version.into(), from_bundle: true,
        runtime: Some(Runtime {
            executable: dir.join(format!("fn3_zcode_probe{}", std::env::consts::EXE_SUFFIX)),
            electron: false,
        }),
    };
    let env = BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), dir.join("data").display().to_string())]);
    let policy = json!({"workspace":{"id":"fixture","conversationId":"fixture"},
        "modelChoice":{"connectionId":admission::expected_connection_id(),"driverId":"zai-plan",
            "harnessId":"zcode","modelId":"fixture-next"}});
    let input = json!({"workspaceRoot":workspace,"prompt":"fixture","reasoningEffort":"high",
        "selectedModelId":"zai-plan:fixture-next"});
    admission::admit_with_catalog(
        &Request { input:&input, policy_context:&policy, run_id:Some("run-fresh_success"), workspace:&workspace, env:&env },
        &|| installation.clone(), &|_| Ok("synthetic-value".into()),
        Some(&|_, id| {
            assert_eq!(id, "fixture-next");
            shared::confirmed_from_row(&json_compat::from_host(&offered()))
        }),
    ).unwrap()
}

fn script(drift_at: usize) -> Value {
    let oracle: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/zcode-node.json"
    ))).unwrap();
    let mut script = oracle["runs"].as_array().unwrap().iter()
        .find(|r| r["name"] == "fresh_success").unwrap()["script"].clone();
    let replies = &mut script["replies"];
    for method in ["session/create","session/resume","session/read"] {
        let answer = &mut replies[method][0]["result"];
        answer["session"]["model"] = offered()["ref"].clone();
        answer["session"]["model"]["options"] = json!({"reasoningLevel":"high"});
        answer["settings"]["thoughtLevel"] = json!({"current":"high"});
    }
    let mut checked = replies["session/create"][0].clone();
    checked["result"]["settings"]["model"] = json!({"available":[offered()]});
    let finished = replies["session/read"][0].clone();
    replies["session/read"] = json!([checked, finished, checked, finished]);
    if drift_at > 0 {
        replies["session/read"][drift_at - 1]["result"]["settings"]["model"]["available"][0]["maxOutputTokens"] = json!(3209);
    }
    script
}

/// ZCode 0.18: the whole list comes with the opened session only (`drift`: with other
/// limits than those admitted), a later read is a summary with a stand-in window, and it
/// asks the client for things the 0.16 line never did.
fn listed_script(drift: bool) -> Value {
    let mut script = script(0);
    let mut row = offered();
    row.as_object_mut().unwrap().remove("supportsToolCall");
    row["properties"] = json!({"outputFormat":{"supportsText":true}});
    let mut opened = row.clone();
    if drift {
        opened["maxOutputTokens"] = json!(3209);
    }
    row["contextWindow"] = json!(200_000);
    let replies = script["replies"].as_object_mut().unwrap();
    for (method, row) in [("session/create", &opened), ("session/resume", &opened), ("session/read", &row)] {
        for answer in replies[method].as_array_mut().unwrap() {
            answer["result"]["settings"]["model"] = json!({"available":[row]});
            answer["result"]["session"]["model"] = json!({"providerId":shared::NATIVE_PROVIDER_ID,"modelId":"Fixture-Next"});
        }
    }
    for (at, method) in ["session/requestRuntimePreferences", "session/readReplyLanguage", "interaction/requestOfficialMcpAuthHeaders"].iter().enumerate() {
        script["steps"].as_array_mut().unwrap().insert(at + 1, json!({"request":{"id":format!("extra-{at}"),"method":method,"params":{"requestId":"r"}}}));
    }
    script
}

fn execute(resume: bool, reuse: bool, drift_at: usize) {
    execute_on("0.16.9", resume, reuse, drift_at)
}
fn execute_on(version: &str, resume: bool, reuse: bool, drift_at: usize) {
    let listed = version != "0.16.9";
    let tmp = support::temporary();
    let dir = tmp.path();
    // Cargo hard-links its example into debug/examples. The production
    // installation check requires a single-link file. Give this test its
    // own ordinary executable with the identical bytes and permissions.
    let name = format!("fn3_zcode_probe{}", std::env::consts::EXE_SUFFIX);
    let from = std::env::var_os("FN3_ZCODE_FIXTURE")
        .map(PathBuf::from).unwrap_or_else(|| support::fixture().with_file_name(&name));
    let owned = dir.join(name);
    fs::copy(&from, &owned).unwrap();
    assert_eq!(fs::read(from).unwrap(), fs::read(&owned).unwrap());
    assert!(codevalanche_ai_connections::accounts::claude::fingerprint(&owned).is_some());
    for folder in ["work","data"] { fs::create_dir(dir.join(folder)).unwrap(); }
    for file in ["zcode.cjs","config.json","builtin.json"] { fs::write(dir.join(file), b"{}").unwrap(); }
    fs::write(dir.join("script.json"), if listed { listed_script(drift_at > 0) } else { script(drift_at) }.to_string()).unwrap();
    let mut admitted = admit(dir, version);
    if resume {
        session::write_session(&admitted.home, &admitted.binding, SID).unwrap();
        admitted = admit(dir, version);
        assert_eq!(admitted.session_id.as_deref(), Some(SID));
    }
    let prepare = |sink: Arc<support::Sink>, selected: &Admitted| {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let mut resources = support::resources(dir, runner, sink.clone());
        resources.model = Arc::new(Reservation {
            inner: resources.model.clone(), admitted: selected.clone(), dir: dir.to_owned(),
        });
        if reuse { resources.sink = Arc::new(Keep(sink)); }
        resources
    };
    let completed = |sink: &support::Sink| sink.1.lock().unwrap().iter().any(|r| matches!(r.outcome, ActorOutcome::Completed));
    let first = Arc::new(support::Sink::default());
    let second = Arc::new(support::Sink::default());
    let actor = actors::zcode::spawn(prepare(first.clone(), &admitted), ZCodeRun {
        helper: support::helper(), admitted, prompt: "first".into(), run_id: "run-fresh_success".into(),
        admission_timeout: actors::zcode::ADMISSION_TIMEOUT, can_ask: true, mcp: None,
    }, 8);
    if reuse {
        support::wait_until(|| completed(&first) && actor.handle.is_retained());
        let next = admit(dir, version);
        assert_eq!(next.session_id.as_deref(), Some(SID));
        let handoff = actors::TurnHandoff {
            resources: prepare(second.clone(), &next), authority: Box::new(Transfer),
            prompt: json!({"prompt":"second","runId":"run-second"}), mcp: None,
        };
        let reply = actor.handle.submit(ControlCommand::TurnHandoff(Box::new(handoff))).unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_secs(6)), Ok(actors::ControlReply::Accepted));
        if drift_at == 0 {
            support::wait_until(|| completed(&second) && actor.handle.is_retained());
            actor.handle.retire();
        }
    }
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).expect("child exit");
    assert!(done.closure_confirmed);
    assert_eq!(fs::read_to_string(dir.join("launches.txt")).unwrap().lines().count(), 1);
    let frames = fs::read_to_string(dir.join("frames.log")).unwrap().lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
    if listed && drift_at == 0 {
        assert!(!frames.iter().any(|f| f["method"].is_null() && f["error"]["code"] != -32601), "its questions are declined, never the turn");
    }
    let methods = frames.iter().filter_map(|frame| frame["method"].as_str()).collect::<Vec<_>>();
    assert_eq!(methods[0], if resume { "session/resume" } else { "session/create" });
    for frame in frames.iter().filter(|frame| frame["method"] == "session/read") {
        assert_eq!(frame["params"], json!({"sessionId":SID}));
    }
    let reads = methods.iter().filter(|&&method| method == "session/read").count();
    let sends = methods.iter().filter(|&&method| method == "session/send").count();
    if drift_at > 0 {
        // Fail::thrown carries the exact selection diagnostic on the failing
        // turn's sink. ActorCompletion itself exposes the generic failure code.
        assert_eq!(done.failure.as_deref(), Some("zcode_native_failed"), "{methods:?}");
        let failed = if reuse { &second } else { &first };
        let details = failed.0.lock().unwrap();
        let failures: Vec<_> = details.iter().filter(|v| v["kind"] == "failure_message")
            .map(|v| v["message"].as_str().unwrap()).collect();
        assert_eq!(failures, ["zcode_native_selection_mismatch"], "{methods:?}");
        let results = failed.1.lock().unwrap();
        assert_eq!(results.len(), 1);
        assert!(matches!(&results[0].outcome, ActorOutcome::Failed(code) if code == "zcode_native_failed"));
        assert!(results[0].answer.is_empty());
        assert_eq!((reads, sends), (if listed { 0 } else { drift_at }, usize::from(reuse)), "{methods:?}");
    } else {
        assert_eq!(done.failure, None);
        assert!(completed(&first));
        assert_eq!((reads, sends), if reuse { (4,2) } else { (2,1) }, "{methods:?}");
    }
    if listed && drift_at > 0 {
        return;
    }
    let first_read = methods.iter().position(|&s| s == "session/read").unwrap();
    if let Some(subscribe) = methods.iter().position(|&s| s == "session/subscribe") {
        assert!(first_read < subscribe);
    }
    if reuse {
        let reads: Vec<_> = methods.iter().enumerate().filter(|(_, s)| **s == "session/read").map(|(i, _)| i).collect();
        if drift_at > 0 {
            assert!(methods[reads[2]..].iter().all(|&s| s != "session/send"));
        } else {
            assert_eq!(methods[reads[2]+1], "session/send");
        }
    }
}

#[test]
fn catalog73_creation_and_resume_read_the_session_before_one_send() {
    execute(false, false, 0);
    execute(true, false, 0);
}
#[test]
fn catalog73_refusal_during_creation_or_resume_makes_no_send() {
    execute(false, false, 1);
    execute(true, false, 1);
}
#[test]
fn catalog73_stay_rechecks_before_a_second_send_in_the_same_process() {
    execute(false, true, 0);
}
#[test]
fn catalog73_stay_refusal_does_not_send_the_second_prompt() {
    execute(false, true, 3);
}

#[test]
fn a_zcode_with_its_own_list_runs_the_model_admitted_from_it() {
    execute_on("0.18.0", false, false, 0);
    execute_on("0.18.0", true, false, 0);
    execute_on("0.18.0", false, true, 0);
}
#[test]
fn a_list_that_changed_since_admission_gets_no_words() {
    execute_on("0.18.0", false, false, 1);
    execute_on("0.18.0", true, false, 1);
}
