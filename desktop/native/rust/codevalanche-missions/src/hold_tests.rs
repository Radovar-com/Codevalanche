//! F10: "do not merge without me": verified work waits for the owner's
//! "Merge", for one agent too; without those words it merges by itself.
use crate::engine::{CoordinatorTurn, Missions, Phase};
use crate::engine_tests::{args, setup, Fake, WS};
use crate::model::Agent;
use crate::tools;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;

fn git(dir: &Path, a: &[&str]) {
    let out = Command::new("git").current_dir(dir).args(a).output().unwrap();
    assert!(out.status.success(), "{a:?} {}", String::from_utf8_lossy(&out.stderr));
}

struct Shop {
    dir: tempfile::TempDir,
    m: Missions,
    fake: Fake,
    calls: std::cell::Cell<u32>,
}

impl Shop {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (m, fake) = setup(&dir);
        let shop = Shop { dir, m, fake, calls: Default::default() };
        let main = shop.main();
        std::fs::create_dir_all(&main).unwrap();
        git(&main, &["init", "-q", "-b", "main"]);
        // Exact content assertions use LF in this synthetic repo on every OS.
        git(&main, &["config", "--local", "core.autocrlf", "false"]);
        git(&main, &["config", "user.name", "Owner"]);
        git(&main, &["config", "user.email", "o@example.com"]);
        std::fs::write(main.join("a.txt"), "old\n").unwrap();
        git(&main, &["add", "-A"]);
        git(&main, &["commit", "-q", "-m", "start"]);
        shop.fake.w().folder = Some(main.display().to_string());
        shop
    }

    fn main(&self) -> PathBuf {
        self.dir.path().join("shop")
    }

    fn file(&self, name: &str) -> String {
        std::fs::read_to_string(self.main().join(name)).unwrap_or_default()
    }

    fn call(&self, run: &str, tool: &str, body: Value) -> Value {
        self.calls.set(self.calls.get() + 1);
        tools::call_in_run(&self.m, WS, Some(run), &format!("call-{}", self.calls.get()), tool, &args(body))
    }

    /// One agent started in `run`, with its own copy, which writes `file` and ends.
    fn agent(&self, run: &str, file: &str, merge: Option<&str>) -> String {
        let mut item = json!({"title": file, "instructions": "Write it.", "isolation": "worktree"});
        if let Some(merge) = merge {
            item["merge"] = json!(merge);
        }
        let started = self.call(run, "missions_start_agents", json!({"agents": [item]}));
        assert_eq!(started["ok"], true, "{started}");
        let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
        let copy = self.dir.path().join(format!("copy-{file}"));
        let path = copy.to_str().unwrap().to_owned();
        git(&self.main(), &["worktree", "add", "-q", "-b", &format!("projects/{file}"), &path]);
        std::fs::write(copy.join(file), "new\n").unwrap();
        self.m.store.update_agent(&id, None, { let path = path.clone(); move |a| { a.worktree_path = Some(path.clone()); Ok(()) } }).unwrap();
        self.m.remember_merge_base(WS, &id, &path, None);
        self.fake.set(run, Phase::Finished, "", 1);
        self.ends(&id);
        id
    }

    fn ends(&self, id: &str) {
        let run = self.get(id).run_id.unwrap();
        let at = self.fake.w().now + 1;
        self.fake.w().now = at;
        self.fake.set(&run, Phase::Finished, "Did it.", at as u64);
        self.m.tick(WS).unwrap();
    }

    fn get(&self, id: &str) -> Agent {
        self.m.store.agent(id).unwrap().unwrap()
    }

    fn passes(&self, run: &str, id: &str, merge: Option<&str>) -> Value {
        let mut body = json!({"agent": id, "outcome": "passed", "note": "Read it.", "covers": "It is as asked.", "check": {"kind": "read"}});
        if let Some(merge) = merge {
            body["merge"] = json!(merge);
        }
        let answer = self.call(run, "missions_verify_agent", body);
        assert_eq!((answer["ok"].as_bool(), answer["check"]["outcome"].as_str()), (Some(true), Some("passed")), "{answer}");
        answer["check"]["merge"]["state"].clone()
    }

    /// The owner writes something new in the project's chat.
    fn owner_asks(&self, run: &str) {
        self.m.on_coordinator_turn(CoordinatorTurn { workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(), run_id: run.into(), model_id: None, words: "Next.".into(), by_missions: false }).unwrap();
    }

    fn cards(&self) -> usize {
        self.fake.w().posts.iter().filter(|p| format!("{p:?}").contains("missions.mergeReady")).count()
    }

    fn need(&self, id: &str) -> Option<&'static str> {
        crate::views::owner_status(&self.m.store.project(WS).unwrap().unwrap(), &self.get(id)).1
    }
}

