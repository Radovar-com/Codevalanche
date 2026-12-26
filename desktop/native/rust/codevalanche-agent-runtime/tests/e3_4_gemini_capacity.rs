//! E3/4 (Gemini and missing capacity): the provider answers "no capacity" for
//! the chosen model. One layer, the Gemini actor, owns the retry: it starts
//! the same turn again on the same model, records each attempt, stops starting
//! attempts at Stop, and when it gives up the coordinator reads the capacity
//! reason, not a generic failure. Needs the FN3 fixtures (see
//! `scripts/fn3/gemini-verify.mjs`).
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{
        self,
        gemini::{build_args, GeminiRun},
        ActorOutcome,
    },
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    runtime::failure_classes::{class_of, FailureClass},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
static SERIAL: Mutex<()> = Mutex::new(());
struct Program {
    inner: Arc<dyn ModelReservation>,
    executable: PathBuf,
    mode: String,
    /// The model of every launch the actor prepared, in order.
    launches: Arc<Mutex<Vec<String>>>,
}
impl ModelReservation for Program {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.inner.launch_material(args)?;
        material.executable = self.executable.clone();
        let model = material.args.iter().position(|a| a == "--model").and_then(|i| material.args.get(i + 1)).cloned();
        let attempt = {
            let mut launches = self.launches.lock().unwrap();
            launches.push(model.unwrap_or_else(|| "fixture-default".into()));
            launches.len()
        };
        material.args.splice(0..0, ["--fixture-mode".into(), self.mode.clone(), "--fixture-attempt".into(), attempt.to_string()]);
        Ok(material)
    }
}
struct Lab {
    _tmp: tempfile::TempDir,
    launches: Arc<Mutex<Vec<String>>>,
    sink: Arc<support::Sink>,
    actor: actors::RunningActor,
    /// Answers once the actor has let go of its runner: no attempt can start after that.
    runner_dropped: std::sync::mpsc::Receiver<()>,
}
impl Lab {
    fn launches(&self) -> Vec<String> {
        self.launches.lock().unwrap().clone()
    }
    fn retry_frames(&self) -> Vec<Value> {
        self.sink
            .0
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| e["text"].as_str().map(str::to_owned))
            .flat_map(|t| t.lines().map(str::to_owned).collect::<Vec<_>>())
            .filter_map(|line| serde_json::from_str::<Value>(&line).ok())
            .filter(|f| f["format"] == "codevalanche.harness_transport_error.v1")
            .collect()
    }
    fn finish(&self) -> actors::ActorCompletion {
        match self.actor.completion.recv_timeout(Duration::from_secs(40)) {
            Ok(done) => done,
            Err(error) => {
                self.actor.handle.retire();
                let _ = self.actor.completion.recv_timeout(Duration::from_secs(5));
                panic!("fixture did not settle: {error}")
            }
        }
    }
}
fn start(mode: &str) -> Lab {
    let tmp = support::temporary();
    let (runner, _, release) = support::runner();
    // The fixture runner holds each launch until it is released: release
    // every attempt the actor starts (the thread ends with the runner).
    let (dropped, runner_dropped) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        while release.send(true).is_ok() {}
        let _ = dropped.send(());
    });
    let sink = Arc::new(support::Sink::default());
    let launches = Arc::new(Mutex::new(Vec::new()));
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_LOG".into(), tmp.path().join("stdin.txt").to_str().unwrap().into());
    let mut resources = support::resources_with_environment(tmp.path(), runner, sink.clone(), env);
    resources.model = Arc::new(Program {
        inner: resources.model.clone(),
        executable: std::env::var_os("FN3_GEMINI_FIXTURE").expect("FN3_GEMINI_FIXTURE required").into(),
        mode: mode.into(),
        launches: launches.clone(),
    });
    let actor = actors::gemini::spawn(
        resources,
        GeminiRun {
            helper: support::helper(),
            args: build_args(&json!({"model":"future-model","promptViaStdin":true})).unwrap(),
            prompt: "one turn".into(),
            run_id: "run-e3-4".into(),
            selected_model: "future-model".into(),
            resume_session_id: None,
            known_secrets: vec![],
            environment_overlay: BTreeMap::new(),
            mcp: None,
            acp: None,
            attachments: None,
        },
        4,
    );
    Lab { _tmp: tmp, launches, sink, actor, runner_dropped }
}

