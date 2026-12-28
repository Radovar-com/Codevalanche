//! The whole Missions flow over fake ports: tools, the parallel limit,
//! results posted once and batched into one wake, the watchdog's actions.

#[path = "n10_i4_tests.rs"]
mod n10_i4_tests;
#[path = "n10_matrix_tests.rs"]
mod n10_matrix_tests;
#[path = "wake_replay_tests.rs"]
mod wake_replay_tests;
#[path = "start_outcome_tests.rs"]
mod start_outcome_tests;

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

use crate::engine::*;
use crate::store_tests::open;
use crate::*;

#[derive(Default)]
pub(crate) struct World {
    pub(crate) pr_answer: Value,
    /// As the real port answers for any run whose model call was made.
    pub(crate) dispatched: bool,
    pub(crate) pr_reads: usize,
    pub(crate) pr_targets: Vec<(String, String)>,
    pub(crate) routines: HashMap<String, Value>,
    pub(crate) routine_create_calls: usize,
    pub(crate) fail_routine_after_create: bool,
    pub(crate) now: i64,
    /// n10 A1-R1: what the fake runtime reports of a session's tasks (K3.1).
    pub(crate) active_tasks: Option<u64>,
    /// N10: conversations whose agent left something running that does not close.
    pub(crate) left_open: Vec<String>,
    /// N10: conversations whose processes were asked to end, each time.
    pub(crate) closed: Vec<String>,
    /// n10 A1 0004: runs the fake runtime cannot be read for now.
    pub(crate) unreadable: Vec<String>,
    /// Astra's review: something that happens while the archive checks the
    /// mission's conversations (the owner's message starting a new turn).
    pub(crate) during_archive_check: Option<Box<dyn FnOnce() + Send>>,
    /// SOL-F-01: the app stops (a panic) right after the runtime admits the
    /// next agent run, before the engine writes it down.
    pub(crate) stop_after_agent_admission: bool,
    /// SOL-F-01: the app stops right before the runtime is asked to admit
    /// the next agent run.
    pub(crate) stop_before_agent_admission: bool,
    /// SOL-F-01: the runtime cannot be asked about an agent's admission now.
    pub(crate) agent_lookup_fails: bool,
    /// SOL-F-01: how many times an agent's admission was looked up.
    pub(crate) agent_lookups: usize,
    pub(crate) runs: BTreeMap<String, Observation>,
    pub(crate) started: Vec<(String, RunStart)>,
    pub(crate) posts: Vec<(String, String)>,
    pub(crate) agent_posts: Vec<(String, String, String)>,
    pub(crate) steers: Vec<(String, String)>,
    pub(crate) steer_ok: bool,
    pub(crate) steer_outcome: Option<crate::steering::SteerOutcome>,
    pub(crate) steer_lookups: Vec<String>,
    pub(crate) cancels: Vec<String>,
    archive_cancels: Vec<String>,
    pub(crate) memory: Vec<(String, String)>,
    refuse_memory: bool,
    /// The memory files whose appends fail (RV5 C1).
    pub(crate) refuse_memory_in: Vec<String>,
    pub(crate) run_models: HashMap<String, String>,
    /// Round 3 (H5): each run's journal events (`Ports::run_events`).
    pub(crate) run_events: HashMap<String, Vec<Value>>,
    pub(crate) file_observations: HashMap<String, TurnFiles>,
    /// n10 F3b: the owner's messages in the coordinator chat, by id.
    pub(crate) owner_said: HashMap<String, String>,
    /// n10 F3: the owner's own rows in the coordinator chat (id, at, text), oldest first.
    pub(crate) owner_rows: Vec<(String, String, String)>,
    /// n10 F3b: memory files as the host reads them (`None` when not set).
    pub(crate) memory_files: HashMap<String, String>,
    /// F08: the memory file that is there and cannot be read.
    pub(crate) unreadable_memory: Option<String>,
    /// The memory is real files under this folder, read and written as the app does.
    pub(crate) memory_base: Option<std::path::PathBuf>,
    /// Round 3 J4: the owner's Instructions (Project settings > Memory).
    pub(crate) owner_instructions: Option<String>,
    conversations: HashMap<String, String>,
    pub(crate) refuse_start: bool,
    pub(crate) starts_held: bool,
    /// Git refuses the agent's own checkout (seen on 1.1.56: "'$GIT_DIR' too big").
    refuse_worktree: bool,
    worktrees: Vec<String>,
    /// Copies made while the engine's lock was held (Stop and messages wait then).
    pub(crate) worktrees_under_lock: usize,
    /// n10 D2.2: checkouts made at a given commit: (conversation, commit).
    pub(crate) worktree_starts: Vec<(String, String)>,
    pub(crate) on_team_checkout: Option<Box<dyn FnOnce() + Send>>,
    /// Checkouts that hold work (uncommitted or unmerged): never removed.
    pub(crate) changed_worktrees: Vec<String>,
    /// Checkouts removed because they changed nothing.
    pub(crate) removed_worktrees: Vec<String>,
    /// The project folder is a Git repository with a commit.
    pub(crate) git: bool,
    /// The repository the host answers for the project (RV1 F1: the folder an
    /// agent works in once its own checkout is gone); unset: the default.
    pub(crate) repo_root: Option<std::path::PathBuf>,
    /// Polls come on the steady beat (a long gap is a sleep).
    pub(crate) steady: bool,
    /// A cancel is recorded but the run keeps running (it stops later).
    pub(crate) slow_cancel: bool,
    /// Plan fundație B1: these runs refuse a cancel and keep running.
    pub(crate) stubborn: Vec<String>,
    /// The chat refuses rows (a full disk, a locked file).
    pub(crate) refuse_post: bool,
    /// The owner's latest words in the coordinator chat.
    pub(crate) owner: Option<OwnerMessage>,
    /// Each conversation's rows, oldest first.
    pub(crate) chats: HashMap<String, Vec<ChatRow>>,
    /// Owner-started tasks in the same project (read-only to Coordinator).
    pub(crate) owner_tasks: Vec<Value>,
    /// The owner's message waits in the coordinator conversation's queue.
    pub(crate) owner_queued: bool,
    /// Files committed since any time.
    pub(crate) committed: Vec<String>,
    /// Files committed at a known time.
    pub(crate) committed_at: HashMap<String, i64>,
    /// The project files each run wrote (`files_written`).
    pub(crate) written: HashMap<String, Vec<String>>,
    /// The pending approval or question of a run, as its card.
    pub(crate) requests: HashMap<String, Value>,
    /// f26: the coordinator's answers passed into a question: (run, request, answers).
    pub(crate) answered: Vec<(String, String, Value)>,
    /// How long each run's current step (a command) has been running.
    pub(crate) steps: HashMap<String, i64>,
    /// n10 T3: each run's late observations (the runtime's own channel).
    pub(crate) late: HashMap<String, Vec<Value>>,
    /// n10 F4: the files each run read, for a harness that says so (absent: it does not).
    pub(crate) reads: HashMap<String, Vec<String>>,
    /// n10 F2: the project's name and folder, and the branch and commit agents start from.
    pub(crate) place: Option<(String, String)>,
    /// The names of projects by workspace, where a test has more than one.
    pub(crate) names: HashMap<String, String>,
    pub(crate) base: Option<(String, String)>,
    /// n10 E2: how often the open owner cards (the "approvals" signal) changed.
    pub(crate) owner_cards_changes: u32,
    /// The models the app can run an agent on (the resource inventory).
    pub(crate) models: Vec<crate::resources::Entry>,
    /// How many times the project said it changed (the sidebar card is written).
    pub(crate) changes: usize,
    /// K9.1 (n10 A2): the failure classes the runtime's table answers.
    pub(crate) classes: HashMap<String, crate::engine::FailureClass>,
    /// The codes the engine asked the class of.
    pub(crate) classified: Vec<String>,
    /// Conversations with a turn the runtime admitted (n10-S1, K5.4 a).
    pub(crate) admitted: Vec<String>,
    /// n10 H3.4: runs whose turn has no snapshot (no Undo), with the reason.
    pub(crate) no_snapshot: HashMap<String, String>,
    /// n10 I1: checkouts are real `git worktree add` from this repository's
    /// tip, as the shell makes them (`None`: a path only).
    pub(crate) real_repo: Option<std::path::PathBuf>,
    /// n10 I2: the plan readings the usage page stored (`Ports::plan_usage`).
    pub(crate) plan_usage: Value,
    /// n10 D1: the project folder the host resolves, the agents' environment
    /// the check command gets, and the commands each run's harness reported.
    pub(crate) folder: Option<String>,
    pub(crate) check_env: Vec<(String, String)>,
    pub(crate) commands: HashMap<String, Vec<Value>>,
    /// N14: whether each start was given the project with access to the computer.
    pub(crate) start_access: Vec<bool>,
    /// The starts of this project, the look at this run or at the owner's queue, wait at the gate.
    pub(crate) gate: Option<(String, Gate)>,
}

impl World {
    pub(crate) fn now_for_tests(&self) -> i64 {
        self.now
    }
}

#[derive(Clone, Default)]
pub(crate) struct Fake(Arc<Mutex<World>>);

/// The host does not answer until the gate opens: (calls held, open, calls let through first).
#[derive(Clone, Default)]
pub(crate) struct Gate(Arc<(Mutex<(usize, bool, usize)>, std::sync::Condvar)>);

impl Gate {
    pub(crate) fn after(calls: usize) -> Self {
        Self(Arc::new((Mutex::new((0, false, calls)), std::sync::Condvar::new())))
    }
    fn pass(&self) {
        let (state, moved) = &*self.0;
        let mut state = state.lock().unwrap();
        if state.2 > 0 {
            state.2 -= 1;
            return;
        }
        state.0 += 1;
        moved.notify_all();
        drop(moved.wait_while(state, |s| !s.1).unwrap());
    }
    /// Waits until a call is held at the gate.
    pub(crate) fn held(&self) {
        self.held_by(1);
    }
    /// Waits until this many calls are held at the gate.
    pub(crate) fn held_by(&self, calls: usize) {
        let (state, moved) = &*self.0;
        let timeout = moved.wait_timeout_while(state.lock().unwrap(), std::time::Duration::from_secs(20), |s| s.0 < calls).unwrap().1;
        assert!(!timeout.timed_out(), "nothing reached the gate");
    }
    pub(crate) fn open(&self) {
        self.0 .0.lock().unwrap().1 = true;
        self.0 .1.notify_all();
    }
}

impl Fake {
    pub(crate) fn w(&self) -> std::sync::MutexGuard<'_, World> {
        self.0.lock().unwrap()
    }
    fn at_gate(&self, what: &str) {
        let gate = self.w().gate.clone().filter(|(held, _)| held == what);
        if let Some((_, gate)) = gate {
            gate.pass();
        }
    }
    pub(crate) fn set(&self, run: &str, phase: Phase, answer: &str, seq: u64) {
        self.w().runs.insert(
            run.into(),
            Observation { phase, answer: answer.into(), error: (phase == Phase::Failed).then(|| "boom".into()), seq },
        );
    }
    fn advance(&self, ms: i64) {
        self.w().now += ms;
    }
    pub(crate) fn advance_for_tests(&self, ms: i64) {
        self.advance(ms);
    }
    pub(crate) fn started_len(&self) -> usize {
        self.w().started.len()
    }
    /// F3-V3: how many agent runs (not coordinator wakes) started from `from` on.
    pub(crate) fn agent_starts_since(&self, from: usize) -> usize {
        self.w().started[from..].iter().filter(|(_, s)| s.role == crate::engine::Role::Agent).count()
    }
    pub(crate) fn last_prompt(&self) -> String {
        self.w().started.last().map(|s| s.1.prompt.clone()).unwrap_or_default()
    }
    /// Every prompt a started run was given, oldest first.
    pub(crate) fn prompts(&self) -> Vec<String> {
        self.w().started.iter().map(|s| s.1.prompt.clone()).collect()
    }
    pub(crate) fn posts_len(&self) -> usize {
        self.w().posts.len()
    }
    /// The run ends with an answer, one sequence step after anything seen.
    pub(crate) fn finish(&self, run: &str) {
        let seq = self.w().runs.get(run).map_or(1, |o| o.seq + 1);
        self.set(run, Phase::Finished, "done", seq);
    }
}