#[test]
fn one_agents_verified_work_waits_for_the_owner_who_merges_it() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    assert_eq!((shop.file("b.txt").as_str(), shop.cards(), shop.need(&id)), ("", 1, Some("merge_ready")));
    // Neither time nor another check merges it, or asks twice.
    for _ in 0..3 {
        shop.fake.w().now += 3_600_000;
        shop.m.tick(WS).unwrap();
    }
    let again = shop.call("run_coord_1", "missions_verify_agent",
        json!({"agent": id, "outcome": "passed", "note": "Read it.", "covers": "It is as asked.", "check": {"kind": "read"}}));
    assert_eq!(again["code"], "already_passed", "{again}");
    assert_eq!((shop.file("b.txt").as_str(), shop.cards()), ("", 1));
    let ended = shop.call("run_coord_1", "missions_finish", json!({}));
    assert_eq!((ended["requestComplete"].as_bool(), ended["agents"]["waits_for_owners_merge"][0].as_str()), (Some(false), Some("b.txt")), "{ended}");

    shop.m.merge_owner(WS, &shop.get(&id), "merge_deliver", None).unwrap();
    assert_eq!(shop.file("b.txt"), "new\n");
    assert_eq!(shop.call("run_coord_1", "missions_finish", json!({}))["requestComplete"], true);
}

#[test]
fn without_those_words_it_merges_by_itself() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", None);
    assert_eq!(shop.passes("run_coord_1", &id, None), "delivered");
    assert_eq!((shop.file("b.txt").as_str(), shop.cards()), ("new\n", 0));
}

#[test]
fn it_can_be_said_with_the_check_and_not_merging_stays_so() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", None);
    assert_eq!(shop.passes("run_coord_1", &id, Some("ask_owner")), "ready");
    shop.m.merge_owner(WS, &shop.get(&id), "merge_decline", None).unwrap();
    shop.m.tick(WS).unwrap();
    assert_eq!(shop.file("b.txt"), "");
    let wrong = shop.call("run_coord_1", "missions_verify_agent", json!({"agent": id, "outcome": "passed", "note": "n", "merge": "now"}));
    assert_eq!(wrong["ok"], false, "only the owner releases it: {wrong}");
}

#[test]
fn later_agents_of_that_request_wait_too_and_another_request_merges_by_itself() {
    let shop = Shop::new();
    shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    let later = shop.agent("run_coord_1", "c.txt", None);
    assert_eq!(shop.passes("run_coord_1", &later, None), "ready");
    shop.owner_asks("run_coord_2");
    let other = shop.agent("run_coord_2", "d.txt", None);
    assert_eq!(shop.passes("run_coord_2", &other, None), "delivered");
    assert_eq!((shop.file("c.txt").as_str(), shop.file("d.txt").as_str()), ("", "new\n"));
}

