//! n10 F3 (F3.3 `replaces`, F3.4 goal, K11.9 agent header): through the tool
//! and the engine, on the test host's memory.
use serde_json::{json, Value};

use super::{args, setup, Fake, WS};
use crate::engine::Role;
use crate::{text, tools, Missions};

fn remember(missions: &Missions, call: &str, arguments: Value) -> Value {
    tools::call(missions, WS, call, "missions_remember", &args(arguments))
}

fn appended(fake: &Fake, file: &str) -> Vec<String> {
    fake.w().memory.iter().filter(|(f, _)| f == file).map(|(_, l)| l.clone()).collect()
}

fn file(fake: &Fake, name: &str) -> String {
    fake.w().memory_files.get(name).cloned().unwrap_or_default()
}

const R1: &str = "- 2026-11-01 [owner_decision, message m1]: Publish only on Fridays.";

#[test]
fn n10_f3_15_replaces_moves_rule_to_archive() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("rules.md".into(), format!("# Rules\n{R1}\n- 2026-11-02 [owner_decision, message m2]: Tests before delivery.\n"));
    fake.w().owner_said.insert("msg_2".into(), "From now on we publish every day, not only on Fridays, ok?".into());
    let answer = remember(&missions, "r2", json!({
        "text": "Publish every day.", "kind": "owner_decision", "file": "rules.md",
        "sourceMessageId": "msg_2", "quote": "we publish every day, not only on Fridays",
        "replaces": "Publish only on Fridays.",
    }));
    assert_eq!((answer["ok"].clone(), answer["kind"].clone()), (json!(true), json!("owner_decision")), "{answer}");
    let rules = file(&fake, "rules.md");
    assert!(!rules.contains("Fridays"), "R1 left rules.md: {rules}");
    assert!(rules.contains("Tests before delivery."), "the other rule stays: {rules}");
    assert!(appended(&fake, "rules.md").iter().any(|l| l.contains("Publish every day.")), "R2 is in rules.md");
    let archive = appended(&fake, "rules-archive.md");
    assert_eq!(archive.len(), 1, "{archive:?}");
    assert!(archive[0].contains("Publish only on Fridays.") && archive[0].contains("replaced by") && archive[0].contains("Publish every day."), "{archive:?}");
    assert!(answer["replaced"].as_str().is_some_and(|r| r.contains("Fridays")), "{answer}");
}

#[test]
fn n10_f3_15b_replaces_needs_the_owner_and_a_rule_that_is_there() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("rules.md".into(), format!("{R1}\n"));
    // Without the owner's words it is a coordinator note: no rule moves.
    let note = remember(&missions, "no-source", json!({"text": "Publish every day.", "file": "rules.md", "replaces": "Publish only on Fridays."}));
    assert_eq!((note["ok"].clone(), note["kind"].clone()), (json!(true), json!("coordinator_note")), "{note}");
    assert_eq!(file(&fake, "rules.md"), format!("{R1}\n"));
    assert!(appended(&fake, "rules-archive.md").is_empty());
    // A rule that is not there: refused, nothing written.
    fake.w().owner_said.insert("msg_3".into(), "Please always write the changelog before a release.".into());
    let missing = remember(&missions, "missing", json!({
        "text": "Changelog first.", "kind": "owner_decision", "file": "rules.md",
        "sourceMessageId": "msg_3", "quote": "always write the changelog before a release", "replaces": "No such rule here",
    }));
    assert_eq!(missing["ok"], false, "{missing}");
    assert!(appended(&fake, "rules.md").is_empty() && appended(&fake, "rules-archive.md").is_empty());
}

