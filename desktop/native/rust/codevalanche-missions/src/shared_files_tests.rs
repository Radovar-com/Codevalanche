//! Two agents wrote the same file in the project folder (Maintainer, 14 Nov
//! 2026, `docs/_proba/comun.txt`): the Coordinator is told once, naming both
//! agents and the file, both cards carry it, and nobody is stopped.

use serde_json::json;

use crate::engine::Phase;
use crate::engine_tests::{setup, start, WS};
use crate::model::{AgentState, COORDINATOR};
use crate::shared_files::KIND_PREFIX;
use crate::views;

/// The notices about shared files: still waiting, or already in a wake's prompt.
fn told(missions: &crate::engine::Missions, fake: &crate::engine_tests::Fake) -> Vec<String> {
    let waiting = missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().filter(|i| i.kind.starts_with(KIND_PREFIX)).map(|i| i.body);
    let sent = fake.prompts().into_iter().filter(|p| p.contains("both wrote"));
    waiting.chain(sent).collect()
}

#[test]
fn two_agents_writing_the_same_file_are_told_to_the_coordinator_and_on_both_cards() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    let run = |i: usize| agents[i].run_id.clone().expect("started");
    let (a, b) = (agents[0].clone(), agents[1].clone());
    assert!(a.worktree_path.is_none() && b.worktree_path.is_none(), "both work in the project folder");
    fake.w().written.insert(run(0), vec!["docs/_proba/comun.txt".into(), "docs/_proba/a.txt".into()]);
    fake.w().written.insert(run(1), vec!["docs\\_proba\\comun.txt".into()]);
    fake.set(&run(1), Phase::Running, "", 3);

    // The first one ends while the other is still writing.
    fake.set(&run(0), Phase::Finished, "Wrote DONE-A.", 4);
    missions.tick(WS).unwrap();
    let notes = told(&missions, &fake);
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(notes[0].contains(&format!("\"{}\"", a.title)) && notes[0].contains(&format!("\"{}\"", b.title)), "{}", notes[0]);
    assert!(notes[0].contains("docs/_proba/comun.txt"), "{}", notes[0]);
    assert!(!notes[0].contains("a.txt"), "only the shared file: {}", notes[0]);

    // Nobody is stopped or blocked.
    assert!(fake.w().cancels.is_empty());
    assert_eq!(missions.store.agent(&b.agent_id).unwrap().unwrap().state, AgentState::Working);

    // Both cards carry the warning, each naming the other agent.
    let (project, all) = (missions.store.project(WS).unwrap().unwrap(), missions.store.agents(WS).unwrap());
    let mut view = views::overview(&project, &all, false);
    missions.mark_shared_files(WS, &mut view);
    for (me, other) in [(&a, &b), (&b, &a)] {
        let task = view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == me.agent_id.as_str()).unwrap();
        assert_eq!(task["sharedFiles"], json!([{"agentId": other.agent_id, "title": other.title, "files": ["docs/_proba/comun.txt"]}]), "{task}");
    }

    // The other one ends too: the same pair and file is not told twice.
    fake.set(&run(1), Phase::Finished, "Wrote DONE-B.", 5);
    missions.tick(WS).unwrap();
    let again = told(&missions, &fake).len();
    assert_eq!(again, 1);
}

#[test]
fn different_files_or_a_committed_one_tell_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    let (r0, r1) = (agents[0].run_id.clone().unwrap(), agents[1].run_id.clone().unwrap());
    fake.w().written.insert(r0.clone(), vec!["src/a.rs".into(), "src/shared.rs".into()]);
    fake.w().written.insert(r1.clone(), vec!["src/b.rs".into(), "src/shared.rs".into()]);
    fake.w().committed.push("src/shared.rs".into());
    fake.set(&r0, Phase::Finished, "A", 4);
    fake.set(&r1, Phase::Finished, "B", 4);
    missions.tick(WS).unwrap();
    assert!(told(&missions, &fake).is_empty());
}
