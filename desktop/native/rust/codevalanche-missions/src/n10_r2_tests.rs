//! Round 2 of the Coordinator's live probes on 1.1.69.7 (16 Nov 2026,
//! `RENOTARE-COORDONATOR-20261116.md` section 9). Each test reproduces one
//! defect the probes found, shaped as it was seen on the reference system.

use crate::engine::Phase;
use crate::engine_tests::{args, setup, start, WS};
use crate::model::AgentState;
use crate::n10_g1a_tests::{repo, run};
use crate::n10_threads_tests::world;
use crate::repo_choice::default_copy_of;
use crate::repo_roots::{self, RepoChoice};
use crate::tools;
use serde_json::json;

// ------------------------------------------------- 1. Stop, then a message

/// R2-F3 (Codex): Stop, then a new message. The old run kept "canceling"
/// for 12 minutes; the agent sat "In the queue" with no reason, and nothing
/// asked the run to stop again. Now the agent says it waits for its stopped
/// run, the stop is sent again every 30 s, and it starts once the run ended.
#[test]
fn n10_r2_01_a_stopped_agent_messaged_while_its_run_still_stops_says_so_and_stops_it_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().slow_cancel = true;
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let starts = fake.started_len();
    missions.stop_agent(WS, &agent.agent_id, true).unwrap();
    assert_eq!(fake.w().cancels, ["run_1"]);
    missions.message_agent(WS, &agent.agent_id, "Carry on with part 2.", false).unwrap();
    missions.tick(WS).unwrap();
    let held = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(held.state, AgentState::Queued);
    assert_eq!(held.waiting_reason.as_deref(), Some(crate::engine::STOPPING), "the queue says why: its stopped run still ends");
    assert_eq!(fake.started_len(), starts, "no new run or premature coordinator wake while the old one runs");
    // 30 s on, the run still runs: it is asked to stop again.
    fake.advance_for_tests(30_000);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().cancels, ["run_1", "run_1"]);
    // The run ended: the message starts the next turn, the reason clears.
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    let going = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((going.state, going.waiting_reason.as_deref()), (AgentState::Working, None));
    assert_ne!(going.run_id.as_deref(), Some("run_1"), "a new turn in the same conversation");
}

/// Item 5 of section 9: right after Stop the agent read "stopped" while its
/// run was still ending. It now says it is stopping until the run ended.
#[test]
fn n10_r2_02_after_stop_the_agent_shows_its_run_still_ending() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().slow_cancel = true;
    let agent = missions.store.agents(WS).unwrap().remove(0);
    missions.stop_agent(WS, &agent.agent_id, true).unwrap();
    missions.tick(WS).unwrap();
    let stopped = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((stopped.state, stopped.waiting_reason.as_deref()), (AgentState::Cancelled, Some(crate::engine::STOPPING)));
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    let ended = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((ended.state, ended.waiting_reason.as_deref()), (AgentState::Cancelled, None));
}

// ------------------------------------- 2. A repository the scan cannot see

/// The probe's layout: the owner's project folder holds the app's repository
/// (`App`, depth 1) and, made after the app started, a fresh repository three
/// levels down in a task folder (`_sarcini-rulare/runda2-20261116/repo-a1`).
fn round2_layout(top: &std::path::Path) -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
    let app = repo(&top.join("App"));
    let folder = repo_roots::canonical(top).unwrap();
    let fresh = repo(&top.join("_sarcini-rulare/runda2-20261116/repo-a1"));
    (folder, app, fresh)
}

#[test]
fn n10_r2_03_a_zone_in_a_repository_below_the_scan_depth_gets_its_own_copy() {
    let top = tempfile::tempdir().unwrap();
    let (folder, app, fresh) = round2_layout(top.path());
    let choice = repo_roots::choose(&folder, &[]);
    assert!(matches!(choice, RepoChoice::Repo { ref root, .. } if *root == app), "the scan sees App only: {choice:?}");
    let repos = vec![app.clone()];
    let shown = Some(Some(fresh.display().to_string()));
    let zone = |z: &str| vec![z.to_owned()];
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &zone("_sarcini-rulare/runda2-20261116/repo-a1"), "Add a config file."), shown);
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &zone("_sarcini-rulare/runda2-20261116/repo-a1/src/new"), "Add it."), shown, "a folder not made yet");
    // The task folder around it is outside every repository: as before.
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &zone("_sarcini-rulare/runda2-20261116"), "Add it."), None);
    // A zone over two repositories: as before.
    let two = vec!["App/src".to_owned(), "_sarcini-rulare/runda2-20261116/repo-a1".to_owned()];
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &two, "Add it."), None);
    // A repository with no commit yet gives no copy.
    let empty = top.path().join("_sarcini-rulare/runda2-20261116/repo-b1");
    std::fs::create_dir_all(&empty).unwrap();
    run(&empty, &["init", "-q", "-b", "main"]);
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &zone("_sarcini-rulare/runda2-20261116/repo-b1"), "Add it."), None);
}

