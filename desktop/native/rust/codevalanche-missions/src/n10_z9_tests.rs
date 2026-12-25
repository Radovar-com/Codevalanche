//! n10 Z9 (automated part): the app closed abruptly at any moment, opened
//! again on the same database and the same runtime, and long accelerated
//! runs with restarts. After each, the project must hold together:
//!
//! - one admission per turn: every agent run the runtime started is a turn
//!   the app knows (no run it lost and starts again, no orphan process);
//! - nothing delivered that was not sent: a message marked delivered to an
//!   agent run is in that run's prompt, in exactly one run;
//! - no false "done": an agent shown idle or done has a run that finished;
//! - nothing left running after Stop;
//! - no own checkout without its agent's card;
//! - the database passes `PRAGMA integrity_check`.
//!
//! The PC proof with real processes stays the live Z9 run on the candidate.

use std::collections::{BTreeMap, BTreeSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::engine::*;
use crate::engine_tests::{args, Fake, WS};
use crate::store_tests::open;
use crate::*;

// ------------------------------------------------------------ the crash port

/// Where the next abrupt close happens: on the `at`-th side-effect call to
/// the host, before the call reaches it or right after it went through.
#[derive(Default)]
struct Plan {
    calls: usize,
    at: Option<usize>,
    after: bool,
    crashes: usize,
    /// Every own checkout the host made, and those it removed.
    worktrees: Vec<String>,
    removed: Vec<String>,
    /// The app closes right after the runtime admitted a run whose key
    /// starts with this (once).
    close_after_start: Option<&'static str>,
}

/// The test host: the engine tests' fake runtime, with an abrupt close
/// injectable at any side-effect call.
#[derive(Clone)]
struct Crashy {
    fake: Fake,
    plan: Arc<Mutex<Plan>>,
}

impl Crashy {
    fn new() -> Self {
        let fake = Fake::default();
        fake.advance_for_tests(1_000_000);
        {
            let mut w = fake.w();
            w.git = true;
            w.steady = true;
            // The failing run is a network failure: restarted once.
            w.classes.insert("boom".into(), FailureClass::Transient);
        }
        Crashy { fake, plan: Arc::default() }
    }

    fn effect<R>(&self, what: &str, f: impl FnOnce() -> R) -> R {
        let (crash, after) = {
            let mut p = self.plan.lock().unwrap();
            p.calls += 1;
            let crash = p.at == Some(p.calls);
            if crash {
                p.at = None;
                p.crashes += 1;
            }
            (crash, p.after)
        };
        if crash && !after {
            panic!("Z9: the app closed before {what}");
        }
        let out = f();
        if crash {
            panic!("Z9: the app closed right after {what}");
        }
        out
    }
}

impl Ports for Crashy {
    fn now_ms(&self) -> i64 {
        self.fake.now_ms()
    }
    fn failure_class(&self, code: &str) -> Option<FailureClass> {
        self.fake.failure_class(code)
    }
    fn create_conversation(&self, project: &Project, title: &str, key: &str) -> MissionsResult<String> {
        self.effect("create_conversation", || self.fake.create_conversation(project, title, key))
    }
    fn create_worktree(&self, project: &Project, conversation_id: &str) -> MissionsResult<String> {
        self.effect("create_worktree", || {
            // As the shell asks since Z9 (`reuseOwn`, proved in the
            // projects crate): the conversation's checkout is found again.
            let path = self.fake.create_worktree(project, conversation_id)?;
            let mut plan = self.plan.lock().unwrap();
            if !plan.worktrees.contains(&path) {
                plan.worktrees.push(path.clone());
            }
            Ok(path)
        })
    }
    fn worktrees_supported(&self, project: &Project) -> bool {
        self.fake.worktrees_supported(project)
    }
    fn repo_choice(&self, project: &Project) -> crate::repo_roots::RepoChoice {
        self.fake.repo_choice(project)
    }
    fn project_place(&self, project: &Project) -> Option<(String, String)> {
        self.fake.project_place(project)
    }
    fn start_base(&self, project: &Project, folder: Option<&str>) -> Option<(String, String)> {
        self.fake.start_base(project, folder)
    }
    fn remove_unchanged_worktree(&self, project: &Project, path: &str) -> bool {
        self.effect("remove_unchanged_worktree", || {
            let gone = self.fake.remove_unchanged_worktree(project, path);
            if gone {
                self.plan.lock().unwrap().removed.push(path.to_owned());
            }
            gone
        })
    }
    fn steady_poll(&self) -> bool {
        self.fake.steady_poll()
    }
    /// As the real runtime admits (`run_id_for(key)`, `admissionKey`): the
    /// same key with the same request is the same run; the same key with
    /// another request is refused.
    fn start_run(&self, project: &Project, start: &RunStart) -> MissionsResult<String> {
        self.effect("start_run", || {
            let known = self.fake.w().started.iter().find(|(_, s)| s.key == start.key).cloned();
            let out = match known {
                Some((run, same)) if same == *start => Ok(run),
                Some(_) => Err(MissionsError::conflict("native_admission_conflict", "this admission key was used for another request")),
                None => self.fake.start_run(project, start),
            };
            let close = {
                let mut p = self.plan.lock().unwrap();
                let hit = p.close_after_start.is_some_and(|k| start.key.starts_with(k)) && out.is_ok();
                if hit {
                    p.close_after_start = None;
                    p.crashes += 1;
                }
                hit
            };
            if close {
                panic!("Z9: the app closed right after the runtime admitted {}", start.key);
            }
            out
        })
    }
    fn owner_cards_changed(&self, workspace_id: &str) {
        self.fake.owner_cards_changed(workspace_id)
    }
    fn lookup_admission(&self, project: &Project, start: &RunStart, hash: &str) -> MissionsResult<Option<String>> {
        self.fake.lookup_admission(project, start, hash)
    }
    fn observe(&self, run_id: &str) -> Option<Observation> {
        self.fake.observe(run_id)
    }
    fn observe_known(&self, run_id: &str) -> Result<Option<Observation>, ()> {
        self.fake.observe_known(run_id)
    }
    fn conversation_admitted(&self, project: &Project, conversation_id: &str) -> Option<bool> {
        self.fake.conversation_admitted(project, conversation_id)
    }
    fn steer(&self, run_id: &str, message: &str) -> bool {
        self.effect("steer", || self.fake.steer(run_id, message))
    }
    fn steer_outcome(&self, run_id: &str, message: &str, intent: &str, reconcile: bool) -> crate::steering::SteerOutcome {
        self.effect("steer_outcome", || self.fake.steer_outcome(run_id, message, intent, reconcile))
    }
    fn cancel(&self, run_id: &str) {
        self.effect("cancel", || self.fake.cancel(run_id))
    }
    fn cancel_for_archive(&self, project: &Project, run_id: &str) {
        self.effect("cancel_for_archive", || self.fake.cancel_for_archive(project, run_id))
    }
    fn post(&self, project: &Project, message_id: &str, body: &str) -> MissionsResult<()> {
        self.effect("post", || self.fake.post(project, message_id, body))
    }
    fn append_memory(&self, project: &Project, file: &str, line: &str) -> MissionsResult<String> {
        self.effect("append_memory", || self.fake.append_memory(project, file, line))
    }
    fn owner_said(&self, project: &Project, message_id: &str) -> Option<String> {
        self.fake.owner_said(project, message_id)
    }
    fn owner_messages(&self, project: &Project, limit: usize) -> MissionsResult<Vec<OwnerSaid>> {
        self.fake.owner_messages(project, limit)
    }
    fn memory_text(&self, project: &Project, file: &str) -> MissionsResult<Option<String>> {
        self.fake.memory_text(project, file)
    }
    fn changed(&self, project: &Project) {
        self.fake.changed(project)
    }
    fn plan_usage(&self) -> Value {
        self.fake.plan_usage()
    }
    fn owner_message(&self, project: &Project) -> Option<OwnerMessage> {
        self.fake.owner_message(project)
    }
    fn read_conversation(&self, project: &Project, conversation_id: &str, limit: usize) -> MissionsResult<Vec<ChatRow>> {
        self.fake.read_conversation(project, conversation_id, limit)
    }
    fn pending_requests(&self, project: &Project, agent: &Agent) -> Option<Vec<Value>> {
        self.fake.pending_requests(project, agent)
    }
    fn owner_queued(&self, project: &Project) -> bool {
        self.fake.owner_queued(project)
    }
    fn committed_since(&self, project: &Project, path: &str, since_ms: i64) -> bool {
        self.fake.committed_since(project, path, since_ms)
    }
    fn turn_snapshot_missing(&self, project: &Project, run_id: &str) -> Option<String> {
        self.fake.turn_snapshot_missing(project, run_id)
    }
    fn files_written(&self, project: &Project, run_id: &str) -> Vec<String> {
        self.fake.files_written(project, run_id)
    }
    fn active_tasks(&self, conversation_id: &str) -> Option<u64> {
        self.fake.active_tasks(conversation_id)
    }
    fn project_folder(&self, project: &Project) -> Option<String> {
        self.fake.project_folder(project)
    }
    fn check_environment(&self, project: &Project) -> Option<Vec<(String, String)>> {
        self.fake.check_environment(project)
    }
    fn agent_commands(&self, run_id: &str) -> Option<Vec<Value>> {
        self.fake.agent_commands(run_id)
    }
    fn models(&self, project: &Project) -> MissionsResult<Vec<Value>> {
        self.fake.models(project)
    }
    fn step_running_ms(&self, run_id: &str) -> Option<i64> {
        self.fake.step_running_ms(run_id)
    }
    fn late_observations(&self, run_id: &str) -> Vec<Value> {
        self.fake.late_observations(run_id)
    }
    fn files_read(&self, project: &Project, run_id: &str) -> Option<Vec<String>> {
        self.fake.files_read(project, run_id)
    }
    fn resolve_model(&self, project: &Project, model: &str, effort: Option<&str>) -> MissionsResult<Value> {
        self.fake.resolve_model(project, model, effort)
    }
}

// ------------------------------------------------------------ the app

/// The app as the shell runs it: runs start on the poll, polls on the beat.
fn app(dir: &tempfile::TempDir, host: &Crashy) -> Missions {
    let m = Missions::new(open(dir), Arc::new(host.clone()));
    m.set_launch_on_poll(true);
    m
}

fn first_owner_turn(m: &Missions) {
    m.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_1".into(),
        model_id: Some("anthropic/claude".into()),
        words: "Build the shop, in three parts.".into(),
        by_missions: false,
    })
    .unwrap();
}

