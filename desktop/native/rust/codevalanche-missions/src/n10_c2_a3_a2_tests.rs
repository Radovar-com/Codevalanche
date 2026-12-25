//! N10 queue 2, row 2: exercise the real engine against temporary SQLite.
//! Only the external runtime boundary is fake. No wall-clock sleeps or CLI.
//! Remaining acceptance tests require new APIs and live in the handoff's pending/.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::engine::OwnerMessage;
#[allow(unused_imports)]
use crate::wake_batches::{OwnerCardKind, SettledOutcome, WakeBatchState};
use crate::engine_tests::Fake;
use crate::model::COORDINATOR;
use crate::store_tests::open;
use crate::*;

const WS: &str = "n10-c2-a3-a2";
const MIN: i64 = 60_000;

/// The admission input observable today. Target is still conveyed by Project,
/// not an explicit field of RunStart. This is not evidence of a physical CLI's
/// effective model. Move target into the saved request when that API exists.
#[derive(Debug, Clone, PartialEq)]
struct Request {
    start: RunStart,
    model_id: Option<String>,
    target: Option<Value>,
}

impl Request {
    fn fingerprint(&self) -> String {
        crate::resources::hash(&json!({
            "role": if self.start.role == Role::Coordinator { "coordinator" } else { "agent" },
            "key": self.start.key,
            "conversation": self.start.conversation_id,
            "prompt": self.start.prompt,
            "displayPrompt": self.start.display_prompt,
            "workspaceRoot": self.start.workspace_root,
            "modelId": self.model_id,
            "target": self.target,
        }))
    }
}

#[derive(Default)]
struct BoundaryState {
    requests: Vec<Request>,
    admitted: HashMap<String, (Request, String)>,
    wakes: Vec<String>,
    lose_wake_ack: usize,
    inject_at_start: Option<(String, String)>,
    injected_id: Option<i64>,
    owner: Option<OwnerMessage>,
    observations: HashMap<String, Observation>,
    possibly_dispatched: std::collections::HashSet<String>,
    steps: HashMap<String, i64>,
    nudges: Vec<String>,
    before_prepare: Option<Arc<dyn Fn() + Send + Sync>>,
    before_wake_start: Option<Arc<dyn Fn() + Send + Sync>>,
    // B-1 (A3 fixtures for Sol's pending tests):
    /// Coordinator starts refused before admission (a definite refusal).
    reject_wakes: usize,
    /// Refuse every new coordinator admission; answer lookups only.
    lookup_only: bool,
    lookups: usize,
    /// The saved request's hash of each admitted coordinator key.
    admitted_hash: HashMap<String, String>,
    /// B-1 v2: every lookup of an admission fails (the template cannot be read).
    fail_lookups: bool,
    /// A3 0005: the status of a refused start (409 by default: one that
    /// passes by waiting); 404 says the request itself is wrong.
    reject_status: Option<u16>,
    /// A3 0005: how many times the engine said the owner cards changed.
    cards_changed: usize,
    /// A3 0005 (RV2b K6b): agent titles whose conversation cannot be made.
    refuse_conversation: Vec<String>,
}

#[derive(Clone)]
struct Boundary {
    inner: Fake,
    state: Arc<Mutex<BoundaryState>>,
    store: MissionsStore,
}

impl Boundary {
    fn requests(&self, role: Role) -> Vec<Request> {
        self.state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.start.role == role)
            .cloned()
            .collect()
    }

    fn advance(&self, ms: i64) {
        self.inner.advance_for_tests(ms);
    }

    fn reject_next_wakes(&self, count: usize) {
        self.state.lock().unwrap().reject_wakes = count;
    }

    /// The same runtime (same admitted runs), now refusing any new
    /// coordinator admission: only a lookup can find the existing run.
    fn reopen_with_lookup_only(&self) -> Boundary {
        self.state.lock().unwrap().lookup_only = true;
        self.clone()
    }

    fn lookup_count(&self) -> usize {
        self.state.lock().unwrap().lookups
    }

    fn fail_network(&self, run: &str) {
        // n10 A2 (K9.1): a cut-off the runtime's table classes `transient`.
        self.inner.w().classes.insert("provider_timeout".into(), crate::engine::FailureClass::Transient);
        self.state.lock().unwrap().observations.insert(
            run.into(),
            Observation {
                phase: Phase::Failed,
                answer: String::new(),
                error: Some("provider_timeout: connection reset by peer".into()),
                seq: 2,
            },
        );
    }
}

impl Ports for Boundary {
    fn coordinator_wake_target(&self, project: &Project) -> MissionsResult<Option<Value>> {
        let hook = self.state.lock().unwrap().before_prepare.take();
        if let Some(hook) = hook {
            hook();
        }
        Ok(project.settings.coordinator_target.clone())
    }
    fn now_ms(&self) -> i64 {
        self.inner.now_ms()
    }
    fn failure_class(&self, code: &str) -> Option<crate::engine::FailureClass> {
        self.inner.failure_class(code)
    }
    fn create_conversation(&self, p: &Project, title: &str, key: &str) -> MissionsResult<String> {
        if self.state.lock().unwrap().refuse_conversation.iter().any(|t| t == title) {
            return Err(MissionsError::conflict("test_conversation_refused", "the conversation could not be made"));
        }
        self.inner.create_conversation(p, title, key)
    }
    fn create_worktree(&self, p: &Project, c: &str) -> MissionsResult<String> {
        self.inner.create_worktree(p, c)
    }
    // B-1 adaptation (a3_06): the fake's repository answer reaches the engine.
    fn worktrees_supported(&self, p: &Project) -> bool {
        self.inner.worktrees_supported(p)
    }
    fn observe(&self, run: &str) -> Option<Observation> {
        self.state
            .lock()
            .unwrap()
            .observations
            .get(run)
            .cloned()
            .or_else(|| self.inner.observe(run))
    }
    fn wake_proven_not_dispatched(&self, run: &str) -> bool {
        !self.state.lock().unwrap().possibly_dispatched.contains(run)
    }
    fn owner_message(&self, _: &Project) -> Option<OwnerMessage> {
        self.state.lock().unwrap().owner.clone()
    }
    fn step_running_ms(&self, run: &str) -> Option<i64> {
        self.state.lock().unwrap().steps.get(run).copied()
    }
    fn steer(&self, run: &str, _: &str) -> bool {
        self.state.lock().unwrap().nudges.push(run.into());
        true
    }
    fn cancel(&self, run: &str) {
        self.inner.cancel(run);
    }
    fn post(&self, p: &Project, id: &str, body: &str) -> MissionsResult<()> {
        self.inner.post(p, id, body)
    }
    fn append_memory(&self, p: &Project, file: &str, line: &str) -> MissionsResult<String> {
        self.inner.append_memory(p, file, line)
    }
    fn files_written(&self, p: &Project, run: &str) -> Vec<String> {
        self.inner.files_written(p, run)
    }

    fn owner_cards_changed(&self, _: &str) {
        self.state.lock().unwrap().cards_changed += 1;
    }

    fn expected_run_id(&self, start: &RunStart) -> Option<String> {
        self.state.lock().unwrap().admitted.get(&start.key).map(|(_, run)| run.clone())
    }

    fn lookup_admission(&self, _: &Project, start: &RunStart, request_hash: &str) -> MissionsResult<Option<String>> {
        let key = start.key.as_str();
        let mut state = self.state.lock().unwrap();
        if state.fail_lookups {
            return Err(MissionsError::conflict("test_lookup_failed", "the coordinator's template could not be read"));
        }
        if !state.lookup_only {
            return Ok(None);
        }
        state.lookups += 1;
        Ok(match (state.admitted.get(key), state.admitted_hash.get(key)) {
            (Some((_, run)), Some(hash)) if hash == request_hash => Some(run.clone()),
            _ => None,
        })
    }

    fn start_run(&self, p: &Project, start: &RunStart) -> MissionsResult<String> {
        let target = if start.role == Role::Coordinator {
            p.settings.coordinator_target.clone()
        } else {
            // This scenario explicitly chooses the project agent default.
            // Record the configuration actually handed over by Missions; do
            // not reimplement the shell's target-selection algorithm here.
            p.settings.agent_default_target.clone()
        };
        let request = Request {
            start: start.clone(),
            model_id: p.model_id.clone(),
            target,
        };
        let (inject, admitted, lose_ack, probe) = {
            let mut state = self.state.lock().unwrap();
            state.requests.push(request.clone());
            if start.role == Role::Coordinator && (state.lookup_only || state.reject_wakes > 0) {
                state.reject_wakes = state.reject_wakes.saturating_sub(1);
                let status = state.reject_status.unwrap_or(409);
                return Err(MissionsError::new(status, "test_refused", "refused before admission"));
            }
            if start.role == Role::Coordinator {
                let lose = state.lose_wake_ack > 0;
                state.lose_wake_ack = state.lose_wake_ack.saturating_sub(1);
                (
                    state.inject_at_start.take(),
                    state.admitted.get(&start.key).cloned(),
                    lose,
                    state.before_wake_start.clone(),
                )
            } else {
                (None, None, false, None)
            }
        };
        if let Some(probe) = probe {
            probe();
        }
        if let Some((kind, body)) = inject {
            let id = self.store.push_inbox(WS, COORDINATOR, &kind, &body)?;
            self.state.lock().unwrap().injected_id = Some(id);
        }
        if let Some((old_request, run)) = admitted {
            if old_request != request {
                return Err(MissionsError::conflict(
                    "test_admission_hash_conflict",
                    "Same key, different request",
                ));
            }
            return Ok(run);
        }
        let run = self.inner.start_run(p, start)?;
        if start.role == Role::Coordinator {
            let mut state = self.state.lock().unwrap();
            state
                .admitted
                .insert(start.key.clone(), (request, run.clone()));
            state.admitted_hash.insert(start.key.clone(), crate::wake_batches::SavedWakeRequest::of(start, p).hash());
            state.wakes.push(run.clone());
        }
        if lose_ack {
            Err(MissionsError::conflict(
                "test_lost_start_ack",
                "Runtime accepted; caller did not receive the receipt",
            ))
        } else {
            Ok(run)
        }
    }
}

