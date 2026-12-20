use super::*;
use crate::engine_tests::setup;
use crate::CoordinatorTurn;
use std::cell::RefCell;
use std::collections::HashMap;

fn project(missions: &Missions, ws: &str, goal: &str, migrated: bool) {
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: ws.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: format!("cwc_{ws}"),
            run_id: format!("run_{ws}"),
            model_id: None,
            words: goal.into(),
            by_missions: false,
        })
        .unwrap();
    let from = migrated.then(|| format!("project-control:{ws}@1"));
    missions
        .store
        .update_project(ws, move |p| {
            p.migrated_from = from;
            Ok(())
        })
        .unwrap();
}

/// The coordinator conversations' Instructions with their revisions, as the
/// Instructions store keeps them (a write against an old revision is refused),
/// and every write made.
#[derive(Default)]
struct Instructions(RefCell<HashMap<String, (String, u64)>>, RefCell<Vec<String>>);
impl Instructions {
    fn read(&self, p: &Project) -> Result<(String, u64), String> {
        Ok(self.0.borrow().get(&p.workspace_id).cloned().unwrap_or_default())
    }
    fn write(&self, p: &Project, text: &str, revision: u64) -> Result<(), String> {
        let mut all = self.0.borrow_mut();
        let entry = all.entry(p.workspace_id.clone()).or_default();
        if entry.1 != revision {
            return Err("Activity context changed in another request.".into());
        }
        *entry = (text.to_owned(), revision + 1);
        self.1.borrow_mut().push(p.workspace_id.clone());
        Ok(())
    }
    fn text(&self, ws: &str) -> String {
        self.0.borrow().get(ws).map(|e| e.0.clone()).unwrap_or_default()
    }
    fn writes(&self) -> usize {
        self.1.borrow().len()
    }
}

fn run(missions: &Missions, store: &Instructions) -> HashMap<String, GoalMoved> {
    missions
        .store
        .projects()
        .unwrap()
        .into_iter()
        .map(|p| {
            let moved = missions
                .move_goal_into_instructions(&p.workspace_id, |p| store.read(p), |p, text, rev| store.write(p, text, rev))
                .unwrap();
            (p.workspace_id, moved)
        })
        .collect()
}

fn goal(missions: &Missions, ws: &str) -> String {
    missions.store.project(ws).unwrap().unwrap().settings.goal
}

#[test]
fn five_old_missions_get_their_goal_as_the_first_line_once_and_a_new_project_keeps_its_own() {
    let dir = tempfile::tempdir().unwrap();
    // "ws1": a project made in Projects; its goal is the owner's first message.
    let (missions, _) = setup(&dir);
    for (ws, g) in [("m1", "Ship the shop"), ("m2", "Write the docs"), ("m3", "Fix login"), ("m4", "Plan Q1"), ("m5", "Mobile app")] {
        project(&missions, ws, g, true);
    }
    let store = Instructions::default();
    store.0.borrow_mut().insert("m2".into(), ("Be brief.".into(), 3));
    store.0.borrow_mut().insert("m3".into(), ("Fix login\nUse the test account.".into(), 7));

    let first = run(&missions, &store);
    assert_eq!(first["ws1"], GoalMoved::Skipped);
    for ws in ["m1", "m2", "m4", "m5"] {
        assert_eq!(first[ws], GoalMoved::Moved, "{ws}");
    }
    assert_eq!(first["m3"], GoalMoved::Cleared, "already at the top: not written twice");
    assert_eq!(store.text("m1"), "Ship the shop");
    assert_eq!(store.text("m2"), "Write the docs\nBe brief.", "the owner's own Instructions stay, under the goal");
    assert_eq!(store.text("m3"), "Fix login\nUse the test account.");
    for ws in ["m1", "m2", "m3", "m4", "m5"] {
        assert_eq!(goal(&missions, ws), "", "{ws}: cleared once the Instructions carry it");
    }
    assert_eq!(goal(&missions, "ws1"), "Build the shop. Keep \"quotes\" and <tags> as typed.");
    assert_eq!(store.writes(), 4);

    // The next start: nothing written, nothing duplicated.
    let again = run(&missions, &store);
    assert!(again.values().all(|moved| *moved == GoalMoved::Skipped), "{again:?}");
    assert_eq!(store.writes(), 4);
    assert_eq!(store.text("m2"), "Write the docs\nBe brief.");
}