/// The app, open or closed abruptly (then opened again on the next step).
struct Session<'a> {
    dir: &'a tempfile::TempDir,
    host: Crashy,
    app: Option<Missions>,
    reopens: usize,
}

impl<'a> Session<'a> {
    fn new(dir: &'a tempfile::TempDir, host: Crashy) -> Self {
        let app = app(dir, &host);
        Session { dir, host, app: Some(app), reopens: 0 }
    }

    /// Runs `step` on the open app. An abrupt close inside it drops the app
    /// with whatever it had half done; the next step opens it again.
    fn step(&mut self, step: impl FnOnce(&Missions)) {
        if self.app.is_none() {
            self.app = Some(app(self.dir, &self.host));
            self.reopens += 1;
        }
        let m = self.app.as_ref().unwrap();
        if catch_unwind(AssertUnwindSafe(|| step(m))).is_err() {
            self.app = None;
        }
    }

    fn m(&mut self) -> &Missions {
        if self.app.is_none() {
            self.app = Some(app(self.dir, &self.host));
            self.reopens += 1;
        }
        self.app.as_ref().unwrap()
    }
}

fn agent_named(m: &Missions, title: &str) -> Option<Agent> {
    m.store.agents(WS).unwrap().into_iter().find(|a| a.title == title)
}

