//! 23 Dec 2026: a state of the work is written only together with what
//! follows it. The step after it fails, the app is opened again, and what was
//! left is done once.
use std::sync::Arc;

use super::*;
use crate::engine_tests::{start, Gate};
use crate::model::{AgentState, COORDINATOR};
use crate::plan::PartChosen;
use crate::store_tests::open;
use crate::turns::TurnOrigin;

/// From here on this write fails, as on a full disk; [`mended`] ends it.
fn fails(m: &Missions, when: &str) {
    let sql = format!("CREATE TRIGGER this_write_fails BEFORE {when} BEGIN SELECT RAISE(ABORT, 'cannot be written now'); END");
    m.store.transaction(move |conn, _| Ok(conn.execute_batch(&sql)?)).unwrap();
}

fn mended(m: &Missions) {
    m.store.transaction(|conn, _| Ok(conn.execute_batch("DROP TRIGGER this_write_fails")?)).unwrap();
}

/// How many messages like this were kept for `to`, taken already or not.
fn told(m: &Missions, to: &str, words: &str) -> i64 {
    m.store.read(|c| c.query_row("SELECT COUNT(*) FROM missions_inbox WHERE recipient = ?1 AND body LIKE '%' || ?2 || '%'", [to, words], |r| r.get(0))).unwrap()
}

fn rows(fake: &Fake, code: &str) -> usize {
    fake.w().posts.iter().filter(|(_, body)| body.contains(code)).count()
}

/// The app is closed and opened again; its polls pass.
fn reopened(m: Missions, dir: &tempfile::TempDir, fake: &Fake) -> Missions {
    drop(m);
    let m = Missions::new(open(dir), Arc::new(fake.clone()));
    polls(&m, fake);
    m
}

fn polls(m: &Missions, fake: &Fake) {
    for _ in 0..4 {
        fake.advance_for_tests(crate::merge::RETRY_MS + 1);
        let _ = m.tick(WS);
    }
}

fn merge_of(m: &Missions, id: &str) -> Value {
    m.project_of(WS).unwrap().settings.agent_merges[id].clone()
}

fn verify(shop: &Shop, id: &str) -> Value {
    shop.call("run_coord_1", "missions_verify_agent",
        json!({"agent": id, "outcome": "passed", "note": "Read it.", "covers": "It is as asked.", "check": {"kind": "read"}}))
}

/// The agent's work conflicts with what the owner committed meanwhile.
fn in_conflict(shop: &Shop) -> String {
    let id = shop.agent("run_coord_1", "a.txt", None);
    std::fs::write(shop.main().join("a.txt"), "the owner's\n").unwrap();
    git(&shop.main(), &["commit", "-q", "-am", "owner"]);
    id
}

#[test]
fn a_merge_whose_note_could_not_be_kept_is_told_once_later() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", None);
    fails(&shop.m, "INSERT ON missions_inbox WHEN NEW.kind LIKE 'merge:%'");
    verify(&shop, &id);
    assert_eq!((merge_of(&shop.m, &id)["state"].as_str(), shop.file("b.txt").trim()), (Some("delivered"), "new"));
    mended(&shop.m);
    let Shop { dir, m, fake, .. } = shop;
    let m = reopened(m, &dir, &fake);
    let heard = |m: &Missions| (rows(&fake, "missions.merged]"), told(m, COORDINATOR, "is merged: its work is one commit"));
    assert_eq!(heard(&m), (1, 1), "the Coordinator hears that the work is merged");
    polls(&m, &fake);
    assert_eq!(heard(&reopened(m, &dir, &fake)), (1, 1), "once");
}

