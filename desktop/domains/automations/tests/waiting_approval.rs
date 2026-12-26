//! An automation whose agent waits for the owner's approval does not hold back the
//! others. It keeps its own delivery, is still stopped or settled exactly once, and
//! no second one of the same automation starts beside it.
use codevalanche_automation_delivery::{AnswerAdmissionV1, CompletionOutcomeV1, DeliveryLeaseV1, UndeliveredAnswerV1};
use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

const NOW: i64 = 1_800_000_000_000;

struct Projects(Workspace);
impl ProjectsAuthority for Projects {
    fn resolve(&self, _: &AdmittedContext, _: &str) -> Result<Workspace> {
        Ok(self.0.clone())
    }
    fn enumerate(&self, _: &AdmittedContext) -> Result<Vec<Workspace>> {
        Ok(vec![self.0.clone()])
    }
}

/// Every delivery runs until the test ends it; those in `asking` wait for an answer.
#[derive(Default)]
struct Agent {
    starts: Mutex<Vec<String>>,
    asking: Mutex<HashSet<String>>,
    ended: Mutex<HashSet<String>>,
    cancels: Mutex<Vec<String>>,
    /// The app closed under these.
    cut: Mutex<HashSet<String>>,
    /// Every answer an agent was given, and how.
    given: Mutex<Vec<(String, String, AnswerFate)>>,
    /// Whether answers cannot be given just now.
    unreachable: Mutex<bool>,
    /// Told that the agent was just looked at; the look ends when the other end says so.
    look: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
}
impl AgentExecution for Agent {
    fn start(&self, r: &ExecutionRequest) -> Result<ExecutionAccepted> {
        self.starts.lock().unwrap().push(r.lease.run_id.clone());
        Ok(ExecutionAccepted { conversation_id: None, agent_run_id: format!("agent-{}", r.lease.run_id), run_metadata: serde_json::Map::new() })
    }
    fn waits_outside(&self, _: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1) -> Result<bool> {
        let waits = self.asking.lock().unwrap().contains(&lease.run_id);
        if let Some((looked, go_on)) = self.look.lock().unwrap().take() {
            looked.send(()).unwrap();
            let _ = go_on.recv_timeout(Duration::from_millis(200));
        }
        Ok(waits)
    }
    fn answer_fate(&self, _: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1) -> Result<AnswerFate> {
        let is = |set: &Mutex<HashSet<String>>| set.lock().unwrap().contains(&lease.run_id);
        Ok(if is(&self.cut) { AnswerFate::Cut } else if is(&self.ended) { AnswerFate::Ended } else { AnswerFate::Live })
    }
    fn give_answer(&self, _: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1, answer: &UndeliveredAnswerV1, fate: AnswerFate) -> Result<bool> {
        if *self.unreachable.lock().unwrap() {
            return Err(DomainError::new(503, "native_agent_unavailable"));
        }
        self.given.lock().unwrap().push((lease.run_id.clone(), answer.body.clone(), fate));
        Ok(true)
    }
    fn cancel(&self, _: &AdmittedContext, _: &Workspace, run: &Value) -> Result<()> {
        self.cancels.lock().unwrap().push(run["runId"].as_str().unwrap().into());
        Ok(())
    }
    fn observe(&self, _: &AdmittedContext, _: &Workspace, lease: &DeliveryLeaseV1) -> Result<ExecutionObservation> {
        let cut = self.cut.lock().unwrap().contains(&lease.run_id);
        if !cut && !self.ended.lock().unwrap().contains(&lease.run_id) {
            return Ok(ExecutionObservation::Running { agent_run_id: format!("agent-{}", lease.run_id), conversation_id: None });
        }
        Ok(ExecutionObservation::Terminal(Box::new(ExecutionTerminal {
            run_id: lease.run_id.clone(),
            delivery_id: lease.delivery_id.clone(),
            outcome: if cut { CompletionOutcomeV1::Failed } else { CompletionOutcomeV1::Success },
            effect_proof_id: format!("native-run:{}", lease.run_id),
            selected_model_id: "model-exact".into(),
            run_metadata: serde_json::Map::new(),
            summary: Some("done".into()),
            findings: vec![],
            changed_paths: vec![],
            pending_diff_approval_id: None,
        })))
    }
}