fn setup(dir: &tempfile::TempDir) -> (Missions, Boundary) {
    let inner = Fake::default();
    inner.advance_for_tests(1_000_000);
    let store = open(dir);
    let boundary = Boundary {
        inner,
        store: store.clone(),
        state: Default::default(),
    };
    let missions = Missions::new(store, Arc::new(boundary.clone()));
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "test-tenant".into(),
            owner_id: "test-owner".into(),
            coordinator_conversation_id: "cwc_test_owner".into(),
            run_id: "owner-run".into(),
            model_id: Some("test/model-original".into()),
            words: "Test the durable coordinator".into(),
            by_missions: false,
        })
        .unwrap();
    boundary.inner.set("owner-run", Phase::Running, "", 1);
    (missions, boundary)
}

fn one_agent(m: &Missions) -> Agent {
    m.start_agents(WS, "start-one", vec![("Task T".into(), "Work on T".into())])
        .unwrap()
        .remove(0)
}

fn two_events(m: &Missions, boundary: &Boundary) -> (Agent, Vec<i64>) {
    let a = one_agent(m);
    let ids = ["EVENT-E1", "EVENT-E2"]
        .into_iter()
        .map(|body| {
            m.store
                .push_inbox(WS, COORDINATOR, &a.agent_id, body)
                .unwrap()
        })
        .collect();
    boundary.inner.set("owner-run", Phase::Finished, "", 2);
    (a, ids)
}

fn reopen(_dir: &tempfile::TempDir, boundary: &Boundary) -> Missions {
    // Runtime's external admission state stays alive. A fresh Missions loses
    // every volatile map and reloads domain state from the real SQLite store.
    // Keep the single Store owner: opening that same DB a second time in this
    // process is forbidden (AlreadyOpen), not a recovery behaviour under test.
    // This simulates engine restart, not OS power loss / Store boot recovery.
    Missions::new(boundary.store.clone(), Arc::new(boundary.clone()))
}

#[test]
fn n10_a3_02_only_batch_events_marked_delivered() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, selected) = two_events(&m, &boundary);
    boundary.state.lock().unwrap().inject_at_start = Some((agent.agent_id, "EVENT-E3".into()));
    m.tick(WS).unwrap();
    let wake = boundary.state.lock().unwrap().wakes.last().unwrap().clone();
    let received: Vec<i64> = m
        .store
        .delivered_by(&wake)
        .unwrap()
        .iter()
        .map(|i| i.id)
        .collect();
    assert_eq!(
        received, selected,
        "ack must cover only E1/E2 selected before start"
    );
    let pending = m.store.pending_inbox(WS, COORDINATOR).unwrap();
    assert_eq!(
        pending.len(),
        1,
        "E3 injected inside start must remain queued"
    );
    assert_eq!(
        pending[0].id,
        boundary.state.lock().unwrap().injected_id.unwrap()
    );
    assert_eq!(pending[0].body, "EVENT-E3");
    assert!(!boundary.requests(Role::Coordinator)[0]
        .start
        .prompt
        .contains("EVENT-E3"));
}

#[test]
fn n10_a3_03_crash_resends_same_request() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    boundary.state.lock().unwrap().owner = Some(OwnerMessage {
        text: "Keep the original request".into(),
        at_ms: Some(900_000),
        replies_since: 0,
    });
    boundary.state.lock().unwrap().lose_wake_ack = 1;
    m.tick(WS).unwrap();
    let original = boundary.requests(Role::Coordinator).remove(0);
    assert!(
        original.start.prompt.contains("EVENT-E1") && original.start.prompt.contains("EVENT-E2")
    );
    assert_eq!(
        m.store.pending_inbox(WS, COORDINATOR).unwrap().len(),
        2,
        "receipt was lost"
    );
    drop(m); // No volatile Missions state survives this boundary.
    boundary.advance(7 * MIN);
    let recovered = reopen(&dir, &boundary);
    recovered
        .store
        .update_project(WS, |p| {
            p.model_id = Some("test/model-new-owner-choice".into());
            p.settings.coordinator_target =
                Some(json!({"selectedModelId": "test/model-new-owner-choice"}));
            Ok(())
        })
        .unwrap();
    recovered.tick(WS).unwrap();
    let requests = boundary.requests(Role::Coordinator);
    // A lookup may recover the existing run without calling start_run again.
    // If it does retry admission, every such attempt must use the saved input.
    for replay in requests.iter().skip(1) {
        assert_eq!(
            replay, &original,
            "clock, prompt and requested target must come from the saved request"
        );
        assert_eq!(
            replay.fingerprint(),
            original.fingerprint(),
            "canonical payload fingerprint must remain identical"
        );
    }
    let existing = boundary.state.lock().unwrap().wakes[0].clone();
    assert_eq!(
        recovered
            .store
            .project(WS)
            .unwrap()
            .unwrap()
            .coordinator_run_id
            .as_deref(),
        Some(existing.as_str())
    );
    assert_eq!(
        recovered.store.delivered_by(&existing).unwrap().len(),
        2,
        "lookup or retry must complete acknowledgement of the original group"
    );
    assert_eq!(
        boundary.state.lock().unwrap().wakes.len(),
        1,
        "idempotent admission must not create a second native run"
    );
}

#[test]
fn n10_a3_04_new_event_waits_for_next_batch() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, selected) = two_events(&m, &boundary);
    boundary.state.lock().unwrap().lose_wake_ack = 1;
    m.tick(WS).unwrap();
    let original = boundary.requests(Role::Coordinator).remove(0);
    let e3 = m
        .store
        .push_inbox(WS, COORDINATOR, &agent.agent_id, "EVENT-E3-NEW")
        .unwrap();
    drop(m);
    boundary.advance(MIN);
    let recovered = reopen(&dir, &boundary);
    recovered.tick(WS).unwrap();
    let requests = boundary.requests(Role::Coordinator);
    for request in requests.iter().skip(1) {
        assert_eq!(
            request, &original,
            "E3 belongs to the next group, never to the replay"
        );
        assert!(!request.start.prompt.contains("EVENT-E3-NEW"));
    }
    let first_run = boundary.state.lock().unwrap().wakes[0].clone();
    assert_eq!(
        recovered
            .store
            .delivered_by(&first_run)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        selected
    );
    assert_eq!(
        recovered
            .store
            .pending_inbox(WS, COORDINATOR)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        [e3]
    );
    boundary.inner.finish(&first_run);
    recovered.tick(WS).unwrap();
    let next = boundary.requests(Role::Coordinator).last().unwrap().clone();
    assert!(next.start.prompt.contains("EVENT-E3-NEW"));
    assert!(!next.start.prompt.contains("EVENT-E1") && !next.start.prompt.contains("EVENT-E2"));
    let second_run = boundary.state.lock().unwrap().wakes[1].clone();
    assert_eq!(
        recovered
            .store
            .delivered_by(&second_run)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        [e3]
    );
    assert!(recovered
        .store
        .pending_inbox(WS, COORDINATOR)
        .unwrap()
        .is_empty());
}

#[test]
fn n10_a3_06_shared_files_notice_not_repeated() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    // B-1 adaptation: a project with a repository, so both agents run in
    // the folder at once (n10-G2a queues the second writer otherwise).
    boundary.inner.w().git = true;
    m.start_agents(
        WS,
        "pair",
        vec![
            ("A".into(), "Write A".into()),
            ("B".into(), "Write B".into()),
        ],
    )
    .unwrap();
    // B-1 adaptation: the agents as stored after their launch (with runs).
    let agents = m.store.agents(WS).unwrap();
    for a in &agents {
        boundary
            .inner
            .w()
            .written
            .insert(a.run_id.clone().unwrap(), vec!["src/shared.rs".into()]);
    }
    boundary.inner.finish(agents[0].run_id.as_deref().unwrap());
    m.tick(WS).unwrap(); // Actual end-of-run path emits the first shared-file notice.
    // 1.1.69.4 P8: a notice may already be in the Coordinator's live turn
    // (delivered, not pending); every notice row counts, delivered or not.
    let count = |m: &Missions| -> usize {
        let pattern = format!("{}%", crate::shared_files::KIND_PREFIX);
        m.store
            .read(move |conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 AND kind LIKE ?3",
                    rusqlite::params![WS, COORDINATOR, pattern],
                    |row| row.get::<_, i64>(0),
                )? as usize)
            })
            .unwrap()
    };
    assert_eq!(
        count(&m),
        1,
        "precondition: the owner coordinator received one notice"
    );
    drop(m);
    let recovered = reopen(&dir, &boundary);
    let p = recovered.store.project(WS).unwrap().unwrap();
    let ended = recovered.store.agent(&agents[0].agent_id).unwrap().unwrap();
    // Re-observation of precisely the same completed run and same still-active
    // other writer: no fresh edit, commit or different situation is introduced.
    recovered
        .tell_shared_files(&p, &ended, ended.run_id.as_deref().unwrap())
        .unwrap();
    assert_eq!(
        count(&recovered),
        1,
        "restart must preserve told for the same pair/file"
    );
    assert!(boundary.inner.w().cancels.is_empty());
}

#[test]
fn n10_a2_03_transient_failure_restarts_once() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let a = one_agent(&m);
    boundary.advance(2 * MIN);
    boundary.fail_network(a.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let restarted = m.store.agent(&a.agent_id).unwrap().unwrap();
    assert_eq!(restarted.restarts, 1);
    assert_ne!(restarted.run_id, a.run_id);
    m.tick(WS).unwrap();
    assert_eq!(
        boundary.requests(Role::Agent).len(),
        2,
        "one original run and exactly one retry"
    );
    assert_eq!(m.store.agent(&a.agent_id).unwrap().unwrap().restarts, 1);
}

#[test]
fn n10_a2_08_live_process_is_not_progress() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let a = one_agent(&m);
    let run = a.run_id.clone().unwrap();
    boundary.advance(20 * MIN);
    // Presence and Running phase are the engine's only current liveness input.
    // Keep seq unchanged; a live OS PID alone must never reset this clock.
    assert_eq!(boundary.observe(&run).unwrap().phase, Phase::Running);
    m.tick(WS).unwrap();
    assert_eq!(boundary.state.lock().unwrap().nudges, [run]);
    assert_eq!(boundary.requests(Role::Agent).len(), 1);
    assert!(boundary.inner.w().cancels.is_empty());
}