#[test]
fn a_conflict_the_chat_could_not_show_is_shown_and_told_once_later() {
    let shop = Shop::new();
    let id = in_conflict(&shop);
    // The check itself says nothing in the chat; the conflict's card is the first row that fails.
    shop.fake.w().refuse_post = true;
    verify(&shop, &id);
    assert_eq!(merge_of(&shop.m, &id)["reason"], "conflict", "{}", merge_of(&shop.m, &id));
    polls(&shop.m, &shop.fake);
    shop.fake.w().refuse_post = false;
    // Two polls at once.
    let m = &shop.m;
    std::thread::scope(|scope| for _ in 0..2 { scope.spawn(|| { let _ = m.tick(WS); }); });
    let Shop { dir, m, fake, .. } = shop;
    let m = reopened(m, &dir, &fake);
    assert_eq!((rows(&fake, "missions.mergeConflict]"), told(&m, COORDINATOR, "nothing was merged. The owner chooses")), (1, 1));
}

#[test]
fn letting_the_coordinator_solve_a_conflict_is_offered_until_the_agent_has_the_task() {
    let shop = Shop::new();
    let id = in_conflict(&shop);
    verify(&shop, &id);
    let press = || shop.m.task_action(WS, &id, None, "merge_coordinator", None);
    fails(&shop.m, &format!("INSERT ON missions_inbox WHEN NEW.recipient = '{id}'"));
    assert!(press().is_err());
    assert_eq!(merge_of(&shop.m, &id)["reason"], "conflict");
    assert_eq!(merge_of(&shop.m, &id)["state"], "waiting", "the choice is still there");
    mended(&shop.m);
    press().unwrap();
    assert_eq!(merge_of(&shop.m, &id)["state"], "resolving");
    assert!(press().is_err(), "pressed twice");
    assert_eq!(told(&shop.m, &id, "resolve the conflicts so both changes keep working"), 1);
    assert_eq!(told(&shop.m, COORDINATOR, "let you handle the conflict"), 1);
}

#[test]
fn a_conflict_is_not_said_to_be_solved_by_an_agent_that_can_hear_nothing() {
    let shop = Shop::new();
    let id = in_conflict(&shop);
    verify(&shop, &id);
    shop.m.on_conversation_deleted(WS, &shop.get(&id).conversation_id).unwrap();
    assert!(shop.m.task_action(WS, &id, None, "merge_coordinator", None).is_err(), "nobody got the task");
    assert_ne!(merge_of(&shop.m, &id)["state"], "resolving");
    shop.m.task_action(WS, &id, None, "merge_mine", None).unwrap();
    assert_eq!(merge_of(&shop.m, &id)["state"], "owner", "the owner can still do it themselves");
}

#[test]
fn work_merged_right_before_its_record_failed_is_recorded_as_merged() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", None);
    fails(&shop.m, "UPDATE ON missions_projects WHEN NEW.settings LIKE '%\"state\":\"delivered\"%'");
    verify(&shop, &id);
    assert_eq!((merge_of(&shop.m, &id)["state"].as_str(), shop.file("b.txt").trim()), (Some("ready"), "new"), "merged, and nothing says so");
    mended(&shop.m);
    assert!(shop.m.needs_maintenance().unwrap(), "an idle app looks at it again");
    let Shop { dir, m, fake, .. } = shop;
    let m = reopened(m, &dir, &fake);
    let merge = merge_of(&m, &id);
    assert_eq!((merge["state"].as_str(), merge["undo"]["offered"].as_bool()), (Some("delivered"), Some(true)), "{merge}");
    let m = reopened(m, &dir, &fake);
    assert_eq!((rows(&fake, "missions.merged]"), told(&m, COORDINATOR, "is merged: its work is one commit")), (1, 1));
}

#[test]
fn an_agent_that_could_not_start_is_told_although_the_chat_failed_then() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    m.set_launch_on_poll(true);
    start(&m, "c1", 1);
    (fake.w().refuse_start, fake.w().refuse_post) = (true, true);
    assert!(m.tick(WS).is_err(), "the failure is said");
    let id = m.store.agents(WS).unwrap()[0].agent_id.clone();
    assert_eq!(m.store.agent(&id).unwrap().unwrap().state, AgentState::Failed);
    polls(&m, &fake);
    fake.w().refuse_post = false;
    let m = reopened(m, &dir, &fake);
    assert_eq!(told(&m, COORDINATOR, "the model is not available"), 1, "the Coordinator does not wait for it");
    let m = reopened(m, &dir, &fake);
    assert_eq!((rows(&fake, "missions.agentFailed]"), told(&m, COORDINATOR, "the model is not available")), (1, 1), "once");
}

