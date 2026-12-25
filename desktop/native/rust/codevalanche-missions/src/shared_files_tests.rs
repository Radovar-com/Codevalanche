//! Two agents wrote the same file in the project folder (Maintainer, 14 Nov
//! 2026, `docs/_proba/comun.txt`): the Coordinator is told once, naming both
//! agents and the file, both cards carry it, and nobody is stopped.

use serde_json::json;

use crate::engine::{Missions, Phase};
use crate::engine_tests::{setup, start, Fake, WS};
use crate::model::{AgentState, COORDINATOR};
use crate::shared_files::KIND_PREFIX;
use crate::views;
use crate::watch::WINDOW_MS;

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

const DAY: i64 = 24 * 60 * 60_000;

/// Two agents at work in the project folder, and what each one's current turn wrote.
struct Two {
    _dir: tempfile::TempDir,
    missions: Missions,
    fake: Fake,
    ids: [String; 2],
}

impl Two {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        start(&missions, "call_1", 2);
        fake.set("run_coord_1", Phase::Finished, "", 1);
        missions.tick(WS).unwrap();
        let agents = missions.store.agents(WS).unwrap();
        let ids = [agents[0].agent_id.clone(), agents[1].agent_id.clone()];
        Self { _dir: dir, missions, fake, ids }
    }

    fn agent(&self, who: usize) -> crate::model::Agent {
        self.missions.store.agent(&self.ids[who]).unwrap().unwrap()
    }

    /// The agent's current turn ends, having written `files`.
    fn ends(&self, who: usize, files: &[&str]) {
        let run = self.agent(who).run_id.unwrap();
        self.fake.w().written.insert(run.clone(), files.iter().map(|f| f.to_string()).collect());
        self.reads_again(who, &run);
        self.missions.store.update_agent(&self.ids[who], None, |a| {
            a.state = AgentState::Idle;
            Ok(())
        }).unwrap();
    }

    /// The app reads the end of a turn (once more, when it was read before).
    fn reads_again(&self, who: usize, run: &str) {
        let project = self.missions.store.project(WS).unwrap().unwrap();
        self.missions.tell_shared_files(&project, &self.agent(who), run).unwrap();
    }

    /// The agent starts another turn: a run of its own, nothing written yet.
    fn starts_again(&self, who: usize, run: &str) {
        let run = run.to_owned();
        self.missions.store.update_agent(&self.ids[who], None, move |a| {
            a.run_id = Some(run.clone());
            a.state = AgentState::Working;
            Ok(())
        }).unwrap();
    }

    fn commits(&self, file: &str) {
        let now = self.fake.w().now;
        self.fake.w().committed_at.insert(file.into(), now);
    }

    /// The app closes and opens: what it kept in memory is gone, the store stays.
    fn reopens(&mut self) {
        self.missions = Missions::new(self.missions.store.clone(), std::sync::Arc::new(self.fake.clone()));
    }

    /// The files the agent's card says it shares with the other one.
    fn card(&self, who: usize) -> Vec<String> {
        let all = self.missions.store.agents(WS).unwrap();
        let mut view = views::overview(&self.missions.store.project(WS).unwrap().unwrap(), &all, false);
        self.missions.mark_shared_files(WS, &mut view);
        let task = view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == self.ids[who].as_str()).unwrap().clone();
        let Some(shared) = task["sharedFiles"].as_array() else { return vec![] };
        assert!(shared.iter().all(|s| s["agentId"] == self.ids[1 - who].as_str()), "{task}");
        shared.iter().flat_map(|s| s["files"].as_array().unwrap()).map(|f| f.as_str().unwrap().to_owned()).collect()
    }

    /// The app's next poll that looks at Git again.
    fn polls(&self) {
        self.fake.advance_for_tests(30_000);
        self.missions.tick(WS).unwrap();
    }

    fn told(&self) -> usize {
        self.missions.store.pending_inbox(WS, COORDINATOR).unwrap().iter().filter(|i| i.kind.starts_with(KIND_PREFIX)).count()
    }
}