#[test]
fn what_it_does_after_the_owner_agreed_needs_the_owner_again() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    shop.passes("run_coord_1", &id, None);
    shop.m.merge_owner(WS, &shop.get(&id), "merge_deliver", None).unwrap();
    let more = shop.call("run_coord_1", "missions_message_agent", json!({"agent": id, "message": "One more line."}));
    assert_eq!(more["ok"], true, "{more}");
    std::fs::write(Path::new(&shop.get(&id).worktree_path.unwrap()).join("b.txt"), "newer\n").unwrap();
    shop.ends(&id);
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    assert_eq!(shop.file("b.txt"), "new\n");
}

#[test]
fn the_owners_yes_holds_while_the_branch_moved_on_with_the_owners_commit() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    shop.passes("run_coord_1", &id, None);
    std::fs::write(shop.main().join("mine.txt"), "mine\n").unwrap();
    git(&shop.main(), &["add", "-A"]);
    git(&shop.main(), &["commit", "-q", "-m", "mine"]);
    shop.m.merge_owner(WS, &shop.get(&id), "merge_deliver", None).unwrap();
    // Made again on the new tip and merged: the owner is not asked twice.
    assert_eq!((shop.file("b.txt").as_str(), shop.file("mine.txt").as_str()), ("new\n", "mine\n"));
}

#[test]
fn a_repeated_start_after_a_restart_still_waits() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    let again = Missions::new(shop.m.store.clone(), std::sync::Arc::new(shop.fake.clone()));
    let shop = Shop { m: again, ..shop };
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    assert_eq!(shop.file("b.txt"), "");
}

fn handed_copy(shop: &Shop, id: &str, file: &str) {
    let copy = shop.dir.path().join(format!("copy-{file}"));
    let path = copy.to_str().unwrap().to_owned();
    git(&shop.main(), &["worktree", "add", "-q", "-b", &format!("projects/{file}"), &path]);
    std::fs::write(copy.join(file), "new\n").unwrap();
    shop.m.store.update_agent(id, None, { let path = path.clone(); move |a| { a.worktree_path = Some(path.clone()); Ok(()) } }).unwrap();
    shop.m.remember_merge_base(WS, id, &path, None);
}

/// The owner hands the held work to another agent: it must still wait.
#[test]
fn work_taken_over_still_waits_for_the_owner() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    shop.m.store.update_project(WS, { let id = id.clone(); move |p| { p.settings.isolated_agents.insert(id.clone()); Ok(()) } }).unwrap();
    let new = shop.m.take_over(WS, &id, None, None, None).unwrap();
    let new = new["agentId"].as_str().unwrap_or_else(|| panic!("{new}")).to_owned();
    handed_copy(&shop, &new, "t.txt");
    shop.m.tick(WS).unwrap();
    shop.ends(&new);
    let state = shop.passes("run_coord_1", &new, None);
    assert_eq!((state.as_str(), shop.file("t.txt").as_str()), (Some("ready"), ""), "merged without the owner's yes");
}

/// "Merge" pressed on a card of an older version is refused; that refused
/// press is no agreement to the version made since.
#[test]
fn a_refused_merge_press_is_no_agreement_to_the_next_version() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    let more = shop.call("run_coord_1", "missions_message_agent", json!({"agent": id, "message": "One more line."}));
    assert_eq!(more["ok"], true, "{more}");
    std::fs::write(Path::new(&shop.get(&id).worktree_path.unwrap()).join("b.txt"), "newer\n").unwrap();
    shop.ends(&id);
    let late = shop.m.merge_owner(WS, &shop.get(&id), "merge_deliver", None);
    assert!(late.is_err(), "control: the press is refused");
    assert_eq!(shop.file("b.txt"), "", "control");
    let state = shop.passes("run_coord_1", &id, None);
    assert_eq!((state.as_str(), shop.file("b.txt").as_str()), (Some("ready"), ""), "the new version merged on a refused press");
}

