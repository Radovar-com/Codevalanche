//! The whole coordinator ↔ agents loop in one run, with the scripted fake
//! model (PLAN-CURATARE-MISIUNI "Prove the loop works"): agents start with
//! steps, one asks and the coordinator's answer reaches it, the steps tick,
//! results come back, a failed check sends one back for round 2, a passed
//! check merges its branch into the project folder, an agent is closed and
//! reopened, a usage limit waits by itself, a refused model start is retried,
//! and an app restart finds everything where it was. Every step is read
//! through the same overview the Studio draws.

use std::path::Path;
use std::process::Command;

use super::*;
use crate::{steps, tools, views};

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git").current_dir(dir).args(args)
        .env("GIT_AUTHOR_NAME", "T").env("GIT_AUTHOR_EMAIL", "t@localhost").env("GIT_COMMITTER_NAME", "T").env("GIT_COMMITTER_EMAIL", "t@localhost")
        .output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn task(missions: &Missions, id: &str) -> Value {
    let view = views::overview(&missions.project_of(WS).unwrap(), &missions.list_agents(WS).unwrap(), false);
    view["tasks"].as_array().unwrap().iter().find(|t| t["threadId"] == id).cloned().unwrap_or_else(|| panic!("{id} not in {view}"))
}

fn run_of(missions: &Missions, id: &str) -> String {
    missions.store.agent(id).unwrap().unwrap().run_id.unwrap()
}