struct Beat;
impl BeatCollaborator for Beat {
    fn housekeeping(&self, _: &AdmittedContext) -> Result<()> {
        Ok(())
    }
    fn reconcile_archive(&self, _: &AdmittedContext, _: i64) -> Result<Value> {
        Ok(json!({"archived":0,"considered":0}))
    }
    fn background_health(&self) -> Value {
        json!({"running":false})
    }
}

struct World {
    dir: PathBuf,
    domain: AutomationDomain,
    agent: Arc<Agent>,
    workspace: Workspace,
}
impl World {
    fn new() -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/.tmp").join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let workspace = Workspace {
            id: "w".into(),
            root: dir.join("project").to_string_lossy().into(),
            metadata_root: dir.join("metadata"),
            time_zone: "Europe/Helsinki".into(),
        };
        let agent = Arc::new(Agent::default());
        let domain = open(&dir, &workspace, &agent);
        Self { dir, domain, agent, workspace }
    }
    fn reopen(&mut self) {
        self.domain = open(&self.dir, &self.workspace, &self.agent);
    }
    fn send(&self, method: &str, path: &str, mut body: Value, now_ms: i64) -> RouteResponse {
        body["workspaceRoot"] = json!(self.workspace.root);
        self.domain.handle(RouteRequest {
            context: context(),
            method: method.into(),
            path: format!("/api/codevalanche-desktop/automations{path}"),
            query: vec![("workspaceRoot".into(), self.workspace.root.clone())],
            body,
            now_ms,
        })
    }
    fn create(&self, name: &str) -> String {
        let made = self.send("POST", "", json!({"name":name,"instructions":"work","modelId":"model-exact","connectionId":"account-exact","harnessId":"grok","trigger":{"type":"manual"},"enabled":false}), NOW);
        assert_eq!(made.status, 200, "{}", made.body);
        made.body["automation"]["id"].as_str().unwrap().into()
    }
    fn run(&self, id: &str, now: i64) -> RouteResponse {
        self.send("POST", &format!("/{id}/run"), json!({}), now)
    }
    /// Started, then its agent asks the owner something.
    fn asks(&self, id: &str, now: i64) -> String {
        let started = self.run(id, now);
        assert_eq!(started.status, 200, "{}", started.body);
        let run = started.body["runId"].as_str().unwrap().to_owned();
        self.agent.asking.lock().unwrap().insert(run.clone());
        self.poll(now + 1);
        run
    }
    /// The owner answers, as the native owner takes an answer: kept, written on the run,
    /// then given at once or left for its turn.
    fn answer(&self, run: &str, body: &str) -> AnswerAdmissionV1 {
        let turn = self.domain.answer_arrives(|lease| lease.run_id == run, "q", body).unwrap();
        self.agent.asking.lock().unwrap().remove(run);
        if turn == AnswerAdmissionV1::Goes {
            self.agent.given.lock().unwrap().push((run.into(), body.into(), AnswerFate::Live));
            self.domain.answer_done(|lease| lease.run_id == run, "q", true).unwrap();
        }
        turn
    }
    fn given(&self) -> Vec<(String, String, AnswerFate)> {
        self.agent.given.lock().unwrap().clone()
    }
    fn poll(&self, now: i64) {
        self.domain.poll(&context(), now).unwrap();
    }
    fn outcome(&self, run: &str) -> Value {
        let runs = WorkspaceStore::open(&self.workspace).unwrap().lock().unwrap().runs().unwrap();
        runs.iter().find(|row| row["runId"] == run).unwrap()["outcome"].clone()
    }
}
impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
fn context() -> AdmittedContext {
    AdmittedContext { tenant_id: "tenant".into(), session_id: "session".into(), user_id: "owner".into() }
}
fn open(dir: &Path, workspace: &Workspace, agent: &Arc<Agent>) -> AutomationDomain {
    AutomationDomain::open(dir.join("profile"), Arc::new(Projects(workspace.clone())), agent.clone(), Arc::new(Beat)).unwrap()
}