#[test]
fn n10_a2_09_coordinator_turn_survives_6min_step() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let wake = boundary.state.lock().unwrap().wakes[0].clone();
    // Meaningful journal growth every minute during a single six-minute step.
    for minute in 1..=6 {
        boundary.advance(MIN);
        boundary
            .state
            .lock()
            .unwrap()
            .steps
            .insert(wake.clone(), minute * MIN);
        boundary
            .inner
            .set(&wake, Phase::Running, "", 1 + minute as u64);
        m.tick(WS).unwrap();
    }
    assert!(
        !boundary.inner.w().cancels.contains(&wake),
        "six minutes with progress is not a silent wake"
    );
    assert_eq!(boundary.observe(&wake).unwrap().phase, Phase::Running);
    assert_eq!(boundary.state.lock().unwrap().wakes, [wake]);
}

/// RV3 F1 (K9.8): a Coordinator wake inside one quiet command (a build:
/// the journal does not grow) is not stopped at 6 or 25 minutes; it gets the
/// agents' patience: the silence limit doubles while a step runs.
#[test]
fn n10_a2_09b_coordinator_wake_in_a_quiet_command_is_not_stopped() {
    for minutes in [6, 25] {
        let dir = tempfile::tempdir().unwrap();
        let (m, boundary) = setup(&dir);
        two_events(&m, &boundary);
        m.tick(WS).unwrap();
        let wake = boundary.state.lock().unwrap().wakes[0].clone();
        boundary.inner.set(&wake, Phase::Running, "", 1);
        m.tick(WS).unwrap();
        for minute in 1..=minutes {
            boundary.advance(MIN);
            boundary.state.lock().unwrap().steps.insert(wake.clone(), minute * MIN);
            m.tick(WS).unwrap();
        }
        assert!(!boundary.inner.w().cancels.contains(&wake), "a {minutes}-minute command is not a silent wake");
        assert_eq!(boundary.state.lock().unwrap().wakes, [wake]);
    }
}

/// RV3 F1, the other side: a command quiet for longer than an agent's
/// patience (40 minutes by default) is a silent wake again, as before A2.
#[test]
fn n10_a2_09c_a_wake_quiet_past_its_patience_in_a_command_is_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let wake = boundary.state.lock().unwrap().wakes[0].clone();
    boundary.inner.set(&wake, Phase::Running, "", 1);
    m.tick(WS).unwrap();
    for minute in 1..=41 {
        boundary.advance(MIN);
        boundary.state.lock().unwrap().steps.insert(wake.clone(), minute * MIN);
        m.tick(WS).unwrap();
    }
    assert!(boundary.inner.w().cancels.contains(&wake));
}

#[test]
fn n10_a2_11_restart_keeps_model() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let target = json!({"selectedModelId": "test/model-task", "modelChoice": {
        "connectionId": "test-connection", "driverId": "test-driver", "modelId": "test/model-task", "harnessId": "test-harness"
    }, "reasoningEffort": "high"});
    let target_for_store = target.clone();
    m.store
        .update_project(WS, move |p| {
            p.settings.agent_default_target = Some(target_for_store);
            Ok(())
        })
        .unwrap();
    let a = one_agent(&m);
    boundary.advance(2 * MIN);
    boundary.fail_network(a.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let starts = boundary.requests(Role::Agent);
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[0].target, Some(target.clone()));
    assert_eq!(
        starts[1].target,
        Some(target),
        "retry keeps the full requested target, including effort and connection"
    );
    assert_eq!(starts[1].model_id, starts[0].model_id);
    assert_eq!(
        starts[1].start.conversation_id,
        starts[0].start.conversation_id
    );
}

// ---- Sol's pending A3 tests (sol-coada-2/2/pending/a3.pending.rs), now on the real APIs.

// Assumed production API:
// MissionsStore::prepared_wake(workspace: &str) -> MissionsResult<Option<WakeBatch>>;
// WakeBatch { state: WakeBatchState, event_ids: Vec<i64>, request: SavedWakeRequest,
//             request_hash: String }, WakeBatchState::Prepared;
// SavedWakeRequest::canonical_bytes(&self) -> Vec<u8>;
// SavedWakeRequest::prompt(&self) -> &str.
#[test]
fn n10_a3_01_batch_persisted_before_start() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let release_rx = Mutex::new(release_rx);
    boundary.state.lock().unwrap().before_wake_start = Some(Arc::new(move || {
        entered_tx.send(()).unwrap();
        release_rx
            .lock()
            .unwrap()
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
    }));
    let m = Arc::new(m);
    let worker = {
        let m = m.clone();
        std::thread::spawn(move || m.tick(WS))
    };
    entered_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    // Read while start is paused, before either acceptance or acknowledgement.
    let persisted = boundary.store.prepared_wake(WS);
    release_tx.send(()).unwrap();
    worker.join().unwrap().unwrap();
    let batch = persisted
        .unwrap()
        .expect("prepared must exist before runtime starts");
    assert_eq!(batch.state, WakeBatchState::Prepared);
    assert_eq!(batch.event_ids, ids);
    assert!(batch.request.prompt().contains("EVENT-E1"));
    assert!(batch.request.prompt().contains("EVENT-E2"));
    use sha2::Digest;
    let hash: String = sha2::Sha256::digest(batch.request.canonical_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(batch.request_hash, hash);
}

// Assumed production API:
// Missions::record_settled_run(workspace: &str, run_id: &str,
//                            turn: crate::watch::WatchedTurn) -> MissionsResult<()>;
// MissionsStore::watch_snapshot(workspace: &str) -> MissionsResult<WatchSnapshot>;
// WatchSnapshot { queued_run_ids: Vec<String>, wake_failures: u32,
//                 next_wake_at_ms: Option<i64> }, derives Debug/PartialEq.
// This must read persisted state, not expose an engine's old in-memory maps.
#[test]
fn n10_a3_05_restart_keeps_queue_and_counters() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    for failure in 0..2 {
        let wake = boundary.state.lock().unwrap().wakes.last().unwrap().clone();
        boundary.fail_network(&wake);
        m.tick(WS).unwrap();
        if failure == 0 {
            boundary.advance(MIN);
            m.tick(WS).unwrap();
        }
    }
    m.record_settled_run(
        WS,
        "settled-1",
        crate::watch::WatchedTurn {
            conversation_id: "watched-1".into(),
            title: "Watched".into(),
            end: crate::watch::TurnEnd::Finished,
            answer: "SETTLED-1".into(),
            changed_files: vec![],
        },
    )
    .unwrap(); // Queue an additional settled turn without draining it.
    let before = m.store.watch_snapshot(WS).unwrap();
    assert_eq!(before.wake_failures, 2);
    assert!(before.next_wake_at_ms.is_some());
    assert!(before.queued_run_ids.iter().any(|id| id == "settled-1"));
    drop(m);
    let recovered = reopen(&dir, &boundary);
    assert_eq!(recovered.store.watch_snapshot(WS).unwrap(), before);
}

// Assumed production API:
// Missions::record_settled_run(workspace: &str, run_id: &str,
//                            turn: crate::watch::WatchedTurn) -> MissionsResult<()>;
// MissionsStore::settled_receipts(workspace: &str) -> MissionsResult<Vec<SettledReceipt>>;
// SettledReceipt { run_id: String, outcome: SettledOutcome },
// SettledOutcome::Delivered. on the REAL producer -> durable ingress -> drain.
// INTEGRATION CONDITION: T/missions_watch must use this durable ingress before
// acknowledging a producer event; a direct store-only test is insufficient.
// The shell producer companion probe is required before accepting this row.
#[test]
fn n10_a3_07_more_than_64_settled_turns() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    m.store
        .update_project(WS, |p| {
            p.settings.watched_conversations = (0..20).map(|i| format!("watched-{i}")).collect();
            Ok(())
        })
        .unwrap();
    for n in 0..70 {
        m.record_settled_run(
            WS,
            &format!("settled-{n:02}"),
            crate::watch::WatchedTurn {
                conversation_id: format!("watched-{}", n % 20),
                title: format!("Turn {n}"),
                end: crate::watch::TurnEnd::Finished,
                answer: format!("SETTLED-{n:02}"),
                changed_files: vec![],
            },
        )
        .unwrap();
    }
    // Owner coordinator stayed busy for every enqueue. Reopen before draining
    // to prevent a volatile Vec with capacity 70 from satisfying persistence.
    drop(m);
    let recovered = reopen(&dir, &boundary);
    boundary.inner.finish("owner-run");
    for _ in 0..80 {
        recovered.tick(WS).unwrap();
        if let Some(wake) = boundary.state.lock().unwrap().wakes.last().cloned() {
            boundary.inner.finish(&wake);
        }
    }
    let mut received: Vec<_> = recovered
        .store
        .settled_receipts(WS)
        .unwrap()
        .into_iter()
        .filter(|r| r.outcome == SettledOutcome::Delivered)
        .map(|r| r.run_id)
        .collect();
    received.sort();
    assert_eq!(
        received,
        (0..70)
            .map(|n| format!("settled-{n:02}"))
            .collect::<Vec<_>>()
    );
}