/// An agent used again for a request whose agents all wait.
#[test]
fn an_agent_used_again_for_a_held_request_waits() {
    let shop = Shop::new();
    let old = shop.agent("run_coord_1", "b.txt", None);
    assert_eq!(shop.passes("run_coord_1", &old, None), "delivered");
    shop.owner_asks("run_coord_2");
    shop.agent("run_coord_2", "c.txt", Some("ask_owner"));
    let more = shop.call("run_coord_2", "missions_message_agent", json!({"agent": old, "message": "One more line."}));
    assert_eq!(more["ok"], true, "{more}");
    std::fs::write(Path::new(&shop.get(&old).worktree_path.unwrap()).join("b.txt"), "newer\n").unwrap();
    shop.ends(&old);
    assert_eq!(shop.passes("run_coord_2", &old, None), "ready");
}

/// Declined, then "Merge again": one yes is enough.
#[test]
fn merge_again_after_decline_merges_once() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    shop.passes("run_coord_1", &id, None);
    shop.m.merge_owner(WS, &shop.get(&id), "merge_decline", None).unwrap();
    shop.m.merge_owner(WS, &shop.get(&id), "merge_again", None).unwrap();
    assert_eq!(shop.file("b.txt"), "new\n");
}

/// N02: the card on the screen showed one version, and the work is another by
/// the time "Merge" is pressed, in the same turn.
#[test]
fn n02_merge_is_only_for_the_version_the_card_showed() {
    let shop = Shop::new();
    let id = shop.agent("run_coord_1", "b.txt", Some("ask_owner"));
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    let version = |shop: &Shop| crate::views::overview(&shop.m.store.project(WS).unwrap().unwrap(), &shop.m.store.agents(WS).unwrap(), false)["tasks"][0]["merge"]["version"].as_str().unwrap().to_owned();
    let shown = version(&shop);
    std::fs::write(Path::new(&shop.get(&id).worktree_path.unwrap()).join("b.txt"), "other\n").unwrap();
    shop.m.mark_stale(WS, &id, "candidate_changed").unwrap();
    shop.m.store.update_project(WS, { let id = id.clone(); move |p| {
        p.settings.agent_merges.get_mut(&id).unwrap()["state"] = json!("none");
        Ok(())
    } }).unwrap();
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    assert_ne!(version(&shop), shown);
    let press = |note: Option<&str>, click: &str| shop.m.task_action_intent(WS, &id, None, "merge_deliver", note, Some(click)).map_err(|e| e.code);
    assert_eq!(press(Some(&shown), "one").unwrap_err(), "projects_merge_changed");
    assert_eq!(press(None, "two").unwrap_err(), "projects_merge_changed");
    assert_eq!((shop.file("b.txt").as_str(), shop.need(&id)), ("", Some("merge_ready")));
    press(Some(&version(&shop)), "three").unwrap();
    assert_eq!(shop.file("b.txt"), "other\n");
}

/// "Never merge without me", said once for good: the app holds every agent's
/// work, whoever starts it and whatever it forgets to say, until the owner
/// takes the rule back.
#[test]
fn a_standing_rule_of_the_owner_holds_every_merge_until_they_remove_it() {
    let shop = Shop::new();
    let rule = "Do not merge anything into main without my approval.";
    shop.fake.w().owner_said.insert("msg_1".into(), rule.into());
    let saved = shop.call("run_coord_1", "missions_remember", json!({"note": rule, "kind": "owner_decision", "sourceMessageId": "msg_1", "quote": rule, "merge": "ask_owner"}));
    assert_eq!((saved["ok"].as_bool(), saved["merge"].as_str()), (Some(true), Some("ask_owner")), "{saved}");
    let id = shop.agent("run_coord_1", "b.txt", None);
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    assert_eq!(shop.file("b.txt"), "");
    shop.m.merge_owner(WS, &shop.get(&id), "merge_deliver", None).unwrap();
    assert_eq!(shop.file("b.txt"), "new\n");
    // One yes is for one version: the next request waits again.
    shop.owner_asks("run_coord_2");
    let next = shop.agent("run_coord_2", "c.txt", None);
    assert_eq!(shop.passes("run_coord_2", &next, None), "ready");
    // Without the rule, work merges by itself.
    shop.fake.w().memory_files.insert("rules.md".into(), "# Rules\n".into());
    shop.owner_asks("run_coord_3");
    let free = shop.agent("run_coord_3", "d.txt", None);
    assert_eq!(shop.passes("run_coord_3", &free, None), "delivered");
}