#[test]
fn an_automation_waiting_for_an_approval_does_not_hold_back_the_others() {
    let w = World::new();
    let (asking, other) = (w.create("asks"), w.create("other"));
    let waiting = w.asks(&asking, NOW + 1);

    let second = w.run(&other, NOW + 3);
    assert_eq!(second.status, 200, "another automation starts while the first waits: {}", second.body);
    let second = second.body["runId"].as_str().unwrap().to_owned();
    // The waiting one is still that automation's only delivery, and still in work.
    assert_eq!(w.run(&asking, NOW + 4).body["error"], "codevalanche_desktop_automation_delivery_conflict:active_lease_exists");
    assert_eq!(w.send("DELETE", &format!("/{asking}"), json!({}), NOW + 5).status, 409);
    let listed = w.send("GET", "", json!({}), NOW + 6).body;
    for item in listed["items"].as_array().unwrap() {
        assert_eq!(item["running"], true, "{item}");
    }
    assert_eq!(listed["health"]["runningRunIds"], json!([second, waiting]));

    // The other one ends; the answer comes later and the first ends too, each once.
    w.agent.ended.lock().unwrap().insert(second.clone());
    w.poll(NOW + 7);
    assert_eq!((w.outcome(&second), w.outcome(&waiting)), (json!("success"), json!("running")));
    w.agent.ended.lock().unwrap().insert(waiting.clone());
    w.poll(NOW + 8);
    w.poll(NOW + 9);
    assert_eq!(w.outcome(&waiting), "success");
    assert_eq!(*w.agent.starts.lock().unwrap(), [waiting, second], "nothing ran twice");
    let state = w.domain.custody_snapshot().unwrap();
    assert!(state.leases().next().is_none() && state.projections.is_empty());
    assert_eq!(w.run(&asking, NOW + 10).status, 200, "and it can run again");
}

#[test]
fn a_wait_outlasts_sleep_and_restart_and_can_still_be_stopped() {
    let mut w = World::new();
    let (asking, other) = (w.create("asks"), w.create("other"));
    let started = w.run(&asking, NOW + 1);
    let waiting = started.body["runId"].as_str().unwrap().to_owned();
    w.agent.asking.lock().unwrap().insert(waiting.clone());
    // The computer slept through the lease before any beat saw the question.
    let morning = NOW + 8 * 3_600_000;
    w.poll(morning);
    w.reopen();
    w.poll(morning + 3 * 3_600_000);
    assert_eq!(w.outcome(&waiting), "running");
    assert_eq!(w.run(&other, morning + 3 * 3_600_000 + 1).status, 200);

    let now = morning + 3 * 3_600_000 + 2;
    let stop = w.send("POST", &format!("/{asking}/cancel"), json!({"runId":waiting}), now);
    assert_eq!(stop.status, 200, "{}", stop.body);
    w.poll(now + 1);
    w.poll(now + 2);
    assert_eq!(*w.agent.cancels.lock().unwrap(), [waiting], "Stop reaches the waiting one, once");
}

#[test]
fn once_answered_it_works_alone_again() {
    let w = World::new();
    let (asking, other) = (w.create("asks"), w.create("other"));
    let waiting = w.asks(&asking, NOW + 1);
    w.agent.asking.lock().unwrap().clear();
    w.poll(NOW + 3);
    // One agent works at a time, as before the question.
    assert_eq!(w.run(&other, NOW + 4).status, 409);
    w.agent.ended.lock().unwrap().insert(waiting.clone());
    w.poll(NOW + 5);
    assert_eq!(w.outcome(&waiting), "success");
    assert_eq!(w.run(&other, NOW + 6).status, 200);
}

#[test]
fn a_parked_one_that_ends_while_another_works_leaves_the_working_one_alone() {
    let mut w = World::new();
    let (asking, other, third) = (w.create("asks"), w.create("other"), w.create("third"));
    let waiting = w.asks(&asking, NOW + 1);
    let second = w.run(&other, NOW + 3).body["runId"].as_str().unwrap().to_owned();
    // The answer comes while the other one works; nothing else starts beside the two.
    w.agent.asking.lock().unwrap().clear();
    w.poll(NOW + 4);
    assert_eq!(w.run(&third, NOW + 5).status, 409);
    w.agent.ended.lock().unwrap().insert(waiting.clone());
    w.poll(NOW + 6);
    assert_eq!((w.outcome(&waiting), w.outcome(&second)), (json!("success"), json!("running")));
    w.reopen();
    w.poll(NOW + 7);
    assert_eq!(w.outcome(&second), "running");
    w.agent.ended.lock().unwrap().insert(second.clone());
    w.poll(NOW + 8);
    assert_eq!(w.outcome(&second), "success");
    assert_eq!(*w.agent.starts.lock().unwrap(), [waiting, second], "nothing ran twice");
    assert_eq!(w.run(&third, NOW + 9).status, 200);
}