// Assumed production API:
// MissionsStore::owner_cards(workspace: &str) -> MissionsResult<Vec<OwnerCard>>;
// OwnerCard { kind: OwnerCardKind, event_ids: Vec<i64>, resolved: bool };
// OwnerCardKind::WakeFailed. Cards/events must be durable and linked.
// Test fixture Boundary::reject_next_wakes(count: usize) -> ():
// each coordinator start returns a definite network refusal before admission;
// attempted payloads are recorded, no native run is created. No lost-ack case.
#[test]
fn n10_a3_08_three_failures_become_a_card() {
    // B-1 v2 adaptation (integrator, after RV1 A3-R2 / RV2 K3): only wakes
    // whose run started and failed count toward the card; a refused start
    // (no run) never does (see the n10_a3v2_refusal tests). Each run fails
    // across an app restart.
    let dir = tempfile::tempdir().unwrap();
    let (mut m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    for failure in 0..3 {
        m.tick(WS).unwrap();
        let wakes = boundary.state.lock().unwrap().wakes.clone();
        assert_eq!(wakes.len(), failure + 1, "wake {failure} started");
        boundary.fail_network(wakes.last().unwrap());
        drop(m);
        m = reopen(&dir, &boundary);
        m.tick(WS).unwrap();
        boundary.advance(10 * MIN);
    }
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    let cards: Vec<_> = m
        .store
        .owner_cards(WS)
        .unwrap()
        .into_iter()
        .filter(|c| c.kind == OwnerCardKind::WakeFailed && !c.resolved)
        .collect();
    assert_eq!(
        cards.len(),
        1,
        "three failures, including restarts, produce one card"
    );
    assert_eq!(
        cards[0].event_ids, ids,
        "every original event remains available"
    );
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    for wake in &wakes[3..] {
        let later: Vec<i64> = m.store.delivered_by(wake).unwrap().iter().map(|i| i.id).collect();
        assert!(ids.iter().all(|id| !later.contains(id)), "the card's events never ride a later wake");
    }
}

// tools::call_in_batch(m: &Missions, ws: &str, batch_id: &str, run_id: &str,
//                     call_id: &str, name: &str, args: &serde_json::Map<String,Value>) -> Value;
// MissionsStore::bind_batch_run(batch_id: &str, run_id: &str) -> MissionsResult<()>;
// Real tools dispatcher resolves a batch from trusted runtime context, never
// from model-supplied JSON. This function denotes that trusted binding only.
#[test]
fn n10_a3_09_replayed_batch_does_not_start_agents_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    boundary.state.lock().unwrap().lose_wake_ack = 1;
    m.tick(WS).unwrap();
    let first_run = boundary.state.lock().unwrap().wakes[0].clone();
    // B-1 adaptation: the group of a run whose start was never confirmed is
    // known through the host's run id for the saved key (Missions-level, it
    // needs the port); the store alone knows only confirmed or bound runs.
    let batch = m.wake_batch_of_run(WS, &first_run).unwrap().unwrap();
    let args = json!({"agents": [{"title": "Task replay", "instructions": "Do T once"}]})
        .as_object()
        .unwrap()
        .clone();
    let original = crate::tools::call_in_batch(
        &m,
        WS,
        &batch.id,
        &first_run,
        "call-first",
        "missions_start_agents",
        &args,
    );
    assert_eq!(original["ok"], true);
    let count = m.store.agents(WS).unwrap().len();
    drop(m);
    let recovered = reopen(&dir, &boundary);
    let mut replay_start = boundary.requests(Role::Coordinator)[0].start.clone();
    replay_start.key.push_str(":approved-terminal-retry");
    let p = recovered.store.project(WS).unwrap().unwrap();
    let replay_run = boundary.inner.start_run(&p, &replay_start).unwrap();
    recovered
        .store
        .bind_batch_run(&batch.id, &replay_run)
        .unwrap();
    // Another native run of the SAME saved batch, not a duplicate tool call id.
    let replay = crate::tools::call_in_batch(
        &recovered,
        WS,
        &batch.id,
        &replay_run,
        "call-other-id",
        "missions_start_agents",
        &args,
    );
    assert_eq!(replay["ok"], true);
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["agents"], original["agents"]);
    assert_eq!(recovered.store.agents(WS).unwrap().len(), count);
    assert_eq!(
        recovered
            .store
            .agents(WS)
            .unwrap()
            .iter()
            .filter(|a| a.title == "Task replay")
            .count(),
        1
    );
}

// Assumed production API:
// Ports::lookup_admission(project: &Project, request_key: &str,
//                         request_hash: &str) -> MissionsResult<Option<String>>;
// Test fixture Boundary::reopen_with_lookup_only(&self) -> Boundary:
// same accepted native runs, start_run REFUSES all new coordinator admissions
// and records attempts; lookup returns the matching existing run and records it.
// Boundary::lookup_count(&self) -> usize. The helper must be real test code,
// not a product fallback that creates runs during lookup.
#[test]
fn n10_a3_10_resend_reuses_existing_run() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    boundary.state.lock().unwrap().lose_wake_ack = 1;
    m.tick(WS).unwrap();
    let existing = boundary.state.lock().unwrap().wakes[0].clone();
    drop(m);
    let lookup_only = boundary.reopen_with_lookup_only();
    let recovered = reopen(&dir, &lookup_only);
    let starts = lookup_only.requests(Role::Coordinator).len();
    recovered.tick(WS).unwrap();
    assert_eq!(
        lookup_only.requests(Role::Coordinator).len(),
        starts,
        "lookup must precede any resend"
    );
    assert_eq!(lookup_only.lookup_count(), 1);
    assert_eq!(
        recovered
            .store
            .project(WS)
            .unwrap()
            .unwrap()
            .coordinator_run_id
            .as_deref(),
        Some(existing.as_str())
    );
    assert_eq!(
        recovered
            .store
            .delivered_by(&existing)
            .unwrap()
            .iter()
            .map(|i| i.id)
            .collect::<Vec<_>>(),
        ids
    );
    assert_eq!(
        lookup_only.observe(&existing).unwrap().phase,
        Phase::Running
    );
}

// ---------------------------------------------------------------- A3 v2 (B-1)

/// RV2 attack (K1, M8): the production path after a crash is not "another
/// run of the same batch". The interrupted wake's events go back in the
/// queue and leave in a NEW batch (new id, new key, new run); the once-only
/// key is taken over the batch id, so the same state-changing call runs again.
#[test]
fn rv2_a3_k1_a_wake_cut_by_a_crash_does_not_start_agents_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let first_run = boundary.state.lock().unwrap().wakes[0].clone();
    let first_batch = m.wake_batch_of_run(WS, &first_run).unwrap().unwrap();
    let args = json!({"agents": [{"title": "Task replay", "instructions": "Do T once"}]}).as_object().unwrap().clone();
    let original = crate::tools::call_in_run(&m, WS, Some(&first_run), "call-first", "missions_start_agents", &args);
    assert_eq!(original["ok"], true, "{original}");
    // The app goes down mid-turn: the run ends failed/interrupted.
    drop(m);
    boundary.fail_network(&first_run);
    let recovered = reopen(&dir, &boundary);
    for _ in 0..6 {
        recovered.tick(WS).unwrap();
        boundary.advance(10 * MIN);
    }
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    eprintln!("wakes: {wakes:?}");
    let second_run = wakes.iter().rev().find(|r| **r != first_run).expect("the events left again in another wake").clone();
    let second_batch = recovered.wake_batch_of_run(WS, &second_run).unwrap().unwrap();
    eprintln!("batches: {} -> {}", first_batch.id, second_batch.id);
    let replay = crate::tools::call_in_run(&recovered, WS, Some(&second_run), "call-second", "missions_start_agents", &args);
    eprintln!("replay: {replay}");
    let started = recovered.store.agents(WS).unwrap().iter().filter(|a| a.title == "Task replay").count();
    assert_eq!(started, 1, "the same task was started twice after the crash");
}

/// RV1 A3-R1 without a restart: the first wake runs `missions_start_agents`,
/// then fails; the wake that re-sends its events (a new batch, new key, new
/// run) gets that call's saved answer, `replayed`, and no second agent.
#[test]
fn n10_a3v2_r1_a_failed_wake_resent_does_not_start_agents_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let first = boundary.state.lock().unwrap().wakes[0].clone();
    let args = json!({"agents": [{"title": "Task replay", "instructions": "Do T once"}]}).as_object().unwrap().clone();
    let original = crate::tools::call_in_run(&m, WS, Some(&first), "call-1", "missions_start_agents", &args);
    assert_eq!(original["ok"], true, "{original}");
    boundary.fail_network(&first);
    for _ in 0..4 {
        m.tick(WS).unwrap();
        boundary.advance(5 * MIN);
    }
    let second = boundary.state.lock().unwrap().wakes.iter().rev().find(|r| **r != first).expect("a second wake").clone();
    let (b1, b2) = (m.wake_batch_of_run(WS, &first).unwrap().unwrap(), m.wake_batch_of_run(WS, &second).unwrap().unwrap());
    assert_ne!(b1.id, b2.id, "the resend is a new batch");
    assert_ne!(b1.request.key(), b2.request.key(), "with its own runtime key");
    assert_eq!(b2.family, b1.id, "it inherits the family of the first batch its events were in");
    assert_eq!(b2.event_ids, ids);
    let replay = crate::tools::call_in_run(&m, WS, Some(&second), "call-2", "missions_start_agents", &args);
    assert_eq!(replay["replayed"], true, "{replay}");
    assert_eq!(replay["agents"], original["agents"]);
    assert_eq!(m.store.agents(WS).unwrap().iter().filter(|a| a.title == "Task replay").count(), 1);
    // A call with other arguments is new work and runs.
    let other = json!({"agents": [{"title": "Task other", "instructions": "Do U"}]}).as_object().unwrap().clone();
    let fresh = crate::tools::call_in_run(&m, WS, Some(&second), "call-3", "missions_start_agents", &other);
    assert_eq!(fresh["ok"], true, "{fresh}");
    assert!(fresh.get("replayed").is_none(), "{fresh}");
}

#[test]
fn n10_a3v2_a_verdict_is_never_replayed() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, _) = two_events(&m, &boundary);
    boundary.inner.set(agent.run_id.as_deref().unwrap(), Phase::Finished, "Done: T works.", 3);
    m.tick(WS).unwrap();
    let first = boundary.state.lock().unwrap().wakes.last().cloned().expect("a wake");
    let args = json!({"agent": agent.agent_id, "outcome": "failed", "note": "the totals are wrong"}).as_object().unwrap().clone();
    let verdict = crate::tools::call_in_run(&m, WS, Some(&first), "v-1", "missions_verify_agent", &args);
    assert_eq!(verdict["ok"], true, "{verdict}");
    boundary.fail_network(&first);
    for _ in 0..4 {
        m.tick(WS).unwrap();
        boundary.advance(5 * MIN);
    }
    let second = boundary.state.lock().unwrap().wakes.iter().rev().find(|r| **r != first).expect("a second wake").clone();
    let again = crate::tools::call_in_run(&m, WS, Some(&second), "v-2", "missions_verify_agent", &args);
    assert!(again.get("replayed").is_none(), "a check is always made again, never read back: {again}");
}

fn queued(m: &Missions) -> Vec<i64> {
    m.store.pending_inbox(WS, COORDINATOR).unwrap().iter().map(|i| i.id).collect()
}