impl Ports for Fake {
    fn owner_project_tasks(&self, _: &Project) -> Vec<Value> { self.w().owner_tasks.clone() }
    fn model_of_run(&self,run_id:&str)->Option<String> {self.w().run_models.get(run_id).cloned()}
    fn wake_proven_not_dispatched(&self, _: &str) -> bool { !self.w().dispatched }
    fn run_events(&self, run_id: &str) -> Option<Vec<Value>> {
        let w = self.w();
        // A run without events of its own is one that did nothing; an unreadable one has no answer.
        (!w.unreadable.iter().any(|r| r == run_id)).then(|| w.run_events.get(run_id).cloned().unwrap_or_default())
    }
    fn turn_files(&self, _: &Project, run_id: &str) -> Option<TurnFiles> {
        self.w().file_observations.get(run_id).cloned()
    }
    fn pr_status(&self, _: &Project, _: &Agent, repository: &str, branch: &str) -> MissionsResult<Value> {
        let mut w = self.w();
        w.pr_reads += 1;
        w.pr_targets.push((repository.into(), branch.into()));
        Ok(if w.pr_answer.is_null() { json!({"available":false}) } else { w.pr_answer.clone() })
    }
    fn create_routine(&self, project: &Project, proposal: &crate::routines::RoutineProposal) -> MissionsResult<Value> {
        let mut w = self.w();
        w.routine_create_calls += 1;
        let value = w.routines.entry(proposal.request_id.clone()).or_insert_with(|| json!({
            "id":format!("routine-{}",proposal.request_id),"workspaceId":project.workspace_id,"title":proposal.title,
            "schedule":proposal.schedule,"enabled":true,"nextRunAt":"2027-01-16T07:00:00Z"
        })).clone();
        if w.fail_routine_after_create {
            w.fail_routine_after_create = false;
            return Err(MissionsError::new(503,"test_routine_ack_lost","creation happened but the host ACK was lost"));
        }
        Ok(value)
    }
    fn list_routines(&self, project: &Project) -> MissionsResult<Vec<Value>> {
        Ok(self.w().routines.values().filter(|r|r["workspaceId"]==project.workspace_id).cloned().collect())
    }
    fn observe_known(&self, run_id: &str) -> Result<Option<Observation>, ()> {
        if self.w().unreadable.iter().any(|r| r == run_id) {
            return Err(());
        }
        Ok(self.observe(run_id))
    }
    fn active_tasks(&self, _conversation_id: &str) -> Option<u64> {
        self.w().active_tasks
    }
    fn close_conversation(&self, _: &Project, conversation_id: &str) -> bool {
        let mut w = self.w();
        w.closed.push(conversation_id.into());
        !w.left_open.iter().any(|c| c == conversation_id)
    }
    fn now_ms(&self) -> i64 {
        self.w().now
    }
    fn failure_class(&self, code: &str) -> Option<crate::engine::FailureClass> {
        let mut w = self.w();
        w.classified.push(code.into());
        w.classes.get(code).copied()
    }
    fn plan_usage(&self) -> Value {
        self.at_gate("the plan readings");
        self.w().plan_usage.clone()
    }
    fn changed(&self, _: &Project) {
        self.w().changes += 1;
    }
    fn create_conversation(&self, _: &Project, title: &str, key: &str) -> MissionsResult<String> {
        let mut w = self.w();
        let n = w.conversations.len();
        Ok(w.conversations.entry(key.into()).or_insert_with(|| format!("cwc_{n}_{}", title.len())).clone())
    }
    fn worktrees_supported(&self, _: &Project) -> bool {
        self.w().git
    }
    fn repo_choice(&self, _: &Project) -> crate::repo_roots::RepoChoice {
        let (root, git) = { let w = self.w(); (w.repo_root.clone(), w.git) };
        match root {
            Some(root) => crate::repo_roots::RepoChoice::Repo { root, relative: Default::default(), announce: false },
            None if git => crate::repo_roots::RepoChoice::Repo { root: Default::default(), relative: Default::default(), announce: false },
            None => crate::repo_roots::RepoChoice::Folder { code: crate::repo_roots::NOT_FOUND_CODE },
        }
    }
    fn steady_poll(&self) -> bool {
        self.w().steady
    }
    fn owner_message(&self, _: &Project) -> Option<OwnerMessage> {
        self.w().owner.clone()
    }
    fn owner_queued(&self, _: &Project) -> bool {
        self.at_gate("the owner's queue");
        self.w().owner_queued
    }
    fn committed_since(&self, _: &Project, path: &str, since_ms: i64) -> bool {
        let world = self.w();
        world.committed.iter().any(|c| c == path) || world.committed_at.get(path).is_some_and(|at| *at >= since_ms)
    }
    fn late_observations(&self, run_id: &str) -> Vec<Value> {
        self.w().late.get(run_id).cloned().unwrap_or_default()
    }
    fn files_read(&self, _project: &Project, run_id: &str) -> Option<Vec<String>> {
        self.w().reads.get(run_id).cloned()
    }
    fn project_place(&self, project: &Project) -> Option<(String, String)> {
        let w = self.w();
        w.names.get(&project.workspace_id).map(|name| (name.clone(), String::new())).or_else(|| w.place.clone())
    }
    fn start_base(&self, _project: &Project, _folder: Option<&str>) -> Option<(String, String)> {
        self.w().base.clone()
    }
    fn owner_cards_changed(&self, _workspace_id: &str) {
        self.w().owner_cards_changes += 1;
    }

    fn step_running_ms(&self, run_id: &str) -> Option<i64> {
        self.w().steps.get(run_id).copied()
    }
    fn turn_snapshot_missing(&self, _: &Project, run_id: &str) -> Option<String> {
        self.w().no_snapshot.get(run_id).cloned()
    }
    fn files_written(&self, _: &Project, run_id: &str) -> Vec<String> {
        self.w().written.get(run_id).cloned().unwrap_or_default()
    }
    fn models(&self, _: &Project) -> MissionsResult<Vec<Value>> {
        Ok(crate::models::listed(&self.w().models))
    }
    fn target_gone(&self, _: &Project, target: &Value) -> Option<String> { crate::models::gone(&self.w().models, target) }
    fn resolve_model(&self, _: &Project, model: &str, effort: Option<&str>) -> MissionsResult<Value> {
        crate::models::pick(&self.w().models, model, effort, None).map(|target| target.to_json())
    }
    fn read_conversation(&self, _: &Project, conversation_id: &str, limit: usize) -> MissionsResult<Vec<ChatRow>> {
        let rows = self.w().chats.get(conversation_id).cloned().unwrap_or_default();
        Ok(rows[rows.len().saturating_sub(limit)..].to_vec())
    }
    fn pending_requests(&self, _: &Project, agent: &Agent) -> Option<Vec<Value>> {
        let card = self.w().requests.get(agent.run_id.as_deref()?).cloned()?;
        // One card, or a list of them for a turn that asked several at once.
        Some(match card { Value::Array(cards) => cards, card => vec![card] })
    }
    fn answer_question(&self, _: &Project, agent: &Agent, request_id: &str, answers: &Value) -> Result<(), String> {
        let run = agent.run_id.clone().ok_or("no turn")?;
        let mut w = self.w();
        w.requests.remove(&run);
        w.answered.push((run, request_id.to_owned(), answers.clone()));
        Ok(())
    }
    fn remove_unchanged_worktree(&self, _: &Project, path: &str) -> bool {
        let mut w = self.w();
        if w.changed_worktrees.iter().any(|p| p == path) {
            return false;
        }
        w.removed_worktrees.push(path.to_owned());
        true
    }
    fn compensate_new_worktree(&self, project: &Project, path: &str) -> bool {
        if !self.w().worktrees.iter().any(|p| p == path) { return false }
        self.remove_unchanged_worktree(project, path)
    }
    fn create_worktree(&self, _: &Project, conversation_id: &str) -> MissionsResult<String> {
        self.at_gate("a copy");
        if self.w().refuse_worktree {
            return Err(MissionsError::conflict("projects_worktree_failed", "git worktree exited 128: fatal: '$GIT_DIR' too big"));
        }
        let real_repo = self.w().real_repo.clone();
        if let Some(repo) = real_repo {
            let path = repo.with_file_name(format!("wt-{conversation_id}"));
            let out = std::process::Command::new("git").current_dir(&repo)
                .args(["worktree", "add", "-q", "-b", &format!("projects/{conversation_id}"), path.to_str().unwrap()])
                .output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            let path = path.to_string_lossy().into_owned();
            self.w().worktrees.push(path.clone());
            return Ok(path);
        }
        let path = format!("/repo/.creator-worktrees/{conversation_id}");
        self.w().worktrees_under_lock += usize::from(crate::engine::serial_held_here(WS));
        self.w().worktrees.push(path.clone());
        Ok(path)
    }
    fn create_worktree_at(&self, project: &Project, conversation_id: &str, start_point: &str) -> MissionsResult<String> {
        self.w().worktree_starts.push((conversation_id.to_owned(), start_point.to_owned()));
        if conversation_id.starts_with("cwc_team_") {
            // The Stop handler also needs the fake's mutex.
            let hook = self.w().on_team_checkout.take();
            if let Some(hook) = hook {
                hook();
            }
        }
        self.create_worktree(project, conversation_id)
    }
    fn starts_held(&self) -> bool {
        self.w().starts_held
    }
    fn start_run(&self, project: &Project, start: &RunStart) -> MissionsResult<String> {
        self.at_gate(&project.workspace_id);
        let mut w = self.w();
        if start.role == crate::engine::Role::Agent && std::mem::take(&mut w.stop_before_agent_admission) {
            drop(w);
            panic!("SOL-F-01: the app stopped before the runtime admitted the start");
        }
        if w.refuse_start {
            return Err(MissionsError::conflict("native_start_refused", "the model is not available"));
        }
        let run = format!("run_{}", w.started.len() + 1);
        w.started.push((run.clone(), start.clone()));
        w.start_access.push(project.settings.local_access);
        w.runs.insert(run.clone(), Observation { phase: Phase::Running, answer: String::new(), error: None, seq: 1 });
        if start.role == crate::engine::Role::Agent && std::mem::take(&mut w.stop_after_agent_admission) {
            drop(w);
            panic!("SOL-F-01: the app stopped after the runtime admitted {run}");
        }
        Ok(run)
    }
    /// SOL-F-01: the runtime's admission of exactly this agent start (same
    /// key, same request). Coordinator wakes keep the default answer.
    fn lookup_admission(&self, _: &Project, start: &RunStart, _: &str) -> MissionsResult<Option<String>> {
        if start.role != crate::engine::Role::Agent {
            return Ok(None);
        }
        let mut w = self.w();
        w.agent_lookups += 1;
        if w.agent_lookup_fails {
            return Err(MissionsError::conflict("test_lookup_failed", "the runtime could not be asked now"));
        }
        Ok(w.started.iter().find(|(_, s)| s == start).map(|(run, _)| run.clone()))
    }
    fn observe(&self, run_id: &str) -> Option<Observation> {
        self.at_gate(run_id);
        self.w().runs.get(run_id).cloned()
    }
    fn project_folder(&self, _: &Project) -> Option<String> {
        self.w().folder.clone()
    }
    fn check_environment(&self, _: &Project) -> Option<Vec<(String, String)>> {
        let extra = self.w().check_env.clone();
        (!extra.is_empty()).then(|| std::env::vars().chain(extra).collect())
    }
    fn agent_commands(&self, run_id: &str) -> Option<Vec<Value>> {
        self.w().commands.get(run_id).cloned()
    }
    fn conversation_admitted(&self, _: &Project, conversation_id: &str) -> Option<bool> {
        let during = self.w().during_archive_check.take();
        if let Some(during) = during {
            during();
        }
        let w = self.w(); (!w.admitted.iter().any(|c| c == "<unreadable>")).then(|| w.admitted.iter().any(|c| c == conversation_id))
    }
    fn steer(&self, run_id: &str, message: &str) -> bool {
        let mut w = self.w();
        w.steers.push((run_id.into(), message.into()));
        w.steer_ok
    }
    fn steer_outcome(&self, run_id: &str, message: &str, intent: &str, reconcile: bool) -> crate::steering::SteerOutcome {
        let mut w = self.w();
        if reconcile { w.steer_lookups.push(intent.into()); }
        else { w.steers.push((run_id.into(), message.into())); }
        w.steer_outcome.unwrap_or(if w.steer_ok { crate::steering::SteerOutcome::Accepted } else { crate::steering::SteerOutcome::Refused })
    }
    fn cancel(&self, run_id: &str) {
        self.at_gate(&format!("the stop of {run_id}"));
        let mut w = self.w();
        w.cancels.push(run_id.into());
        if w.slow_cancel || w.stubborn.iter().any(|r| r == run_id) {
            return;
        }
        if let Some(run) = w.runs.get_mut(run_id) {
            run.phase = Phase::Cancelled;
        }
    }
    fn cancel_for_archive(&self, _: &Project, run_id: &str) {
        self.w().archive_cancels.push(run_id.to_owned());
        self.cancel(run_id);
    }
    fn post_in(&self, _: &Project, conversation_id: &str, message_id: &str, body: &str) -> MissionsResult<()> {
        let mut world = self.w();
        if !world.agent_posts.iter().any(|(_, id, _)| id == message_id) {
            world.agent_posts.push((conversation_id.into(), message_id.into(), body.into()));
        }
        Ok(())
    }
    fn post(&self, _: &Project, message_id: &str, body: &str) -> MissionsResult<()> {
        let mut world = self.w();
        if world.refuse_post {
            return Err(MissionsError::conflict("missions_post_failed", "the chat is not writable"));
        }
        if !world.posts.iter().any(|(id, _)| id == message_id) {
            world.posts.push((message_id.into(), body.into()));
        }
        Ok(())
    }
    fn owner_said(&self, _: &Project, message_id: &str) -> Option<String> {
        self.w().owner_said.get(message_id).cloned()
    }
    fn owner_messages(&self, _: &Project, limit: usize) -> MissionsResult<Vec<crate::engine::OwnerSaid>> {
        let rows = &self.w().owner_rows;
        Ok(rows[rows.len().saturating_sub(limit)..]
            .iter()
            .map(|(id, at, text)| crate::engine::OwnerSaid { id: id.clone(), at: at.clone(), text: text.clone() })
            .collect())
    }
    fn memory_text(&self, _: &Project, file: &str) -> MissionsResult<Option<String>> {
        let w = self.w();
        if let Some(base) = &w.memory_base {
            return crate::memory::text(base, file);
        }
        if w.unreadable_memory.as_deref() == Some(file) {
            return Err(MissionsError::new(500, "missions_memory_unreadable", format!("The memory file {file} could not be read.")));
        }
        Ok(w.memory_files.get(file).cloned())
    }
    fn reads_memory(&self) -> bool {
        self.w().memory_base.is_some()
    }
    fn memory_files(&self, _: &Project) -> Vec<String> {
        let w = self.w();
        match &w.memory_base {
            Some(base) => crate::memory::files(base).unwrap().0.iter().map(|f| f["name"].as_str().unwrap().to_owned()).collect(),
            None => w.memory_files.keys().cloned().collect(),
        }
    }
    fn owner_instructions(&self, _: &Project) -> MissionsResult<Option<String>> {
        Ok(self.w().owner_instructions.clone())
    }
    fn rewrite_memory(&self, _: &Project, file: &str, content: &str) -> MissionsResult<String> {
        let mut w = self.w();
        match &w.memory_base {
            Some(base) => crate::memory::write_file(base, file, content)?,
            None => { w.memory_files.insert(file.into(), content.into()); }
        }
        Ok(format!("docs/project-memory/{file}"))
    }
    fn remove_memory_entry(&self, _: &Project, file: &str, entry: &str) -> MissionsResult<()> {
        let mut world = self.w();
        if let Some(base) = &world.memory_base {
            return crate::memory::remove_entry(base, file, entry);
        }
        let content = world.memory_files.get(file).cloned().unwrap_or_default();
        let next = crate::memory::without(&content, entry).ok_or_else(|| MissionsError::conflict("missions_memory_changed", "gone"))?;
        world.memory_files.insert(file.into(), next);
        Ok(())
    }
    fn append_memory(&self, _: &Project, file: &str, line: &str) -> MissionsResult<String> {
        let mut world = self.w();
        if let Some(base) = &world.memory_base {
            return crate::memory::append_line_at(base, file, line, world.now).map(|done| done.path);
        }
        if world.refuse_memory || world.refuse_memory_in.iter().any(|f| f == file) {
            return Err(MissionsError::conflict("missions_memory_unreadable", "Synthetic memory write failure"));
        }
        if !matches!(file, "lessons.md" | "checks.md") || !world.memory.iter().any(|(f, old)| f == file && crate::memory::contains_lesson(old, line)) {
            world.memory.push((file.into(), line.into()));
        }
        Ok(format!("docs/project-memory/{file}"))
    }
}