/// The runtime moves on: each run ends some polls after it started. The
/// first run of an agent named in `fail_first` fails instead.
struct Runtime {
    born: BTreeMap<String, usize>,
    fail_first: BTreeSet<String>,
    failed: BTreeSet<String>,
}

impl Runtime {
    fn new(fail_first: &[&str]) -> Self {
        Runtime { born: BTreeMap::new(), fail_first: fail_first.iter().map(|s| s.to_string()).collect(), failed: BTreeSet::new() }
    }

    fn advance(&mut self, host: &Crashy, round: usize, agent_life: usize) {
        let started: Vec<(String, RunStart)> = host.fake.w().started.clone();
        for (run, start) in started {
            let born = *self.born.entry(run.clone()).or_insert(round);
            let phase = host.fake.w().runs.get(&run).map(|o| o.phase);
            if phase != Some(Phase::Running) {
                continue;
            }
            let life = if start.role == Role::Coordinator { 1 } else { agent_life };
            if round < born + life {
                continue;
            }
            let title = conversation_title(host, &start.conversation_id);
            if start.role == Role::Agent && title.as_deref().is_some_and(|t| self.fail_first.contains(t)) && self.failed.insert(title.unwrap()) {
                let seq = host.fake.w().runs.get(&run).map_or(1, |o| o.seq + 1);
                host.fake.set(&run, Phase::Failed, "", seq);
            } else {
                host.fake.finish(&run);
            }
        }
    }
}

/// The agent title of a conversation, from the first start in it: its
/// prompt carries the agent's instructions, which end with "(Task N)".
fn conversation_title(host: &Crashy, conversation_id: &str) -> Option<String> {
    let w = host.fake.w();
    let prompt = w.started.iter().find(|(_, s)| s.conversation_id == conversation_id && s.role == Role::Agent)?.1.prompt.clone();
    (0..64).map(|n| format!("Task {n}")).find(|t| prompt.contains(&format!("({t})")))
}

const TICK_MS: i64 = 2_000;

fn tick(m: &Missions, host: &Crashy) {
    host.fake.advance_for_tests(TICK_MS);
    m.tick(WS).unwrap();
}

/// The scripted project: three agents (one in its own checkout), a run
/// that fails once, the owner's messages, a Stop, a follow-up turn.
const FOLLOW_UP_0: &str = "Z9 follow-up for part 0: keep the ț and the 日本語.";
const FOLLOW_UP_1: &str = "Z9 follow-up for part 1, after its restart.";

fn scripted(s: &mut Session, runtime: &mut Runtime, rounds: usize) {
    for round in 0..rounds {
        let host = s.host.clone();
        runtime.advance(&host, round, 3);
        match round {
            0 => s.step(|m| first_owner_turn(m)),
            1 => s.step(|m| {
                let agents = json!({"agents": [
                    {"title": "Task 0", "instructions": "Do part 0 (Task 0)."},
                    {"title": "Task 1", "instructions": "Do part 1 (Task 1).", "isolation": "worktree"},
                    {"title": "Task 2", "instructions": "Do part 2 (Task 2)."},
                ]});
                let out = tools::call(m, WS, "z9_call_1", "missions_start_agents", &args(agents));
                assert!(out.get("error").is_none() || out["error"].is_null(), "{out}");
            }),
            6 => s.step(|m| {
                if let Some(a) = agent_named(m, "Task 0") {
                    let _ = m.message_agent(WS, &a.agent_id, FOLLOW_UP_0, false);
                }
            }),
            9 => s.step(|m| {
                if let Some(a) = agent_named(m, "Task 2") {
                    let _ = m.stop_agent(WS, &a.agent_id, true);
                }
            }),
            12 => s.step(|m| {
                if let Some(a) = agent_named(m, "Task 1") {
                    let _ = m.message_agent(WS, &a.agent_id, FOLLOW_UP_1, false);
                }
            }),
            _ => {}
        }
        if round > 0 {
            s.step(|m| tick(m, &host));
        }
    }
}

// ------------------------------------------------------------ the invariants

fn all_agent_turns(m: &Missions) -> Vec<crate::turns::TurnRecord> {
    let mut out = vec![];
    for a in m.store.agents(WS).unwrap() {
        out.extend(m.store.agent_turns(WS, &a.agent_id).unwrap());
    }
    out
}