#[test]
fn an_owners_stop_reaches_the_coordinator_although_the_chat_failed_then() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    start(&m, "c1", 1);
    let id = m.store.agents(WS).unwrap()[0].agent_id.clone();
    fake.w().refuse_post = true;
    let _ = m.stop_agent(WS, &id, true);
    assert_eq!(m.store.agent(&id).unwrap().unwrap().state, AgentState::Cancelled);
    fake.w().refuse_post = false;
    let m = reopened(m, &dir, &fake);
    let heard = |m: &Missions| m.store.read(|c| c.query_row("SELECT COUNT(*) FROM missions_inbox WHERE recipient = 'coordinator' AND kind = ?1", [&id], |r| r.get::<_, i64>(0))).unwrap();
    assert_eq!(heard(&m), 1);
    assert_eq!((heard(&reopened(m, &dir, &fake)), rows(&fake, "missions.agentStopped]")), (1, 1), "once");
}

/// Words an agent's turn took are taken with the turn, or not at all.
#[test]
fn words_an_agent_got_are_not_given_to_it_a_second_time() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    start(&m, "c1", 1);
    fake.finish("run_1");
    m.tick(WS).unwrap();
    let id = m.store.agents(WS).unwrap()[0].agent_id.clone();
    fails(&m, "UPDATE ON missions_inbox WHEN NEW.delivered_at_ms IS NOT NULL");
    let _ = m.message_agent(WS, &id, "Send the invoice.", false);
    mended(&m);
    let m = reopened(m, &dir, &fake);
    let run = m.store.agent(&id).unwrap().unwrap().run_id.unwrap();
    fake.finish(&run);
    let m = reopened(m, &dir, &fake);
    assert_eq!(fake.prompts().iter().filter(|p| p.contains("Send the invoice.")).count(), 1, "given once");
    assert!(m.store.pending_inbox(WS, &id).unwrap().is_empty());
    assert_eq!(m.store.agent(&id).unwrap().unwrap().state, AgentState::Idle);
}

#[test]
fn a_turn_whose_end_could_not_be_written_ends_on_a_later_poll() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    start(&m, "c1", 1);
    fails(&m, "UPDATE ON missions_turns WHEN NEW.ended_at_ms IS NOT NULL");
    fake.finish("run_1");
    assert!(m.tick(WS).is_err());
    mended(&m);
    polls(&m, &fake);
    let turn = m.store.turn_of_run("run_1").unwrap().unwrap();
    assert_eq!(turn.end, Some(crate::turns::TurnEnd::Finished), "it would read as open until the app is started again");
    m.finish_mission(WS, None).unwrap();
    assert_eq!(told(&m, COORDINATOR, "done"), 1, "and its result was told once");
}

#[test]
fn work_merged_before_its_record_failed_is_merged_also_after_the_owner_committed_on_top() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", None);
    fails(&shop.m, "UPDATE ON missions_projects WHEN NEW.settings LIKE '%\"state\":\"delivered\"%'");
    verify(&shop, &id);
    mended(&shop.m);
    std::fs::write(shop.main().join("later.txt"), "later\n").unwrap();
    git(&shop.main(), &["add", "later.txt"]);
    git(&shop.main(), &["commit", "-q", "-m", "owner"]);
    polls(&shop.m, &shop.fake);
    assert_eq!(merge_of(&shop.m, &id)["state"], "delivered", "{}", merge_of(&shop.m, &id));
    assert_eq!(told(&shop.m, COORDINATOR, "is merged: its work is one commit"), 1);
    shop.m.task_action(WS, &id, None, "merge_undo", None).unwrap();
    assert!(!shop.main().join("b.txt").exists() && shop.main().join("later.txt").exists());
}