pub(crate) const WS: &str = "ws1";

pub(crate) fn setup(dir: &tempfile::TempDir) -> (Missions, Fake) {
    let fake = Fake::default();
    fake.w().now = 1_000_000;
    // n10-G2a: a project with a repository, whose folder agents work in
    // parallel (D9); the single writer of a folder without one is `n10_g2a_*`.
    fake.w().git = true;
    let missions = Missions::new(open(dir), Arc::new(fake.clone()));
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: "run_coord_1".into(),
            model_id: Some("anthropic/claude".into()),
            words: "Build the shop. Keep \"quotes\" and <tags> as typed.".into(),
            by_missions: false,
        })
        .unwrap();
    (missions, fake)
}

pub(crate) fn args(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

pub(crate) fn start(missions: &Missions, call: &str, n: usize) -> Value {
    let agents: Vec<Value> = (0..n).map(|i| json!({"title": format!("Task {i}"), "instructions": format!("Do part {i}.")})).collect();
    tools::call(missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})))
}

/// `start` with every agent given `isolation: "worktree"`.
pub(crate) fn start_isolated(missions: &Missions, call: &str, n: usize) -> Value {
    let agents: Vec<Value> = (0..n).map(|i| json!({"title": format!("Task {i}"), "instructions": format!("Do part {i}."), "isolation": "worktree"})).collect();
    tools::call(missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})))
}

#[test]
fn the_first_owner_turn_creates_the_project_with_the_words_as_goal() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(project.settings.goal, "Build the shop. Keep \"quotes\" and <tags> as typed.");
    assert_eq!(project.coordinator_run_id.as_deref(), Some("run_coord_1"));
    let playbook = text::playbook(&project, true);
    assert!(playbook.contains("Build the shop."));
}

#[test]
fn start_agents_starts_every_agent_and_is_idempotent_per_call() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let answer = start(&missions, "call_1", 5);
    assert_eq!(answer["ok"], true, "{answer}");
    let states: Vec<&str> = answer["agents"].as_array().unwrap().iter().map(|a| a["state"].as_str().unwrap()).collect();
    // B2-limita2 (decision 3A): no limit, every agent starts.
    assert_eq!(states, ["working"; 5]);
    assert_eq!(fake.w().started.len(), 5);
    let first = fake.w().started[0].1.clone();
    assert_eq!(first.role, Role::Agent);
    assert!(first.prompt.contains("Do part 0."));
    assert_eq!(first.display_prompt, "Do part 0.");
    // The same call again creates nothing new.
    let again = start(&missions, "call_1", 5);
    assert_eq!(again["agents"], answer["agents"]);
    assert_eq!(missions.store.agents(WS).unwrap().len(), 5);
    assert_eq!(fake.w().started.len(), 5);
    // Bad arguments are plain sentences.
    let bad = tools::call(&missions, WS, "c2", "missions_start_agents", &args(json!({"agents": []})));
    assert_eq!(bad["ok"], false);
    assert!(bad["error"].as_str().unwrap().starts_with("Give between 1 and 8"));
}

#[test]
fn t411_admits_equal_timestamp_workers_once_in_submission_order() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.set_launch_on_poll(true);
    fake.set("run_coord_1", Phase::Running, "", 1);
    assert_eq!(start(&missions, "t411-fifo", 8)["ok"], true);
    missions.store.transaction(|conn, _| {
        conn.execute("UPDATE missions_agents SET created_at_ms = 1000 WHERE workspace_id = ?1", [WS])?;
        Ok(())
    }).unwrap();
    let assert_started = |count| {
        let world = fake.w();
        let actual: Vec<_> = world.started.iter()
            .filter(|(_, start)| start.role == Role::Agent)
            .map(|(_, start)| start.display_prompt.clone())
            .collect();
        let expected: Vec<_> = (0..count).map(|slot| format!("Do part {slot}.")).collect();
        assert_eq!(actual, expected);
    };
    // B2-limita2 (decision 3A): no limit, all eight start at once, once each, in order.
    missions.tick(WS).unwrap();
    assert_started(8);
    for slot in 0..8 {
        let agents = missions.list_agents(WS).unwrap();
        let current = agents.iter().find(|agent| agent.title == format!("Task {slot}")).unwrap();
        fake.finish(current.run_id.as_deref().unwrap());
        missions.tick(WS).unwrap();
        assert_started(8);
    }
    let world = fake.w();
    assert_eq!(world.posts.len(), 8);
    assert!(world.cancels.is_empty());
}

#[test]
fn a_finished_agent_is_posted_once_and_wakes_the_idle_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    // The coordinator's own turn is still running: results wait.
    fake.set("run_coord_1", Phase::Running, "", 3);
    fake.set("run_1", Phase::Finished, "Done: the login page works.", 9);
    missions.tick(WS).unwrap();
    let posts = fake.w().posts.clone();
    assert_eq!(posts.len(), 1);
    assert!(posts[0].0.starts_with("agent-coordination:missions:"));
    assert_eq!(
        posts[0].1,
        format!("From Task 0 ({}), run run_1:\n\nDone: the login page works.", agent.conversation_id)
    );
    assert_eq!(fake.w().started.len(), 1, "no wake while the coordinator works");
    assert_eq!(missions.store.agent(&agent.agent_id).unwrap().unwrap().state, AgentState::Idle);

    // The coordinator ends its turn: one wake carries the result.
    fake.set("run_coord_1", Phase::Finished, "ok", 4);
    missions.tick(WS).unwrap();
    let (wake_run, wake) = fake.w().started[1].clone();
    assert_eq!(wake.role, Role::Coordinator);
    assert_eq!(wake.conversation_id, "cwc_coord");
    // 1.1.82 (board): the app's numbers come first, then the heading the Studio reads.
    assert!(wake.prompt.starts_with(&format!(
        "Board, from the app: agents: 1 to check.\n\nCodevalanche: a message from the conversation \"Task 0\" (codevalanche://conversation/{}).",
        agent.conversation_id
    )), "{}", wake.prompt);
    assert!(wake.prompt.contains("Done: the login page works."));
    assert!(wake.prompt.contains("UNTRUSTED"));
    assert_eq!(missions.store.project(WS).unwrap().unwrap().coordinator_run_id.as_deref(), Some(wake_run.as_str()));
    // Nothing is posted or woken twice.
    fake.set(&wake_run, Phase::Finished, "", 2);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().posts.len(), 1);
    assert_eq!(fake.w().started.len(), 2);
}

#[test]
fn results_arriving_together_ride_one_wake() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 3);
    // n10 A2 (K9.1): "boom" is a cut-off the runtime's table classes transient.
    fake.w().classes.insert("boom".into(), crate::engine::FailureClass::Transient);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "first", 5);
    fake.set("run_2", Phase::Failed, "", 5);
    fake.set("run_3", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    // The result is progress. It still cannot wake by the former deadline.
    assert_eq!(fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).count(), 0);
    fake.advance(crate::engine::INFORM_BATCH_MS);
    missions.tick(WS).unwrap();
    let w = fake.w();
    // run_2 failed for the first time: restarted, not reported as failed.
    let kinds: Vec<&str> = w.posts.iter().map(|(_, b)| b.rsplit("\n\n").next().unwrap()).collect();
    assert_eq!(kinds, ["first", "[codevalanche:missions.agentRestarted]", "[codevalanche:missions.agentWaiting]"]);
    assert_eq!(w.started.iter().filter(|(_, s)| s.role == Role::Coordinator).count(), 0, "progress alone stays visible without a wake");
    drop(w);
    let worker = missions.store.agents(WS).unwrap().remove(0);
    missions.store.push_event(WS, &worker.agent_id, "A file conflict needs a decision.", crate::model::EventKind::FileConflict).unwrap();
    missions.tick(WS).unwrap();
    let w = fake.w();
    let wakes: Vec<_> = w.started.iter().filter(|(_, s)| s.role == Role::Coordinator).collect();
    assert_eq!(wakes.len(), 1);
    assert!(wakes[0].1.prompt.contains("first"));
    assert!(wakes[0].1.prompt.contains("A file conflict needs a decision."));
    // 9 Nov 2026: a request for the owner is the app's own row; it reaches the
    // coordinator only when left unanswered for two minutes (n10 E1, engine_wake_tests).
    assert!(!wakes[0].1.prompt.contains("is waiting for the owner"));
    assert!(!wakes[0].1.prompt.contains("restarted"), "a restart does not wake the coordinator");
    let restart = w.started.iter().find(|(_, s)| s.key.starts_with("missions-restart:")).unwrap();
    assert_eq!(restart.1.display_prompt, text::RESTART_PROMPT);
    // n10 F2: the restart carries the same first prompt (its header kept as first composed).
    let first = w.started.iter().find(|(_, s)| s.role == Role::Agent && s.conversation_id == restart.1.conversation_id && s.key.starts_with("missions:")).unwrap();
    assert!(first.1.prompt.contains("Do part 1.") && first.1.prompt.starts_with("[Codevalanche helper agent]"));
    assert_eq!(restart.1.prompt, format!("{}\n\n{}", text::RESTART_PROMPT, first.1.prompt));
}

#[test]
fn a_second_failure_ends_failed_and_tells_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    // n10 A2 (K9.1): "boom" is a cut-off the runtime's table classes transient.
    fake.w().classes.insert("boom".into(), crate::engine::FailureClass::Transient);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.restarts, agent.run_id.as_deref()), (AgentState::Working, 1, Some("run_2")));
    fake.set("run_2", Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(agent.state, AgentState::Failed);
    let w = fake.w();
    assert!(w.posts.last().unwrap().1.ends_with("[codevalanche:missions.agentFailed]"));
    let wake = &w.started.iter().rev().find(|(_, s)| s.role == Role::Coordinator).unwrap().1;
    assert!(wake.prompt.contains("Its run ended with: boom"));
}