/// Check the invariants and count distinct agents the runtime actually started.
fn holds(m: &Missions, host: &Crashy, why: &str) -> usize {
    let started: Vec<(String, RunStart)> = host.fake.w().started.clone();
    let runs = host.fake.w().runs.clone();
    let agents = m.store.agents(WS).unwrap();
    let turns = all_agent_turns(m);
    let turn_runs: BTreeMap<_, _> = turns.iter().map(|t| (t.run_id.as_str(), t.agent_id.as_str())).collect();
    let conversations: BTreeMap<_, _> = agents.iter().map(|a| (a.agent_id.as_str(), a.conversation_id.as_str())).collect();
    let mut admitted = BTreeSet::new();

    // One admission per turn, and no run the app does not know.
    let mut keys = BTreeSet::new();
    for (run, start) in started.iter().filter(|(_, s)| s.role == Role::Agent) {
        assert!(keys.insert(start.key.clone()), "{why}: two admissions for one start key {}", start.key);
        assert!(turn_runs.contains_key(run.as_str()), "{why}: the runtime runs {run} ({}) but the app has no turn for it; agents {:?}; turns {:?}",
            start.key,
            agents.iter().map(|a| (a.title.as_str(), a.state, a.run_id.as_deref(), a.waiting_reason.as_deref())).collect::<Vec<_>>(),
            turns.iter().map(|t| (t.agent_id.as_str(), t.run_id.as_str(), t.origin, t.end)).collect::<Vec<_>>());
        // A follow-up or restart has a fresh run ID but still belongs to the same agent.
        let id = turn_runs[run.as_str()];
        if conversations.get(id).copied() == Some(start.conversation_id.as_str()) {
            admitted.insert(id);
        }
    }
    let mut seen = BTreeSet::new();
    for t in &turns {
        assert!(seen.insert(t.run_id.clone()), "{why}: run {} is two turns", t.run_id);
    }

    // Nothing marked delivered that was not sent, and sent once.
    for a in &agents {
        for item in m.store.delivered_to(WS, &a.agent_id).unwrap() {
            let Some(run) = item.delivered_run_id.as_deref() else { continue };
            if !run.starts_with("run_") {
                continue;
            }
            let carriers: Vec<&str> = started
                .iter()
                .filter(|(_, s)| s.role == Role::Agent && s.prompt.contains(item.body.as_str()))
                .map(|(r, _)| r.as_str())
                .collect();
            assert!(carriers.contains(&run), "{why}: message {} marked delivered by {run}, which never carried it ({carriers:?})", item.id);
        }
    }
    for text in [FOLLOW_UP_0, FOLLOW_UP_1] {
        let n = started.iter().filter(|(_, s)| s.role == Role::Agent && s.prompt.contains(text)).count();
        assert!(n <= 1, "{why}: the owner's message went to {n} runs");
    }

    // No false "done".
    for a in &agents {
        if matches!(a.state, AgentState::Idle | AgentState::Done) {
            let run = a.run_id.as_deref().unwrap_or_else(|| panic!("{why}: {} is {:?} without a run", a.title, a.state));
            let phase = runs.get(run).map(|o| o.phase);
            assert_eq!(phase, Some(Phase::Finished), "{why}: {} shows {:?} but its run {run} is {phase:?}", a.title, a.state);
        }
    }

    // Nothing left running after Stop.
    for a in agents.iter().filter(|a| a.state == AgentState::Cancelled) {
        for t in turns.iter().filter(|t| t.agent_id == a.agent_id) {
            let phase = runs.get(&t.run_id).map(|o| o.phase);
            assert_ne!(phase, Some(Phase::Running), "{why}: {} was stopped but its run {} still runs", a.title, t.run_id);
        }
    }

    // No own checkout without its agent's card.
    let plan = host.plan.lock().unwrap();
    for path in plan.worktrees.iter().filter(|p| !plan.removed.contains(p)) {
        assert!(
            agents.iter().any(|a| a.worktree_path.as_deref() == Some(path.as_str())),
            "{why}: the checkout {path} has no agent card ({:?}; made {:?})",
            agents.iter().map(|a| (a.title.as_str(), a.state, a.worktree_path.as_deref(), a.conversation_id.as_str())).collect::<Vec<_>>(),
            plan.worktrees
        );
    }
    drop(plan);

    let problems = m.store.database().integrity_check().unwrap();
    assert!(problems.is_empty(), "{why}: integrity_check: {problems:?}");
    admitted.len()
}

/// After the script, the project settles: each agent ends its work.
fn settled(m: &Missions, host: &Crashy, runtime: &mut Runtime, why: &str) {
    for round in 100..160 {
        runtime.advance(host, round, 1);
        tick(m, host);
    }
    for a in m.store.agents(WS).unwrap() {
        assert!(
            !matches!(a.state, AgentState::Queued | AgentState::Starting | AgentState::Working),
            "{why}: {} is still {:?} ({:?}) after the project settled",
            a.title,
            a.state,
            a.waiting_reason
        );
    }
}

/// How many side-effect calls the script makes with no abrupt close.
fn calibrate() -> usize {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Session::new(&dir, Crashy::new());
    let mut runtime = Runtime::new(&["Task 1"]);
    scripted(&mut s, &mut runtime, 24);
    let calls = s.host.plan.lock().unwrap().calls;
    let host = s.host.clone();
    let m = s.m();
    holds(m, &host, "no abrupt close");
    calls
}

fn closed_at(at: usize, after: bool) {
    let why = format!("closed {} side-effect call {at}", if after { "right after" } else { "before" });
    let dir = tempfile::tempdir().unwrap();
    let host = Crashy::new();
    {
        let mut p = host.plan.lock().unwrap();
        p.at = Some(at);
        p.after = after;
    }
    let mut s = Session::new(&dir, host);
    let mut runtime = Runtime::new(&["Task 1"]);
    scripted(&mut s, &mut runtime, 24);
    let host = s.host.clone();
    assert_eq!(host.plan.lock().unwrap().crashes, 1, "{why}: the close happened");
    let m = s.m();
    holds(m, &host, &why);
    settled(m, &host, &mut runtime, &why);
    holds(m, &host, &format!("{why}, settled"));
}

// ------------------------------------------------------------ the tests

#[test]
fn n10_z9_01_the_scripted_project_holds_together_without_a_close() {
    let calls = calibrate();
    assert!(calls >= 10, "the script reaches the host ({calls} side-effect calls)");
}

#[test]
fn n10_z9_02_an_abrupt_close_before_any_side_effect_leaves_a_whole_project() {
    let calls = calibrate();
    for at in 1..=calls {
        closed_at(at, false);
    }
}

#[test]
fn n10_z9_03_an_abrupt_close_right_after_any_side_effect_leaves_a_whole_project() {
    let calls = calibrate();
    for at in 1..=calls {
        closed_at(at, true);
    }
}