#[test]
fn n10_a3v2_refusals_for_a_minute_leave_no_card_and_keep_the_events() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    boundary.reject_next_wakes(usize::MAX);
    for _ in 0..8 {
        m.tick(WS).unwrap();
        boundary.advance(MIN / 4);
    }
    assert!(boundary.requests(Role::Coordinator).len() >= 3, "it kept trying");
    assert!(m.store.owner_cards(WS).unwrap().is_empty(), "no card after two minutes of refusals");
    assert_eq!(queued(&m), ids, "the events are still queued");
    assert!(m.store.open_wake(WS).unwrap().is_some(), "their batch is still open");
    assert_eq!(m.store.watch_snapshot(WS).unwrap().wake_failures, 0, "a refusal is not a failed wake");
}

#[test]
fn n10_a3v2_the_wake_starts_once_the_refusals_stop() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    boundary.reject_next_wakes(5);
    for _ in 0..20 {
        m.tick(WS).unwrap();
        if !boundary.state.lock().unwrap().wakes.is_empty() {
            break;
        }
        boundary.advance(MIN);
    }
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    assert_eq!(wakes.len(), 1, "one wake after five refusals");
    assert_eq!(m.store.delivered_by(&wakes[0]).unwrap().iter().map(|i| i.id).collect::<Vec<_>>(), ids);
    let counters = m.store.watch_snapshot(WS).unwrap();
    assert_eq!((counters.refusals, counters.refused_since_ms), (0, None), "the start clears the refusals");
}

#[test]
fn n10_a3v2_a_card_after_fifteen_minutes_of_refusals_and_the_retries_go_on() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    boundary.reject_next_wakes(usize::MAX);
    let mut minute = 0;
    let card = loop {
        m.tick(WS).unwrap();
        let cards = m.store.owner_cards(WS).unwrap();
        if let Some(card) = cards.into_iter().find(|c| c.kind == OwnerCardKind::WakeRefused) {
            break card;
        }
        assert!(minute < 25, "no card after {minute} minutes of refusals");
        boundary.advance(MIN);
        minute += 1;
    };
    assert!(minute >= 15, "the card came after {minute} minutes, not 15");
    assert!(!card.resolved);
    assert_eq!(card.event_ids, ids);
    assert_eq!(queued(&m), ids, "the events stay queued under the card");
    let tries = boundary.requests(Role::Coordinator).len();
    for _ in 0..11 {
        boundary.advance(MIN);
        m.tick(WS).unwrap();
    }
    assert!(boundary.requests(Role::Coordinator).len() >= tries + 2, "retries go on while the card shows");
    assert_eq!(m.store.owner_cards(WS).unwrap().len(), 1, "one card, not one per try");
    boundary.state.lock().unwrap().reject_wakes = 0;
    for _ in 0..6 {
        boundary.advance(MIN);
        m.tick(WS).unwrap();
    }
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    assert_eq!(wakes.len(), 1, "the wake started once the refusals stopped");
    assert_eq!(m.store.delivered_by(&wakes[0]).unwrap().iter().map(|i| i.id).collect::<Vec<_>>(), ids);
    assert!(m.store.owner_cards(WS).unwrap().iter().all(|c| c.resolved), "the card resolved when the wake started");
}

#[test]
fn n10_a3v2_a_failed_lookup_is_a_refusal() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    boundary.state.lock().unwrap().lose_wake_ack = 1;
    m.tick(WS).unwrap();
    drop(m);
    boundary.state.lock().unwrap().fail_lookups = true;
    let m = reopen(&dir, &boundary);
    boundary.advance(MIN);
    m.tick(WS).expect("a lookup that fails never fails the poll");
    let counters = m.store.watch_snapshot(WS).unwrap();
    assert_eq!(counters.refusals, 2, "the lost receipt and the failed lookup are refusals");
    assert!(counters.next_wake_at_ms.is_some(), "and retried after a pause");
    boundary.state.lock().unwrap().fail_lookups = false;
    for _ in 0..4 {
        boundary.advance(MIN);
        m.tick(WS).unwrap();
    }
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    assert_eq!(wakes.len(), 1, "the same admitted run, not a second one");
    assert_eq!(m.store.delivered_by(&wakes[0]).unwrap().iter().map(|i| i.id).collect::<Vec<_>>(), ids);
}

#[test]
fn n10_a3v2_k2_a_wake_never_lands_on_a_wake_of_the_old_version() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    // A wake of 1.1.69 took the same first event under the old key.
    let old_key = format!("missions-wake:{WS}:{}", ids[0]);
    let old_start = RunStart {
        role: Role::Coordinator,
        key: old_key.clone(),
        conversation_id: "cwc_test_owner".into(),
        prompt: "an old wake".into(),
        display_prompt: "an old wake".into(),
        workspace_root: None, zone: Vec::new(),
    };
    boundary.state.lock().unwrap().admitted.insert(old_key.clone(), (Request { start: old_start, model_id: None, target: None }, "old-run".into()));
    m.tick(WS).unwrap();
    let key = boundary.requests(Role::Coordinator)[0].start.key.clone();
    assert!(key.starts_with(crate::wake_batches::WAKE_KEY_PREFIX), "{key}");
    assert!(!key.starts_with("missions-wake:"), "an A3 key never takes the prefix of 1.1.69: {key}");
    assert_ne!(key, old_key);
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    assert_eq!(wakes.len(), 1, "the wake started on its own run");
    assert_eq!(m.store.delivered_by(&wakes[0]).unwrap().iter().map(|i| i.id).collect::<Vec<_>>(), ids);
}

#[test]
fn notification_560_restart_between_reservation_and_start_keeps_the_event() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    let project = m.store.project(WS).unwrap().unwrap();
    let batch = m.store.prepare_wake(&project, ids.clone(), coordinator_start("Notification 560")).unwrap();
    drop(m);
    let restarted = reopen(&dir, &boundary);
    restarted.tick(WS).unwrap();
    restarted.tick(WS).unwrap();
    let requests = boundary.requests(Role::Coordinator);
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].start.key, batch.request.run_start().key);
    let run = boundary.state.lock().unwrap().wakes[0].clone();
    assert_eq!(restarted.store.delivered_by(&run).unwrap().iter().map(|item| item.id).collect::<Vec<_>>(), ids);
}

#[test]
fn notification_560_stale_selection_cannot_start_another_turn() {
    for lose_receipt in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (first, boundary) = setup(&dir);
        let (agent, _) = two_events(&first, &boundary);
        let id = first.store.push_event(WS, &agent.agent_id, "Notification 560", crate::model::EventKind::FileConflict).unwrap();
        // One engine has already selected the event when another engine
        // claims it. Neither engine can rely on the other's in-memory lock.
        let other = reopen(&dir, &boundary);
        boundary.state.lock().unwrap().lose_wake_ack = usize::from(lose_receipt);
        boundary.state.lock().unwrap().before_prepare = Some(Arc::new(move || other.tick(WS).unwrap()));
        first.tick(WS).unwrap();
        drop(first);
        let restarted = reopen(&dir, &boundary.reopen_with_lookup_only());
        restarted.tick(WS).unwrap();
        let requests = boundary.requests(Role::Coordinator);
        assert_eq!(requests.len(), 1, "same event selected twice, lost receipt = {lose_receipt}");
        let run = boundary.state.lock().unwrap().wakes[0].clone();
        assert!(restarted.store.delivered_by(&run).unwrap().iter().any(|item| item.id == id));
    }
}

#[test]
fn notification_560_outcome_after_restart_never_relaunches_an_admitted_wake() {
    for completed_reply in ["", "The coordinator already answered."] {
        let dir = tempfile::tempdir().unwrap();
        let (m, boundary) = setup(&dir);
        let (agent, _) = two_events(&m, &boundary);
        let notification = m.store.push_event(WS, &agent.agent_id, "Notification 560", crate::model::EventKind::FileConflict).unwrap();
        let m = Arc::new(m);
        std::thread::scope(|scope| {
            let first = scope.spawn(|| m.tick(WS));
            let second = scope.spawn(|| m.tick(WS));
            first.join().unwrap().unwrap();
            second.join().unwrap().unwrap();
        });
        let requests = boundary.requests(Role::Coordinator);
        assert_eq!(requests.len(), 1, "two callers share one accepted wake");
        let run = boundary.state.lock().unwrap().wakes[0].clone();
        assert!(m.store.delivered_by(&run).unwrap().iter().any(|item| item.id == notification));

        boundary.state.lock().unwrap().possibly_dispatched.insert(run.clone());
        boundary.state.lock().unwrap().observations.insert(run.clone(), Observation {
            phase: Phase::Interrupted,
            answer: completed_reply.into(),
            error: None,
            seq: 4,
        });
        drop(m);
        let m = reopen(&dir, &boundary);
        m.tick(WS).unwrap();
        boundary.advance(MIN * 10);
        m.tick(WS).unwrap();
        assert_eq!(boundary.requests(Role::Coordinator).len(), 1, "a restart never launches the notification a second time");
        assert!(!queued(&m).contains(&notification));
        let batch = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
        assert!(batch.event_ids.contains(&notification), "the original run and notification are still linked");
        if completed_reply.is_empty() {
            assert_eq!(batch.state, WakeBatchState::SetAside);
            assert!(m.store.open_owner_cards(WS).unwrap().iter().any(|card| card.event_ids.contains(&notification)));
        } else {
            assert!(m.store.delivered_by(&run).unwrap().iter().any(|item| item.id == notification));
            assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
        }
    }
}

#[test]
fn notification_560_owner_retry_must_reconcile_the_original_run() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, _) = two_events(&m, &boundary);
    let notification = m.store.push_event(
        WS, &agent.agent_id, "Notification 560", crate::model::EventKind::FileConflict,
    ).unwrap();
    m.tick(WS).unwrap();
    let run = boundary.state.lock().unwrap().wakes[0].clone();
    boundary.state.lock().unwrap().possibly_dispatched.insert(run.clone());
    boundary.state.lock().unwrap().observations.insert(run.clone(), Observation {
        phase: Phase::Interrupted, answer: String::new(), error: None, seq: 4,
    });
    m.tick(WS).unwrap();
    let cards = m.store.open_owner_cards(WS).unwrap();
    assert_eq!(cards.len(), 1);
    let card = &cards[0];
    assert!(card.event_ids.contains(&notification));

    // The original waits for the owner's answer again: it is not over.
    boundary.state.lock().unwrap().observations.insert(run.clone(), Observation {
        phase: Phase::Waiting, answer: String::new(), error: None, seq: 5,
    });
    let refusal = m.retry_owner_card(WS, card.id).unwrap_err();
    assert_eq!(refusal.code, "wake_recovery_pending", "an original that is not over stays unresolved");
    assert_eq!(m.store.open_owner_cards(WS).unwrap().len(), 1);
    assert_eq!(boundary.requests(Role::Coordinator).len(), 1);
    assert!(!queued(&m).contains(&notification));

    boundary.state.lock().unwrap().observations.insert(run.clone(), Observation {
        phase: Phase::Finished, answer: "The original answer recovered.".into(), error: None, seq: 9,
    });
    m.retry_owner_card(WS, card.id).unwrap();
    assert_eq!(boundary.requests(Role::Coordinator).len(), 1);
    assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
    assert!(m.store.delivered_by(&run).unwrap().iter().any(|item| item.id == notification));
    assert_eq!(m.wake_batch_of_run(WS, &run).unwrap().unwrap().state, WakeBatchState::Delivered);
}