/// One agent's turn that cannot be closed never keeps the others from being followed.
#[test]
fn a_turn_that_cannot_be_closed_never_holds_the_other_agents() {
    for restarted in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (mut m, fake) = setup(&dir);
        fake.set("run_coord_1", Phase::Running, "", 1);
        start(&m, "c1", 2);
        m.tick(WS).unwrap();
        let agents = m.store.agents(WS).unwrap();
        m.store.update_agent(&agents[0].agent_id, None, |a| { a.state = AgentState::Idle; Ok(()) }).unwrap();
        fake.set("run_owner", Phase::Running, "", 1);
        m.on_agent_turn_started(WS, &agents[0].conversation_id, "run_owner", TurnOrigin::Owner, None).unwrap();
        fails(&m, "UPDATE ON missions_turns WHEN NEW.run_id = 'run_owner'");
        // The owner stopped their own turn in the first agent's chat; the second one finished.
        fake.set("run_owner", Phase::Cancelled, "", 2);
        fake.finish(agents[1].run_id.as_deref().unwrap());
        if restarted {
            drop(m);
            m = Missions::new(open(&dir), Arc::new(fake.clone()));
        }
        assert!(m.tick(WS).is_err(), "the failure is still said");
        assert_eq!(m.store.agent(&agents[1].agent_id).unwrap().unwrap().state, AgentState::Idle, "restarted {restarted}: the other agent's end is seen");
        mended(&m);
        polls(&m, &fake);
        assert!(m.store.turn_of_run("run_owner").unwrap().unwrap().end.is_some(), "and the turn is closed later");
    }
}

/// What a pass changed is shown also when the Coordinator could not be woken in it.
#[test]
fn a_result_is_shown_although_the_coordinator_could_not_be_woken() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    start(&m, "c1", 1);
    m.tick(WS).unwrap();
    m.tick(WS).unwrap();
    fails(&m, "INSERT ON missions_wake_batches");
    fake.finish("run_1");
    let before = fake.w().changes;
    assert!(m.tick(WS).is_err());
    assert_eq!(m.store.agents(WS).unwrap()[0].state, AgentState::Idle);
    assert!(fake.w().changes > before, "open windows would show it as working");
}

#[test]
fn what_an_agent_waited_for_is_kept_although_the_note_of_its_start_failed() {
    let shop = Shop::new();
    let a = shop.agent("run_coord_1", "b.txt", None);
    assert_eq!(verify(&shop, &a)["ok"], true);
    shop.fake.set("run_coord_1", Phase::Running, "", 1);
    fails(&shop.m, "UPDATE ON missions_dependencies");
    shop.call("run_coord_1", "missions_start_agents", json!({"agents": [{"title": "Next", "instructions": "Use it.", "after": [a]}]}));
    let next = shop.m.store.agents(WS).unwrap().into_iter().find(|x| x.title == "Next").unwrap();
    assert_eq!(next.state, AgentState::Working, "it started");
    mended(&shop.m);
    polls(&shop.m, &shop.fake);
    assert!(shop.m.store.dependencies(WS, &next.agent_id).unwrap()[0].started_at_ms.is_some());
    // The work it was built on gets a new request: the Coordinator hears it, once.
    shop.m.message_agent(WS, &a, "Do it another way.", false).unwrap();
    polls(&shop.m, &shop.fake);
    assert_eq!(told(&shop.m, COORDINATOR, "it got a new request") + told(&shop.m, COORDINATOR, "its check is no longer a pass"), 1);
}

/// An agent the owner wrote to while it still waits for another one is not taken for started.
#[test]
fn an_agent_that_still_waits_is_not_taken_for_started_when_the_owner_writes_to_it() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let made = tools::call(&m, WS, "c1", "missions_start_agents", &args(json!({"agents": [
        {"title": "A", "instructions": "x"}, {"title": "B", "instructions": "y", "after": ["A"]}]})));
    let b = made["agents"][1]["id"].as_str().unwrap().to_owned();
    fake.set("run_owner", Phase::Running, "", 1);
    let conversation = m.store.agent(&b).unwrap().unwrap().conversation_id;
    m.on_agent_turn_started(WS, &conversation, "run_owner", TurnOrigin::Owner, None).unwrap();
    polls(&m, &fake);
    assert!(m.store.dependencies(WS, &b).unwrap()[0].started_at_ms.is_none());
}