#[test]
fn an_answer_waits_until_the_one_that_works_in_the_project_ends() {
    let w = World::new();
    let (asking, other, third) = (w.create("asks"), w.create("other"), w.create("third"));
    let waiting = w.asks(&asking, NOW + 1);
    let second = w.run(&other, NOW + 3).body["runId"].as_str().unwrap().to_owned();
    assert_eq!(w.answer(&waiting, "yes"), AnswerAdmissionV1::Waits);
    for beat in 4..8 {
        w.poll(NOW + beat);
    }
    assert_eq!((w.given(), w.outcome(&waiting)), (vec![], json!("running")), "both would write in one folder");
    w.agent.ended.lock().unwrap().insert(second.clone());
    w.poll(NOW + 9);
    assert_eq!(w.outcome(&second), "success");
    assert_eq!(w.given(), [(waiting.clone(), "yes".into(), AnswerFate::Live)], "in the beat that saw the other one end");
    assert_eq!(w.run(&third, NOW + 10).status, 409, "it works now");
    w.poll(NOW + 11);
    w.agent.ended.lock().unwrap().insert(waiting.clone());
    w.poll(NOW + 12);
    assert_eq!((w.outcome(&waiting), w.given().len()), (json!("success"), 1), "given once");
    assert_eq!(w.run(&third, NOW + 13).status, 200);
}

#[test]
fn one_that_waits_for_an_answer_itself_holds_back_no_answer() {
    let w = World::new();
    let (asking, forgotten) = (w.create("asks"), w.create("forgotten"));
    let waiting = w.asks(&asking, NOW + 1);
    w.asks(&forgotten, NOW + 3);
    assert_eq!(w.answer(&waiting, "yes"), AnswerAdmissionV1::Goes);
}

#[test]
fn an_answer_that_waits_through_a_restart_is_carried_once() {
    let mut w = World::new();
    let (asking, other) = (w.create("asks"), w.create("other"));
    let waiting = w.asks(&asking, NOW + 1);
    let second = w.run(&other, NOW + 3).body["runId"].as_str().unwrap().to_owned();
    w.answer(&waiting, "yes");
    w.agent.cut.lock().unwrap().insert(waiting.clone());
    w.reopen();
    *w.agent.unreachable.lock().unwrap() = true;
    w.poll(NOW + 4);
    assert_eq!((w.given(), w.outcome(&waiting)), (vec![], json!("running")), "the other one still works, and the answer is kept");
    w.agent.ended.lock().unwrap().insert(second);
    // It cannot be given just now: neither it nor its delivery is dropped.
    w.poll(NOW + 5);
    w.reopen();
    w.poll(NOW + 6);
    assert_eq!((w.given(), w.outcome(&waiting)), (vec![], json!("running")));
    *w.agent.unreachable.lock().unwrap() = false;
    w.poll(NOW + 7);
    w.poll(NOW + 8);
    w.reopen();
    w.poll(NOW + 9);
    assert_eq!(w.given(), [(waiting.clone(), "yes".into(), AnswerFate::Cut)]);
    assert_eq!(w.outcome(&waiting), "failed", "the run the restart cut is settled after its answer went on");
}

/// The app closed after the answer was kept and before its agent had it.
#[test]
fn an_answer_cut_on_its_way_is_carried_after_the_restart() {
    let mut w = World::new();
    let waiting = w.asks(&w.create("asks"), NOW + 1);
    assert_eq!(w.domain.answer_arrives(|lease| lease.run_id == waiting, "q", "yes").unwrap(), AnswerAdmissionV1::Goes);
    w.poll(NOW + 3);
    assert_eq!(w.given(), [], "the one that brought it gives it");
    w.agent.cut.lock().unwrap().insert(waiting.clone());
    w.reopen();
    w.poll(NOW + 4);
    w.poll(NOW + 5);
    assert_eq!(w.given(), [(waiting, "yes".into(), AnswerFate::Cut)]);
}