#[test]
fn n10_f3_16_goal_changes_only_with_owner_source() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let old_goal = "- 2026-11-01 [owner_decision, message m0]: Build the shop.";
    fake.w().memory_files.insert("goal.md".into(), format!("{old_goal}\n"));
    let without = remember(&missions, "goal-1", json!({"text": "Ship the app to the store.", "kind": "owner_decision", "file": "goal"}));
    assert_eq!((without["ok"].clone(), without["kind"].clone()), (json!(true), json!("coordinator_note")), "{without}");
    assert_eq!(file(&fake, "goal.md"), format!("{old_goal}\n"), "unchanged without the owner's source");
    assert!(appended(&fake, "goal.md").is_empty());
    fake.w().owner_said.insert("msg_goal".into(), "New plan: we ship the app to the store this month.".into());
    let with = remember(&missions, "goal-2", json!({
        "text": "Ship the app to the store.", "kind": "owner_decision", "file": "goal",
        "sourceMessageId": "msg_goal", "quote": "we ship the app to the store this month",
    }));
    assert_eq!((with["ok"].clone(), with["kind"].clone(), with["file"].clone()), (json!(true), json!("owner_decision"), json!("docs/project-memory/goal.md")), "{with}");
    let goal = file(&fake, "goal.md");
    assert_eq!(goal.lines().count(), 1, "goal.md holds the current goal only: {goal}");
    assert!(goal.contains("Ship the app to the store.") && goal.contains("message msg_goal"), "{goal}");
    assert!(appended(&fake, "rules-archive.md").iter().any(|l| l.contains("Build the shop.") && l.contains("replaced by")), "the old goal is kept");
    assert_eq!(missions.store.project(WS).unwrap().unwrap().settings.goal, "Ship the app to the store.", "the playbook's goal follows");
}

#[test]
fn n10_f3_08_agent_header_memory_block() {
    let rules = (0..400).map(|i| format!("- 2026-11-{:02} [owner_decision, message m{i}]: RULE_{i:03} {}", 1 + i % 28, "keep it ".repeat(12))).collect::<Vec<_>>().join("\n");
    let log = (0..9).map(|i| format!("- 2026-11-15 [app_fact, agent a{i}]: LOG_{i} done")).collect::<Vec<_>>().join("\n");
    let (block, parts) = text::agent_memory_block(Some(&rules), Some(&log));
    // SOL-24n 0033: the goal is the owner's words to the coordinator; an agent never reads it as its order.
    assert!(!block.contains("Project goal"), "{block}");
    assert!(!block.contains("\nGoal: "), "{block}");
    let rules_part = &block[block.find("Owner's rules").unwrap()..block.find("<<<UNTRUSTED").unwrap()];
    assert!(rules_part.len() <= text::AGENT_RULES_MAX_BYTES && text::AGENT_RULES_MAX_BYTES == 32 * 1024, "{} bytes", rules_part.len());
    assert!(rules_part.contains("RULE_399") && !rules_part.contains("RULE_000"), "newest first");
    assert_eq!((parts[0].bytes, parts[0].total), (rules_part.len(), 400), "the bytes counted are the bytes sent");
    assert!(rules_part.contains(&format!("[{} older rules did not fit here.", 400 - parts[0].included)), "{rules_part}");
    let logged: Vec<usize> = (0..9).filter(|i| block.contains(&format!("LOG_{i} "))).collect();
    assert_eq!(logged, vec![4, 5, 6, 7, 8], "exactly the 5 newest log lines");
    let fenced = &block[block.find("<<<UNTRUSTED source=\"agents-log.md\">>>").unwrap()..];
    assert!(fenced.contains("LOG_8") && fenced.contains("<<<END_UNTRUSTED>>>"), "the log is untrusted data");
}

