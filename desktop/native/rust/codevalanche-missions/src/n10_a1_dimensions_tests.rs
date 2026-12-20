//! n10 A1 acceptance tests 10-14 (Sol, C2-1), moved from pending with their
//! exact names, on the one projection (`dimensions::derive`).
use crate::dimensions::{derive, DimensionInput};
use crate::turns::TurnEnd;
use crate::AgentState;

// Assumed production API:
// dimensions::derive(input:&DimensionInput)->AgentDimensions
// verify::guard_execution(execution:&str)->MissionsResult<()>
// DimensionInput fields below are source facts, not stored new agent states:
// state:AgentState, waiting_reason:Option<String>, reconciliation_done:bool,
// has_unknown_open_turn:bool, last_end:Option<TurnEnd>, active_tasks:Option<u64>,
// actor_alive:bool, background_declared:bool, verification:String, delivery:String.
// AgentDimensions fields: execution:String,verification:String,delivery:String,
// phase:String,background_observable:bool,background_declared:bool.
// active_tasks=None means this harness has no observation, not an invented zero.

fn input(state: AgentState, end: Option<TurnEnd>) -> DimensionInput {
    DimensionInput {
        state,
        waiting_reason: None,
        reconciliation_done: true,
        has_unknown_open_turn: false,
        last_end: end,
        active_tasks: Some(0),
        actor_alive: false,
        background_declared: false,
        verification: "unverified".into(),
        delivery: "none".into(),
        run_active: false,
    }
}

// API: dimensions::derive(&DimensionInput)->AgentDimensions; exact fields above.
// Required API signature: dimensions::derive(input:&DimensionInput)->AgentDimensions
// Required API signature: verify::guard_execution(execution:&str)->MissionsResult<()>
#[test]
fn n10_a1_10_execution_table() {
    let mut unknown = input(AgentState::Queued, None);
    unknown.reconciliation_done = false;
    let queued = input(AgentState::Queued, None);
    let starting = input(AgentState::Starting, None);
    let mut owner = input(AgentState::Waiting, None);
    owner.waiting_reason = Some("approval".into());
    let mut quota = input(AgentState::Waiting, None);
    quota.waiting_reason = Some("quota".into());
    let working = input(AgentState::Working, None);
    let failed = input(AgentState::Failed, Some(TurnEnd::Failed));
    let stopped = input(AgentState::Cancelled, Some(TurnEnd::Stopped));
    let mut background = input(AgentState::Idle, Some(TurnEnd::Finished));
    background.active_tasks = Some(1);
    let ended = input(AgentState::Idle, Some(TurnEnd::Finished));
    for (case, expected) in [
        (unknown, "unknown"),
        (queued, "queued"),
        (starting, "starting"),
        (owner, "needs_owner"),
        (quota, "waiting_quota"),
        (working, "working"),
        (failed, "failed"),
        (stopped, "stopped"),
        (background, "background"),
        (ended, "ended"),
    ] {
        assert_eq!(
            derive(&case).execution,
            expected,
            "K2 first matching execution rule"
        );
    }
    let mut lost = input(AgentState::Working, None);
    lost.has_unknown_open_turn = true;
    assert_eq!(
        derive(&lost).execution,
        "unknown",
        "a lost unfinished run dominates Working"
    );
    let interrupted = input(AgentState::Idle, Some(TurnEnd::Interrupted));
    assert_eq!(derive(&interrupted).execution, "failed");
    let mut failed_with_task = input(AgentState::Failed, Some(TurnEnd::Finished));
    failed_with_task.active_tasks = Some(1);
    assert_eq!(
        derive(&failed_with_task).execution,
        "failed",
        "task count cannot hide an observed failure"
    );
}

// API: dimensions::derive(&DimensionInput)->AgentDimensions. No phase=unknown
// is added: RASPUNSURI-SOL section5 provisionally keeps the K2 phase enum.
// Required API signature: dimensions::derive(input:&DimensionInput)->AgentDimensions
// Required API signature: verify::guard_execution(execution:&str)->MissionsResult<()>
#[test]
fn n10_a1_11_phase_table() {
    let mut cases = vec![
        (input(AgentState::Queued, None), "queued"),
        (input(AgentState::Starting, None), "starting"),
        (input(AgentState::Waiting, None), "needs_owner"),
        (input(AgentState::Working, None), "working"),
        (input(AgentState::Failed, Some(TurnEnd::Failed)), "failed"),
        (
            input(AgentState::Cancelled, Some(TurnEnd::Stopped)),
            "stopped",
        ),
    ];
    let mut bg = input(AgentState::Idle, Some(TurnEnd::Finished));
    bg.active_tasks = Some(1);
    cases.push((bg, "background"));
    let mut rejected = input(AgentState::Idle, Some(TurnEnd::Finished));
    rejected.verification = "failed".into();
    cases.push((rejected, "rejected"));
    let mut verified = input(AgentState::Idle, Some(TurnEnd::Finished));
    verified.verification = "passed".into();
    cases.push((verified, "verified"));
    cases.push((input(AgentState::Idle, Some(TurnEnd::Finished)), "reported"));
    for (case, expected) in cases {
        assert_eq!(derive(&case).phase, expected);
    }
    let mut quota = input(AgentState::Waiting, None);
    quota.waiting_reason = Some("quota".into());
    assert_eq!(derive(&quota).phase, "working");
    let mut failed_but_passed = input(AgentState::Failed, Some(TurnEnd::Failed));
    failed_but_passed.verification = "passed".into();
    assert_eq!(
        derive(&failed_but_passed).phase,
        "failed",
        "execution precedes a stale verification summary"
    );
    let mut lost = input(AgentState::Working, None);
    let previous_phase = derive(&lost).phase;
    lost.reconciliation_done = false;
    let lost = derive(&lost);
    assert_eq!(lost.execution, "unknown");
    assert_eq!(
        lost.phase, previous_phase,
        "provisional integrator recommendation: phase unchanged, execution unknown"
    );
    // Every stored verification/delivery value survives projection unchanged.
    for verification in [
        "unverified",
        "checking",
        "passed",
        "failed",
        "unable",
        "stale",
        "passed_legacy",
    ] {
        let mut case = input(AgentState::Idle, Some(TurnEnd::Finished));
        case.verification = verification.into();
        assert_eq!(derive(&case).verification, verification);
    }
    for delivery in [
        "none",
        "ready",
        "held",
        "waiting",
        "awaiting_approval",
        "delivered",
        "failed",
        "undone",
        "declined",
        "unknown",
    ] {
        let mut case = input(AgentState::Idle, Some(TurnEnd::Finished));
        case.delivery = delivery.into();
        assert_eq!(derive(&case).delivery, delivery);
    }
}