#[test]
fn an_empty_goal_a_refused_write_a_goal_too_long_and_an_archived_project_change_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    project(&missions, "empty", "   ", true);
    project(&missions, "stale", "Keep me", true);
    project(&missions, "long", "Long goal", true);
    project(&missions, "archived", "Old goal", true);
    missions
        .store
        .update_project("archived", |p| {
            p.lifecycle = Lifecycle::Archived;
            Ok(())
        })
        .unwrap();
    let store = Instructions::default();
    store.0.borrow_mut().insert("long".into(), ("x".repeat(INSTRUCTIONS_MAX_CHARS - 3), 1));
    let before = missions.store.project("empty").unwrap().unwrap();

    let read = |p: &Project| store.read(p);
    let write = |p: &Project, t: &str, r: u64| store.write(p, t, r);
    let refuse = |_: &Project, _: &str, _: u64| -> Result<(), String> { Err("changed in another request".into()) };
    assert_eq!(missions.move_goal_into_instructions("empty", read, refuse).unwrap(), GoalMoved::Skipped);
    assert_eq!(missions.store.project("empty").unwrap().unwrap(), before, "an empty goal: nothing written");
    assert_eq!(missions.move_goal_into_instructions("stale", read, refuse).unwrap(), GoalMoved::Kept);
    assert_eq!(goal(&missions, "stale"), "Keep me", "kept until the Instructions carry it");
    assert_eq!(missions.move_goal_into_instructions("long", read, write).unwrap(), GoalMoved::Kept);
    assert_eq!(goal(&missions, "long"), "Long goal");
    assert_eq!(store.text("long").len(), INSTRUCTIONS_MAX_CHARS - 3, "nothing cut");
    assert_eq!(missions.move_goal_into_instructions("archived", read, write).unwrap(), GoalMoved::Skipped);
    assert_eq!(goal(&missions, "archived"), "Old goal");
    // A read that fails keeps the goal too.
    let unreadable = |_: &Project| -> Result<(String, u64), String> { Err("not found".into()) };
    assert_eq!(missions.move_goal_into_instructions("stale", unreadable, write).unwrap(), GoalMoved::Kept);
    assert_eq!(goal(&missions, "stale"), "Keep me");
    // A later start succeeds.
    assert_eq!(missions.move_goal_into_instructions("stale", read, write).unwrap(), GoalMoved::Moved);
    assert_eq!((goal(&missions, "stale"), store.text("stale")), (String::new(), "Keep me".to_owned()));
    assert_eq!(store.writes(), 1);
}

#[test]
fn the_rule_matches_the_studio() {
    assert_eq!(instructions_with_goal("", "x"), GoalInInstructions::Nothing);
    assert_eq!(instructions_with_goal("  G  ", ""), GoalInInstructions::Write("G".into()));
    assert_eq!(instructions_with_goal("G", "\n  A"), GoalInInstructions::Write("G\nA".into()));
    assert_eq!(instructions_with_goal("G", "G"), GoalInInstructions::AlreadyThere);
    assert_eq!(instructions_with_goal("G", "  G\nA"), GoalInInstructions::AlreadyThere);
    assert_eq!(instructions_with_goal("G", "Gx"), GoalInInstructions::Write("G\nGx".into()));
    // UTF-16 units, as the store counts them: 5999 emoji (2 units each) + "\n" + "G" = 12000.
    assert!(matches!(instructions_with_goal("G", &"😀".repeat(5999)), GoalInInstructions::Write(_)));
    assert_eq!(instructions_with_goal("GG", &"😀".repeat(5999)), GoalInInstructions::TooLong);
}