#[test]
fn e3_4_three_capacity_answers_then_success_make_one_turn_on_the_chosen_model() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let lab = start("capacity-then-success");
    let done = lab.finish();
    assert!(done.closure_confirmed, "{done:?}");
    assert_eq!(done.failure, None, "three capacity answers then a success end as one answered turn");
    assert_eq!(lab.launches(), vec!["future-model"; 4], "every attempt runs the chosen model, and no fifth one starts");
    let results = lab.sink.1.lock().unwrap();
    let completed = results.iter().filter(|r| r.outcome == ActorOutcome::Completed).collect::<Vec<_>>();
    assert_eq!(completed.len(), 1, "exactly one effective turn");
    assert!(!results.iter().any(|r| matches!(r.outcome, ActorOutcome::Failed(_) | ActorOutcome::Stopped)), "a retried attempt leaves no failed turn behind");
    assert_eq!(completed[0].answer, "oracle answer");
    let context = completed[0].context.as_ref().unwrap();
    assert_eq!(context["selectedModel"], "future-model");
    assert_eq!(context["executedModel"], "future-model");
    assert_eq!(context["attempt"], 4, "the answered attempt's number is recorded");
    drop(results);
    let frames = lab.retry_frames();
    assert_eq!(
        frames.iter().map(|f| f["attempt"].as_u64().unwrap()).collect::<Vec<_>>(),
        vec![1, 2, 3],
        "each attempt that met no capacity is visible with its number"
    );
    assert!(frames.iter().all(|f| f["retryable"] == true && f["maxAttempts"] == 4 && f["code"] == "MODEL_CAPACITY_EXHAUSTED"));
}

#[test]
fn e3_4_stop_between_capacity_attempts_starts_no_further_attempt() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let lab = start("capacity-always");
    support::wait_until(|| lab.launches().len() == 1 && !lab.retry_frames().is_empty());
    lab.actor.handle.stop();
    let done = lab.finish();
    assert!(done.closure_confirmed, "{done:?}");
    assert_eq!(done.failure.as_deref(), Some("gemini_cli_cancelled"));
    lab.runner_dropped
        .recv_timeout(Duration::from_secs(10))
        .expect("after Stop the actor lets go of its runner, so no further attempt can start");
    assert_eq!(lab.launches().len(), 1, "after Stop no further attempt starts");
    let results = lab.sink.1.lock().unwrap();
    assert!(results.last().unwrap().outcome == ActorOutcome::Stopped);
    assert!(!results.iter().any(|r| r.outcome == ActorOutcome::Completed));
}

#[test]
fn e3_4_capacity_reason_reaches_the_coordinator_classification() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let lab = start("capacity-always");
    let done = lab.finish();
    assert!(done.closure_confirmed, "{done:?}");
    let code = done.failure.expect("the turn failed");
    assert_eq!(code, "gemini_cli_capacity_unavailable", "the coordinator reads the capacity reason, not a generic failure");
    // The actor already spent the one retry policy: the coordinator must not
    // start the turn again (a Transient class would add a second retry layer).
    assert_eq!(class_of(&code), Some(FailureClass::Safe));
    assert_eq!(lab.launches(), vec!["future-model"; 4]);
    let results = lab.sink.1.lock().unwrap();
    let last = results.last().unwrap();
    assert!(last.outcome == ActorOutcome::Failed(code.clone()));
    let context = last.context.as_ref().unwrap();
    assert_eq!(context["capacityReason"], "MODEL_CAPACITY_EXHAUSTED");
    assert_eq!(context["attempt"], 4);
    assert_eq!(context["selectedModel"], "future-model");
}

#[test]
fn a_spent_quota_is_not_missing_capacity_and_keeps_its_reset_time() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let lab = start("quota-spent");
    let done = lab.finish();
    assert_eq!(done.failure.as_deref(), Some("gemini_cli_nonzero_exit"), "{done:?}");
    assert_eq!(lab.launches().len(), 1, "a spent quota is not started again");
    let events = lab.sink.0.lock().unwrap();
    let said = events.iter().find(|e| e["kind"] == "failure_message").and_then(|e| e["message"].as_str()).expect("the CLI's own words");
    assert!(said.ends_with("Your quota will reset after 17h35m2s."), "{said}");
    assert!(codevalanche_agent_runtime::runtime::agent_failure::names_a_usage_limit(said));
}