/// 23 Dec 2026: a wake that failed after its model call left a card whose Try
/// again was refused for good. The app still never sends it again by itself.
#[test]
fn the_owners_try_again_sends_the_updates_of_a_wake_that_ended_without_an_answer() {
    for phase in [Phase::Failed, Phase::Interrupted] {
        let dir = tempfile::tempdir().unwrap();
        let (m, boundary) = setup(&dir);
        let (_, ids) = two_events(&m, &boundary);
        m.tick(WS).unwrap();
        let run = boundary.state.lock().unwrap().wakes[0].clone();
        let first = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
        boundary.state.lock().unwrap().possibly_dispatched.insert(run.clone());
        boundary.state.lock().unwrap().observations.insert(run.clone(), Observation {
            phase, answer: String::new(), error: None, seq: 4,
        });
        for _ in 0..5 {
            boundary.advance(MIN);
            m.tick(WS).unwrap();
        }
        assert_eq!(boundary.requests(Role::Coordinator).len(), 1, "{phase:?}: never sent again by itself");
        let card = m.store.open_owner_cards(WS).unwrap().remove(0);

        m.retry_owner_card(WS, card.id).unwrap();
        m.tick(WS).unwrap();
        assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
        assert_eq!(boundary.requests(Role::Coordinator).len(), 2, "{phase:?}: one new wake");
        let run = boundary.state.lock().unwrap().wakes[1].clone();
        let again = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
        assert_eq!((again.event_ids, again.family), (ids, first.family), "the same updates; what the first wake did is not done twice");
        assert_eq!(m.retry_owner_card(WS, card.id).unwrap_err().code, "owner_card_resolved");
    }
}

#[test]
fn notification_560_reconciliation_keeps_a_distinct_refusal_held() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, _) = two_events(&m, &boundary);
    let notification = m.store.push_event(
        WS, &agent.agent_id, "Notification 560", crate::model::EventKind::FileConflict,
    ).unwrap();
    m.tick(WS).unwrap();
    let run = boundary.state.lock().unwrap().wakes[0].clone();
    {
        let mut state = boundary.state.lock().unwrap();
        state.possibly_dispatched.insert(run.clone());
        state.observations.insert(run.clone(), Observation {
            phase: Phase::Interrupted, answer: String::new(), error: None, seq: 4,
        });
        state.reject_wakes = 1;
        state.reject_status = Some(404);
    }
    let distinct = m.store.push_event(
        WS, &agent.agent_id, "Distinct file conflict", crate::model::EventKind::FileConflict,
    ).unwrap();
    m.tick(WS).unwrap();
    let cards = m.store.open_owner_cards(WS).unwrap();
    let original_card = cards.iter().find(|c| c.event_ids.contains(&notification)).unwrap();
    let refused_card = cards.iter().find(|c| c.event_ids.contains(&distinct)).unwrap();
    assert_eq!(refused_card.kind, OwnerCardKind::WakeRefused);
    assert_eq!(m.store.blocked_wake(WS).unwrap().as_deref(), Some(refused_card.reference.as_str()));
    assert_eq!(boundary.requests(Role::Coordinator).len(), 2);

    boundary.state.lock().unwrap().observations.insert(run.clone(), Observation {
        phase: Phase::Finished, answer: "The original answer recovered.".into(), error: None, seq: 9,
    });
    m.retry_owner_card(WS, original_card.id).unwrap();
    m.tick(WS).unwrap();

    assert_eq!(m.store.blocked_wake(WS).unwrap().as_deref(), Some(refused_card.reference.as_str()));
    assert_eq!(boundary.requests(Role::Coordinator).len(), 2, "the owner did not retry the distinct refusal");
    assert_eq!(m.store.open_owner_cards(WS).unwrap().iter().map(|card| card.id).collect::<Vec<_>>(), vec![refused_card.id]);
    assert!(m.store.delivered_by(&run).unwrap().iter().any(|item| item.id == notification));
    assert!(queued(&m).contains(&distinct));
}

#[test]
fn n10_a3v2_n1_after_a_restart_the_last_wake_is_watched() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let run = boundary.state.lock().unwrap().wakes[0].clone();
    // A store written by the old two-step start: the batch is confirmed but
    // the project still points at the owner's turn.
    m.store
        .update_project(WS, |p| {
            p.coordinator_run_id = Some("owner-run".into());
            Ok(())
        })
        .unwrap();
    drop(m);
    boundary.fail_network(&run);
    let m = reopen(&dir, &boundary);
    m.tick(WS).unwrap();
    assert!(m.store.delivered_by(&run).unwrap().is_empty(), "the failed wake's events left its run");
    assert_eq!(queued(&m), ids, "and are queued again");
    assert_eq!(m.store.watch_snapshot(WS).unwrap().wake_failures, 1);
}

#[test]
fn n10_a3v2_n1_finished_history_is_pruned_and_ids_never_come_back() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, _) = two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let run = boundary.state.lock().unwrap().wakes[0].clone();
    let old = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
    boundary.inner.set(&run, Phase::Finished, "Told the owner.", 3);
    m.tick(WS).unwrap();
    assert!(m.store.told_once(WS, "something-old").unwrap());
    let turn = crate::watch::WatchedTurn {
        conversation_id: "c-old".into(),
        title: "Old".into(),
        end: crate::watch::TurnEnd::Finished,
        answer: "old".into(),
        changed_files: vec![],
    };
    m.store.queue_settled_run(WS, "settled-old", &turn).unwrap();
    m.store.settled_delivered("settled-old").unwrap();
    // The store keeps its own clock: its rows are made 8 days old.
    let week_and_a_day = 8 * 24 * 60 * MIN;
    m.store
        .transaction(move |conn, _| {
            conn.execute("UPDATE missions_wake_batches SET created_at_ms = created_at_ms - ?1, updated_at_ms = updated_at_ms - ?1", [week_and_a_day])?;
            conn.execute("UPDATE missions_watch_state SET updated_at_ms = updated_at_ms - ?1", [week_and_a_day])?;
            conn.execute("UPDATE missions_settled_turns SET created_at_ms = created_at_ms - ?1, delivered_at_ms = delivered_at_ms - ?1", [week_and_a_day])?;
            Ok(())
        })
        .unwrap();
    m.store.push_inbox(WS, COORDINATOR, &agent.agent_id, "EVENT-NEW").unwrap();
    m.tick(WS).unwrap();
    let newest = boundary.state.lock().unwrap().wakes.last().cloned().unwrap();
    let new = m.wake_batch_of_run(WS, &newest).unwrap().unwrap();
    assert!(m.store.wake_batch(&old.id).unwrap().is_none(), "the old delivered batch is gone");
    assert!(m.store.settled_receipts(WS).unwrap().iter().all(|r| r.run_id != "settled-old"), "the old settled turn is gone");
    assert!(m.store.told_once(WS, "something-old").unwrap(), "the old told key is gone");
    assert_ne!(new.id, old.id);
    assert!(new.id.ends_with(":2"), "the counter goes on after pruning: {}", new.id);
}

// ---- RV2 attack test for A3 v2 (append at the end of codevalanche-missions/src/n10_c2_a3_a2_tests.rs) ----

/// RV2 K6: the once-only key is taken over the exact arguments. After a
/// crash the model answers the same events again and words the same task a
/// little differently: nothing tells it the task was already started, and
/// the key does not match.
#[test]
fn rv2_a3v2_k6_the_same_task_worded_differently_after_a_crash_is_not_started_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let first_run = boundary.state.lock().unwrap().wakes[0].clone();
    let args = json!({"agents": [{"title": "Fix login", "instructions": "Fix the login bug in auth.rs"}]}).as_object().unwrap().clone();
    assert_eq!(crate::tools::call_in_run(&m, WS, Some(&first_run), "call-first", "missions_start_agents", &args)["ok"], true);
    drop(m);
    boundary.fail_network(&first_run);
    let recovered = reopen(&dir, &boundary);
    for _ in 0..6 {
        recovered.tick(WS).unwrap();
        boundary.advance(10 * MIN);
    }
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    let second_run = wakes.iter().rev().find(|r| **r != first_run).expect("the events left again in another wake").clone();
    let second = boundary.requests(Role::Coordinator).last().unwrap().clone();
    eprintln!("second wake prompt:\n{}", second.start.prompt);
    // Same task, same title, one word changed in the instructions.
    let reworded = json!({"agents": [{"title": "Fix login", "instructions": "Fix the login bug in auth.rs."}]}).as_object().unwrap().clone();
    let again = crate::tools::call_in_run(&recovered, WS, Some(&second_run), "call-second", "missions_start_agents", &reworded);
    eprintln!("again: {again}");
    let started = recovered.store.agents(WS).unwrap().iter().filter(|a| a.title == "Fix login").count();
    assert_eq!(started, 1, "the same task, reworded by one character, was started twice after the crash");
}

// ---- n10 A3 0005: the owner's cards, F1–F3 (RV1), K5/K6, N2/N3 (RV2) ----

/// Three wakes that started and failed: their events are on one card.
fn three_failures(dir: &tempfile::TempDir) -> (Missions, Boundary, Vec<i64>) {
    let (mut m, boundary) = setup(dir);
    let (_, ids) = two_events(&m, &boundary);
    for _ in 0..3 {
        m.tick(WS).unwrap();
        let wakes = boundary.state.lock().unwrap().wakes.clone();
        boundary.fail_network(wakes.last().unwrap());
        drop(m);
        m = reopen(dir, &boundary);
        m.tick(WS).unwrap();
        boundary.advance(10 * MIN);
    }
    (m, boundary, ids)
}