/// The app closes right after the runtime admitted an agent's restart (its
/// run was cut off), and the owner writes to the agent before the app opens
/// again. The admitted restart becomes the agent's run: no second
/// admission, no "could not start", and the owner's message waits for the
/// next turn (SOL-F-01 does this for a first start and a follow-up).
#[test]
fn n10_z9_04_a_restart_admitted_just_before_the_app_closed_is_taken_up_and_a_later_message_waits() {
    let dir = tempfile::tempdir().unwrap();
    let host = Crashy::new();
    host.plan.lock().unwrap().close_after_start = Some("missions-restart:");
    let mut s = Session::new(&dir, host.clone());
    let mut runtime = Runtime::new(&["Task 1"]);
    s.step(|m| first_owner_turn(m));
    s.step(|m| {
        let agents = json!({"agents": [{"title": "Task 1", "instructions": "Do part 1 (Task 1)."}]});
        tools::call(m, WS, "z9_call_4", "missions_start_agents", &args(agents));
    });
    let mut round = 1;
    while host.plan.lock().unwrap().crashes == 0 && round < 40 {
        runtime.advance(&host, round, 3);
        s.step(|m| tick(m, &host));
        round += 1;
    }
    assert_eq!(host.plan.lock().unwrap().crashes, 1, "the app closed after the restart's admission");
    let restart: Vec<String> = host.fake.w().started.iter().filter(|(_, st)| st.key.starts_with("missions-restart:")).map(|(r, _)| r.clone()).collect();
    assert_eq!(restart.len(), 1);
    // The owner writes while the app is closed (the message is in the
    // database before the poll sees the admitted run).
    let m = s.m();
    let agent = agent_named(m, "Task 1").unwrap();
    m.message_agent(WS, &agent.agent_id, "Z9 written while the app was closed", false).unwrap();
    tick(m, &host);
    tick(m, &host);
    let agent = agent_named(m, "Task 1").unwrap();
    assert_eq!(agent.state, AgentState::Working, "{agent:?}");
    assert_eq!(agent.run_id.as_deref(), Some(restart[0].as_str()), "the admitted restart is its run");
    let restarts = host.fake.w().started.iter().filter(|(_, st)| st.key.starts_with("missions-restart:")).count();
    assert_eq!(restarts, 1, "no second admission");
    let pending = m.store.pending_inbox(WS, &agent.agent_id).unwrap();
    assert_eq!(pending.len(), 1, "the message waits for the next turn");
    holds(m, &host, "restart admitted before the close");
    host.fake.finish(&restart[0]);
    for _ in 0..4 {
        tick(m, &host);
    }
    let later: Vec<(String, RunStart)> = host.fake.w().started.iter().filter(|(_, st)| st.prompt.contains("Z9 written while the app was closed")).cloned().collect();
    assert_eq!(later.len(), 1, "the message went in exactly one next turn");
    holds(m, &host, "restart admitted before the close, next turn");
}

// ------------------------------------------------------------ the long run

/// A small fixed-seed generator: the same long run every time.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
}

/// The task number in an agent's instructions ("... (Task 17).").
fn task_of(prompt: &str) -> Option<u64> {
    let at = prompt.find("(Task ")? + "(Task ".len();
    prompt[at..].chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()
}

const PUSH_REFUSED: &str = "git push: ! [remote rejected] main -> main (protected branch hook declined)";

/// The runtime of the long run: each run lives a random number of polls;
/// some agent runs fail (a network failure: restarted once); one run, after
/// `refuse_push_from`, ends saying its push was refused by the remote.
struct SoakRuntime {
    life: BTreeMap<String, usize>,
    rng: Rng,
    refuse_push_from: usize,
    refused_push: Option<String>,
}

impl SoakRuntime {
    fn advance(&mut self, host: &Crashy, round: usize) {
        let started: Vec<(String, RunStart)> = host.fake.w().started.clone();
        for (run, start) in started {
            if !self.life.contains_key(&run) {
                let life = if start.role == Role::Coordinator { 1 } else { 2 + self.rng.below(19) as usize };
                self.life.insert(run.clone(), round + life);
            }
            if host.fake.w().runs.get(&run).map(|o| o.phase) != Some(Phase::Running) || round < self.life[&run] {
                continue;
            }
            let seq = host.fake.w().runs.get(&run).map_or(1, |o| o.seq + 1);
            if start.role == Role::Agent && self.refused_push.is_none() && round >= self.refuse_push_from {
                self.refused_push = Some(run.clone());
                host.fake.set(&run, Phase::Finished, &format!("Committed. {PUSH_REFUSED}"), seq);
            } else if start.role == Role::Agent && self.rng.chance(8) {
                host.fake.set(&run, Phase::Failed, "", seq);
            } else {
                host.fake.finish(&run);
            }
        }
    }
}

fn total_rows(m: &Missions) -> usize {
    m.memory_rows().iter().map(|(_, n)| n).sum()
}

/// Every event written for the coordinator is delivered to a wake the
/// runtime started (or handled under a named tag), or still queued.
fn events_accounted(m: &Missions, host: &Crashy, why: &str) -> (usize, usize) {
    let wakes: BTreeSet<String> = host.fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(r, _)| r.clone()).collect();
    let delivered = m.store.delivered_to(WS, COORDINATOR).unwrap();
    let queued = m.store.pending_inbox(WS, COORDINATOR).unwrap();
    let written: i64 = m.store.read(|c| c.query_row("SELECT COUNT(*) FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2", [WS, COORDINATOR], |r| r.get(0))).unwrap();
    assert_eq!(written as usize, delivered.len() + queued.len(), "{why}: events written = delivered + queued");
    for item in &delivered {
        let run = item.delivered_run_id.as_deref().unwrap_or("");
        assert!(
            wakes.contains(run) || !run.starts_with("run_"),
            "{why}: event {} marked delivered by {run}, a wake the runtime never started",
            item.id
        );
    }
    (delivered.len(), queued.len())
}

