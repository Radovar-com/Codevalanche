//! What the project should remember is in its files, or the app does not say it
//! is: the memory here is real files, read and written as the app does.
use std::path::Path;

use serde_json::{json, Value};

use crate::engine::TurnFiles;
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::{memory, tools, Missions};

const QUOTE: &str = "these are the owner's own words about it";

fn project(dir: &tempfile::TempDir) -> (Missions, Fake) {
    let (missions, fake) = setup(dir);
    memory::create_for_project(dir.path()).unwrap();
    fake.w().memory_base = Some(dir.path().to_owned());
    fake.w().owner_said.insert("m1".into(), format!("Look: {QUOTE}."));
    (missions, fake)
}

fn file(base: &Path, name: &str) -> String {
    memory::text(base, name).unwrap().unwrap_or_default()
}

/// Another program left `name` as bytes that are no text; the answer is what it held.
fn spoil(base: &Path, name: &str) -> Vec<u8> {
    let path = base.join(memory::ROOT).join(name);
    let held = std::fs::read(&path).unwrap_or_default();
    std::fs::write(&path, [0xff, 0xfe, 0x00]).unwrap();
    held
}

fn mend(base: &Path, name: &str, held: &[u8]) {
    std::fs::write(base.join(memory::ROOT).join(name), held).unwrap();
}

fn remember(missions: &Missions, call: &str, arguments: Value) -> Value {
    tools::call(missions, WS, call, "missions_remember", &args(arguments))
}

/// The owner's decision `text` in `file`, with what else the call says.
fn decide(missions: &Missions, call: &str, file: &str, text: &str, more: Value) -> Value {
    let mut call_args = json!({"note": text, "kind": "owner_decision", "file": file, "sourceMessageId": "m1", "quote": QUOTE});
    call_args.as_object_mut().unwrap().extend(args(more));
    remember(missions, call, call_args)
}

fn sql(missions: &Missions, text: &'static str) {
    missions.store.transaction(move |c, _| Ok(c.execute_batch(text)?)).unwrap();
}

fn finish_all(fake: &Fake) {
    let runs: Vec<String> = fake.w().started.iter().filter(|(_, s)| s.role == crate::engine::Role::Agent).map(|(run, _)| run.clone()).collect();
    for run in runs {
        fake.w().file_observations.insert(run.clone(), TurnFiles { finished: true, scoped: false, inside: vec!["src/a.rs".into()], outside: vec![] });
        fake.finish(&run);
    }
}

fn log_lines(base: &Path) -> usize {
    file(base, "agents-log.md").lines().filter(|l| l.contains("[app_fact, turn ")).count()
}

/// The log of work is what the next agent knows of the work before it.
#[test]
fn a_line_of_the_log_that_could_not_be_written_is_written_later_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = project(&dir);
    assert_eq!(start(&missions, "c1", 3)["ok"], true);
    let held = spoil(dir.path(), "agents-log.md");
    finish_all(&fake);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    drop(missions);
    mend(dir.path(), "agents-log.md", &held);
    let missions = std::sync::Arc::new(Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone())));
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| missions.tick(WS).unwrap());
        }
    });
    missions.tick(WS).unwrap();
    assert_eq!(log_lines(dir.path()), 3, "{}", file(dir.path(), "agents-log.md"));
    let next = missions.next_start_view(WS).unwrap();
    for task in ["\"Task 0\"", "\"Task 1\"", "\"Task 2\""] {
        assert_eq!(next["text"].as_str().unwrap().matches(task).count(), 1, "the next agent knows of {task}: {next}");
    }
}

#[test]
fn a_line_of_the_log_whose_writing_could_not_be_noted_is_not_written_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = project(&dir);
    assert_eq!(start(&missions, "c1", 1)["ok"], true);
    sql(&missions, "CREATE TRIGGER unnoted BEFORE UPDATE ON missions_turns WHEN json_extract(OLD.facts_json, '$.log_pending') IS NOT NULL
        AND json_extract(NEW.facts_json, '$.log_pending') IS NULL BEGIN SELECT RAISE(ABORT, 'cannot be written'); END");
    finish_all(&fake);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    sql(&missions, "DROP TRIGGER unnoted");
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(log_lines(dir.path()), 1, "{}", file(dir.path(), "agents-log.md"));
}

#[test]
fn the_coordinator_is_told_when_the_rules_could_not_be_read() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = project(&dir);
    decide(&missions, "r", "rules.md", "Never publish on a Friday.", json!({}));
    let good = memory::coordinator_prompt(dir.path());
    assert!(good.contains("Never publish on a Friday.") && !good.contains("Could not be read"), "{good}");
    let held = spoil(dir.path(), "rules.md");
    let prompt = memory::coordinator_prompt(dir.path());
    assert!(prompt.contains("Could not be read now in docs/project-memory/: rules.md."), "{prompt}");
    assert!(prompt.contains("ask before you do anything a rule could forbid"), "{prompt}");
    // Written by hand past what the app reads.
    mend(dir.path(), "rules.md", "- a rule\n".repeat(40_000).as_bytes());
    assert!(memory::coordinator_prompt(dir.path()).contains("rules you do not know"));
    mend(dir.path(), "rules.md", &held);
    assert_eq!(memory::coordinator_prompt(dir.path()), good);
}