#[test]
fn a_new_clash_on_a_file_settled_by_a_commit_is_told_again_once() {
    let mut two = Two::new();
    two.ends(0, &["src/pay.rs"]);
    two.ends(1, &["src/pay.rs"]);
    assert_eq!(two.told(), 1);
    let first = [two.agent(0).run_id.unwrap(), two.agent(1).run_id.unwrap()];

    two.fake.advance_for_tests(60_000);
    two.commits("src/pay.rs");
    two.fake.advance_for_tests(DAY);
    two.reopens();
    // The turns already told are read again: nothing new happened.
    two.reads_again(0, &first[0]);
    two.reads_again(1, &first[1]);
    assert_eq!(two.told(), 1, "the same turns are not news");

    two.reopens();
    two.starts_again(0, "run_a2");
    two.starts_again(1, "run_b2");
    two.ends(0, &["src/pay.rs"]);
    two.ends(1, &["src/pay.rs"]);
    assert_eq!(two.told(), 2, "both changed it again after the commit");
    two.reads_again(1, "run_b2");
    two.reads_again(0, "run_a2");
    assert_eq!(two.told(), 2);
}

#[test]
fn a_clash_settled_within_the_two_hours_is_told_again_when_both_write_after_it() {
    let two = Two::new();
    two.ends(0, &["src/pay.rs"]);
    two.ends(1, &["src/pay.rs"]);
    two.fake.advance_for_tests(60_000);
    // Still the same uncommitted file: more turns on it add nothing.
    two.starts_again(0, "run_a2");
    two.ends(0, &["src/pay.rs"]);
    assert_eq!(two.told(), 1);

    two.fake.advance_for_tests(60_000);
    two.commits("src/pay.rs");
    two.fake.advance_for_tests(60_000);
    two.starts_again(1, "run_b2");
    two.ends(1, &["src/pay.rs"]);
    assert_eq!(two.told(), 1, "only one of them wrote it since the commit");
    two.starts_again(0, "run_a3");
    two.ends(0, &["src/pay.rs"]);
    assert_eq!(two.told(), 2);
}

#[test]
fn outside_git_a_clash_is_told_again_only_after_two_quiet_hours() {
    let two = Two::new();
    two.ends(0, &["notes.txt"]);
    two.ends(1, &["notes.txt"]);
    two.fake.advance_for_tests(WINDOW_MS - 1);
    two.starts_again(0, "run_a2");
    two.ends(0, &["notes.txt"]);
    assert_eq!(two.told(), 1, "still the same work");
    two.fake.advance_for_tests(WINDOW_MS);
    two.starts_again(1, "run_b2");
    two.ends(1, &["notes.txt"]);
    two.starts_again(0, "run_a3");
    two.ends(0, &["notes.txt"]);
    assert_eq!(two.told(), 2);
}

#[test]
fn work_on_another_file_does_not_make_an_old_change_recent() {
    const MINUTE: i64 = 60_000;
    for (minutes, other_work, told) in [(119, true, 1), (120, true, 0), (121, true, 0), (119, false, 1), (120, false, 0), (121, false, 0)] {
        let two = Two::new();
        two.ends(0, &["src/pay.rs"]);
        two.fake.advance_for_tests(90 * MINUTE);
        two.starts_again(0, "run_a2");
        two.ends(0, if other_work { &["src/cart.rs"] } else { &[] });
        two.fake.advance_for_tests((minutes - 90) * MINUTE);
        two.ends(1, &["src/pay.rs"]);
        assert_eq!(two.told(), told, "{minutes} minutes, other work: {other_work}");
    }
}