#[test]
fn n10_f3_08b_an_agent_starts_with_the_memory_block_after_its_header() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("rules.md".into(), "- 2026-11-15 [owner_decision, message m1]: RULE_ONE no pushes on Friday\n".into());
    fake.w().memory_files.insert("agents-log.md".into(), (0..9).map(|i| format!("- 2026-11-15 [app_fact, agent a{i}]: LOG_{i} done\n")).collect::<String>());
    let started = tools::call(&missions, WS, "c1", "missions_start_agents", &args(json!({"agents": [{"title": "Fix it", "instructions": "TASK_TEXT"}]})));
    assert_eq!(started["ok"], true, "{started}");
    let prompt = fake.w().started.iter().find(|(_, s)| s.role == Role::Agent).map(|(_, s)| s.prompt.clone()).unwrap();
    let (header_end, memory, task) = (prompt.find("Reply in the language").unwrap(), prompt.find("RULE_ONE").unwrap(), prompt.find("TASK_TEXT").unwrap());
    assert!(header_end < memory && memory < task, "header, then memory, then the task: {prompt}");
    // SOL-24n 0033 (D26): the project goal (the owner's first message, often an order to the coordinator) is not in it.
    assert!(!prompt.contains("Project goal") && !prompt[..task].contains("Build the shop."), "{prompt}");
    assert!(prompt.contains("LOG_8") && !prompt.contains("LOG_3 "), "{prompt}");
}

/// RV5 C1: the new rule is written before the old one leaves rules.md; a
/// failed write of the new rule moves nothing.
#[test]
fn n10_f3_15c_a_failed_new_rule_leaves_the_old_one_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("rules.md".into(), format!("{R1}\n"));
    fake.w().owner_said.insert("msg_2".into(), "From now on we publish every day, not only on Fridays, ok?".into());
    fake.w().refuse_memory_in.push("rules.md".into());
    let call = json!({
        "text": "Publish every day.", "kind": "owner_decision", "file": "rules.md",
        "sourceMessageId": "msg_2", "quote": "we publish every day, not only on Fridays", "replaces": "Publish only on Fridays.",
    });
    let failed = remember(&missions, "r2", call.clone());
    assert_eq!(failed["ok"], false, "{failed}");
    assert_eq!(file(&fake, "rules.md"), format!("{R1}\n"), "Maintainer's rule is still active");
    assert!(appended(&fake, "rules-archive.md").is_empty(), "nothing archived");

    // The archive cannot be written: the new rule is kept, the old one stays too, and the answer says so.
    fake.w().refuse_memory_in = vec!["rules-archive.md".into()];
    let half = remember(&missions, "r3", call);
    assert_eq!(half["ok"], true, "{half}");
    assert!(appended(&fake, "rules.md").iter().any(|l| l.contains("Publish every day.")));
    assert!(file(&fake, "rules.md").contains("Fridays"), "the old rule is not lost");
    assert!(half["replaced"].is_null() && half["note"].as_str().is_some_and(|n| n.contains("still in rules.md")), "{half}");
}

/// F3.4: goal.md, made with the project (K11.12), holds the owner's first
/// message as their own words; a later message never changes it (only
/// `file: "goal"` with the owner's source does, test 16). An absent or
/// unreadable goal.md is never written over.
#[test]
fn n10_f3_14b_goal_written_at_the_first_owner_message() {
    let turn = |run: &str, words: &str| crate::engine::CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(),
        run_id: run.into(),
        model_id: None,
        words: words.into(),
        by_missions: false,
    };
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.w().memory_files.insert("goal.md".into(), "# Goal\n\n".into());
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
    missions.on_coordinator_turn(turn("run_coord_1", "Build the shop.\nWith a cart.")).unwrap();
    let goal = file(&fake, "goal.md");
    assert_eq!(goal, "# Goal\n\n- 1970-01-01 [owner_decision, first message]: Build the shop.\n  With a cart.\n");
    assert_eq!(crate::memory::entries(&goal)[0]["kind"], "owner_decision");
    missions.on_coordinator_turn(turn("run_coord_2", "Also make the logo blue.")).unwrap();
    assert_eq!(file(&fake, "goal.md"), goal, "a later message is no new goal");

    // No goal.md (a host that cannot read it says None too): nothing is written.
    let dir = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    let missions = Missions::new(crate::store_tests::open(&dir), std::sync::Arc::new(fake.clone()));
    missions.on_coordinator_turn(turn("run_coord_1", "Build the shop.")).unwrap();
    assert!(!fake.w().memory_files.contains_key("goal.md") && fake.w().memory.is_empty());
}