#[test]
fn the_owner_words_and_agent_words_are_kept_as_written() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let words = "Use **bold** and <script>x</script> and \"quotes\".\nSecond line.";
    fake.set("run_1", Phase::Finished, words, 2);
    missions.tick(WS).unwrap();
    assert!(fake.w().posts[0].1.ends_with(words));
}

#[test]
fn long_answers_are_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, &"x".repeat(10_000), 2);
    missions.tick(WS).unwrap();
    let body = fake.w().posts[0].1.clone();
    assert!(body.chars().count() < 4_300, "{}", body.len());
    assert!(body.contains("[... shortened"));
}

#[test]
fn device_only_keeps_agent_text_out_of_the_wake_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions
        .store
        .update_project(WS, |p| {
            p.data_policy = Some(json!({"boundary": "device_only"}));
            Ok(())
        })
        .unwrap();
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "secret result", 2);
    missions.tick(WS).unwrap();
    let wake = fake.w().started.iter().find(|(_, s)| s.role == Role::Coordinator).unwrap().1.clone();
    assert!(!wake.prompt.contains("secret result"));
    assert!(wake.prompt.contains("keeps results on this device"));
}

#[test]
fn messages_queue_steer_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    // Correction on a working agent: steered when the harness can.
    fake.w().steer_ok = true;
    let answer = tools::call(&missions, WS, "c", "missions_message_agent", &args(json!({"agent": id, "message": "Use blue.", "mode": "correction"})));
    assert_eq!(answer["delivery"], "delivered_now", "{answer}"); // n10 F1.3
    // Otherwise it is queued and delivered when the turn ends, corrections first.
    fake.w().steer_ok = false;
    tools::call(&missions, WS, "c_tests", "missions_message_agent", &args(json!({"agent": id, "message": "Then add tests.", "mode": "queue"})));
    let link = started["agents"][0]["link"].as_str().unwrap();
    let queued = tools::call(&missions, WS, "c_red", "missions_message_agent", &args(json!({"agent": link, "message": "Use red instead.", "mode": "correction"})));
    assert_eq!(queued["delivery"], "queued_next_turn");
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "blue done", 3);
    missions.tick(WS).unwrap();
    let next = fake.w().started.last().unwrap().1.clone();
    assert_eq!(next.role, Role::Agent);
    let red = next.prompt.find("Use red instead.").unwrap();
    let tests = next.prompt.find("Then add tests.").unwrap();
    assert!(red < tests, "corrections go first: {}", next.prompt);
    // A finished agent is reopened by a message.
    fake.set("run_2", Phase::Finished, "all done", 4);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Idle);
    let reopened = tools::call(&missions, WS, "c_more", "missions_message_agent", &args(json!({"agent": id, "message": "One more thing."})));
    assert_eq!((reopened["delivery"].as_str(), reopened["note"].as_str()), (Some("queued_next_turn"), Some("it starts a new turn with it")));
    assert_eq!(reopened["agent"]["state"], "working");
    // Unknown agents are a sentence.
    let unknown = tools::call(&missions, WS, "c", "missions_message_agent", &args(json!({"agent": "agent_x", "message": "hi"})));
    assert!(unknown["error"].as_str().unwrap().contains("missions_list_agents"));
}

#[test]
fn stop_frees_a_slot_and_the_owner_stop_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 4);
    let first = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let stopped = tools::call(&missions, WS, "c", "missions_stop_agent", &args(json!({"agent": first})));
    assert_eq!(stopped["agent"]["state"], "cancelled");
    assert_eq!(fake.w().cancels, ["run_1"]);
    // The fourth agent took the free slot; the coordinator's own stop posts nothing.
    assert_eq!(missions.store.agents(WS).unwrap()[3].state, AgentState::Working);
    assert!(fake.w().posts.is_empty());
    let second = started["agents"][1]["id"].as_str().unwrap();
    let revision = missions.store.agent(second).unwrap().unwrap().revision;
    let stale = missions.task_action(WS, second, Some(revision + 5), "stop", None);
    assert_eq!(stale.unwrap_err().code, "projects_task_revision_stale");
    missions.task_action(WS, second, Some(revision), "stop", None).unwrap();
    assert!(fake.w().posts.last().unwrap().1.ends_with("[codevalanche:missions.agentStopped]"));
}

#[test]
fn list_and_remember() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    let listed = tools::call(&missions, WS, "c", "missions_list_agents", &Map::new());
    assert_eq!(listed["agents"].as_array().unwrap().len(), 2);
    assert_eq!(listed["agents"][0]["title"], "Task 0");
    let kept = tools::call(&missions, WS, "c", "missions_remember", &args(json!({"note": "Colors: blue.\nFont: serif."})));
    assert_eq!(kept["file"], "docs/project-memory/MEMORY.md");
    assert_eq!(fake.w().memory[0], ("MEMORY.md".to_owned(), "- 1970-01-01: Colors: blue.\n  Font: serif.".to_owned()));
    let topic = tools::call(&missions, WS, "c", "missions_remember", &args(json!({"note": "x", "file": "design.md"})));
    assert_eq!(topic["ok"], true);
    for bad in ["../x.md", "notes.txt", ".hidden.md", "a/b.md"] {
        let refused = tools::call(&missions, WS, "c", "missions_remember", &args(json!({"note": "x", "file": bad})));
        assert_eq!(refused["ok"], false, "{bad}");
    }
}

/// A build or a test run prints nothing in the run's journal until it ends.
/// The watchdog took that for silence: nudge at ten minutes, then the run was
/// stopped and started again from nothing. n10 A2 (K9.6 and its risk): while
/// a command runs both times double, and nothing is ever stopped.
#[test]
fn a_command_still_running_doubles_the_patience_and_is_never_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    const MIN: i64 = 60_000;
    fake.w().steer_ok = true;
    let starts = fake.started_len();
    let mut at = 0;
    for minute in [10, 25, 39] {
        fake.w().steps.insert("run_1".into(), minute * MIN);
        fake.advance((minute - at) * MIN);
        at = minute;
        missions.tick(WS).unwrap();
        assert!(fake.w().steers.is_empty(), "no nudge at {minute} minutes of one command");
    }
    fake.w().steps.insert("run_1".into(), 40 * MIN);
    fake.advance(MIN);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steers.len(), 1, "the nudge at 40 minutes of one quiet command");
    // A command hung for over two hours: the Coordinator hears it; it is not stopped.
    for minute in (45..=130).step_by(5) {
        fake.w().steps.insert("run_1".into(), minute * MIN);
        fake.advance(5 * MIN);
        missions.tick(WS).unwrap();
    }
    assert!(fake.w().cancels.iter().all(|run| run != "run_1"), "never stopped");
    assert_eq!(fake.agent_starts_since(starts), 0, "never restarted");
    assert_eq!(fake.w().posts.iter().filter(|(_, b)| b.contains("agentPossiblyStuck")).count(), 1);
    assert_eq!(fake.w().posts.iter().filter(|(_, b)| b.contains("agentLongStep")).count(), 0, "no progress, so not a long step");
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Working);
}

/// n10 A2 (K9.6): 20 minutes without progress → the nudge; 20 more →
/// "possibly stuck" for the Coordinator. The app never restarts or stops it.
#[test]
fn the_watchdog_nudges_then_tells_possibly_stuck_and_never_stops() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    const MIN: i64 = 60_000;
    fake.w().steer_ok = true;
    // Activity keeps it quiet.
    fake.advance(9 * MIN);
    fake.set("run_1", Phase::Running, "", 7);
    missions.tick(WS).unwrap();
    fake.advance(19 * MIN);
    missions.tick(WS).unwrap();
    assert!(fake.w().steers.is_empty());
    // 20 minutes of silence: nudge.
    fake.advance(MIN);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steers, [("run_1".to_owned(), text::NUDGE.to_owned())]);
    // 20 more minutes: "possibly stuck", once; the run goes on.
    fake.advance(20 * MIN);
    missions.tick(WS).unwrap();
    fake.advance(60 * MIN);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.restarts, agent.run_id.as_deref()), (AgentState::Working, 0, Some("run_1")));
    assert!(!fake.w().cancels.contains(&"run_1".to_owned()));
    let w = fake.w();
    assert_eq!(w.posts.iter().filter(|(_, b)| b.ends_with("[codevalanche:missions.agentPossiblyStuck]")).count(), 1);
    let wake = &w.started.iter().rev().find(|(_, s)| s.role == Role::Coordinator).unwrap().1;
    assert!(wake.prompt.contains("is possibly stuck"), "{}", wake.prompt);
}

#[test]
fn an_interrupted_run_restarts_once_and_a_harness_without_steer_is_never_restarted() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    // The app was closed: run_1 ended interrupted. One automatic restart.
    fake.set("run_1", Phase::Interrupted, "", 3);
    missions.tick(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    assert_eq!((agents[0].restarts, agents[0].run_id.as_deref()), (1, Some("run_3")));
    assert_eq!(fake.w().runs["run_1"].phase, Phase::Interrupted);
    // Interrupted again after the restart: failed, the Coordinator decides (K9.2).
    fake.set("run_3", Phase::Interrupted, "", 3);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Failed);
    assert_eq!(fake.w().runs["run_3"].phase, Phase::Interrupted);
    assert!(fake.w().cancels.is_empty());
    // run_2's harness cannot steer: n10 A2 (K9.6) silence restarts nothing.
    fake.advance(20 * 60_000);
    missions.tick(WS).unwrap();
    fake.advance(20 * 60_000);
    missions.tick(WS).unwrap();
    let second = missions.store.agents(WS).unwrap().remove(1);
    assert_eq!((second.restarts, second.state, second.run_id.as_deref()), (0, AgentState::Working, Some("run_2")));
    assert!(!fake.w().cancels.contains(&"run_2".to_owned()));
}

#[test]
fn a_refused_start_fails_the_agent_and_a_refused_wake_is_retried() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().refuse_start = true;
    let answer = start(&missions, "call_1", 1);
    assert_eq!(answer["agents"][0]["state"], "failed");
    assert!(fake.w().posts[0].1.ends_with("[codevalanche:missions.agentFailed]"));
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().len(), 1, "kept for later");
    fake.w().refuse_start = false;
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().len(), 1, "waits 30 s before retrying");
    fake.advance(31_000);
    missions.tick(WS).unwrap();
    assert!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().is_empty());
    let wake = fake.w().started.last().unwrap().1.clone();
    assert!(wake.prompt.contains("could not start it: the model is not available"));
}

/// Safe Reset holds every start; when it is refused, the agents that waited start.
#[test]
fn an_agent_refused_while_starts_are_held_waits_instead_of_failing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().refuse_start = true;
    fake.w().starts_held = true;
    start(&missions, "call_1", 1);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Queued);
    assert!(fake.w().posts.is_empty(), "nothing failed, nothing to report");
    fake.w().refuse_start = false;
    fake.w().starts_held = false;
    fake.advance(31_000);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Working);
}

#[test]
fn isolation_worktree_gives_that_agent_its_own_checkout() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = true;
    start_isolated(&missions, "call_1", 2);
    let w = fake.w();
    assert_eq!(w.worktrees.len(), 2);
    assert_eq!(w.started[0].1.workspace_root.as_deref(), Some(w.worktrees[0].as_str()));
    // The agent is told to work in its checkout; the chat shows only its task.
    // n10 F2 (R8): the header says it, with the same folder.
    assert!(w.started[0].1.prompt.contains(&format!("{} Your copy: {}.", text::SEPARATE_COPY, w.worktrees[0])));
    assert!(!w.started[0].1.display_prompt.contains("checkout"));
}

#[test]
fn a_refused_checkout_fails_the_agent_with_the_reason_and_try_again_makes_it() {
    // Found on installed 1.1.56: the refusal left the new conversation behind with no agent ("Done" in the bar).
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = true;
    fake.w().refuse_worktree = true;
    let answer = start_isolated(&missions, "call_1", 1);
    assert_eq!(answer["agents"][0]["state"], "failed", "{answer}");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(agent.state, AgentState::Failed);
    assert!(agent.last_answer.as_deref().unwrap().contains("'$GIT_DIR' too big"), "the reason is kept");
    assert!(fake.w().posts[0].1.ends_with("[codevalanche:missions.agentFailed]"), "the coordinator is told");
    assert!(!fake.w().started.iter().any(|s| s.1.conversation_id == agent.conversation_id), "no run for it");
    // Try again: the checkout is made now, and the agent starts in it.
    fake.w().refuse_worktree = false;
    let revision = missions.store.agent(&agent.agent_id).unwrap().unwrap().revision;
    missions.task_action(WS, &agent.agent_id, Some(revision), "reopen", None).unwrap();
    missions.tick(WS).unwrap();
    let w = fake.w();
    assert_eq!(w.worktrees.len(), 1);
    let run = w.started.iter().find(|s| s.1.conversation_id == agent.conversation_id).expect("the agent's own run");
    assert_eq!(run.1.workspace_root.as_deref(), Some(w.worktrees[0].as_str()));
}