/// Z9.1 / Z9.3 in fast time: 8 hours of a project on the test runtime (a
/// poll every 30 s), agents started all along, failures and restarts,
/// owner messages, two planned restarts of the app and two abrupt closes,
/// a Stop, a push the remote refused, a check command that fails. At the
/// end: no false "done", events written = delivered + queued, nothing
/// running after Stop, the engine's memory bounded, no checkout without
/// its card, the database whole.
#[test]
fn n10_z9_05_eight_hours_in_fast_time_hold_together() {
    const POLL_MS: i64 = 30_000;
    const ROUNDS: usize = (8 * 3_600_000 / POLL_MS) as usize;
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = crate::engine_tests::n10_s1_tests::repo(dir.path());
    let host = Crashy::new();
    {
        let mut w = host.fake.w();
        // The app polls on its steady beat; the fast clock jumps between polls.
        w.steady = false;
        w.folder = Some(main.display().to_string());
    }
    let mut s = Session::new(&dir, host.clone());
    s.step(|m| first_owner_turn(m));
    let mut runtime = SoakRuntime { life: BTreeMap::new(), rng: Rng(0x5eed_2026_1115), refuse_push_from: ROUNDS / 2, refused_push: None };
    let mut rng = Rng(0x0dd_ba11);
    let (mut tasks, mut messages, mut closes) = (0u64, 0u64, 0usize);
    let mut stopped = None;
    let mut failed_check = None;
    let (mut planned, mut sample) = (0usize, None);
    for round in 1..=ROUNDS {
        runtime.advance(&host, round);
        host.fake.advance_for_tests(POLL_MS - TICK_MS);
        // Two planned restarts of the app (hours 2 and 5).
        if round == ROUNDS / 4 || round == ROUNDS * 5 / 8 {
            s.app = None;
            planned += 1;
        }
        // Two abrupt closes at a random side-effect call (hours 1 and 6).
        if round == ROUNDS / 8 || round == ROUNDS * 3 / 4 {
            let mut p = host.plan.lock().unwrap();
            p.at = Some(p.calls + 1 + rng.below(6) as usize);
            p.after = rng.chance(50);
        }
        let active = s.m().store.agents(WS).unwrap().iter().filter(|a| matches!(a.state, AgentState::Queued | AgentState::Starting | AgentState::Working)).count();
        if active < 4 && rng.chance(20) {
            let n = 1 + rng.below(2);
            let agents: Vec<Value> = (0..n)
                .map(|i| json!({"title": format!("Task {}", tasks + i), "instructions": format!("Do it (Task {}).", tasks + i)}))
                .collect();
            tasks += n;
            let call = format!("soak_call_{round}");
            s.step(|m| {
                tools::call(m, WS, &call, "missions_start_agents", &args(json!({"agents": agents})));
            });
        }
        if rng.chance(4) {
            let text = format!("Z9 soak message {messages}: ț 日本語");
            messages += 1;
            let pick = rng.next() as usize;
            s.step(|m| {
                let open: Vec<Agent> = m.store.agents(WS).unwrap().into_iter().filter(|a| !matches!(a.state, AgentState::Cancelled | AgentState::Failed)).collect();
                if !open.is_empty() {
                    let _ = m.message_agent(WS, &open[pick % open.len()].agent_id, &text, false);
                }
            });
        }
        // The owner stops a working agent (hour 3).
        if round >= ROUNDS * 3 / 8 && stopped.is_none() {
            s.step(|m| {
                if let Some(a) = m.store.agents(WS).unwrap().into_iter().find(|a| a.state == AgentState::Working) {
                    m.stop_agent(WS, &a.agent_id, true).unwrap();
                    stopped = Some(a.agent_id);
                }
            });
        }
        // A check command that fails (hour 7).
        if round >= ROUNDS * 7 / 8 && failed_check.is_none() {
            s.step(|m| {
                if let Some(a) = m.store.agents(WS).unwrap().into_iter().find(|a| a.state == AgentState::Idle && a.worktree_path.is_none()) {
                    let answer = tools::call(m, WS, "soak_check", "missions_verify_agent", &args(json!({
                        "agent": a.agent_id, "outcome": "passed", "note": "Ran the project's check.", "covers": "The project's tests pass.",
                        "check": {"kind": "command", "command": "exit 1", "protectedPaths": ["tests/"]}})));
                    failed_check = Some((a.agent_id, answer));
                }
            });
        }
        let h = host.clone();
        s.step(|m| tick(m, &h));
        if s.app.is_none() {
            closes += 1;
        }
        // The engine's memory, after the last restart: at hour 5.5 and at the end.
        if round == ROUNDS * 11 / 16 {
            sample = Some(total_rows(s.m()));
        }
    }
    let host = s.host.clone();
    let m = s.m();
    let end_rows = total_rows(m);
    let at_start = sample.unwrap();
    assert!(
        end_rows as f64 <= 1.5 * at_start as f64 + 8.0,
        "the engine's memory grew from {at_start} to {end_rows} rows: {:?}",
        m.memory_rows()
    );
    assert_eq!(planned, 2);
    assert!(closes >= 2, "the two abrupt closes happened ({closes})");
    assert!(tasks >= 20, "the long run kept starting agents ({tasks})");
    assert!(stopped.is_some(), "a Stop happened");
    let (agent, answer) = failed_check.expect("a check command ran");
    assert_eq!(answer["check"]["outcome"], "failed", "{answer}");
    assert!(crate::store::MissionsStore::agent_checks(&m.store, WS, &agent).unwrap().last().is_some_and(|c| c.outcome == "failed"));
    // The refused push is the agent's own (its CLI's), told as it was said.
    let refused = runtime.refused_push.clone().expect("a push was refused");
    let told = host.fake.w().started.iter().any(|(_, st)| st.role == Role::Coordinator && st.prompt.contains("remote rejected"));
    assert!(told, "the coordinator was told the remote refused the push ({refused})");
    let started_agents = holds(m, &host, "after 8 hours");
    assert!(started_agents >= 20, "only {started_agents} distinct agents started for {tasks} requested tasks");
    let (delivered, queued) = events_accounted(m, &host, "after 8 hours");
    assert!(delivered > 20, "the coordinator was woken all along ({delivered} delivered, {queued} queued)");
    // Stop everything: nothing of the agents runs afterwards.
    for a in m.store.agents(WS).unwrap() {
        if matches!(a.state, AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting) {
            m.stop_agent(WS, &a.agent_id, true).unwrap();
        }
    }
    for _ in 0..5 {
        tick(m, &host);
    }
    let running: Vec<String> = {
        let w = host.fake.w();
        w.started.iter()
            .filter(|(r, st)| st.role == Role::Agent && w.runs.get(r).is_some_and(|o| o.phase == Phase::Running))
            .map(|(r, _)| r.clone())
            .collect()
    };
    assert!(running.is_empty(), "agent runs still running after Stop: {running:?}");
    holds(m, &host, "after 8 hours and Stop");
    events_accounted(m, &host, "after 8 hours and Stop");
}

