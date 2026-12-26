//! 1.1.70 external review, isolated copy: #9 (an owner's turn in the chat
//! of an agent with no copy gets one), #12 (a folder named only by its whole
//! path), #17 (a repository's folder name binds only when it is unique).
use crate::engine_tests::{args, WS};
use crate::n10_g1a_tests::{repo, run, world};
use crate::repo_choice::names_folder;
use crate::tools;
use serde_json::json;
use std::path::Path;

#[test]
fn n10_r6_09_an_owner_turn_gets_the_copy_the_agent_asked_for() {
    let project = tempfile::tempdir().unwrap();
    let _root = repo(project.path());
    let w = world(project.path());
    w.start_isolated("call_1", 1);
    let agent = w.agents().into_iter().next().unwrap();
    assert!(agent.worktree_path.is_some(), "made at start");
    // Its copy went (released: folder and branch gone).
    let old = agent.worktree_path.clone().unwrap();
    run(project.path(), &["worktree", "remove", "--force", &old]);
    let branch = format!("projects/worker-{}", agent.conversation_id);
    run(project.path(), &["branch", "-D", &branch]);
    w.missions.store.update_agent(&agent.agent_id, None, |a| { a.worktree_path = None; Ok(()) }).unwrap();
    let made_before = w.host.made.lock().unwrap().len();
    let answer = w.missions.checkout_for_owner_turn(WS, &agent.agent_id).unwrap();
    let path = answer.expect("no refusal").expect("a copy, not the project folder");
    assert_eq!(w.host.made.lock().unwrap().len(), made_before + 1, "made now");
    assert_eq!(w.missions.store.agent(&agent.agent_id).unwrap().unwrap().worktree_path.as_deref(), Some(path.as_str()), "recorded");
    // Asked again: the same copy, nothing new made.
    assert_eq!(w.missions.checkout_for_owner_turn(WS, &agent.agent_id).unwrap(), Ok(Some(path)));
    assert_eq!(w.host.made.lock().unwrap().len(), made_before + 1);
    // An agent that never asked for a copy keeps the project folder.
    w.start_plain("call_2", 1);
    let plain = w.agents().into_iter().find(|a| a.worktree_path.is_none()).unwrap();
    assert_eq!(w.missions.checkout_for_owner_turn(WS, &plain.agent_id).unwrap(), Ok(None));
}

#[test]
fn n10_r6_12_a_folder_is_named_only_by_its_whole_path() {
    let app = Path::new("C:/work/App");
    assert!(names_folder("Edit C:\\work\\App\\src\\main.rs please.", app));
    assert!(names_folder("Work in C:/work/App.", app));
    assert!(names_folder("Work in \"c:/work/app\"", app));
    assert!(!names_folder("Edit C:/work/App-docs/readme.md", app), "App-docs is another folder");
    assert!(!names_folder("Edit C:/work/App_v2/x", app));
    assert!(!names_folder("Edit C:/work/App.v2/x", app));
    assert!(!names_folder("Edit D:/old/C:/work/App/x", app));
    // 1.1.70.3 Astra #9: a folder whose name goes on after a space or a '+'.
    assert!(!names_folder("Edit C:/work/App Tools/readme.md", app));
    assert!(!names_folder("Edit C:\\work\\App Tools\\readme.md", app));
    assert!(!names_folder("Edit C:/work/App+Docs/readme.md", app));
    assert!(names_folder("Work in C:/work/App then report.", app));
    assert!(names_folder("Work in C:/work/App and C:/work/Other.", app), "the next word is another path, not this name");
    assert!(names_folder("Compare C:/work/App C:/work/Other/x", app));
}

#[test]
fn n10_r6_17_a_folder_name_binds_only_when_one_repository_has_it() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a").join("app"));
    let b = repo(&project.path().join("b").join("app"));
    let _docs = repo(&project.path().join("docs"));
    let w = world(project.path());
    let start = |call: &str, given: &str| tools::call(&w.missions, WS, call, "missions_start_agents", &args(json!({"agents": [
        {"title": call, "instructions": "Fix it.", "isolation": "worktree", "repo": given}]})));
    let answer = start("call_1", "app");
    assert_eq!(answer["code"], "repo_ambiguous", "{answer}");
    let repos = answer["repos"].as_array().unwrap();
    assert_eq!(repos.len(), 2, "{answer}");
    assert!(w.agents().is_empty() && w.host.made.lock().unwrap().is_empty(), "nothing made");
    // By its path: taken.
    let answer = start("call_2", &b.display().to_string());
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(w.host.made.lock().unwrap()[0].0, b);
    // A unique name still binds.
    let answer = start("call_3", "docs");
    assert_eq!(answer["ok"], true, "{answer}");
    let _ = a;
}

/// 1.1.70.2 hang (18 Nov 2026, PC): the Coordinator started 5 agents with no
/// copy of their own; the engine starts the first one under its lock, the
/// run asks the host for the agent's folder on the same thread
/// (`assigned_work_folder` -> `checkout_for_owner_turn`), which took the same
/// lock again: every journal write and project load then waited forever.
/// Under the engine's lock the answer comes at once, for an agent without a
/// copy asked for and for one that asked for a copy and has none yet.
#[test]
fn n10_r7_01_the_folder_question_under_the_engines_lock_never_waits() {
    let project = tempfile::tempdir().unwrap();
    let _root = repo(project.path());
    let w = std::sync::Arc::new(world(project.path()));
    w.start_plain("call_1", 1);
    w.start_isolated("call_2", 1);
    assert!(crate::n10_g1a_tests::START_UNDER_LOCK.load(std::sync::atomic::Ordering::SeqCst),
        "the engine asks the host to start an agent's run while it holds its lock");
    let plain = w.agents().into_iter().find(|a| a.worktree_path.is_none()).unwrap();
    let isolated = w.agents().into_iter().find(|a| a.worktree_path.is_some()).unwrap();
    let old = isolated.worktree_path.clone().unwrap();
    run(project.path(), &["worktree", "remove", "--force", &old]);
    run(project.path(), &["branch", "-D", &format!("projects/worker-{}", isolated.conversation_id)]);
    w.missions.store.update_agent(&isolated.agent_id, None, |a| { a.worktree_path = None; Ok(()) }).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let shared = w.clone();
    let (plain_id, isolated_id) = (plain.agent_id.clone(), isolated.agent_id.clone());
    std::thread::spawn(move || {
        let _held = shared.missions.serial(WS);
        let a = shared.missions.checkout_for_owner_turn(WS, &plain_id).unwrap();
        let b = shared.missions.checkout_for_owner_turn(WS, &isolated_id).unwrap();
        let _ = tx.send((a, b));
    });
    let (a, b) = rx.recv_timeout(std::time::Duration::from_secs(20)).expect("no answer: the engine's lock was taken twice on one thread");
    assert_eq!(a, Ok(None), "no copy asked for: the project folder");
    assert!(matches!(b, Ok(Some(_))), "the copy it asked for is made: {b:?}");
    assert!(!crate::engine::serial_held_here(WS), "this thread holds nothing");
}