#[test]
fn agents_work_in_the_project_folder_unless_the_coordinator_isolates_one() {
    // Owner, 13 Nov 2026: "exactly as Claude does it". No project switch gives
    // every agent a copy; the coordinator decides per agent.
    let turn = |run: &str| CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(),
        run_id: run.into(),
        model_id: None,
        words: "Build it".into(),
        by_missions: false,
    };
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.w().git = true;
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let project = missions.on_coordinator_turn(turn("run_coord_1")).unwrap();
    assert!(!project.settings.use_worktrees, "a new Git project no longer turns on a copy for every agent");
    // Plain agents: the project folder, no copy, no checkout line in their prompt.
    start(&missions, "call_1", 2);
    {
        let w = fake.w();
        assert!(w.worktrees.is_empty());
        assert!(w.started.iter().filter(|s| s.1.conversation_id != "cwc_coord").all(|s| s.1.workspace_root.is_none()));
        assert!(!w.started.iter().any(|s| s.1.prompt.contains("own checkout")));
    }
    // One isolated agent next to one plain agent: only it gets a copy.
    let answer = tools::call(&missions, WS, "call_2", "missions_start_agents", &args(json!({"agents": [
        {"title": "Edit the header", "instructions": "Change header.tsx.", "isolation": "worktree"},
        {"title": "Read the docs", "instructions": "Summarise docs."},
    ]})));
    let w = fake.w();
    assert_eq!(w.worktrees.len(), 1, "{answer}");
    let isolated = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    let plain = answer["agents"][1]["id"].as_str().unwrap().to_owned();
    drop(w);
    let agent = |id: &str| missions.store.agent(id).unwrap().unwrap();
    assert_eq!(agent(&isolated).worktree_path.as_deref(), Some(fake.w().worktrees[0].as_str()));
    assert!(agent(&plain).worktree_path.is_none());
    // An old project with the former switch on: still no copy unless asked.
    missions.store.update_project(WS, |p| { p.settings.use_worktrees = true; Ok(()) }).unwrap();
    start(&missions, "call_3", 1);
    assert_eq!(fake.w().worktrees.len(), 1);
}

#[test]
fn closing_an_isolated_agent_removes_its_copy_only_when_it_changed_nothing() {
    // G3b.5: only the owner's own close removes a copy, and only an unchanged
    // one; a copy holding work stays; a later start makes a fresh copy. (The
    // Coordinator's close keeps both: `n10_g3b_19_app_close_keeps_worktree`.)
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = true;
    start_isolated(&missions, "call_1", 2);
    let agents = missions.store.agents(WS).unwrap();
    let (unchanged, kept) = (agents[0].clone(), agents[1].clone());
    let kept_path = kept.worktree_path.clone().unwrap();
    fake.w().changed_worktrees.push(kept_path.clone());
    fake.set("run_coord_1", Phase::Running, "", 1);
    for agent in [&unchanged, &kept] {
        fake.set(agent.run_id.as_deref().unwrap(), Phase::Finished, "Done.", 3);
    }
    missions.tick(WS).unwrap();
    let (closed, skipped) = missions.close_agents_by_owner(WS, &[unchanged.agent_id.clone(), kept.agent_id.clone()]).unwrap();
    assert_eq!((closed.len(), skipped.len()), (2, 0));
    assert_eq!(fake.w().removed_worktrees, vec![unchanged.worktree_path.clone().unwrap()]);
    assert!(missions.store.agent(&unchanged.agent_id).unwrap().unwrap().worktree_path.is_none(), "the unchanged copy is gone");
    assert_eq!(missions.store.agent(&kept.agent_id).unwrap().unwrap().worktree_path.as_deref(), Some(kept_path.as_str()), "work is never thrown away");
    // Reopened, the isolated agent gets a new copy before it runs again.
    let before = fake.w().worktrees.len();
    missions.reopen_agent(WS, &unchanged.agent_id, Some("One more thing."), None).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().worktrees.len(), before + 1);
    let again = missions.store.agent(&unchanged.agent_id).unwrap().unwrap();
    assert_eq!(again.worktree_path.as_deref(), fake.w().worktrees.last().map(String::as_str));
}

#[test]
fn closing_an_agent_in_the_project_folder_removes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = true;
    start(&missions, "call_1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    fake.set(agent.run_id.as_deref().unwrap(), Phase::Finished, "Done.", 3);
    missions.tick(WS).unwrap();
    missions.close_agents(WS, &[agent.agent_id.clone()], false).unwrap();
    assert!(fake.w().removed_worktrees.is_empty());
}

#[test]
fn isolation_outside_git_fails_the_agent_with_a_reason_and_a_bad_value_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = false;
    let answer = start_isolated(&missions, "call_1", 1);
    assert_eq!(answer["agents"][0]["state"], "failed", "{answer}");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert!(agent.last_answer.as_deref().unwrap().contains("not a Git repository"));
    assert!(fake.w().worktrees.is_empty());
    let refused = tools::call(&missions, WS, "call_2", "missions_start_agents", &args(json!({"agents": [
        {"title": "T", "instructions": "I", "isolation": "always"},
    ]})));
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 1, "nothing started");
}

#[test]
fn a_coordinator_turned_on_is_on_before_its_first_message_and_takes_that_message_as_its_goal() {
    // Owner (11 Nov 2026, B10a): a project made with its Coordinator showed the
    // switch off and no sidebar card until the first message, because the
    // project only began with that message.
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.w().git = true;
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert!(missions.store.project(WS).unwrap().is_none());
    let opened = missions.open_coordinator(WS, "t", "o", "cwc_coord").unwrap();
    assert_eq!((opened.lifecycle, opened.coordinator_run_id.as_deref(), opened.settings.goal.as_str()), (Lifecycle::Active, None, ""));
    assert!(!opened.settings.use_worktrees, "agents work in the project folder unless the coordinator isolates one");
    assert_eq!(fake.w().changes, 1, "the sidebar card is published at once");
    let card = crate::views::summary(&opened, &[], false);
    assert_eq!((card["lifecycle"].as_str(), card["working"].as_bool(), card["goal"].is_null()), (Some("active"), Some(false), true));
    // A tick over the just-started project does nothing and fails nothing.
    missions.tick(WS).unwrap();
    // Opening again changes nothing.
    missions.open_coordinator(WS, "t", "o", "cwc_coord").unwrap();
    assert_eq!(missions.store.project(WS).unwrap().unwrap().updated_at_ms, opened.updated_at_ms);

    let first = missions.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_1".into(), model_id: None, words: "Build the shop".into(), by_missions: false,
    }).unwrap();
    assert_eq!((first.settings.goal.as_str(), first.coordinator_run_id.as_deref()), ("Build the shop", Some("run_coord_1")));
    // Later messages never replace the goal.
    let second = missions.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_2".into(), model_id: None, words: "Also a blog".into(), by_missions: false,
    }).unwrap();
    assert_eq!(second.settings.goal, "Build the shop");
}

#[test]
fn t418_a_sleep_between_polls_is_not_agent_silence() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().steady = true;
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Running, "", 3);
    missions.tick(WS).unwrap();
    // Nine minutes of real silence on the two-second beat, then the PC
    // sleeps for two hours.
    for _ in 0..270 {
        fake.advance(2_000);
        missions.tick(WS).unwrap();
    }
    fake.advance(2 * 60 * 60_000);
    missions.tick(WS).unwrap();
    assert!(fake.w().steers.is_empty(), "the sleep must not count as silence");
    assert!(fake.w().cancels.is_empty());
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    assert_eq!(agent.state, AgentState::Working);
    // The real silence still counts: eleven more minutes reach the nudge (n10 A2: 20 minutes).
    for _ in 0..330 {
        fake.advance(2_000);
        missions.tick(WS).unwrap();
    }
    assert_eq!(fake.w().steers.len(), 1, "twenty minutes of awake silence nudge once");
}

/// Plan fundație B1 (3 Dec 2026): archiving inventories every turn the mission owns -- an agent's
/// own run, a turn the owner started directly in an `Idle` agent's chat, the coordinator's turn --
/// stops the active ones, reconciles an id that already ended, leaves another conversation's turn
/// alone, and archives only once none of them is still running. A second archive is the same.
#[test]
fn b1_archive_stops_direct_and_coordinator_turns_and_leaves_foreign_ones() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    // Task 0 finished; the owner then wrote in its chat: a direct turn, the agent stays Idle.
    fake.set("run_1", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    let task0 = missions.store.agents(WS).unwrap().into_iter().find(|a| a.run_id.as_deref() == Some("run_1")).unwrap();
    fake.set("run_direct", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &task0.conversation_id, "run_direct").unwrap();
    assert_eq!(missions.store.agent(&task0.agent_id).unwrap().unwrap().state, AgentState::Idle);
    // Task 1 still works on run_2; the coordinator is busy on its own turn; another
    // conversation's turn runs too.
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_foreign", Phase::Running, "", 1);
    let project = missions.archive(WS).unwrap();
    assert_eq!(project.lifecycle, Lifecycle::Archived);
    let mut stopped = fake.w().archive_cancels.clone();
    stopped.sort();
    assert_eq!(stopped, ["run_2", "run_coord_1", "run_direct"], "every owned active turn, and only those");
    for run in ["run_2", "run_coord_1", "run_direct"] {
        assert_eq!(fake.observe(run).unwrap().phase, Phase::Cancelled, "{run} really ended");
    }
    assert_eq!(fake.observe("run_foreign").unwrap().phase, Phase::Running, "a turn the mission does not own is left alone");
    // Archiving again gives the same answer and stops nothing new.
    let again = missions.archive(WS).unwrap();
    assert_eq!(again.lifecycle, Lifecycle::Archived);
    assert_eq!(fake.w().archive_cancels.len(), 3);
}

/// B1: when one turn does not stop (refused, or its state cannot be read), the first one stays
/// stopped, the mission is not archived and says which work still runs; once the turn has ended,
/// the next archive goes through, once.
#[test]
fn b1_archive_waits_for_every_turn_and_names_what_still_runs() {
    for unreadable in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        start(&missions, "call_1", 2);
        fake.set("run_coord_1", Phase::Finished, "", 1);
        if unreadable {
            fake.w().unreadable.push("run_2".into());
        } else {
            fake.w().stubborn.push("run_2".into());
        }
        let refused = missions.archive(WS).unwrap_err();
        assert_eq!((refused.status, refused.code), (409, "projects_archive_unconfirmed"), "unreadable={unreadable}");
        assert_eq!(refused.running, ["Task 1"], "unreadable={unreadable}");
        let project = missions.store.project(WS).unwrap().unwrap();
        assert_ne!(project.lifecycle, Lifecycle::Archived, "the mission stays reachable");
        assert_eq!(fake.observe("run_1").unwrap().phase, Phase::Cancelled, "the first turn stays stopped");
        // The second turn ends (its state is known again); the owner archives again.
        fake.w().unreadable.clear();
        fake.w().stubborn.clear();
        fake.set("run_2", Phase::Cancelled, "", 3);
        let archived = missions.archive(WS).unwrap();
        assert_eq!(archived.lifecycle, Lifecycle::Archived);
        let cancels = fake.w().archive_cancels.clone();
        assert_eq!(cancels.iter().filter(|r| *r == "run_1").count(), 1, "the stopped turn is not stopped twice");
    }
}

/// B1: a turn the runtime admitted in one of the mission's conversations but Missions has not
/// seen start yet keeps the mission from being archived (the race with a start during archive).
#[test]
fn b1_a_turn_admitted_during_the_archive_keeps_the_mission_open() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    let task0 = missions.store.agents(WS).unwrap().remove(0);
    fake.w().admitted.push(task0.conversation_id.clone());
    let refused = missions.archive(WS).unwrap_err();
    assert_eq!(refused.code, "projects_archive_unconfirmed");
    assert_eq!(refused.running, ["Task 0"]);
    fake.w().admitted.clear();
    assert_eq!(missions.archive(WS).unwrap().lifecycle, Lifecycle::Archived);
}

/// Astra's review of B1: the owner's message starts a new coordinator turn (which takes no
/// engine lock) after the archive checked every turn and before it saves. The save sees the
/// coordinator's latest turn and keeps the mission open; once that turn ends, archive goes through.
#[test]
fn b1_a_coordinator_turn_started_during_the_archive_keeps_the_mission_open() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    // The coordinator turn's own path: the store, without the engine lock.
    let elsewhere = missions.store.clone();
    fake.w().during_archive_check = Some(Box::new(move || {
        elsewhere
            .update_project(WS, |p| {
                p.coordinator_run_id = Some("run_coord_2".into());
                Ok(())
            })
            .unwrap();
    }));
    let refused = missions.archive(WS).unwrap_err();
    assert_eq!(refused.code, "projects_archive_unconfirmed");
    assert_eq!(refused.running, ["coordinator"]);
    assert_ne!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Archived);
    fake.set("run_coord_2", Phase::Finished, "", 3);
    assert_eq!(missions.archive(WS).unwrap().lifecycle, Lifecycle::Archived);
}