// API: derive(&DimensionInput)->AgentDimensions and
// verify::guard_execution(&str)->MissionsResult<()> shared with verify_agent.
// Required API signature: dimensions::derive(input:&DimensionInput)->AgentDimensions
// Required API signature: verify::guard_execution(execution:&str)->MissionsResult<()>
#[test]
fn n10_a1_12_live_cli_without_tasks_is_ended() {
    let mut case = input(AgentState::Idle, Some(TurnEnd::Finished));
    case.actor_alive = true;
    case.active_tasks = Some(0);
    let dimensions = derive(&case);
    assert_eq!(dimensions.execution, "ended");
    assert!(dimensions.background_observable);
    crate::verify::guard_execution(&dimensions.execution).unwrap();
}

// API: same projection and passed guard. No sleep or native CLI is needed.
// Required API signature: dimensions::derive(input:&DimensionInput)->AgentDimensions
// Required API signature: verify::guard_execution(execution:&str)->MissionsResult<()>
#[test]
fn n10_a1_13_real_background_task() {
    let mut case = input(AgentState::Idle, Some(TurnEnd::Finished));
    case.actor_alive = true;
    case.active_tasks = Some(1);
    let background = derive(&case);
    assert_eq!(background.execution, "background");
    assert!(crate::verify::guard_execution(&background.execution).is_err());
    case.active_tasks = Some(0);
    let ended = derive(&case);
    assert_eq!(ended.execution, "ended");
    crate::verify::guard_execution(&ended.execution).unwrap();
    // This is a pure projection test; real process custody is covered by L2/S4.
}

// API: derive distinguishes active_tasks=None from an observed task count.
// Required API signature: dimensions::derive(input:&DimensionInput)->AgentDimensions
// Required API signature: verify::guard_execution(execution:&str)->MissionsResult<()>
#[test]
fn n10_a1_14_unobservable_harness_is_ended_with_flag() {
    let mut case = input(AgentState::Idle, Some(TurnEnd::Finished));
    case.actor_alive = true;
    case.active_tasks = None;
    case.background_declared = true;
    let dimensions = derive(&case);
    assert_eq!(dimensions.execution, "ended");
    assert!(!dimensions.background_observable);
    assert!(dimensions.background_declared);
    crate::verify::guard_execution(&dimensions.execution).unwrap();
}

#[test]
fn an_idle_agent_whose_run_is_running_works_not_ended() {
    // 1.1.73.6 (retest 23 Nov, 10:52): the owner's own turn in the agent's
    // window kept it Idle and the Coordinator was told "ended" while it worked.
    let mut owner_turn = input(AgentState::Idle, Some(TurnEnd::Stopped));
    owner_turn.run_active = true;
    assert_eq!(crate::dimensions::derive(&owner_turn).execution, "working");
    assert_eq!(crate::dimensions::derive(&owner_turn).phase, "working");
    let idle = input(AgentState::Idle, Some(TurnEnd::Finished));
    assert_eq!(crate::dimensions::derive(&idle).execution, "ended");
}

#[test]
fn the_card_state_never_replays_a_run_to_know_it_still_works() {
    // 1.1.73.7 (Maintainer, 23 Nov 12:13): 1.1.73.6 asked `observe` (a replay of the
    // run's whole journal) for every idle or done agent on every view; a
    // project with many past agents never finished loading ("Loading…").
    let source = include_str!("dimensions.rs");
    let start = source.find("run_active: matches!").expect("the field is filled");
    let filled = &source[start..start + 200];
    assert!(filled.contains("self.ports.run_executing(run)"), "{filled}");
    assert!(!filled.contains("run_is_active") && !filled.contains("observe"), "{filled}");
    let shell = include_str!("../../../../src-tauri/src/native_composition/missions_ports.rs"); // the Ports impl moved there (28 Nov 2026)
    assert!(shell.contains("fn run_executing(&self, run_id: &str) -> bool {\n        self.runtime.run_executing(run_id)"), "the app asks the runtime's memory");
}