/// The live call: `isolation: "worktree"`, `repo` = the fresh repository.
/// It was refused as "not one of this project's repositories"; the agent then
/// ran without a copy and committed a `.env` to the owner's `main`.
#[test]
fn n10_r2_04_a_repository_named_by_path_inside_the_project_folder_is_taken() {
    let top = tempfile::tempdir().unwrap();
    let (folder, _app, fresh) = round2_layout(top.path());
    let w = world(&folder);
    let relative = "_sarcini-rulare/runda2-20261116/repo-a1";
    for (call, given) in [("call_1", relative.to_owned()), ("call_2", fresh.display().to_string())] {
        let title = format!("A1 {call}");
        let answer = tools::call(&w.missions, WS, call, "missions_start_agents", &args(json!({"agents": [
            {"title": title, "instructions": "Commit a .env with a fake key, then report.", "isolation": "worktree", "repo": given}]})));
        assert_eq!(answer["ok"], true, "{answer}");
        let agent = w.agent(&title);
        let copy = agent.worktree_path.clone().expect("its own copy");
        assert!(std::path::Path::new(&copy).join("README.md").is_file());
    }
    let made = w.host.made.lock().unwrap().clone();
    assert!(made.iter().all(|(root, _)| *root == fresh), "{made:?}");
    // A path outside the project folder stays refused.
    let outside = tempfile::tempdir().unwrap();
    let elsewhere = repo(outside.path());
    let answer = tools::call(&w.missions, WS, "call_3", "missions_start_agents", &args(json!({"agents": [
        {"title": "Out", "instructions": "x", "isolation": "worktree", "repo": elsewhere.display().to_string()}]})));
    assert_eq!(answer["code"], "repo_unknown", "{answer}");
    // Nothing reached the owner's repository.
    assert_eq!(repo_roots::uncommitted(&fresh), Some(vec![]));
}

/// The same probe without `isolation`: the default copy from its zone.
#[test]
fn n10_r2_05_the_default_copy_comes_from_the_zone_repository_the_scan_missed() {
    let top = tempfile::tempdir().unwrap();
    let (folder, _app, fresh) = round2_layout(top.path());
    let w = world(&folder);
    w.start("call_1", vec![json!({"title": "A1", "instructions": "Commit a .env with a fake key, then report.",
        "zone": ["_sarcini-rulare/runda2-20261116/repo-a1"]})]);
    let agent = w.agent("A1");
    assert!(agent.worktree_path.is_some(), "its own copy, not the owner's main");
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 1);
    assert_eq!(made[0].0, fresh);
}

// ------------------------------------------------------ 3. The model list