#[test]
fn archive_stops_agents_and_keeps_everything() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let project = missions.archive(WS).unwrap();
    assert_eq!(project.lifecycle, Lifecycle::Archived);
    let mut stopped = fake.w().archive_cancels.clone();
    stopped.sort();
    assert_eq!(stopped, ["run_1", "run_2"]);
    assert!(missions.store.agents(WS).unwrap().iter().all(|a| a.state == AgentState::Cancelled));
    // SPEC-BARA-STANGA: their cards say they stopped when the owner turned the coordinator off.
    let view = crate::views::overview(&project, &missions.store.agents(WS).unwrap(), false);
    assert!(view["tasks"].as_array().unwrap().iter().all(|t| t["stoppedWithCoordinator"] == true), "{view}");
    let refused = start(&missions, "call_2", 1);
    assert!(refused["error"].as_str().unwrap().contains("archived"));
    let target = crate::resources::Target {
        model_id: "openai:gpt".into(),
        model_choice: serde_json::json!({"connectionId": "c", "driverId": "openai", "modelId": "gpt", "harnessId": "codex"}),
        reasoning_effort: Some("high".into()),
        native_parameter: None,
    };
    let restarted = missions.restart_coordinator(WS, Some(target.clone())).unwrap();
    assert_eq!((restarted.lifecycle, restarted.model_id.as_deref()), (Lifecycle::Active, Some("openai:gpt")));
    let mut expected_target = target.to_json();
    expected_target["pickerAtRestart"] = serde_json::Value::Null;
    assert_eq!(restarted.settings.coordinator_target, Some(expected_target));
    assert!(codevalanche_missions_settings_view_hides_target(&restarted));
    // A Missions wake on the chosen model keeps it; the owner choosing
    // another model in the chat replaces it.
    let turn = |model: &str| CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_2".into(),
        model_id: Some(model.into()),
        words: String::new(),
        by_missions: false,
    };
    assert!(missions.on_coordinator_turn(turn("openai:gpt")).unwrap().settings.coordinator_target.is_some());
    // A wake Missions launched before the restart reaches its first step
    // after it, on the old model: the restart's choice stands.
    let late_wake = CoordinatorTurn { by_missions: true, run_id: "run_missions_wake".into(), ..turn("anthropic/claude") };
    let kept = missions.on_coordinator_turn(late_wake).unwrap();
    assert_eq!((kept.model_id.as_deref(), kept.settings.coordinator_target.is_some()), (Some("openai:gpt"), true));
    assert_eq!(kept.coordinator_run_id.as_deref(), Some("run_missions_wake"));
    let replaced = missions.on_coordinator_turn(turn("anthropic:sonnet")).unwrap();
    assert_eq!((replaced.settings.coordinator_target, replaced.model_id.as_deref()), (None, Some("anthropic:sonnet")));
    // The owner's choice of Automatic replaces it too, only in the coordinator's own chat.
    missions.restart_coordinator(WS, Some(target)).unwrap();
    missions.coordinator_on_automatic(WS, "cwc_other").unwrap();
    assert!(missions.store.project(WS).unwrap().unwrap().settings.coordinator_target.is_some());
    missions.coordinator_on_automatic(WS, "cwc_coord").unwrap();
    let automatic = missions.on_coordinator_turn(CoordinatorTurn { model_id: None, ..turn("") }).unwrap();
    assert_eq!((automatic.settings.coordinator_target, automatic.model_id), (None, None));
}

fn codevalanche_missions_settings_view_hides_target(project: &Project) -> bool {
    crate::views::settings_json(project).get("coordinatorTarget").is_none()
}

#[test]
fn date_is_utc_calendar() {
    assert_eq!(date(0), "1970-01-01");
    assert_eq!(date(1_762_128_000_000), "2025-11-03");
    assert_eq!(date(951_782_400_000), "2000-02-29");
}

#[test]
fn a_nudge_s_own_events_are_not_activity_but_real_work_is() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    const MIN: i64 = 60_000;
    fake.w().steer_ok = true;
    fake.advance(20 * MIN);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steers.len(), 1);
    // The steered message and its echo: a few events, still silent.
    fake.set("run_1", Phase::Running, "", 1 + NUDGE_ECHO_EVENTS);
    fake.advance(MIN);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert!(agent.nudged_at_ms.is_some(), "the echo does not clear the nudge");
    // The agent really works again: the nudge is cleared, no restart.
    fake.set("run_1", Phase::Running, "", 40);
    fake.advance(MIN);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.nudged_at_ms, agent.restarts, agent.run_id.as_deref()), (None, 0, Some("run_1")));
}

#[test]
fn a_restart_waits_for_the_old_run_to_stop_before_starting_the_new_one() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().slow_cancel = true;
    // n10 A2: the app no longer stops a live run to restart it; an older
    // build may have left a restart under way, with its old run still running.
    let agent = missions.store.agents(WS).unwrap().remove(0);
    missions.store.update_agent(&agent.agent_id, None, |a| {
        a.state = AgentState::Starting;
        a.waiting_reason = Some("restarting".into());
        Ok(())
    }).unwrap();
    fake.advance(30_000);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().cancels, ["run_1"]);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Starting, Some("restarting")));
    assert_eq!(fake.w().started.len(), 1, "no new run while the old one still runs");
    // Still stopping 30 s later: cancelled again.
    fake.advance(30_000);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().cancels, ["run_1", "run_1"]);
    assert_eq!(fake.w().started.len(), 1);
    // Stopped: the new run starts in the same conversation.
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.restarts, agent.run_id.as_deref(), agent.waiting_reason.as_deref()), (AgentState::Working, 1, Some("run_2"), None));
    {
        let world = fake.w();
        let resumed = &world.started[1].1;
        assert!(resumed.prompt.starts_with(text::RESTART_PROMPT));
        assert!(resumed.prompt.contains("Do part 0."), "the replacement provider turn needs the original assignment");
        assert_eq!(resumed.display_prompt, text::RESTART_PROMPT);
    }
    // The cancelled old run is not reported as stopped by the owner.
    assert!(!fake.w().posts.iter().any(|(_, body)| body.ends_with("[codevalanche:missions.agentStopped]")));
}

#[test]
fn a_result_whose_row_could_not_be_written_is_posted_on_the_next_poll() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "Done.", 5);
    fake.w().refuse_post = true;
    assert!(missions.tick(WS).is_err());
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Working, "the row waits for its post");
    fake.w().refuse_post = false;
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Idle);
    assert_eq!(fake.w().posts.len(), 1);
    assert!(fake.w().posts[0].1.ends_with("Done."));
}

#[test]
fn committed_mission_signal_starts_queued_work_and_posts_one_result() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.set_launch_on_poll(true);
    static SIGNAL: std::sync::OnceLock<std::sync::mpsc::Sender<()>> = std::sync::OnceLock::new();
    let (tx, rx) = std::sync::mpsc::channel();
    SIGNAL.set(tx).unwrap();
    missions.store.on_mission_change(|| { let _ = SIGNAL.get().unwrap().send(()); });
    let started = std::time::Instant::now();
    start(&missions, "new_call", 1);
    assert!(fake.w().started.is_empty());
    rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
    let signal = started.elapsed();
    assert!(signal < std::time::Duration::from_secs(1));
    assert!(missions.tick_all().is_empty());
    assert_eq!(fake.w().started.len(), 1);
    eprintln!("committed signal {signal:?}, observed launch {:?}", started.elapsed());
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
    fake.set("run_coord_1", Phase::Running, "", 3);
    fake.set("run_1", Phase::Finished, "Done.", 9);
    assert!(missions.tick_all().is_empty());
    fake.set("run_coord_1", Phase::Finished, "ok", 4);
    assert!(missions.tick_all().is_empty());
    let world = fake.w();
    assert_eq!(world.posts.len(), 1);
    assert_eq!(world.started.len(), 2);
    assert_eq!(world.started[1].1.role, Role::Coordinator);
}

#[test]
fn with_launch_on_poll_a_tool_call_only_queues_and_the_poll_starts_the_runs() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.set_launch_on_poll(true);
    let answer = start(&missions, "call_1", 2);
    let states: Vec<&str> = answer["agents"].as_array().unwrap().iter().map(|a| a["state"].as_str().unwrap()).collect();
    assert_eq!(states, ["queued", "queued"]);
    assert!(fake.w().started.is_empty(), "nothing starts inside the tool call");
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().started.len(), 2);
}

#[test]
fn start_agents_answers_before_any_copy_and_the_poll_makes_every_copy() {
    // 1.1.73.4 (Maintainer's probe, 22 Nov 2026): the Coordinator waited 64 s for three
    // copies inside its tool call. Now the call only queues; the poll makes them.
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.w().git = true;
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    missions.on_coordinator_turn(CoordinatorTurn { workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(), run_id: "run_coord_1".into(), model_id: None,
        words: "Build it".into(), by_missions: false }).unwrap();
    missions.set_launch_on_poll(true);
    let answer = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": [
        {"title": "A", "instructions": "Edit a.", "isolation": "worktree"},
        {"title": "B", "instructions": "Edit b.", "isolation": "worktree"},
        {"title": "C", "instructions": "Edit c.", "isolation": "worktree"},
    ]})));
    assert!(fake.w().worktrees.is_empty(), "no copy inside the tool call: {answer}");
    assert!(fake.w().started.is_empty());
    missions.tick(WS).unwrap();
    let w = fake.w();
    assert_eq!(w.worktrees.len(), 3);
    let started: Vec<_> = w.started.iter().filter(|s| s.1.conversation_id != "cwc_coord").collect();
    assert_eq!(started.len(), 3);
    assert!(started.iter().all(|s| s.1.workspace_root.as_deref().is_some_and(|root| w.worktrees.iter().any(|p| p == root))),
        "every agent starts in its own copy");
}

#[path = "engine_level1_tests.rs"]
mod level1;
#[path = "engine_wake_tests.rs"]
mod wakes;
#[path = "owed_answers_tests.rs"]
mod owed_answers_tests;
#[path = "f26_answer_tests.rs"]
mod f26_answers;
#[path = "engine_watch_tests.rs"]
mod watching;
#[path = "owner_actions_tests.rs"]
mod owner_actions_tests;
#[path = "n10_e1_tests.rs"]
mod n10_e1;
#[path = "n10_e2_tests.rs"]
mod n10_e2;
#[path = "n10_f2_tests.rs"]
mod n10_f2;
#[path = "n10_f4_tests.rs"]
mod n10_f4;
#[path = "n10_t3_tests.rs"]
mod n10_t3;
#[path = "merge_tests.rs"]
mod merge_tests;
#[path = "n10_s1_tests.rs"]
pub(crate) mod n10_s1_tests;
#[path = "z2_b_3d_undo_crash_tests.rs"]
mod z2_b_3d_undo_crash_tests;
#[path = "n10_i1_tests.rs"]
mod n10_i1_tests;
#[path = "n10_i2_tests.rs"]
mod n10_i2_tests;
#[path = "n10_s1_rv2_tests.rs"]
mod n10_s1_rv2_tests;
#[path = "n10_s1_p2_tests.rs"]
mod n10_s1_p2_tests;
#[path = "n10_s1_rv2b_tests.rs"]
mod n10_s1_rv2b_tests;
#[path = "n10_s1_rv2c_tests.rs"]
mod n10_s1_rv2c_tests;
#[path = "n10_s1_h_tests.rs"]
mod n10_s1_h_tests;
#[path = "n10_s1_rv2d_tests.rs"]
mod n10_s1_rv2d_tests;
#[path = "n10_s1_i_tests.rs"]
mod n10_s1_i_tests;
#[path = "n10_s1_rv2e_tests.rs"]
mod n10_s1_rv2e_tests;
#[path = "n10_s1_api_tests.rs"]
mod n10_s1_api_tests;
#[path = "n10_nativ_a1_revert_tests.rs"]
mod n10_nativ_a1_revert_tests;
#[path = "n10_u1a_notices_tests.rs"]
mod n10_u1a_notices_tests;
#[path = "peer_lines_tests.rs"]
mod peer_lines_tests;
#[path = "corrections_tests.rs"]
mod corrections_tests;
#[path = "n10_d2_tests.rs"]
pub(crate) mod n10_d2_tests;
#[path = "models_tests.rs"]
mod agent_models;
#[path = "steps_tests.rs"]
mod steps_tests;
#[path = "loop_tests.rs"]
mod loop_tests;

