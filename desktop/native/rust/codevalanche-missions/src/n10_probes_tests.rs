//! n10 probe-suite harness (MANDAT-FINAL T0, step 1), ported unchanged from
//! the frozen `claude/n10-T0` branch (1129919d4, patch 0001-0003) for the
//! T0.8 money guards in `n10_guard_tests`: one fake project, fake agents and
//! a fake clock. The probes themselves live on the tip under their own names
//! (`tests/sol_g_history.rs`, Z9); only the shared helpers are here.


#![allow(dead_code)]

use serde_json::Value;

use crate::engine::{Phase, Role};
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::model::{Agent, AgentState};
use crate::{tools, Missions};

// ---------------------------------------------------------------------------
// Shared helpers: fake project, fake agent, fake clock, real git (T0 step 1).
// ---------------------------------------------------------------------------

/// Fails a probe that the named package has not closed yet. The message
/// carries the problem number and the package id, as T0.3 and T0-T5 require:
/// `n10 red: #17 (A1) - <what is missing>`.
#[track_caller]
pub(crate) fn red(problem: &str, package: &str, what: &str) -> ! {
    panic!("n10 red: {problem} ({package}) - {what}")
}

/// Asserts a probe condition; on failure the message names the problem and
/// the package, like [`red`].
#[track_caller]
pub(crate) fn probe(ok: bool, problem: &str, package: &str, what: &str) {
    if !ok {
        red(problem, package, what);
    }
}

/// One fake project: its own database in a temp folder, the coordinator's
/// first turn already taken (`run_coord_1`), a fake clock at 1_000_000 ms.
pub(crate) struct Lab {
    pub dir: tempfile::TempDir,
    pub missions: Missions,
    pub fake: Fake,
}

impl Lab {
    pub(crate) fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        Lab { dir, missions, fake }
    }

    /// Calls one coordinator tool, as the coordinator's run would.
    pub(crate) fn tool(&self, name: &str, arguments: Value) -> Value {
        tools::call(&self.missions, WS, &format!("n10-{name}-{}", self.now()), name, &args(arguments))
    }

    /// Starts `n` agents in one `missions_start_agents` call.
    pub(crate) fn start_agents(&self, call: &str, n: usize) -> Value {
        start(&self.missions, call, n)
    }

    /// The coordinator's current turn ends, so wakes can start.
    pub(crate) fn coordinator_idle(&self) {
        let run = self.coordinator_run();
        let seq = self.fake.observe_seq(&run) + 1;
        self.fake.set(&run, Phase::Finished, "", seq);
    }

    /// The coordinator's current run id.
    pub(crate) fn coordinator_run(&self) -> String {
        self.missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap_or_default()
    }

    /// One poll of the engine (the shell polls every two seconds).
    pub(crate) fn tick(&self) {
        self.missions.tick(WS).unwrap();
    }

    /// The fake clock moves on by `ms`; nothing else happens.
    pub(crate) fn advance(&self, ms: i64) {
        self.fake.advance_for_tests(ms);
    }

    pub(crate) fn now(&self) -> i64 {
        self.fake.w().now_for_tests()
    }

    pub(crate) fn agents(&self) -> Vec<Agent> {
        self.missions.store.agents(WS).unwrap()
    }

    /// The agent at `index` in creation order.
    pub(crate) fn agent(&self, index: usize) -> Agent {
        self.agents().remove(index)
    }

    pub(crate) fn state(&self, index: usize) -> AgentState {
        self.agent(index).state
    }

    /// The agent's current run ends with `answer` (a fake agent turn).
    pub(crate) fn agent_answers(&self, index: usize, answer: &str) {
        let run = self.agent(index).run_id.expect("the agent has a run");
        let seq = self.fake.observe_seq(&run) + 1;
        self.fake.set(&run, Phase::Finished, answer, seq);
    }

    /// The agent's current run fails.
    pub(crate) fn agent_fails(&self, index: usize) {
        let run = self.agent(index).run_id.expect("the agent has a run");
        let seq = self.fake.observe_seq(&run) + 1;
        self.fake.set(&run, Phase::Failed, "", seq);
    }

    /// The agent's current run waits (an approval or a question).
    pub(crate) fn agent_waits(&self, index: usize) {
        let run = self.agent(index).run_id.expect("the agent has a run");
        let seq = self.fake.observe_seq(&run) + 1;
        self.fake.set(&run, Phase::Waiting, "", seq);
    }

    /// Every prompt given to a coordinator wake, oldest first.
    pub(crate) fn wakes(&self) -> Vec<String> {
        self.fake.coordinator_prompts()
    }
}

impl Fake {
    /// The last sequence number seen for `run`, 0 when none.
    pub(crate) fn observe_seq(&self, run: &str) -> u64 {
        crate::engine::Ports::observe(self, run).map_or(0, |o| o.seq)
    }

    /// Prompts of coordinator runs started by the engine (wakes), oldest first.
    pub(crate) fn coordinator_prompts(&self) -> Vec<String> {
        self.w()
            .started
            .iter()
            .filter(|(_, s)| s.role == crate::engine::Role::Coordinator)
            .map(|(_, s)| s.prompt.clone())
            .collect()
    }
}

impl Lab {
    /// One coordinator tool call with an explicit call id.
    pub(crate) fn call(&self, call_id: &str, name: &str, arguments: Value) -> Value {
        tools::call(&self.missions, WS, call_id, name, &args(arguments))
    }

    pub(crate) fn id(&self, index: usize) -> String {
        self.agent(index).agent_id
    }

    /// The conversation of the coordinator holds these earlier messages of its own.
    pub(crate) fn coordinator_said(&self, texts: &[&str]) {
        let rows = texts
            .iter()
            .map(|t| crate::engine::ChatRow { role: "assistant".into(), at: "t".into(), text: (*t).to_owned() })
            .collect();
        self.fake.w().chats.insert("cwc_coord".into(), rows);
    }

    /// Prompts of the runs started for agents (not wakes), oldest first.
    pub(crate) fn agent_prompts(&self) -> Vec<String> {
        self.fake.w().started.iter().filter(|(_, s)| s.role == Role::Agent).map(|(_, s)| s.prompt.clone()).collect()
    }
}