#[test]
fn a_part_of_a_plan_its_agent_never_got_is_not_told_as_sent() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c0", 2);
    let old = m.store.agents(WS).unwrap();
    old.iter().for_each(|a| fake.finish(a.run_id.as_deref().unwrap()));
    m.tick(WS).unwrap();
    let part = |title: &str| json!({"title": title, "instructions": format!("Do {title}."), "result": "It works", "check": "npm test"});
    let plan = tools::call(&m, WS, "p1", "missions_start_agents", &args(json!({"agents": [part("Git"), part("Screen")], "proposal": true})));
    let choices: Vec<PartChosen> = (0..2).map(|i| PartChosen { part: i, model: None, effort: None, agent: Some(old[i].agent_id.clone()), after: vec![] }).collect();
    let gate = Gate::after(0);
    fake.w().gate = Some((WS.into(), gate.clone()));
    let started = std::thread::scope(|scope| {
        let starting = scope.spawn(|| m.start_plan(WS, plan["planId"].as_str().unwrap(), &choices));
        gate.held();
        // The owner deletes the second agent's conversation while the first one gets its part.
        m.store.update_agent(&old[1].agent_id, None, |a| { a.waiting_reason = Some(crate::model::DELETED_BY_OWNER.into()); Ok(()) }).unwrap();
        gate.open();
        starting.join().unwrap()
    }).unwrap();
    assert_eq!(started["refused"][0]["title"], "Screen", "{started}");
    assert_eq!(told(&m, COORDINATOR, "\"Screen\" did not start"), 1);
    assert_eq!(told(&m, COORDINATOR, &format!("went as a message to the agent {}", old[0].agent_id)), 1);
    assert_eq!(told(&m, COORDINATOR, &format!("went as a message to the agent {}", old[1].agent_id)), 0, "it never got it");
}

/// The branch has the agent's work and nothing says so ("ready"): the record's write failed.
fn merged_with_no_record() -> (Shop, String) {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", None);
    fails(&shop.m, "UPDATE ON missions_projects WHEN NEW.settings LIKE '%\"state\":\"delivered\"%'");
    verify(&shop, &id);
    assert_eq!((merge_of(&shop.m, &id)["state"].as_str(), shop.file("b.txt").trim()), (Some("ready"), "new"));
    mended(&shop.m);
    (shop, id)
}

#[test]
fn work_merged_with_no_record_is_recorded_although_the_owner_committed_since() {
    let (shop, id) = merged_with_no_record();
    std::fs::write(shop.main().join("a.txt"), "the owner's\n").unwrap();
    git(&shop.main(), &["commit", "-q", "-am", "owner"]);
    let Shop { dir, m, fake, .. } = shop;
    let m = reopened(m, &dir, &fake);
    assert_eq!(merge_of(&m, &id)["state"], "delivered", "{}", merge_of(&m, &id));
    assert_eq!((rows(&fake, "missions.merged]"), told(&m, COORDINATOR, "is merged: its work is one commit")), (1, 1));
}

#[test]
fn work_that_is_merged_is_never_said_to_be_not_merged() {
    let (shop, id) = merged_with_no_record();
    shop.m.message_agent(WS, &id, "And now the next part.", false).unwrap();
    let Shop { dir, m, fake, .. } = shop;
    let m = reopened(m, &dir, &fake);
    assert_eq!(told(&m, COORDINATOR, "was not merged"), 0, "{}", merge_of(&m, &id));
    assert_eq!(merge_of(&m, &id)["state"], "delivered");
    assert_eq!(told(&m, COORDINATOR, "is merged: its work is one commit"), 1);
}