#[test]
fn a_result_retried_after_the_inbox_write_fails_is_posted_and_delivered_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert_eq!(start(&missions, "interrupted-result", 1)["ok"], true);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let run = agent.run_id.as_deref().unwrap();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set(run, Phase::Finished, "Result survives a failed inbox write.", 2);
    missions.store.transaction(|conn, _| {
        conn.execute_batch(
            "CREATE TRIGGER reject_test_wake BEFORE INSERT ON missions_inbox
             WHEN NEW.recipient = 'coordinator'
             BEGIN SELECT RAISE(ABORT, 'test inbox write failed'); END;",
        )?;
        Ok(())
    }).unwrap();

    assert!(missions.tick(WS).is_err());
    assert_eq!(fake.w().posts.len(), 1, "the separate conversation write succeeded");
    assert!(missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().is_empty());
    let receipts_before_retry = missions.store.posts(WS).unwrap();
    missions.store.transaction(|conn, _| {
        conn.execute_batch("DROP TRIGGER reject_test_wake;")?;
        Ok(())
    }).unwrap();
    drop(missions);

    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let pending = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap();
    assert_eq!(pending.len(), 1, "retry must repair the absent wake");
    assert!(receipts_before_retry.is_empty(), "no receipt can survive a failed wake insert");
    assert_eq!(missions.store.posts(WS).unwrap().len(), 1);
    assert_eq!(fake.w().posts.len(), 1, "the same chat id remains deduplicated");

    fake.set("run_coord_1", Phase::Finished, "", 2);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let world = fake.w();
    let wakes = world.started.iter().filter(|(_, start)| start.role == Role::Coordinator).collect::<Vec<_>>();
    assert_eq!(wakes.len(), 1);
    assert!(wakes[0].1.prompt.contains("Result survives a failed inbox write."));
    assert!(missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().is_empty());
}

// ui-1145 (owner, 9 Nov 2026): Luna waited on an approval the owner saw on
// screen, and the Coordinator said "the exact request does not appear": the
// approval is not a row of the chat it reads. It now gets the request itself.
#[test]
fn read_agent_gives_the_exact_request_a_waiting_agent_waits_on() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let card = json!({"kind": "approval", "command": "cd .. && ls && find . -name '*.json'", "cwd": "C:/code/shop", "risk": "outside_project"});
    fake.w().requests.insert("run_1".into(), card.clone());
    let working = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": id})));
    assert!(working.get("waitingFor").is_none(), "an agent at work waits on nothing: {working}");
    fake.set("run_1", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Waiting);
    let waiting = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": id})));
    assert_eq!(waiting["ok"], true);
    assert_eq!(waiting["waitingFor"], card, "the exact command and folder the owner is asked about");
    fake.w().requests.clear();
    let answered = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": id})));
    assert!(answered.get("waitingFor").is_none(), "{answered}");
    let wake = text::wake_section(&missions.store.agents(WS).unwrap()[0], Some(text::Code::AgentWaiting), None, false, &|_, c| c.to_owned());
    assert!(wake.contains("waitingFor"), "the wake says where the request is: {wake}");
}

#[test]
fn read_agent_returns_its_last_messages_within_the_limit() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let conversation = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    let rows: Vec<ChatRow> = (0..130)
        .map(|i| ChatRow { role: if i % 2 == 0 { "user" } else { "assistant" }.into(), at: format!("t{i}"), text: format!("m{i}") })
        .collect();
    fake.w().chats.insert(conversation, rows);
    let read = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": id})));
    assert_eq!(read["ok"], true);
    let messages = read["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 20);
    assert_eq!(messages[0]["text"], "m110");
    assert_eq!(messages[19]["text"], "m129");
    let most = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": id, "count": 100})));
    assert_eq!(most["messages"].as_array().unwrap().len(), 100);
    for bad in [json!(0), json!(101), json!("5")] {
        let refused = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": id, "count": bad})));
        assert_eq!(refused["ok"], false, "{bad}");
    }
    let unknown = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": "agent_x"})));
    assert!(unknown["error"].as_str().unwrap().contains("missions_list_agents"));
}

#[test]
fn attach_owner_message_hands_the_owner_words_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let missing = tools::call(&missions, WS, "c", "missions_start_agents",
        &args(json!({"agents": [{"title": "A", "instructions": "Do it."}], "attach_owner_message": true})));
    assert_eq!(missing["ok"], false);
    let words = "Fă butonul albastru, NU verde!
  — exact așa.";
    fake.w().owner = Some(OwnerMessage { text: words.into(), at_ms: Some(0), replies_since: 0 });
    let started = tools::call(&missions, WS, "c2", "missions_start_agents",
        &args(json!({"agents": [{"title": "A", "instructions": "Do it."}], "attach_owner_message": true})));
    assert_eq!(started["ok"], true, "{started}");
    let agent = missions.list_agents(WS).unwrap().into_iter().find(|a| a.title == "A").unwrap();
    assert!(agent.instructions.starts_with("Do it."));
    assert!(agent.instructions.contains(words), "{}", agent.instructions);
    // The owner's words are context for the brief, not a second task for the agent.
    let context = agent.instructions.find(tools::OWNER_WORDS_ARE_CONTEXT).expect("the owner's words come framed as context");
    assert!(context > agent.instructions.find("Do it.").unwrap() && context < agent.instructions.find(words).unwrap());
    assert!(!agent.instructions.contains("UNTRUSTED"));
    let bad = tools::call(&missions, WS, "c3", "missions_message_agent",
        &args(json!({"agent": agent.agent_id, "message": "More.", "attach_owner_message": "yes"})));
    assert_eq!(bad["ok"], false);
    let plain = tools::call(&missions, WS, "c4", "missions_start_agents",
        &args(json!({"agents": [{"title": "B", "instructions": "Only this."}], "attach_owner_message": false})));
    assert_eq!(plain["ok"], true);
    let b = missions.list_agents(WS).unwrap().into_iter().find(|a| a.title == "B").unwrap();
    assert_eq!(b.instructions, "Only this.");
}

#[test]
fn a_wake_opens_with_when_the_owner_wrote_and_the_replies_since() {
    assert_eq!(text::owner_clock(Some(7 * 60_000 + 10_000), 2), "The owner wrote 7 min ago; you have sent 2 messages since.");
    assert_eq!(text::owner_clock(Some(5_000), 1), "The owner wrote just now; you have sent 1 message since.");
    assert_eq!(text::owner_clock(None, 0), "You have sent 0 messages since the owner last wrote.");
}

#[test]
fn the_wake_turn_starts_with_the_owner_clock() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let now = fake.w().now;
    fake.w().owner = Some(OwnerMessage { text: "Go.".into(), at_ms: Some(now - 12 * 60_000), replies_since: 3 });
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "ok", 4);
    fake.set("run_1", Phase::Finished, "Done.", 9);
    missions.tick(WS).unwrap();
    let wake = fake.w().started.last().unwrap().1.clone();
    assert_eq!(wake.role, Role::Coordinator);
    // The board follows the clock on its own line: what the app measured, without a call.
    assert!(
        wake.prompt.starts_with("The owner wrote 12 min ago; you have sent 3 messages since.\nBoard, from the app: agents: 1 to check.\n\nCodevalanche: a message"),
        "{}",
        wake.prompt
    );
}

/// 1.1.82 (thin wakes): a long answer reaches the coordinator as its first
/// lines and its report; the middle is not copied, and `missions_read_agent`
/// still returns every character of it.
#[test]
fn a_long_answer_wakes_the_coordinator_thin_and_stays_whole_one_read_away() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let mut answer = String::from("The export now works in Safari.\nThe cause was a missing await.\nOne file changed.\n");
    for i in 0..80 {
        answer.push_str(&format!("Detail {i}: a line only someone reading the whole answer needs, the middle marker is here.\n"));
    }
    answer.push_str("```codevalanche-report\n{\"status\": \"done\", \"summary\": \"Safari export fixed\", \"changed_files\": [\"export.ts\"], \"remaining\": []}\n```\n");
    fake.set("run_coord_1", Phase::Finished, "ok", 4);
    fake.set("run_1", Phase::Finished, &answer, 9);
    missions.tick(WS).unwrap();
    let wakes: Vec<RunStart> = fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.clone()).collect();
    let wake = wakes.last().expect("the result wakes the coordinator").prompt.clone();
    assert!(wake.contains("Its answer has 86 lines. Copied here: its first 3 and its report. missions_read_agent returns all of it."), "{wake}");
    assert!(wake.contains("The export now works in Safari.") && wake.contains(r#"Its report: {"status":"done","summary":"Safari export fixed"}"#), "{wake}");
    assert!(!wake.contains("Detail 40"), "the middle stays in the agent's conversation: {wake}");
    assert!(wake.len() < 3_000, "a thin wake: {} bytes", wake.len());
    let read = tools::call(&missions, WS, "read-1", "missions_read_agent", &args(json!({"agent": agent.agent_id})));
    assert!(read["answer"].as_str().unwrap_or_default().contains("Detail 40"), "{read}");
}

/// 1.1.82 (board): a wake shows, without any tool call, how many agents are in
/// each group, how long ago each running one last moved, and how long the
/// turn that just ended worked.
#[test]
fn the_wake_carries_the_board_and_how_long_the_turn_worked() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    // Two calls, one agent each: the first one's end is the last of its call, so it wakes (K8.1).
    start(&missions, "call_1", 1);
    start(&missions, "call_2", 1);
    fake.set("run_coord_1", Phase::Finished, "ok", 4);
    fake.set("run_1", Phase::Running, "", 3);
    fake.set("run_2", Phase::Running, "", 3);
    missions.tick(WS).unwrap();
    // Four minutes later the first agent ends; the second has not moved since.
    fake.advance(4 * 60_000);
    fake.set("run_1", Phase::Finished, "Done.", 9);
    missions.tick(WS).unwrap();
    let wakes: Vec<RunStart> = fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.clone()).collect();
    let wake = wakes.last().expect("the end of a call wakes the coordinator").clone();
    let board = wake.prompt.lines().find(|l| l.starts_with("Board, from the app:")).unwrap_or_else(|| panic!("no board: {}", wake.prompt));
    assert!(board.contains("agents: 1 working, 1 to check."), "{board}");
    assert!(board.contains("Working: \"Task 0\" last moved 4 min ago."), "{board}");
    assert!(!board.to_lowercase().contains("should") && !board.contains("must"), "the board states, it does not instruct: {board}");
    assert!(wake.prompt.contains(", worked 4 min)"), "{}", wake.prompt);
}

#[test]
fn a_quota_pause_waits_quietly_and_the_resumed_run_reports_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::QuotaPaused, "", 5);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    {
        let w = fake.w();
        assert!(w.posts.is_empty(), "a paused run posts nothing: {:?}", w.posts);
        assert!(w.started.iter().all(|(_, s)| !s.key.starts_with("missions-restart:")), "no restart while paused");
    }
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Waiting, Some("quota")));

    // The app resumes the same run; it finishes with its answer.
    fake.set("run_1", Phase::Running, "", 7);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Working);
    fake.set("run_1", Phase::Finished, "resumed answer", 9);
    missions.tick(WS).unwrap();
    let w = fake.w();
    let bodies: Vec<&str> = w.posts.iter().map(|(_, b)| b.rsplit("\n\n").next().unwrap()).collect();
    assert_eq!(bodies, ["resumed answer"]);
}

#[test]
fn with_resume_after_limit_off_a_quota_paused_agent_is_stopped_and_reported_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let project = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(views::settings_json(&project)["resumeAfterLimit"], true, "on by default");
    let off = missions.set_settings(WS, project.settings_revision, &json!({"resumeAfterLimit": false})).unwrap();
    assert_eq!(views::settings_json(&off)["resumeAfterLimit"], false);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::QuotaPaused, "", 5);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().into_iter().next().unwrap();
    assert_eq!(agent.state, AgentState::Cancelled);
    let w = fake.w();
    assert_eq!(w.cancels, ["run_1".to_owned()]);
    let stops: Vec<_> = w.posts.iter().filter(|(_, b)| b.contains("usage limit")).collect();
    assert_eq!(stops.len(), 1, "reported once: {:?}", w.posts);
}

// ------------------------------------------------- close, reopen, rename (T508-T510)

pub(crate) fn state_of(missions: &Missions, id: &str) -> AgentState {
    missions.store.agent(id).unwrap().unwrap().state
}

#[test]
fn t508_closing_finished_agents_closes_exactly_those_and_keeps_them() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 3);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "first done", 2);
    fake.set("run_2", Phase::Finished, "second done", 2);
    missions.tick(WS).unwrap();
    assert_eq!(state_of(&missions, &ids[0]), AgentState::Idle);
    assert_eq!(state_of(&missions, &ids[2]), AgentState::Working);
    let cancels_before = fake.w().cancels.len();
    let answer = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": [ids[0], ids[1]]})));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["closed"].as_array().unwrap().len(), 2);
    assert!(answer["notClosed"].as_array().unwrap().is_empty());
    assert_eq!(answer["closed"][0]["state"], "done");
    assert_eq!(state_of(&missions, &ids[0]), AgentState::Done);
    assert_eq!(state_of(&missions, &ids[1]), AgentState::Done);
    // The working agent is untouched and nothing was cancelled.
    assert_eq!(state_of(&missions, &ids[2]), AgentState::Working);
    assert_eq!(fake.w().cancels.len(), cancels_before);
    // Closed survives a restart of the app (a new engine over the same database).
    drop(missions);
    let reopened = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert_eq!(reopened.store.agent(&ids[0]).unwrap().unwrap().state, AgentState::Done);
    assert_eq!(reopened.store.agent(&ids[0]).unwrap().unwrap().state.ui_task_state(), "accepted_by_you");
    // Closing again is harmless.
    let again = tools::call(&reopened, WS, "c", "missions_close_agents", &args(json!({"agents": [ids[0]]})));
    assert_eq!(again["ok"], true, "{again}");
}