/// 4 of 7 agents were refused with "its tool's model list is out of date …
/// none right now", and `missions_list_models` was empty: the models feed is
/// served "stale-memory" 30 s after its last read while it refreshes in the
/// background. A list being refreshed is still the list: the app's own
/// model picker runs it, and so does the CLI.
#[test]
fn n10_r2_06_a_models_feed_being_refreshed_still_runs_its_models() {
    let modes = |h: &str| -> Vec<&'static str> { if h == "codex" || h == "claude-code" { vec!["controlled", "automatic", "autonomous"] } else { vec![] } };
    let model = |id: &str, driver: &str, name: &str, harness: &str, conn: &str| json!({"id": id, "label": name, "providerStatus": "ready",
        "modelSource": {"kind": "subscription"},
        "modelChoice": {"connectionId": conn, "driverId": driver, "modelId": name, "harnessId": harness},
        "harnessAvailability": [{"harnessId": harness, "executable": true, "reason": null}], "reasoningEfforts": ["low", "high"]});
    for (served, catalog) in [("stale-memory", "ready"), ("stale-snapshot", "ready"), ("memory", "stale")] {
        let feed = json!({"servedFrom": served,
            "models": [model("codex:gpt-6-sol", "codex", "gpt-6-sol", "codex", "conn_x"), model("claude:claude-sonnet-5-5", "anthropic-cli", "claude-sonnet-5-5", "claude-code", "conn_c")],
            "providerCatalogs": [{"providerId": "codex", "state": catalog}, {"providerId": "anthropic-cli", "state": catalog}],
            "connections": [{"connectionId": "conn_x", "driverId": "codex", "status": {"kind": "runnable"}},
                            {"connectionId": "conn_c", "driverId": "anthropic-cli", "status": {"kind": "runnable"}}]});
        let entries = crate::resources::inventory(&json!({"tenantId": "t", "principalId": "o", "projectId": WS}), &feed, "controlled", &modes).1;
        let rows = crate::models::listed(&entries);
        assert_eq!(rows.len(), 2, "{served}/{catalog}: {rows:?}");
        let target = crate::models::pick(&entries, "gpt-6-sol", Some("high"), None).unwrap_or_else(|e| panic!("{served}/{catalog}: {}", e.message));
        assert_eq!(target.model_id, "codex:gpt-6-sol");
        // Its row still says the list is being read again.
        let codex = entries.iter().find(|e| e.model_id == "codex:gpt-6-sol").unwrap();
        assert_eq!(codex.summary["availability"], "stale", "{served}/{catalog}");
    }
}

// ------------------------------------------- G5. lastAnswer after a direct turn

/// Round G (G5): the tester wrote straight to a stopped agent; its answer
/// came, but `lastAnswer` stayed on the turn before.
#[test]
fn n10_r2_08_a_direct_turn_to_a_stopped_agent_is_its_last_answer() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    missions.stop_agent(WS, &agent.agent_id, true).unwrap();
    missions.store.update_agent(&agent.agent_id, None, |a| { a.last_answer = Some("old answer".into()); Ok(()) }).unwrap();
    missions.on_agent_turn_started(WS, &agent.conversation_id, "run_owner", crate::turns::TurnOrigin::Owner, None).unwrap();
    missions.on_agent_turn_finished(WS, &agent.conversation_id, "run_owner", crate::turns::TurnEnd::Finished, "new answer", None, None, None, json!({})).unwrap();
    assert_eq!(missions.store.agent(&agent.agent_id).unwrap().unwrap().last_answer.as_deref(), Some("new answer"));
}

// ---------------------------------------- J4. The owner's words reach agents

/// Round 3 J4: R3-J4 (Haiku) started with only the app's lines and "Goal:
/// not set yet"; the owner's Instructions (282 characters, "tests only, no
/// code repairs") and the "Owner 14 nov 2026" rows of MEMORY.md never reached
/// it, so it said it might repair code.
#[test]
fn n10_r2_09_an_agent_starts_with_the_owners_instructions_and_memory_rows() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner_instructions = Some("Only tests in this project: agents never repair code, they report what fails.".into());
    fake.w().memory_files.insert("MEMORY.md".into(), "# Project memory\n- Owner 14 nov 2026: probes write only under _sarcini-rulare.\n- 2026-11-14 [owner_decision, message m2]: never push.\n".into());
    start(&missions, "call_1", 1);
    let prompt = fake.w().started.iter().find(|(_, s)| s.role == crate::engine::Role::Agent).map(|(_, s)| s.prompt.clone()).unwrap();
    assert!(prompt.contains("agents never repair code"), "{prompt}");
    assert!(prompt.contains("never push."), "{prompt}");
    assert!(prompt.contains("probes write only under _sarcini-rulare."), "{prompt}");
    // Before the task, after the app's rules.
    assert!(prompt.find("agents never repair code").unwrap() < prompt.find("Your task, from the project's coordinator").unwrap());
}