#[test]
fn an_answer_that_cannot_be_given_holds_back_no_other_automation() {
    let w = World::new();
    let waiting = w.asks(&w.create("Waits"), NOW);
    let works = w.run(&w.create("Works"), NOW + 2).body["runId"].as_str().unwrap().to_owned();
    assert_eq!(w.answer(&waiting, "yes"), AnswerAdmissionV1::Waits);
    *w.agent.unreachable.lock().unwrap() = true;
    w.agent.ended.lock().unwrap().insert(works);
    w.poll(NOW + 3);
    let next = w.run(&w.create("Next"), NOW + 4);
    assert_eq!(next.status, 200, "{}", next.body);
    *w.agent.unreachable.lock().unwrap() = false;
    w.poll(NOW + 5);
    assert!(w.given().is_empty(), "the next one works in the folder now");
    w.agent.ended.lock().unwrap().insert(next.body["runId"].as_str().unwrap().into());
    w.poll(NOW + 6);
    w.poll(NOW + 7);
    assert_eq!(w.given(), [(waiting, "yes".into(), AnswerFate::Live)], "kept until it could be given, then given once");
}

#[test]
fn stop_drops_an_answer_that_waits() {
    let w = World::new();
    let (asking, other, third) = (w.create("asks"), w.create("other"), w.create("third"));
    let waiting = w.asks(&asking, NOW + 1);
    let second = w.run(&other, NOW + 3).body["runId"].as_str().unwrap().to_owned();
    w.answer(&waiting, "yes");
    assert_eq!(w.send("POST", &format!("/{asking}/cancel"), json!({"runId":waiting}), NOW + 4).status, 200);
    w.agent.ended.lock().unwrap().insert(second);
    w.poll(NOW + 5);
    w.agent.ended.lock().unwrap().insert(waiting.clone());
    w.poll(NOW + 6);
    assert_eq!((w.given(), w.agent.cancels.lock().unwrap().clone()), (vec![], vec![waiting]));
    assert_eq!(w.run(&third, NOW + 7).status, 200, "nothing is left of it");
}

/// The answer, the scheduler's beat and the start of another automation come together.
/// Whatever their order, only one of the two works in the folder.
#[test]
fn an_answer_and_a_start_at_the_same_moment_never_both_go() {
    for round in 0..30 {
        let w = World::new();
        let (asking, other) = (w.create("asks"), w.create("other"));
        let waiting = w.asks(&asking, NOW + 1);
        let gate = std::sync::Barrier::new(3);
        // The answer comes a little later each round, so both orders are met.
        let later = || (0..round * 40_000).for_each(|_| std::hint::spin_loop());
        let (turn, started) = std::thread::scope(|s| {
            let answering = s.spawn(|| { gate.wait(); later(); w.answer(&waiting, "yes") });
            let beating = s.spawn(|| { gate.wait(); w.poll(NOW + 3) });
            gate.wait();
            let started = w.run(&other, NOW + 3).status;
            beating.join().unwrap();
            (answering.join().unwrap(), started)
        });
        match (turn, started) {
            (AnswerAdmissionV1::Goes, 409) | (AnswerAdmissionV1::Waits, 200) => {}
            both => panic!("round {round}: {both:?}"),
        }
        let late = w.run(&other, NOW + 4).status;
        assert_eq!(late, 409, "round {round}: one of them works");
    }
}

/// The beat looks at an agent that still waits, and the answer comes before the beat
/// has written what it saw.
#[test]
fn a_look_from_before_the_answer_starts_nothing_beside_it() {
    let w = World::new();
    let (asking, other) = (w.create("asks"), w.create("other"));
    let waiting = w.asks(&asking, NOW + 1);
    let ((looked, seen), (go_on, wait)) = (mpsc::channel(), mpsc::channel());
    *w.agent.look.lock().unwrap() = Some((looked, wait));
    std::thread::scope(|s| {
        s.spawn(|| w.poll(NOW + 3));
        seen.recv().unwrap();
        assert_eq!(w.answer(&waiting, "yes"), AnswerAdmissionV1::Goes);
        let _ = go_on.send(());
    });
    assert!(w.domain.custody_snapshot().unwrap().parked[0].working);
    assert_eq!(w.run(&other, NOW + 4).status, 409);
}