/// The same, written long ago in the project's Instructions or rules.
#[test]
fn a_rule_already_written_by_the_owner_is_held_by_its_words() {
    for place in ["instructions", "rules"] {
        let shop = Shop::new();
        let text = "Use tabs.\n**Nothing is merged** until I say yes.\n";
        if place == "rules" {
            shop.fake.w().memory_files.insert("rules.md".into(), text.into());
        } else {
            shop.fake.w().owner_instructions = Some(text.into());
        }
        let say = |quote: &str| shop.call("run_coord_1", "missions_remember", json!({"note": "Merges wait for the owner.", "merge": "ask_owner", "quote": quote}));
        assert_eq!(say("Merge whatever you like, always.")["ok"], false, "words the owner never wrote");
        assert_eq!(say("Nothing is merged until I say yes")["ok"], true);
        let id = shop.agent("run_coord_1", "b.txt", None);
        assert_eq!(shop.passes("run_coord_1", &id, None), "ready", "{place}");
        assert_eq!(shop.file("b.txt"), "");
    }
}

/// N09: a verifier that answered is not itself work waiting for a check.
#[test]
fn a_verifier_that_is_done_waits_for_nothing() {
    let shop = Shop::new();
    crate::engine_tests::n10_d2_tests::with_models(&shop.fake);
    let id = shop.agent("run_coord_1", "b.txt", None);
    let started = shop.call("run_coord_1", "missions_start_verifier", json!({"agent": id, "model": "gpt-6-luna"}));
    assert_eq!(started["ok"], true, "{started}");
    let verifier = started["agent"]["id"].as_str().unwrap().to_owned();
    shop.ends(&verifier);
    let group = |id: &str| crate::views::owner_status(&shop.m.store.project(WS).unwrap().unwrap(), &shop.get(id)).0;
    assert_eq!((group(&verifier), group(&id)), ("can_close", "to_check"));
}

/// Without a copy there is no merge to hold: with the rule written, the
/// Coordinator hears it for every such agent, to say so to the owner.
#[test]
fn under_the_rule_an_agent_in_the_project_folder_is_said_to_have_no_merge_to_hold() {
    let shop = Shop::new();
    let start = |title: &str, isolation: &str| shop.call("run_coord_1", "missions_start_agents",
        json!({"agents": [{"title": title, "instructions": "Write it.", "isolation": isolation}]}));
    assert!(start("Before", "folder")["mergeNote"].is_null(), "nobody asked to approve merges");
    shop.fake.w().owner_instructions = Some("Nothing is merged until I say yes.".into());
    let ruled = shop.call("run_coord_1", "missions_remember", json!({"note": "Merges wait.", "merge": "ask_owner", "quote": "Nothing is merged until I say yes"}));
    assert_eq!(ruled["ok"], true, "{ruled}");
    let note = start("Direct", "folder")["mergeNote"].as_str().unwrap_or_default().to_owned();
    assert!(note.contains("\"Direct\"") && note.contains("Tell the owner"), "{note}");
    assert!(start("Apart", "worktree")["mergeNote"].is_null());
}