/// A3 0005 (RV2 N6, RV1 F4, RV2 N3): the card of a failed wake is in the
/// open cards, the engine says the cards changed, and the set-aside is
/// whole (batch, events, counters); "try again" sends its events once more
/// at once; a second try or an unknown card is refused with its own code.
#[test]
fn n10_a3_0005_try_again_on_a_failed_wake_card_sends_its_events_again() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary, ids) = three_failures(&dir);
    let cards = m.store.open_owner_cards(WS).unwrap();
    assert_eq!(cards.len(), 1, "{cards:?}");
    let card = cards[0].clone();
    assert_eq!((card.kind, card.event_ids.clone()), (OwnerCardKind::WakeFailed, ids.clone()));
    assert!(boundary.state.lock().unwrap().cards_changed >= 1, "the screen was told a card appeared");
    let counters = m.store.watch_snapshot(WS).unwrap();
    assert_eq!((counters.wake_failures, counters.next_wake_at_ms), (0, None));
    assert_eq!(m.store.wake_batch_for_run(&card.reference).unwrap().map(|b| b.state), Some(WakeBatchState::SetAside));
    assert!(queued(&m).is_empty(), "set aside, not queued");
    let wakes_before = boundary.state.lock().unwrap().wakes.len();
    let changed_before = boundary.state.lock().unwrap().cards_changed;

    let taken = m.retry_owner_card(WS, card.id).unwrap();
    assert_eq!(taken.id, card.id);
    assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
    assert!(boundary.state.lock().unwrap().cards_changed > changed_before);
    let wakes = boundary.state.lock().unwrap().wakes.clone();
    assert_eq!(wakes.len(), wakes_before + 1, "the coordinator was woken at once");
    let carried: Vec<i64> = m.store.delivered_by(wakes.last().unwrap()).unwrap().iter().map(|i| i.id).collect();
    assert_eq!(carried, ids, "the card's events, and only them");

    assert_eq!(m.retry_owner_card(WS, card.id).unwrap_err().code, "owner_card_resolved");
    assert_eq!(m.retry_owner_card(WS, card.id + 100).unwrap_err().code, "owner_card_not_found");
}

/// A3 0005 (RV1 F3, RV2 K5): a start the runtime refuses for good (the
/// request itself is wrong) is not retried every five minutes forever: its
/// card shows at once and the batch waits. "Try again" builds a new batch
/// with the settings of now (here a new model), in the same family.
#[test]
fn n10_a3_0005_a_refusal_for_good_waits_for_the_owner_and_try_again_uses_the_settings_of_now() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (_, ids) = two_events(&m, &boundary);
    {
        let mut state = boundary.state.lock().unwrap();
        state.reject_wakes = usize::MAX;
        state.reject_status = Some(404);
    }
    m.tick(WS).unwrap();
    let cards = m.store.open_owner_cards(WS).unwrap();
    assert_eq!(cards.len(), 1, "the card shows at once: {cards:?}");
    assert_eq!(cards[0].kind, OwnerCardKind::WakeRefused);
    assert_eq!(cards[0].event_ids, ids);
    let refused_batch = cards[0].reference.clone();
    for _ in 0..30 {
        boundary.advance(MIN);
        m.tick(WS).unwrap();
    }
    assert_eq!(boundary.requests(Role::Coordinator).len(), 1, "a request the runtime refused for good is not sent again by itself");
    let waiting = queued(&m);
    assert!(ids.iter().all(|i| waiting.contains(i)), "its events stay queued: {waiting:?}");

    // The owner fixes the setting the refusal came from, then tries again.
    m.store.update_project(WS, |p| { p.model_id = Some("test/model-new".into()); Ok(()) }).unwrap();
    {
        let mut state = boundary.state.lock().unwrap();
        state.reject_wakes = 0;
        state.reject_status = None;
    }
    m.retry_owner_card(WS, cards[0].id).unwrap();
    let requests = boundary.requests(Role::Coordinator);
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].model_id.as_deref(), Some("test/model-new"), "the new batch carries the settings of now");
    assert_ne!(requests[1].start.key, requests[0].start.key, "a new batch, not the refused one");
    assert_eq!(m.store.wake_batch(&refused_batch).unwrap().map(|b| b.state), Some(WakeBatchState::Failed));
    let wake = boundary.state.lock().unwrap().wakes.last().unwrap().clone();
    let batch = m.store.wake_batch_for_run(&wake).unwrap().unwrap();
    assert!(batch.families().contains(&refused_batch), "same family: {:?}", batch.families());
    let carried: Vec<i64> = m.store.delivered_by(&wake).unwrap().iter().map(|i| i.id).collect();
    assert!(ids.iter().all(|i| carried.contains(i)), "{carried:?}");
    assert!(m.store.open_owner_cards(WS).unwrap().is_empty());
    // A refusal that passes by waiting still never makes a card at once.
    assert_eq!(boundary.state.lock().unwrap().reject_status, None);
}

/// A3 0005 (RV2 K6, RV1 F1): the wake that re-sends the events of a failed
/// one starts with what the earlier attempt already did; an exactly repeated
/// call says it was already done; a reworded start of the same title is
/// not started twice and says so.
#[test]
fn n10_a3_0005_a_resent_wake_says_what_the_earlier_attempt_did() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let first_run = boundary.state.lock().unwrap().wakes[0].clone();
    let args = json!({"agents": [{"title": "Fix login", "instructions": "Fix the login bug in auth.rs"}]}).as_object().unwrap().clone();
    assert_eq!(crate::tools::call_in_run(&m, WS, Some(&first_run), "call-first", "missions_start_agents", &args)["ok"], true);
    assert!(!boundary.requests(Role::Coordinator)[0].start.prompt.contains("earlier attempt"), "a first send says nothing of one");
    boundary.fail_network(&first_run);
    for _ in 0..6 {
        m.tick(WS).unwrap();
        boundary.advance(10 * MIN);
    }
    let second_run = boundary.state.lock().unwrap().wakes.iter().rev().find(|r| **r != first_run).unwrap().clone();
    let prompt = boundary.requests(Role::Coordinator).last().unwrap().start.prompt.clone();
    assert!(prompt.starts_with("An earlier attempt at these same updates was cut off"), "{prompt}");
    assert!(prompt.contains("started agent \"Fix login\""), "{prompt}");
    let again = crate::tools::call_in_run(&m, WS, Some(&second_run), "call-again", "missions_start_agents", &args);
    assert_eq!(again["replayed"], true, "{again}");
    assert_eq!(again["note"], json!(text::TOOL_ALREADY_DONE), "{again}");
    let reworded = json!({"agents": [{"title": "fix  Login", "instructions": "Fix the login bug in auth.rs."}, {"title": "Write docs", "instructions": "Docs"}]})
        .as_object().unwrap().clone();
    let answer = crate::tools::call_in_run(&m, WS, Some(&second_run), "call-reworded", "missions_start_agents", &reworded);
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["note"], json!(text::agents_already_started(&["fix  Login".into()])), "{answer}");
    let titles: Vec<String> = m.store.agents(WS).unwrap().into_iter().map(|a| a.title).collect();
    assert_eq!(titles.iter().filter(|t| t.as_str() == "Fix login").count(), 1, "{titles:?}");
    assert!(titles.iter().any(|t| t == "Write docs"), "a new task in the same call still starts: {titles:?}");
    assert_eq!(answer["agents"].as_array().unwrap().len(), 2, "{answer}");
}

fn coordinator_start(prompt: &str) -> RunStart {
    RunStart {
        role: Role::Coordinator,
        key: String::new(),
        conversation_id: "cwc_test_owner".into(),
        prompt: prompt.into(),
        display_prompt: prompt.into(),
        workspace_root: None,
        zone: Vec::new(),
    }
}

// bind_batch_run only adds a replay alias. Admit the original run so that
// failing it actually closes the batch and requeues the delivered events.
fn admit_batch(m: &Missions, batch: &crate::wake_batches::WakeBatch, run: &'static str) {
    let taken = batch.clone();
    m.store.update_project_with(WS, move |project, conn, now| {
        crate::wake_batches::wake_started_in(conn, now, &taken, run)?;
        project.coordinator_run_id = Some(run.to_owned());
        Ok(())
    }).unwrap();
    assert_eq!(m.store.wake_batch(&batch.id).unwrap().unwrap().state, WakeBatchState::Delivered);
}

fn fail_batch(m: &Missions, run: &str) {
    m.store.fail_wake(WS, run, &m.store.watch_snapshot(WS).unwrap(), false, false).unwrap();
    assert_eq!(m.store.wake_batch_for_run(run).unwrap().unwrap().state, WakeBatchState::Failed);
}

/// A3 0005 (RV1 F2): a batch that carries the events of two earlier
/// batches keeps both families; a call made under the second is found.
#[test]
fn n10_a3_0005_a_batch_keeps_every_family_its_events_were_in() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, _) = two_events(&m, &boundary);
    let project = m.store.project(WS).unwrap().unwrap();
    let e1 = m.store.push_inbox(WS, COORDINATOR, &agent.agent_id, "F2-E1").unwrap();
    let e2 = m.store.push_inbox(WS, COORDINATOR, &agent.agent_id, "F2-E2").unwrap();
    let a = m.store.prepare_wake(&project, vec![e1], coordinator_start("a")).unwrap();
    admit_batch(&m, &a, "run-a");
    fail_batch(&m, "run-a");
    let c = m.store.prepare_wake(&project, vec![e2], coordinator_start("c")).unwrap();
    admit_batch(&m, &c, "run-c");
    // A call the second family made is found from the new batch.
    let args = json!({"agent": agent.agent_id, "message": "hello"}).as_object().unwrap().clone();
    let first = crate::tools::call_in_batch(&m, WS, &c.id, "run-c", "call-c", "missions_message_agent", &args);
    assert_eq!(first["ok"], true, "{first}");
    fail_batch(&m, "run-c");
    let b = m.store.prepare_wake(&project, vec![e1, e2], coordinator_start("b")).unwrap();
    assert_eq!(b.families(), vec![a.id.clone(), c.id.clone()], "both families, the earliest first");
    assert!(b.inherited());
    let again = crate::tools::call_in_batch(&m, WS, &b.id, "run-b", "call-b", "missions_message_agent", &args);
    assert_eq!(again["replayed"], true, "{again}");
}