#[test]
fn a_commit_between_two_files_settles_only_its_own() {
    let two = Two::new();
    two.ends(0, &["src/pay.rs"]);
    two.fake.advance_for_tests(60_000);
    two.commits("src/pay.rs");
    two.fake.advance_for_tests(60_000);
    two.starts_again(0, "run_a2");
    two.ends(0, &["src/cart.rs"]);
    two.ends(1, &["src/pay.rs"]);
    assert_eq!(two.told(), 0, "pay.rs was committed before the other one wrote it");
}

#[test]
fn a_long_turn_that_writes_again_after_the_commit_is_a_new_clash() {
    let two = Two::new();
    let long = two.agent(1).run_id.unwrap();
    two.fake.w().written.insert(long, vec!["src/pay.rs".into()]);
    // Its row was last changed when its turn began, before the commit.
    let (id, began) = (two.ids[1].clone(), two.fake.w().now);
    two.missions.store.transaction(move |c, _| {
        c.execute("UPDATE missions_agents SET updated_at_ms = ?1 WHERE agent_id = ?2", rusqlite::params![began, id])?;
        Ok(())
    }).unwrap();
    two.ends(0, &["src/pay.rs"]);
    assert_eq!(two.told(), 1);
    two.fake.advance_for_tests(60_000);
    two.commits("src/pay.rs");
    two.fake.advance_for_tests(60_000);
    two.starts_again(0, "run_a2");
    two.ends(0, &["src/pay.rs"]);
    two.fake.advance_for_tests(60_000);
    let long = two.agent(1).run_id.unwrap();
    two.ends(1, &["src/pay.rs"]);
    assert_eq!(two.told(), 2, "both wrote it after the commit");
    two.reads_again(1, &long);
    assert_eq!(two.told(), 2, "read again: nothing new");
}

#[test]
fn a_card_drops_each_shared_file_once_it_is_committed() {
    let two = Two::new();
    two.ends(0, &["src/pay.rs", "src/cart.rs"]);
    two.ends(1, &["src/pay.rs", "src/cart.rs"]);
    two.polls();
    for who in [0, 1] {
        assert_eq!(two.card(who), ["src/cart.rs", "src/pay.rs"]);
    }
    assert!(two.missions.needs_maintenance().unwrap(), "the poll goes on until the warning is settled");

    two.commits("src/pay.rs");
    let changes = two.fake.w().changes;
    two.polls();
    for who in [0, 1] {
        assert_eq!(two.card(who), ["src/cart.rs"]);
    }
    assert!(two.fake.w().changes > changes, "the screens are told");

    two.commits("src/cart.rs");
    two.polls();
    for who in [0, 1] {
        assert!(two.card(who).is_empty());
    }
}

#[test]
fn a_card_warning_ends_after_two_hours_outside_git() {
    let two = Two::new();
    two.ends(0, &["notes.txt"]);
    two.ends(1, &["notes.txt"]);
    two.fake.advance_for_tests(WINDOW_MS - 30_001);
    two.polls();
    assert_eq!(two.card(0), ["notes.txt"]);
    two.polls();
    assert!(two.card(0).is_empty() && two.card(1).is_empty());
}

#[test]
fn a_card_shows_a_file_shared_again_though_the_coordinator_already_knows() {
    let mut two = Two::new();
    two.ends(0, &["src/pay.rs"]);
    two.ends(1, &["src/pay.rs"]);
    let first = [two.agent(0).run_id.unwrap(), two.agent(1).run_id.unwrap()];
    two.fake.advance_for_tests(60_000);
    two.reopens();
    two.reads_again(0, &first[0]);
    two.reads_again(1, &first[1]);
    assert!(two.card(0).is_empty(), "a turn read again is no news");

    two.starts_again(0, "run_a2");
    two.ends(0, &["src/pay.rs"]);
    assert_eq!(two.told(), 1);
    assert_eq!(two.card(0), ["src/pay.rs"]);
    assert_eq!(two.card(1), ["src/pay.rs"]);
}