const RESUME_HEAD: &str = "State of the project from the app (you were away a while or the app restarted)";

/// Z9.4 in fast time: the app is closed with an agent working, the PC off
/// for 9 hours (the CLI's process is gone), then the app opens again. The
/// unfinished turn starts again once, in the same conversation; the agent
/// that had finished is not started again; the coordinator's first wake
/// carries the app's resume summary, once; nothing told twice.
#[test]
fn n10_z9_06_the_next_day_unfinished_work_resumes_once_with_one_summary() {
    let dir = tempfile::tempdir().unwrap();
    let host = Crashy::new();
    let mut s = Session::new(&dir, host.clone());
    s.step(|m| first_owner_turn(m));
    s.step(|m| {
        let agents = json!({"agents": [
            {"title": "Task 0", "instructions": "Do part 0 (Task 0)."},
            {"title": "Task 1", "instructions": "Do part 1 (Task 1)."},
        ]});
        tools::call(m, WS, "z9_call_6", "missions_start_agents", &args(agents));
    });
    let run_of = |s: &mut Session, title: &str| agent_named(s.m(), title).and_then(|a| a.run_id).unwrap();
    for _ in 0..3 {
        let h = host.clone();
        s.step(|m| tick(m, &h));
    }
    let (first, second) = (run_of(&mut s, "Task 0"), run_of(&mut s, "Task 1"));
    // Task 0 ends. Its result waits for a decision to wake the coordinator.
    host.fake.finish(&first);
    s.step(|m| {
        let h = host.clone();
        tick(m, &h);
        let agent = agent_named(m, "Task 0").unwrap();
        m.store.push_event(WS, &agent.agent_id, "A file conflict needs a decision.", crate::model::EventKind::FileConflict).unwrap();
    });
    for _ in 0..60 {
        let h = host.clone();
        s.step(|m| tick(m, &h));
        let wakes: Vec<String> = host.fake.w().started.iter().filter(|(_, st)| st.role == Role::Coordinator).map(|(r, _)| r.clone()).collect();
        for w in wakes {
            if host.fake.w().runs.get(&w).is_some_and(|o| o.phase == Phase::Running) {
                host.fake.finish(&w);
            }
        }
    }
    assert_eq!(agent_named(s.m(), "Task 0").unwrap().state, AgentState::Idle);
    assert_eq!(agent_named(s.m(), "Task 1").unwrap().state, AgentState::Working);
    let starts_before = host.fake.w().started.len();
    let wakes_before = host.fake.w().started.iter().filter(|(_, st)| st.role == Role::Coordinator).count();
    assert!(wakes_before >= 1);

    // The app closes; the PC is off for 9 hours; Task 1's CLI died with it.
    s.app = None;
    host.fake.advance_for_tests(9 * 3_600_000);
    host.fake.set(&second, Phase::Interrupted, "", 3);

    let mut runtime = Runtime::new(&[]);
    for round in 0..12 {
        runtime.advance(&host, 1_000 + round, 3);
        let h = host.clone();
        s.step(|m| tick(m, &h));
    }
    let after: Vec<(String, RunStart)> = host.fake.w().started[starts_before..].to_vec();
    let agent_runs: Vec<&(String, RunStart)> = after.iter().filter(|(_, st)| st.role == Role::Agent).collect();
    assert_eq!(agent_runs.len(), 1, "one start of unfinished work: {:?}", agent_runs.iter().map(|(_, st)| &st.key).collect::<Vec<_>>());
    assert!(agent_runs[0].1.key.starts_with("missions-restart:"), "{}", agent_runs[0].1.key);
    assert!(agent_runs[0].1.prompt.contains("Do part 1 (Task 1)."), "Task 1 is the one taken up again");
    assert_eq!(agent_runs[0].1.conversation_id, agent_named(s.m(), "Task 1").unwrap().conversation_id, "in the same conversation");
    let wakes: Vec<&(String, RunStart)> = after.iter().filter(|(_, st)| st.role == Role::Coordinator).collect();
    assert!(!wakes.is_empty(), "the coordinator was woken after the restart");
    assert!(wakes[0].1.prompt.contains(RESUME_HEAD), "the first wake carries the summary: {}", wakes[0].1.prompt);
    let summaries = wakes.iter().filter(|(_, st)| st.prompt.contains(RESUME_HEAD)).count();
    assert_eq!(summaries, 1, "the summary comes once");
    // Its answer is not told again. What may come (C-4 p11, D1): one
    // reminder, under Task 0's name, that it still waits for its check.
    assert!(
        !wakes.iter().any(|(_, st)| st.prompt.contains("Agent \"Task 0\" (id ") || st.prompt.contains("\"Task 0\" finished its turn")),
        "Task 0's result, told yesterday, is not told again"
    );
    // D1.8's reminder is once per agent and turn: over both days (the
    // first wakes ran within 10 minutes of Task 0's end, so none came then).
    let all = host.fake.w().started.clone();
    let reminded = |st: &RunStart| st.prompt.contains("\"Task 0\" ended ") && st.prompt.contains("waits for its check");
    assert!(!all[..starts_before].iter().any(|(_, st)| reminded(st)), "not told before the restart");
    let reminders = all.iter().filter(|(_, st)| st.role == Role::Coordinator && reminded(st)).count();
    assert!(reminders <= 1, "the check reminder for Task 0 comes at most once over both days: {reminders}");
    let host = s.host.clone();
    let m = s.m();
    assert_eq!(agent_named(m, "Task 1").unwrap().state, AgentState::Idle, "the resumed turn ended");
    holds(m, &host, "the next day");
    events_accounted(m, &host, "the next day");
}