#[test]
fn a_long_index_does_not_hide_the_other_memory_files() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = project(&dir);
    assert_eq!(remember(&missions, "t", json!({"note": "The card terminal needs a restart at noon.", "file": "payments.md"}))["ok"], true);
    for i in 0..60 {
        remember(&missions, &format!("n{i}"), json!({"note": format!("Note {i} about how the shop is built, in ordinary words.")}));
    }
    let prompt = memory::coordinator_prompt(dir.path());
    assert!(prompt.contains("payments.md"), "{prompt}");
    assert!(prompt.contains("Note 59 "), "the index keeps its room: {prompt}");
    for i in 0..80 {
        remember(&missions, &format!("f{i}"), json!({"note": "One more.", "file": format!("subject-{i:02}.md")}));
    }
    let prompt = memory::coordinator_prompt(dir.path());
    let names = &prompt[prompt.find("Topic files").unwrap()..];
    let named = names.matches(".md").count();
    assert!(names.ends_with(&format!(" [and {} more: list that folder]", 83 - named)), "{names}");
    assert!(prompt.len() <= crate::text::INDEX_BUDGET_BYTES, "{}", prompt.len());
}

#[test]
fn the_owners_decisions_reach_agents_after_the_index_is_closed_for_its_size() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = project(&dir);
    assert_eq!(decide(&missions, "d", "MEMORY.md", "Only tests may change.", json!({}))["kind"], "owner_decision");
    let received = || missions.next_start_view(WS).unwrap()["text"].as_str().unwrap().matches("Only tests may change.").count();
    assert_eq!(received(), 1);
    // Twice past the size at which the file is closed.
    for i in 0..130 {
        memory::append_line(dir.path(), "MEMORY.md", &format!("- 2026-12-23: {i} {}", "x".repeat(3_900))).unwrap();
    }
    let closed = memory::files(dir.path()).unwrap().0.iter().filter(|f| f["name"].as_str().unwrap().starts_with("MEMORY-")).count();
    assert_eq!(closed, 2);
    assert_eq!(received(), 1);
}

#[test]
fn a_note_whose_file_was_deleted_is_written_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = project(&dir);
    let note = json!({"note": "Buttons are blue.", "file": "design.md"});
    assert_eq!(remember(&missions, "one", note.clone())["alreadySaved"], Value::Null);
    assert_eq!(remember(&missions, "two", note.clone())["alreadySaved"], true);
    // As the owner deletes it on the Memory screen.
    memory::change_if(dir.path(), "design.md", None, &memory::version_of(file(dir.path(), "design.md").as_bytes()), 5).unwrap();
    let answer = remember(&missions, "three", note.clone());
    assert_eq!(file(dir.path(), "design.md").matches("Buttons are blue.").count(), 1, "{answer}");
    // The whole folder went (another branch).
    std::fs::remove_dir_all(dir.path().join(memory::ROOT)).unwrap();
    let answer = remember(&missions, "four", note);
    assert_eq!(file(dir.path(), "design.md").matches("Buttons are blue.").count(), 1, "{answer}");
}

/// A project that saved its notes with an earlier version still has them in its list.
#[test]
fn a_note_an_earlier_version_saved_is_written_again_when_the_whole_memory_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = project(&dir);
    fake.w().memory_base = None;
    let note = json!({"note": "Buttons are blue.", "file": "design.md"});
    remember(&missions, "one", note.clone());
    assert_eq!(missions.store.project(WS).unwrap().unwrap().settings.memory_written.len(), 1);
    fake.w().memory_base = Some(dir.path().to_owned());
    std::fs::remove_dir_all(dir.path().join(memory::ROOT)).unwrap();
    let answer = remember(&missions, "two", note);
    assert_eq!(file(dir.path(), "design.md").matches("Buttons are blue.").count(), 1, "{answer}");
}

#[test]
fn a_rule_half_replaced_is_replaced_when_asked_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = project(&dir);
    decide(&missions, "old", "rules.md", "Merge by yourself.", json!({}));
    let replace = |call: &str| decide(&missions, call, "rules.md", "Merge by yourself. But only on Mondays.", json!({"replaces": "Merge by yourself."}));
    let rules = || memory::entries(&file(dir.path(), "rules.md")).len();
    let archived = || file(dir.path(), "rules-archive.md").matches("archived]: Merge by yourself.").count();
    let held = spoil(dir.path(), "rules-archive.md");
    let answer = replace("new");
    assert!(answer["note"].as_str().unwrap().contains("still in rules.md"), "{answer}");
    assert_eq!(rules(), 2);
    mend(dir.path(), "rules-archive.md", &held);
    let answer = replace("again");
    assert_eq!((rules(), archived(), answer["replaced"].as_str()), (1, 1, Some("Merge by yourself.")), "{answer}");
    let answer = replace("once more");
    assert_eq!((rules(), archived(), answer["alreadySaved"].clone()), (1, 1, json!(true)), "{answer}");
    assert!(file(dir.path(), "rules.md").contains("only on Mondays"));
}

#[test]
fn a_goal_half_saved_is_the_projects_goal_when_asked_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = project(&dir);
    let goal = || crate::text::playbook(&missions.store.project(WS).unwrap().unwrap(), true).contains("Sell boats.");
    sql(&missions, "CREATE TRIGGER unsaved BEFORE UPDATE ON missions_projects BEGIN SELECT RAISE(ABORT, 'cannot be written'); END");
    assert_eq!(decide(&missions, "g1", "goal.md", "Sell boats.", json!({}))["ok"], false);
    assert!(!goal());
    sql(&missions, "DROP TRIGGER unsaved");
    let answer = decide(&missions, "g2", "goal.md", "Sell boats.", json!({}));
    assert!(goal(), "{answer}");
    assert_eq!(file(dir.path(), "goal.md").matches("Sell boats.").count(), 1);
}
