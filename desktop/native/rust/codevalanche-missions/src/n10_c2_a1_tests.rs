//! A1 contracts executable against the unmodified 873 API. Synthetic data only.
use super::*;

fn fixture() -> (Missions, Fake) {
    let root = std::env::var_os("FN3_TEST_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    std::fs::create_dir_all(&root).unwrap();
    // Preserve synthetic databases and evidence even when an assertion panics.
    let dir = std::mem::ManuallyDrop::new(
        tempfile::Builder::new()
            .prefix("n10-c2-a1-")
            .tempdir_in(root)
            .unwrap(),
    );
    println!("N10_A1_FIXTURE {}", dir.path().display());
    setup(&dir)
}

fn one_agent(missions: &Missions) -> Agent {
    let answer = start(missions, "n10-c2-a1-start", 1);
    assert_eq!(answer["ok"], true, "fixture start must succeed: {answer}");
    missions.list_agents(WS).unwrap().remove(0)
}

#[test]
fn n10_a1_06_watchdog_ignores_foreign_turns() {
    let (missions, fake) = fixture();
    let agent = one_agent(&missions);
    let original_run = agent.run_id.clone().unwrap();
    fake.finish(&original_run);
    missions.tick(WS).unwrap();
    assert_eq!(
        missions
            .store
            .agent(&agent.agent_id)
            .unwrap()
            .unwrap()
            .state,
        AgentState::Idle
    );
    assert!(missions
        .on_agent_self_turn(WS, &agent.conversation_id, "native-harness-turn")
        .unwrap());
    fake.set("native-harness-turn", Phase::Running, "", 1);
    missions.tick(WS).unwrap(); // establish last observed sequence before silence
    let before = {
        let w = fake.w();
        (
            w.started
                .iter()
                .filter(|(_, s)| {
                    s.role == Role::Agent && s.conversation_id == agent.conversation_id
                })
                .count(),
            w.steers
                .iter()
                .filter(|(r, _)| r == "native-harness-turn")
                .count(),
            w.cancels
                .iter()
                .filter(|r| r.as_str() == "native-harness-turn")
                .count(),
        )
    };
    fake.advance_for_tests(2 * 60 * 60 * 1_000);
    missions.tick(WS).unwrap();
    let after = {
        let w = fake.w();
        (
            w.started
                .iter()
                .filter(|(_, s)| {
                    s.role == Role::Agent && s.conversation_id == agent.conversation_id
                })
                .count(),
            w.steers
                .iter()
                .filter(|(r, _)| r == "native-harness-turn")
                .count(),
            w.cancels
                .iter()
                .filter(|r| r.as_str() == "native-harness-turn")
                .count(),
        )
    };
    let current = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    println!(
        "N10_A1_FOREIGN before={before:?} after={after:?} state={:?} run={:?}",
        current.state, current.run_id
    );
    assert_eq!(
        after, before,
        "K1.4: a harness turn is observed, never nudged, restarted or stopped by Missions"
    );
    assert_eq!(current.run_id.as_deref(), Some("native-harness-turn"));
    assert_eq!(current.state, AgentState::Working);
}

#[test]
fn n10_a1_09_stopped_turn_cannot_pass() {
    let (missions, fake) = fixture();
    let agent = one_agent(&missions);
    fake.set(
        agent.run_id.as_ref().unwrap(),
        Phase::Cancelled,
        "Partial synthetic answer",
        2,
    );
    missions.tick(WS).unwrap();
    let result = missions.verify_agent(
        WS,
        &agent.agent_id,
        "passed",
        Some("Read the synthetic result"),
        Some(1),
    );
    println!("N10_A1_STOPPED verification={result:?}");
    assert!(
        result.is_err(),
        "K2.1: a stopped turn cannot become passed even when it has an answer and a check note"
    );
    let project = missions.store.project(WS).unwrap().unwrap();
    assert_ne!(
        project
            .settings
            .agent_checks
            .get(&agent.agent_id)
            .map(|v| &v["outcome"]),
        Some(&json!("passed"))
    );
}

#[test]
fn n10_a1_25_json_summary_still_written() {
    let (missions, fake) = fixture();
    let agent = one_agent(&missions);
    fake.finish(agent.run_id.as_ref().unwrap());
    missions.tick(WS).unwrap();
    missions
        .verify_agent(
            WS,
            &agent.agent_id,
            "unable",
            Some("First synthetic check lacks evidence"),
            None,
        )
        .unwrap();
    missions
        .verify_agent(
            WS,
            &agent.agent_id,
            "passed",
            Some("Second synthetic check has evidence"),
            Some(3),
        )
        .unwrap();
    let raw: String = missions
        .store
        .database()
        .read(|read| {
            Ok(read.connection().query_row(
                "SELECT settings FROM missions_projects WHERE workspace_id=?1",
                [WS],
                |row| row.get(0),
            )?)
        })
        .unwrap();
    let settings: Value = serde_json::from_str(&raw).unwrap();
    let summary = &settings["agentChecks"][&agent.agent_id];
    println!("N10_A1_JSON_SUMMARY {summary}");
    assert_eq!(summary["outcome"], "passed");
    assert_eq!(summary["note"], "Second synthetic check has evidence");
    assert_eq!(summary["tests"], 3);
    assert!(summary["atMs"].is_i64());
}