/// "Ask me before merging" in Project settings: the app holds every merge, with
/// nothing said to the Coordinator, until the owner turns it off.
#[test]
fn the_projects_switch_holds_every_merge_whatever_the_coordinator_says() {
    let shop = Shop::new();
    let settings = || crate::views::settings_json(&shop.m.store.project(WS).unwrap().unwrap());
    let switch = |on: bool| shop.m.set_settings(WS, settings()["revision"].as_u64().unwrap(), &json!({"askBeforeMerge": on})).unwrap();
    assert_eq!(settings()["askBeforeMerge"], false, "off until the owner turns it on");
    switch(true);
    assert_eq!(settings()["askBeforeMerge"], true);
    let id = shop.agent("run_coord_1", "b.txt", None);
    assert_eq!(shop.passes("run_coord_1", &id, None), "ready");
    // Neither time nor another check of the Coordinator merges it.
    shop.fake.w().now += 60 * 60_000;
    shop.m.tick(WS).unwrap();
    let again = shop.call("run_coord_1", "missions_verify_agent",
        json!({"agent": id, "outcome": "passed", "note": "Read it.", "covers": "It is as asked.", "check": {"kind": "read"}}));
    assert_eq!(again["code"], "already_passed", "{again}");
    assert_eq!((shop.file("b.txt").as_str(), shop.cards(), shop.need(&id)), ("", 1, Some("merge_ready")));
    shop.m.merge_owner(WS, &shop.get(&id), "merge_deliver", None).unwrap();
    assert_eq!(shop.file("b.txt"), "new\n");
    // One yes is for one version.
    shop.owner_asks("run_coord_2");
    let next = shop.agent("run_coord_2", "c.txt", None);
    assert_eq!(shop.passes("run_coord_2", &next, None), "ready");
    // Off again: new work merges by itself; what already waits keeps its card.
    switch(false);
    shop.owner_asks("run_coord_3");
    let free = shop.agent("run_coord_3", "d.txt", None);
    assert_eq!(shop.passes("run_coord_3", &free, None), "delivered");
    assert_eq!((shop.file("c.txt").as_str(), shop.need(&next)), ("", Some("merge_ready")));
}

/// With the switch on, the project folder is no way around it: where the app
/// can make a copy, an agent asked for "folder" gets one.
#[test]
fn under_the_projects_switch_an_agent_does_not_write_in_the_project_folder_itself() {
    let shop = Shop::new();
    shop.fake.w().repo_root = Some(shop.main());
    let place = |title: &str| {
        let started = shop.call("run_coord_1", "missions_start_agents", json!({"agents": [{"title": title, "instructions": "Write it.", "isolation": "folder"}]}));
        assert_eq!(started["ok"], true, "{started}");
        shop.m.store.project(WS).unwrap().unwrap().settings.isolated_agents.contains(started["agents"][0]["id"].as_str().unwrap())
    };
    assert!(!place("Before"));
    shop.m.set_settings(WS, 0, &json!({"askBeforeMerge": true})).unwrap();
    assert!(place("After"), "its changes would be in the project with no merge to ask about");
}

/// Settings that cannot be read say nothing about merges: the app asks.
#[test]
fn unreadable_settings_ask_before_a_merge() {
    let mut project = crate::engine_tests::setup(&tempfile::tempdir().unwrap()).0.store.project(WS).unwrap().unwrap();
    project.settings = crate::model::Settings::locked();
    assert_eq!(crate::views::settings_json(&project)["askBeforeMerge"], true);
}

/// Both standing texts say that such a rule is recorded before any agent starts.
#[test]
fn the_coordinator_is_told_to_record_the_rule_before_it_starts_agents() {
    let shop = Shop::new();
    let project = shop.m.store.project(WS).unwrap().unwrap();
    for (short, before) in [(false, "before any agent starts"), (true, "before the first agent")] {
        let said = shop.m.playbook_as(&project, true, short);
        for part in ["Instructions", "rules.md", "missions_remember", "ask_owner", "exact words", before] {
            assert!(said.contains(part), "short {short}: {part}");
        }
    }
}

#[path = "work_state_tests.rs"]
mod work_state_tests;