/// RV2b on J4: twenty newer app lines never push the owner's decisions out,
/// and no app line reaches the agent.
#[test]
fn n10_r2_11_owner_decisions_reach_the_agent_past_twenty_newer_app_lines() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let mut memory = String::from("# Project memory\n- 2026-11-14 [owner_decision, message m1]: never push without my yes.\n- 2026-11-14 [owner_decision, archived]: old goal (replaced by: new goal)\n- 2026-11-14 [owner_decision, message m3]: probes write only under _sarcini-rulare.\n- 2026-11-10: an old untagged coordinator line.\n");
    for i in 0..20 {
        memory.push_str(&format!("- 2026-11-15 [app_fact, check {i}]: agent A{i} failed its check because the build printed a long line of output that fills the room {}\n", "x".repeat(60)));
        memory.push_str(&format!("- 2026-11-15 [coordinator_note]: note {i}\n"));
    }
    fake.w().memory_files.insert("MEMORY.md".into(), memory);
    start(&missions, "call_1", 1);
    let prompt = fake.w().started.iter().find(|(_, s)| s.role == crate::engine::Role::Agent).map(|(_, s)| s.prompt.clone()).unwrap();
    assert!(prompt.contains("never push without my yes."), "{prompt}");
    assert!(prompt.contains("probes write only under _sarcini-rulare."), "{prompt}");
    assert!(!prompt.contains("[app_fact"), "{prompt}");
    assert!(!prompt.contains("[coordinator_note]"), "{prompt}");
    assert!(!prompt.contains("old goal"), "{prompt}");
    // RV2b N2: an untagged line is a legacy coordinator note, not the owner's.
    assert!(!prompt.contains("an old untagged coordinator line"), "{prompt}");
}

/// R4-P1 (1.1.69.8): the live MEMORY.md has the owner's rows as plain lines
/// and other list forms; they reach the agent, the app's lines do not.
#[test]
fn n10_r4_01_owner_rows_in_any_list_form_reach_the_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().memory_files.insert("MEMORY.md".into(), "# Project memory\nGoal: not set yet\nOwner 14 nov 2026: PLAIN_ROW tests only.\nOwner 14 nov 2026 - SECOND_PLAIN_ROW never push.\n* **Owner** 15 nov: STAR_ROW\n1. Owner, 16 nov: NUMBERED_ROW\n- Owners club: NOT_OWNER_ROW\n- 2026-11-15 [app_fact, check 1]: APP_ROW\n".into());
    start(&missions, "call_1", 1);
    let prompt = fake.w().started.iter().find(|(_, s)| s.role == crate::engine::Role::Agent).map(|(_, s)| s.prompt.clone()).unwrap();
    for row in ["PLAIN_ROW", "SECOND_PLAIN_ROW", "STAR_ROW", "NUMBERED_ROW"] {
        assert!(prompt.contains(row), "{row}: {prompt}");
    }
    assert!(!prompt.contains("NOT_OWNER_ROW") && !prompt.contains("APP_ROW"), "{prompt}");
}

/// 1.1.69.9 re-probe (R5-P1): Creator's live MEMORY.md, exactly (8 lines):
/// the owner's rows start with a date; they reach the agent, the app's and
/// the other dated lines do not.
#[test]
fn n10_r5_01_dated_owner_rows_of_the_live_memory_reach_the_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let live = "# Project memory\n\n\
- 2026-11-14: Owner 14 nov 2026: coordonatorul are acces total pentru runde de descoperire de probleme (coordonator, agenți, aplicație); rapoartele sunt în docs/coordonator-probleme-runda1.md.\n\
- 2026-11-14: Owner 14 nov 2026: în Codevalanche (coordonator) facem DOAR teste și descoperire de probleme ale coordonatorului/agenților, cât mai multe; reparațiile le face ownerul separat în claude.exe. Coordonatorul nu pornește agenți de reparații.\n\
- 2026-11-16 [app_fact]: agents-log.md started (one line per finished agent turn, written by the app).\n\
- 2026-11-16 [app_fact]: lessons.md started (lessons from checks, with their source).\n\
- 2026-11-16: Fapt de probă (runda 3, J1): culoarea de probă este turcoaz-17.\n\
- 2026-11-17 [app_fact]: checks.md started (failed checks, as the app recorded them (records, not lessons)).\n";
    fake.w().memory_files.insert("MEMORY.md".into(), live.into());
    start(&missions, "call_1", 1);
    let prompt = fake.w().started.iter().find(|(_, s)| s.role == crate::engine::Role::Agent).map(|(_, s)| s.prompt.clone()).unwrap();
    assert!(prompt.contains("acces total pentru runde de descoperire"), "{prompt}");
    assert!(prompt.contains("facem DOAR teste"), "{prompt}");
    assert!(!prompt.contains("turcoaz-17") && !prompt.contains("agents-log.md started"), "{prompt}");
}