/// A3 0005 (RV2 N2): a call is claimed before it runs. An attempt cut off
/// between the call and its record leaves a claim with no result: a later
/// attempt is told the outcome is unknown and nothing runs twice.
#[test]
fn n10_a3_0005_a_call_cut_off_before_its_record_never_runs_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let run = boundary.state.lock().unwrap().wakes[0].clone();
    let batch = m.store.wake_batch_for_run(&run).unwrap().unwrap();
    let args = json!({"agents": [{"title": "Cut off", "instructions": "x"}]}).as_object().unwrap().clone();
    let key = crate::wake_batches::tool_call_key(&batch.first_family(), "missions_start_agents", &Value::Object(args.clone()));
    // The first attempt claimed the call and was cut off before its result.
    assert_eq!(m.store.claim_tool_call(WS, &batch.id, &run, "missions_start_agents", &[key.clone()]).unwrap(), crate::wake_batches::ToolClaim::Mine);
    let agents = m.store.agents(WS).unwrap().len();
    let answer = crate::tools::call_in_batch(&m, WS, &batch.id, "another-run", "call-x", "missions_start_agents", &args);
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["error"], json!(text::TOOL_OUTCOME_UNKNOWN), "{answer}");
    assert_eq!(m.store.agents(WS).unwrap().len(), agents, "nothing ran again");
    // A call that failed drops its claim and may run again.
    let bad = json!({"agents": "not a list"}).as_object().unwrap().clone();
    assert_eq!(crate::tools::call_in_batch(&m, WS, &batch.id, &run, "call-bad", "missions_start_agents", &bad)["ok"], false);
    assert_eq!(crate::tools::call_in_batch(&m, WS, &batch.id, "another-run", "call-bad2", "missions_start_agents", &bad)["replayed"], Value::Null);
}

/// A3 0005 (RV2b K6b): a start call that fails on its second agent made
/// the first one. Its claim and that agent stay known to the family, so the
/// re-sent wake (a new run, a new call id) never starts the first one again.
#[test]
fn n10_a3_0005_k6b_a_start_that_failed_halfway_never_starts_its_first_agent_again() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let first_run = boundary.state.lock().unwrap().wakes[0].clone();
    boundary.state.lock().unwrap().refuse_conversation = vec!["Second".into()];
    let args = json!({"agents": [{"title": "First", "instructions": "one"}, {"title": "Second", "instructions": "two"}]}).as_object().unwrap().clone();
    let failed = crate::tools::call_in_run(&m, WS, Some(&first_run), "call-first", "missions_start_agents", &args);
    assert_eq!(failed["ok"], false, "{failed}");
    assert_eq!(failed["agentsStarted"].as_array().map(Vec::len), Some(1), "the model is told what did start: {failed}");
    boundary.state.lock().unwrap().refuse_conversation.clear();
    boundary.fail_network(&first_run);
    for _ in 0..6 {
        m.tick(WS).unwrap();
        boundary.advance(10 * MIN);
    }
    let second_run = boundary.state.lock().unwrap().wakes.iter().rev().find(|r| **r != first_run).unwrap().clone();
    let prompt = boundary.requests(Role::Coordinator).last().unwrap().start.prompt.clone();
    assert!(prompt.contains("started agent \"First\""), "the resent wake says what did start: {prompt}");
    let again = crate::tools::call_in_run(&m, WS, Some(&second_run), "call-second", "missions_start_agents", &args);
    assert_eq!(again["ok"], true, "{again}");
    let titles: Vec<String> = m.store.agents(WS).unwrap().into_iter().map(|a| a.title).collect();
    assert_eq!(titles.iter().filter(|t| t.as_str() == "First").count(), 1, "the first agent started twice: {titles:?}");
    assert_eq!(titles.iter().filter(|t| t.as_str() == "Second").count(), 1, "the one that failed starts now: {titles:?}");
}

/// A3 0005 (RV2b K6c): two attempts that each fail halfway, then one that
/// succeeds. The second attempt's saved result keeps the first one's agents
/// too, so the third never starts the first agent again.
#[test]
fn n10_a3_0005_k6c_two_halfway_failures_never_start_an_agent_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    two_events(&m, &boundary);
    m.tick(WS).unwrap();
    let args = json!({"agents": [
        {"title": "First", "instructions": "one"},
        {"title": "Second", "instructions": "two"},
        {"title": "Third", "instructions": "three"}
    ]})
    .as_object()
    .unwrap()
    .clone();
    let mut runs: Vec<String> = Vec::new();
    for (attempt, refused) in [vec!["Second", "Third"], vec!["Third"], vec![]].into_iter().enumerate() {
        if let Some(last) = runs.last() {
            boundary.fail_network(last);
            for _ in 0..6 {
                m.tick(WS).unwrap();
                boundary.advance(10 * MIN);
            }
        }
        // The resend of the two events: since 24 Nov 2026 the agents started
        // work at once (no folder queue), so a wake about one of them
        // (possibly stuck) may come later; it is not this call's family.
        let run = {
            let state = boundary.state.lock().unwrap();
            let resends: Vec<&String> = state.admitted.values().filter(|(request, _)| request.start.prompt.contains("EVENT-E1")).map(|(_, run)| run).collect();
            state.wakes.iter().rev().find(|r| !runs.contains(r) && resends.contains(r)).unwrap().clone()
        };
        boundary.state.lock().unwrap().refuse_conversation = refused.iter().map(|t| t.to_string()).collect();
        let answer = crate::tools::call_in_run(&m, WS, Some(&run), &format!("call-{attempt}"), "missions_start_agents", &args);
        assert_eq!(answer["ok"], refused.is_empty(), "attempt {attempt}: {answer}");
        runs.push(run);
    }
    let titles: Vec<String> = m.store.agents(WS).unwrap().into_iter().map(|a| a.title).collect();
    for title in ["First", "Second", "Third"] {
        assert_eq!(titles.iter().filter(|t| t.as_str() == title).count(), 1, "{title} must start once: {titles:?}");
    }
}

/// A3 0005 (RV2b K6c): a halfway start saved under the batch's second
/// family is taken over, and the new outcome is written to that same
/// record, not to the first family's key (where no record is).
#[test]
fn n10_a3_0005_k6c_a_takeover_writes_to_the_record_it_took_over() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let (agent, _) = two_events(&m, &boundary);
    let project = m.store.project(WS).unwrap().unwrap();
    let e1 = m.store.push_inbox(WS, COORDINATOR, &agent.agent_id, "K6C-E1").unwrap();
    let e2 = m.store.push_inbox(WS, COORDINATOR, &agent.agent_id, "K6C-E2").unwrap();
    let a = m.store.prepare_wake(&project, vec![e1], coordinator_start("a")).unwrap();
    admit_batch(&m, &a, "run-a");
    fail_batch(&m, "run-a");
    let c = m.store.prepare_wake(&project, vec![e2], coordinator_start("c")).unwrap();
    admit_batch(&m, &c, "run-c");
    let args = json!({"agents": [{"title": "First", "instructions": "one"}, {"title": "Second", "instructions": "two"}]}).as_object().unwrap().clone();
    boundary.state.lock().unwrap().refuse_conversation = vec!["Second".into()];
    let half = crate::tools::call_in_batch(&m, WS, &c.id, "run-c", "call-c", "missions_start_agents", &args);
    assert_eq!(half["partial"], Value::Null, "{half}");
    assert_eq!(half["agentsStarted"].as_array().map(Vec::len), Some(1), "{half}");
    fail_batch(&m, "run-c");
    boundary.state.lock().unwrap().refuse_conversation.clear();
    let b = m.store.prepare_wake(&project, vec![e1, e2], coordinator_start("b")).unwrap();
    assert_eq!(b.families(), vec![a.id.clone(), c.id.clone()]);
    let done = crate::tools::call_in_batch(&m, WS, &b.id, "run-b", "call-b", "missions_start_agents", &args);
    assert_eq!(done["ok"], true, "{done}");
    // Another attempt of the same batch finds the finished call.
    let again = crate::tools::call_in_batch(&m, WS, &b.id, "run-d", "call-d", "missions_start_agents", &args);
    assert_eq!(again["replayed"], true, "{again}");
    assert_eq!(again["note"], json!(text::TOOL_ALREADY_DONE), "{again}");
    let titles: Vec<String> = m.store.agents(WS).unwrap().into_iter().map(|a| a.title).collect();
    assert_eq!(titles.iter().filter(|t| t.as_str() == "First").count(), 1, "{titles:?}");
    assert_eq!(titles.iter().filter(|t| t.as_str() == "Second").count(), 1, "{titles:?}");
}

/// The app closed in the middle of the owner's message; it was going to go on by itself.
#[test]
fn the_owners_cut_message_still_goes_on_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (m, boundary) = setup(&dir);
    let agent = one_agent(&m);
    boundary.inner.set(&agent.run_id.clone().unwrap(), Phase::Finished, "The API is built.", 9);
    boundary.inner.set("owner-run", Phase::Running, "", 2);
    m.tick(WS).unwrap();
    boundary.inner.set("owner-run", Phase::Finished, "ok", 3);
    m.tick(WS).unwrap();
    boundary.advance(MIN * 90);
    m.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "test-tenant".into(), owner_id: "test-owner".into(),
        coordinator_conversation_id: "cwc_test_owner".into(),
        run_id: "owner-run-2".into(), model_id: None, words: "Build the login page.".into(), by_missions: false,
    }).unwrap();
    boundary.inner.set("owner-run-2", Phase::Running, "", 1);
    m.tick(WS).unwrap();
    boundary.state.lock().unwrap().possibly_dispatched.insert("owner-run-2".into());
    boundary.inner.set("owner-run-2", Phase::Interrupted, "", 7);
    let took: Vec<String> = m.store.delivered_by("owner-run-2").unwrap().into_iter().map(|i| i.body).collect();
    let m = reopen(&dir, &boundary);
    let resumes = m.may_resume_interrupted_after_restart(WS, "cwc_test_owner", "owner-run-2").unwrap();
    assert!(resumes, "the owner's message is left cut; the turn had only taken {took:?}");
}