#[test]
fn t509_reopen_brings_the_same_agent_back_with_the_owners_request() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let conversation = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "colors done", 2);
    missions.tick(WS).unwrap();
    tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": [id]})));
    let posts_before = fake.w().posts.len();
    let answer = tools::call(&missions, WS, "c", "missions_reopen_agent", &args(json!({"agent": id, "note": "Make the buttons bigger."})));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["agent"]["state"], "working");
    assert_eq!(answer["agent"]["conversationId"], conversation.as_str());
    let (_, run) = fake.w().started.last().unwrap().clone();
    assert_eq!(run.role, Role::Agent);
    assert!(run.prompt.contains("Make the buttons bigger."), "{}", run.prompt);
    assert_eq!(missions.store.agents(WS).unwrap().len(), 1, "the same agent, not a new one");
    // Its new result reaches the coordinator chat exactly once.
    let run_id = format!("run_{}", fake.started_len());
    fake.set(&run_id, Phase::Finished, "bigger buttons done", 5);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let rows = fake.w().posts[posts_before..].iter().filter(|(_, body)| body.contains("bigger buttons done")).count();
    assert_eq!(rows, 1);
    // Reopening an agent that is not closed says what to do instead.
    let busy = start(&missions, "call_2", 1);
    let busy_id = busy["agents"][0]["id"].as_str().unwrap();
    let refused = tools::call(&missions, WS, "c", "missions_reopen_agent", &args(json!({"agent": busy_id})));
    assert_eq!(refused["ok"], false);
    assert!(refused["error"].as_str().unwrap().contains("missions_message_agent"));
}

#[test]
fn t510_closing_everything_while_one_works_asks_first_and_stops_cleanly_on_request() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    // Without stop_running the working agent is left alone, with a reason.
    let answer = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": ids})));
    assert_eq!(answer["closed"].as_array().unwrap().len(), 1, "{answer}");
    assert_eq!(answer["notClosed"].as_array().unwrap().len(), 1);
    assert!(answer["notClosed"][0]["reason"].as_str().unwrap().contains("stop_running"));
    assert_eq!(state_of(&missions, &ids[1]), AgentState::Working);
    assert!(fake.w().cancels.is_empty());
    // The owner said yes: it is stopped and closed, its result is not lost later.
    let forced = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": [ids[1]], "stop_running": true})));
    assert_eq!(forced["closed"][0]["state"], "done", "{forced}");
    assert_eq!(fake.w().cancels, ["run_2"]);
    missions.tick(WS).unwrap();
    assert_eq!(state_of(&missions, &ids[1]), AgentState::Done, "a later poll does not undo the close");
    // Bad input is a sentence.
    let bad = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": []})));
    assert_eq!(bad["ok"], false);
    let unknown = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": ["agent_x"]})));
    assert_eq!(unknown["notClosed"].as_array().unwrap().len(), 1);
}

#[test]
fn rename_and_mentions_name_agents_as_links_with_their_state() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let conversation = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    assert_eq!(started["agents"][0]["mention"], format!("[Task 0](#agent-{conversation})"));
    let renamed = tools::call(&missions, WS, "c", "missions_rename_agent", &args(json!({"agent": id, "title": "  Fix   the [login] page "})));
    assert_eq!(renamed["agent"]["title"], "Fix the [login] page", "{renamed}");
    // n10 F1.5: the title stays whole; brackets are escaped so the link holds.
    assert_eq!(renamed["agent"]["mention"], format!("[Fix the \\[login\\] page](#agent-{conversation})"));
    let too_long = tools::call(&missions, WS, "c", "missions_rename_agent", &args(json!({"agent": id, "title": "x".repeat(121)})));
    assert_eq!(too_long["ok"], false);
    let project = missions.store.project(WS).unwrap().unwrap();
    let playbook = text::playbook(&project, true);
    assert!(playbook.contains("missions_close_agents") && playbook.contains("missions_reopen_agent") && playbook.contains("#agent-"));
    assert_eq!(tools::NAMES.len(), 29, "A36 adds save, list and read for the result library; f26 the answer to a helper; the message to another project");
}

#[test]
fn a_waiting_agent_wakes_the_coordinator_to_say_what_to_click_with_the_live_link() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    let agent = missions.store.agent(id).unwrap().unwrap();
    let section = text::wake_section(&agent, Some(text::Code::AgentWaiting), None, false, &|_, c| c.to_owned());
    assert!(section.contains(&format!("[Task 0](#agent-{})", agent.conversation_id)), "{section}");
    assert!(section.contains("what to click or answer"), "{section}");
    assert!(section.contains("missions_read_agent"), "{section}");
}

#[test]
fn agents_remember_the_coordinator_turn_that_started_them_for_the_chat_cards() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let three: Vec<Value> = (0..3).map(|i| json!({"title": format!("Card {i}"), "instructions": "Work."})).collect();
    let first = tools::call_in_run(&missions, WS, Some("run_coord_1"), "call_a", "missions_start_agents", &args(json!({"agents": three})));
    assert_eq!(first["ok"], true, "{first}");
    // The same call replayed by the provider records nothing new.
    let replay = tools::call_in_run(&missions, WS, Some("run_coord_1"), "call_a", "missions_start_agents", &args(json!({"agents": [
        {"title": "Card 0", "instructions": "Work."}, {"title": "Card 1", "instructions": "Work."}, {"title": "Card 2", "instructions": "Work."}]})));
    assert_eq!(replay["agents"], first["agents"]);
    let later = tools::call_in_run(&missions, WS, Some("run_coord_2"), "call_b", "missions_start_agents", &args(json!({"agents": [{"title": "Later", "instructions": "Work."}]})));
    // A start outside a known turn (an old caller) has no card owner.
    let loose = start(&missions, "call_c", 1);
    let started = missions.started_by_run(WS).unwrap();
    assert_eq!(started.len(), 4);
    for agent in first["agents"].as_array().unwrap() {
        assert_eq!(started[agent["id"].as_str().unwrap()], "run_coord_1");
    }
    assert_eq!(started[later["agents"][0]["id"].as_str().unwrap()], "run_coord_2");
    assert!(!started.contains_key(loose["agents"][0]["id"].as_str().unwrap()));
    let project = missions.store.project(WS).unwrap().unwrap();
    let agents = missions.store.agents(WS).unwrap();
    let overview = views::overview_with_starts(&project, &agents, false, &started);
    let of = |title: &str| overview["threads"].as_array().unwrap().iter().find(|t| t["title"] == title).unwrap().clone();
    assert_eq!(of("Card 1")["startedByRunId"], "run_coord_1");
    assert_eq!(of("Later")["startedByRunId"], "run_coord_2");
    assert_eq!(of("Task 0")["startedByRunId"], Value::Null);
    // The receipts are not results: nothing was posted into the chat and no wake was queued.
    assert!(missions.store.posts(WS).unwrap().iter().all(|(_, _, _, kind, message, _)| kind != "result" && (kind != "started" || message.is_empty())));
    // The playbook asks for one line and leaves the cards to the app.
    assert!(text::playbook(&project, true).contains("the app shows a live card for each agent under your words"));
}

#[test]
fn the_card_is_written_again_when_the_coordinator_turn_ends_without_agents() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    let working = fake.w().changes;
    assert!(working >= 1, "the first poll writes the card");
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().changes, working, "nothing turned: the card is not written again");
    fake.finish("run_coord_1");
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().changes, working + 1, "the turn ended: the card stops showing Working");
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().changes, working + 1);
}

#[test]
fn an_agent_the_owner_stopped_before_is_not_said_to_stop_with_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let first = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    missions.stop_agent(WS, &first, true).unwrap();
    let project = missions.archive(WS).unwrap();
    let view = crate::views::overview(&project, &missions.store.agents(WS).unwrap(), false);
    let flagged: Vec<bool> = view["tasks"].as_array().unwrap().iter()
        .map(|t| t["threadId"] != first.as_str() && t["stoppedWithCoordinator"] == true || t["threadId"] == first.as_str() && t.get("stoppedWithCoordinator").is_none())
        .collect();
    assert_eq!(flagged, [true, true], "{view}");
}

#[cfg(test)]
#[path = "steering_tests.rs"]
mod steering_tests;

/// A path written into a shell script or a `sh -c` program: with "/" only, so
/// the script finds it on Windows too (Git's sh reads "\\" as an escape and a
/// "hook did not run" check would then pass without checking anything).
pub(crate) fn sh_path(path: &std::path::Path) -> String {
    path.display().to_string().replace('\\', "/")
}
#[path = "n10_c2_a1_tests.rs"]
mod n10_c2_a1_tests;
#[path = "n10_a1_turns_tests.rs"]
mod n10_a1_turns_tests;
#[path = "n10_a1_0003_tests.rs"]
mod n10_a1_0003_tests;
#[path = "n10_a1_engine_tests.rs"]
mod n10_a1_engine_tests;
#[path = "n10_a1_0005_tests.rs"]
mod n10_a1_0005_tests;
#[path = "n10_f3b_tests.rs"]
mod n10_f3b_tests;
#[path = "n10_f3_tools_tests.rs"]
mod n10_f3_tools_tests;
#[path = "n10_f3_log_tests.rs"]
mod n10_f3_log_tests;
#[path = "n10_f3_ids_tests.rs"]
mod n10_f3_ids_tests;
#[path = "n10_maintainer_rules_tests.rs"]
mod n10_maintainer_rules_tests;
#[path = "n10_maintainer_rules_reguli_tests.rs"]
mod n10_maintainer_rules_reguli_tests;
#[path = "n10_g3b_tests.rs"]
mod n10_g3b_tests;

#[test]
fn a_copy_another_poll_is_making_is_never_made_twice_nor_started_without_it() {
    // 1.1.73.4 review: two polls may overlap; the second must wait for the copy.
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.w().git = true;
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    missions.on_coordinator_turn(CoordinatorTurn { workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(), run_id: "run_coord_1".into(), model_id: None,
        words: "Build it".into(), by_missions: false }).unwrap();
    missions.set_launch_on_poll(true);
    let answer = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": [
        {"title": "A", "instructions": "Edit a.", "isolation": "worktree"},
    ]})));
    let id = answer["agents"][0]["id"].as_str().unwrap().to_owned();
    // Another poll holds this agent's copy in the making.
    missions.preparing.lock().unwrap().insert(id.clone());
    missions.tick(WS).unwrap();
    assert!(fake.w().worktrees.is_empty(), "no second copy");
    assert!(!fake.w().started.iter().any(|s| s.1.conversation_id != "cwc_coord"), "not started outside its copy");
    missions.preparing.lock().unwrap().remove(&id);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().worktrees.len(), 1);
    assert!(fake.w().started.iter().any(|s| s.1.conversation_id != "cwc_coord"));
}

/// Maintainer, 5 Dec 2026 (1.1.78.2): after the app started, old projects whose
/// coordinator had long finished read "active today": the first poll of each
/// project advanced its view (and its card's last activity) to the start time.
#[test]
fn starting_the_app_does_not_make_an_idle_coordinator_project_active() {
    let dir = tempfile::tempdir().unwrap();
    let fake = {
        let (missions, fake) = setup(&dir);
        fake.set("run_coord_1", Phase::Finished, "", 1);
        missions.tick(WS).unwrap();
        fake
    };
    let before = {
        let store = open(&dir);
        store.project(WS).unwrap().unwrap()
    };
    // The app starts again, later: a new engine over the same store.
    fake.w().now += 86_400_000;
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    missions.tick(WS).unwrap();
    let after = missions.store.project(WS).unwrap().unwrap();
    assert_eq!((after.revision, after.updated_at_ms), (before.revision, before.updated_at_ms), "nothing ran, so nothing changed");
    // A coordinator turn that starts and ends between two polls still shows.
    missions.store.update_project(WS, |p| { p.coordinator_run_id = Some("run_coord_2".into()); Ok(()) }).unwrap();
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: "run_coord_3".into(),
            model_id: Some("anthropic/claude".into()),
            words: "Next.".into(),
            by_missions: false,
        })
        .unwrap();
    fake.set("run_coord_3", Phase::Finished, "", 2);
    let turned = missions.store.project(WS).unwrap().unwrap();
    missions.tick(WS).unwrap();
    assert!(missions.store.project(WS).unwrap().unwrap().revision > turned.revision, "the turn's end is published");
}