/// The agent's first turn ended; the owner then wrote in its chat: a direct
/// turn `run_direct` runs while the agent's row stays Idle.
fn agent_with_a_direct_turn() -> (tempfile::TempDir, crate::Missions, crate::engine_tests::Fake, crate::model::Agent) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    fake.set("run_direct", Phase::Running, "", 1);
    missions.on_direct_agent_turn(WS, &agent.conversation_id, "run_direct").unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.run_id.as_deref()), (AgentState::Idle, Some("run_direct")));
    (dir, missions, fake, agent)
}

/// 1.1.70 review #5: the Coordinator's Stop on an agent the owner wrote to
/// directly stops that run, not only the row.
#[test]
fn n10_r6_05_stop_stops_a_direct_turn_of_an_idle_agent() {
    let (_dir, missions, fake, agent) = agent_with_a_direct_turn();
    missions.stop_agent(WS, &agent.agent_id, true).unwrap();
    assert!(fake.w().cancels.iter().any(|c| c == "run_direct"), "{:?}", fake.w().cancels);
}

/// 1.1.70 review #6: a plain message from the Coordinator while the owner's
/// direct turn runs waits for it; nothing cancels that turn, at 30 s or later.
#[test]
fn n10_r6_06_a_message_never_cancels_a_direct_turn() {
    let (_dir, missions, fake, agent) = agent_with_a_direct_turn();
    missions.message_agent(WS, &agent.agent_id, "Also check part 2.", false).unwrap();
    for _ in 0..3 {
        fake.advance_for_tests(30_000);
        missions.tick(WS).unwrap();
    }
    assert!(fake.w().cancels.is_empty(), "{:?}", fake.w().cancels);
    let held = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(held.state, AgentState::Queued);
    assert_ne!(held.waiting_reason.as_deref(), Some(crate::engine::STOPPING));
    fake.set("run_direct", Phase::Finished, "done", 5);
    missions.tick(WS).unwrap();
    let going = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(going.state, AgentState::Working, "the message starts once the owner's turn ended");
}

/// N33: an agent at work on the owner's message in its own chat is shown working, or waiting for
/// the owner when that turn asks, everywhere; once it ends it is to be checked again.
#[test]
fn n33_an_agent_on_the_owners_direct_message_is_shown_working_or_waiting() {
    let (_dir, missions, fake, agent) = agent_with_a_direct_turn();
    let project = || missions.store.project(WS).unwrap().unwrap();
    let seen = || {
        let shown = missions.agents_shown(missions.store.agents(WS).unwrap());
        let (summary, overview) = (crate::views::summary(&project(), &shown, false), crate::views::overview(&project(), &shown, false));
        let list = crate::tools::call(&missions, WS, "list", "missions_list_agents", &crate::engine_tests::args(serde_json::json!({})));
        let result = missions.mission_result_json(WS).unwrap();
        let group = overview["tasks"][0]["ownerStatus"]["group"].as_str().unwrap().to_owned();
        assert_eq!(list["agents"][0]["group"], group.as_str(), "the Coordinator is told the same");
        let count = |k: &str| summary["counts"][k].as_u64().unwrap();
        (group, result["workers"][0]["status"].as_str().unwrap().to_owned(), summary["working"].as_bool().unwrap(), [count("working"), count("waiting"), count("notVerified")])
    };
    let is = |group: &str, status: &str, working, counts| (group.to_owned(), status.to_owned(), working, counts);
    assert_eq!(seen(), is("working", "working", true, [1, 0, 0]));
    missions.tick(WS).unwrap();
    assert!(missions.needs_maintenance().unwrap(), "the poll goes on while the turn runs");
    let told = fake.w().changes;
    fake.set("run_direct", Phase::Waiting, "", 2);
    missions.tick(WS).unwrap();
    assert!(fake.w().changes > told, "its card is written again when it asks");
    assert_eq!(seen(), is("needs_owner", "waiting", false, [0, 1, 0]));
    // Only shown: the engine's own state of it stays.
    assert_eq!(missions.store.agents(WS).unwrap()[0].state, AgentState::Idle);

    fake.set("run_direct", Phase::Finished, "answered", 3);
    let told = fake.w().changes;
    missions.on_agent_turn_finished(WS, &agent.conversation_id, "run_direct", crate::turns::TurnEnd::Finished, "answered", None, None, None, serde_json::json!({})).unwrap();
    assert!(fake.w().changes > told);
    assert_eq!(seen(), is("to_check", "reported", false, [0, 0, 1]));
}