/// Z9.4, the evening case: the owner's first message, the coordinator
/// starts the agents in that turn, and the app is closed for the night
/// while that turn still runs (it ends with the app closed). The next day
/// the coordinator's first wake still carries the resume summary.
#[test]
fn n10_z9_07_the_next_day_after_closing_during_the_first_coordinator_turn_the_summary_comes() {
    let dir = tempfile::tempdir().unwrap();
    let host = Crashy::new();
    let mut s = Session::new(&dir, host.clone());
    s.step(|m| first_owner_turn(m));
    host.fake.set("run_coord_1", Phase::Running, "", 1);
    s.step(|m| {
        let agents = json!({"agents": [{"title": "Task 1", "instructions": "Do part 1 (Task 1)."}]});
        tools::call(m, WS, "z9_call_7", "missions_start_agents", &args(agents));
    });
    for _ in 0..3 {
        let h = host.clone();
        s.step(|m| tick(m, &h));
    }
    let run = agent_named(s.m(), "Task 1").and_then(|a| a.run_id).unwrap();
    let starts_before = host.fake.w().started.len();
    // Closed for the night while the coordinator's turn and the agent run.
    s.app = None;
    host.fake.finish("run_coord_1");
    host.fake.advance_for_tests(9 * 3_600_000);
    host.fake.set(&run, Phase::Interrupted, "", 3);
    let mut runtime = Runtime::new(&[]);
    for round in 0..12 {
        runtime.advance(&host, 1_000 + round, 3);
        let h = host.clone();
        s.step(|m| tick(m, &h));
    }
    let wakes: Vec<(String, RunStart)> = host.fake.w().started[starts_before..].iter().filter(|(_, st)| st.role == Role::Coordinator).cloned().collect();
    assert!(!wakes.is_empty(), "the coordinator was woken");
    assert!(wakes[0].1.prompt.contains(RESUME_HEAD), "the first wake of the day carries the summary: {}", wakes[0].1.prompt);
    let host = s.host.clone();
    holds(s.m(), &host, "the next day after closing during the first turn");
}

/// RV5 N1: the runtime cannot be asked whether it already admitted a start
/// that the app closed on (its lookup keeps failing). The agent does not
/// wait without end: after a few polls the start is sent again (the
/// runtime's own key keeps it one run), and the coordinator is told so,
/// once. For a first start and for a restart.
fn lookup_keeps_failing(close_after: &'static str, fail_first: &[&str]) {
    let dir = tempfile::tempdir().unwrap();
    let host = Crashy::new();
    host.plan.lock().unwrap().close_after_start = Some(close_after);
    let mut s = Session::new(&dir, host.clone());
    let mut runtime = Runtime::new(fail_first);
    s.step(|m| first_owner_turn(m));
    s.step(|m| {
        let agents = json!({"agents": [{"title": "Task 1", "instructions": "Do part 1 (Task 1)."}]});
        tools::call(m, WS, "z9_call_8", "missions_start_agents", &args(agents));
    });
    let mut round = 1;
    while host.plan.lock().unwrap().crashes == 0 && round < 40 {
        runtime.advance(&host, round, 3);
        s.step(|m| tick(m, &host));
        round += 1;
    }
    assert_eq!(host.plan.lock().unwrap().crashes, 1, "the app closed after the admission");
    let admitted = host.fake.w().started.iter().filter(|(_, st)| st.key.starts_with(close_after)).count();
    host.fake.w().agent_lookup_fails = true;
    let m = s.m();
    for _ in 0..12 {
        tick(m, &host);
    }
    let agent = agent_named(m, "Task 1").unwrap();
    assert_eq!(agent.state, AgentState::Working, "the agent does not wait without end: {agent:?}");
    let again = host.fake.w().started.iter().filter(|(_, st)| st.key.starts_with(close_after)).count();
    assert_eq!(again, admitted, "the runtime's key kept it one run");
    let told: Vec<String> = m.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().chain(m.store.delivered_to(WS, COORDINATOR).unwrap())
        .map(|i| i.body).filter(|b| b.contains("could not ask the runtime")).collect();
    assert_eq!(told.len(), 1, "the coordinator is told once: {told:?}");
    holds(m, &host, "lookup keeps failing");
}

#[test]
fn n10_z9_08_a_first_start_whose_admission_cannot_be_looked_up_is_sent_again_and_said() {
    lookup_keeps_failing("missions:", &[]);
}

#[test]
fn n10_z9_09_a_restart_whose_admission_cannot_be_looked_up_is_sent_again_and_said() {
    lookup_keeps_failing("missions-restart:", &["Task 1"]);
}