#[test]
fn the_whole_loop_from_the_first_agents_to_a_merged_branch_and_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    // A project folder on `main`, and the checkout the payment agent works in.
    let main = dir.path().join("shop");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    // The app merges in the owner's name; a machine without one would leave the merge waiting.
    git(&main, &["config", "user.name", "T"]);
    git(&main, &["config", "user.email", "t@localhost"]);
    std::fs::write(main.join("checkout.txt"), "card\n").unwrap();
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-q", "-m", "start"]);
    let checkout = dir.path().join("wt-pay");
    git(&main, &["worktree", "add", "-q", "-b", "projects/worker-pay", checkout.to_str().unwrap()]);

    let (missions, fake) = setup(&dir);
    // 1. The coordinator starts three agents; the payment one with steps.
    let started = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": [
        {"title": "Card payment", "instructions": "Add card payment.", "steps": ["Read the checkout", "Add Stripe in test mode", "Run the payment tests"]},
        {"title": "Docs", "instructions": "Write the docs."},
        {"title": "Login", "instructions": "Fix the login."}
    ]})));
    assert_eq!(started["ok"], true, "{started}");
    let id = |i: usize| started["agents"][i]["id"].as_str().unwrap().to_owned();
    let conversation = |i: usize| started["agents"][i]["conversationId"].as_str().unwrap().to_owned();
    let (pay, docs, login) = (id(0), id(1), id(2));
    let path = checkout.to_str().unwrap().to_owned();
    missions.store.update_agent(&pay, None, move |a| { a.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
    // As when the app makes the checkout (`create_worktree`): what starts programs is kept.
    missions.remember_merge_base(WS, &pay, checkout.to_str().unwrap(), None);
    for agent in [&pay, &docs, &login] {
        assert_eq!(task(&missions, agent)["state"], "working", "{agent} works");
    }
    fake.set("run_coord_1", Phase::Finished, "Started three agents.", 2);

    // 2. The payment agent asks; the screens say it waits on you.
    let pay_run = run_of(&missions, &pay);
    fake.w().requests.insert(pay_run.clone(), json!({"kind": "question", "question": "Test mode or live?", "options": ["Test", "Live"]}));
    fake.set(&pay_run, Phase::Waiting, "", 3);
    missions.tick(WS).unwrap();
    assert_eq!(task(&missions, &pay)["state"], "waiting_on_you");
    let read = tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": pay})));
    assert_eq!(read["waitingFor"]["question"], "Test mode or live?", "the coordinator reads the exact question: {read}");

    // 3. The coordinator's answer waits in the agent's inbox while its turn is open (the owner answers the
    //    card itself); when that turn ends, the next turn starts with it.
    let sent = tools::call(&missions, WS, "c", "missions_message_agent", &args(json!({"agent": pay, "message": "Test mode only."})));
    assert_eq!(sent["ok"], true, "{sent}");
    fake.w().requests.clear();
    fake.set(&pay_run, Phase::Finished, "Asked which mode.", 4);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let reached = fake.w().started.iter().any(|(run, s)| run != &pay_run && s.conversation_id == conversation(0) && s.prompt.contains("Test mode only."));
    assert!(reached, "the answer starts the agent's next turn");
    assert_eq!(task(&missions, &pay)["state"], "working");

    // 4. The agent ticks its steps as it goes; the overview carries them.
    for step in 1..=3 {
        assert_eq!(steps::agent_call(&missions, WS, &conversation(0), &args(json!({"step": step})))["ok"], true);
    }
    assert!(task(&missions, &pay)["steps"].as_array().unwrap().iter().all(|s| s["done"] == true));

    // 5. Results come back.
    for agent in [&pay, &docs, &login] {
        let run = run_of(&missions, agent);
        let seq = fake.w().runs.get(&run).map_or(5, |o| o.seq + 1);
        fake.set(&run, Phase::Finished, &format!("done {agent}"), seq);
    }
    missions.tick(WS).unwrap();
    for agent in [&pay, &docs, &login] {
        assert_eq!(missions.store.agent(agent).unwrap().unwrap().state, AgentState::Idle, "{agent} finished");
    }

    // 6. A failed check sends Login back as round 2; it finishes again and passes.
    let failed = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": login, "outcome": "failed", "note": "The login test fails."})));
    assert_eq!(failed["check"]["round"], 2, "{failed}");
    assert_eq!(task(&missions, &login)["roundCount"], 2);
    let again = run_of(&missions, &login);
    let seq = fake.w().runs.get(&again).map_or(9, |o| o.seq + 1);
    fake.set(&again, Phase::Finished, "fixed", seq);
    missions.tick(WS).unwrap();
    let passed = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": login, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}, "tests": 3})));
    assert_eq!(passed["check"]["outcome"], "passed", "{passed}");
    assert_eq!(task(&missions, &login)["state"], "verified");

    // 7. A passed check merges the payment branch into the project folder.
    std::fs::write(checkout.join("stripe.txt"), "test mode\n").unwrap();
    let merged = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": pay, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}, "tests": 6})));
    // n10-NATIV: no owner's "Merge" card after a passed check.
    assert_eq!(merged["check"]["merge"]["state"], "delivered", "{merged}");
    assert!(main.join("stripe.txt").exists(), "the work is in the project folder");
    assert_eq!(task(&missions, &pay)["merge"]["state"], "delivered");

    // 8. Docs is closed, then reopened with a note.
    let closed = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": [docs]})));
    assert_eq!(closed["ok"], true, "{closed}");
    assert_eq!(task(&missions, &docs)["closedBy"], "coordinator");
    let reopened = tools::call(&missions, WS, "c", "missions_reopen_agent", &args(json!({"agent": docs, "note": "Add the API page too."})));
    assert_eq!(reopened["ok"], true, "{reopened}");
    assert!(matches!(missions.store.agent(&docs).unwrap().unwrap().state, AgentState::Queued | AgentState::Starting | AgentState::Working));

    // 9. A usage limit pauses it; it waits by itself (not on you).
    let docs_run = run_of(&missions, &docs);
    let seq = fake.w().runs.get(&docs_run).map_or(9, |o| o.seq + 1);
    fake.set(&docs_run, Phase::QuotaPaused, "", seq);
    missions.tick(WS).unwrap();
    assert_eq!(task(&missions, &docs)["waitingForLimit"], true);
    assert!(!missions.store.agent(&docs).unwrap().unwrap().waits_for_owner(), "a limit does not wait on the owner");

    // 10. A model that refuses to start: the agent shows Failed and the coordinator is told; "Try again"
    //     (the owner's button on that line) starts it once the model answers.
    fake.w().refuse_start = true;
    let refused = tools::call(&missions, WS, "call_2", "missions_start_agents", &args(json!({"agents": [{"title": "Emails", "instructions": "Send the receipt."}]})));
    assert_eq!(refused["agents"][0]["state"], "failed", "{refused}");
    assert!(fake.w().posts.last().unwrap().1.ends_with("[codevalanche:missions.agentFailed]"));
    let emails = refused["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().refuse_start = false;
    let revision = missions.store.agent(&emails).unwrap().unwrap().revision;
    missions.task_action(WS, &emails, Some(revision), "reopen", None).unwrap();
    missions.tick(WS).unwrap();
    assert!(missions.store.agent(&emails).unwrap().unwrap().run_id.is_some(), "started once the model answers");
    assert_eq!(task(&missions, &emails)["state"], "working");

    // 11. The app restarts: the same project, agents, checks, merge and steps.
    let before = views::overview(&missions.project_of(WS).unwrap(), &missions.list_agents(WS).unwrap(), false);
    drop(missions);
    let missions = Missions::new(crate::store_tests::open(&dir), Arc::new(fake.clone()));
    missions.tick(WS).unwrap();
    let after = views::overview(&missions.project_of(WS).unwrap(), &missions.list_agents(WS).unwrap(), false);
    assert_eq!(after["tasks"].as_array().unwrap().len(), before["tasks"].as_array().unwrap().len());
    assert_eq!(task(&missions, &login)["state"], "verified");
    assert_eq!(task(&missions, &pay)["merge"]["state"], "delivered");
    assert_eq!(task(&missions, &pay)["steps"][2]["done"], true);
}
