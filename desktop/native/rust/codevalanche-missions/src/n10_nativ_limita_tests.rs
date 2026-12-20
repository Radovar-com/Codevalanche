//! n10 NATIV / B2-limita (Maintainer, 15 Nov 2026, 07:28Z): back to 1.1.69.2. No
//! limit on agents across the PC, and no pause on starts while a verification
//! runs. Each project keeps only its own limit.
use crate::engine_tests::{args, setup, WS};
use crate::model::AgentState;
use crate::{tools, CoordinatorTurn, Missions};
use serde_json::json;

const WS2: &str = "ws2";

fn start_in(missions: &Missions, ws: &str, call: &str, n: usize) {
    let agents: Vec<_> = (0..n).map(|i| json!({"title": format!("{ws} {call} {i}"), "instructions": format!("Do part {i}.")})).collect();
    let answer = tools::call(missions, ws, call, "missions_start_agents", &args(json!({"agents": agents})));
    assert_eq!(answer["ok"], true, "{answer}");
}

fn working(missions: &Missions, ws: &str) -> usize {
    missions.store.agents(ws).unwrap().iter().filter(|a| a.state == AgentState::Working).count()
}

#[test]
fn n10_nativ_five_agents_start_at_once_on_the_pc() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS2.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord_2".into(),
            run_id: "run_coord_2".into(),
            model_id: Some("anthropic/claude".into()),
            words: "Build the other one.".into(),
            by_missions: false,
        })
        .unwrap();
    start_in(&missions, WS, "call_a", 3);
    start_in(&missions, WS2, "call_b", 2);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
        missions.tick(WS2).unwrap();
    }
    assert_eq!(
        working(&missions, WS) + working(&missions, WS2),
        5,
        "regula 1.1.69.2: nu exista limita globala de 4 agenti pe PC; 5 agenti pornesc deodata"
    );
}

/// The red version held the heavy-job lock (`pc_limits().heavy()`) as the
/// verification and saw the start wait. The lock is deleted, so nothing can
/// hold starts back: an agent waiting for its verification and the
/// coordinator's verify call do not stop another agent from starting.
#[test]
fn n10_nativ_an_agent_starts_during_a_verification() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start_in(&missions, WS, "call_1", 1);
    let first = missions.store.agents(WS).unwrap().into_iter().find(|a| a.state == AgentState::Working).unwrap();
    fake.finish(first.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    start_in(&missions, WS, "call_2", 2);
    missions.tick(WS).unwrap();
    assert_eq!(working(&missions, WS), 2, "regula 1.1.69.2: un agent porneste si in timpul unei verificari");
}

// ---------------------------------------------------------------------------
// n10 NATIV / B2-limita2 (Maintainer, decision 3A / D2-6): no agent limit at all,
// per project or per PC. The per-project limit had no switch in the app, so
// it is deleted; an old settings file that still has it loads as before.
// ---------------------------------------------------------------------------

#[test]
fn n10_nativ_a_project_starts_every_agent_without_a_limit() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    // One call takes at most 8 agents (a size bound of the tool, not a limit on running).
    start_in(&missions, WS, "call_many_a", 5);
    start_in(&missions, WS, "call_many_b", 4);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    assert_eq!(working(&missions, WS), 9, "decizia 3A: nicio limita de agenti pe proiect; toti cei 9 agenti pornesc deodata");
}

#[test]
fn n10_nativ_an_old_settings_file_with_max_parallel_still_loads() {
    let old: crate::model::Settings = serde_json::from_value(json!({"goal": "Build", "maxParallel": 2, "useWorktrees": true})).unwrap();
    assert_eq!((old.goal.as_str(), old.use_worktrees), ("Build", true), "un fisier vechi de setari se citeste in continuare (regula migrarilor)");
    let saved = serde_json::to_value(&old).unwrap();
    assert!(saved.get("maxParallel").is_none(), "decizia 3A: limita pe proiect nu mai exista, nici in fisier: {saved}");
}

#[test]
fn n10_nativ_the_coordinator_is_not_told_a_limit() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    let playbook = crate::text::playbook(&project, false);
    assert!(!playbook.contains("work at once"), "decizia 3A: coordonatorul nu primeste o limita de agenti");
}
