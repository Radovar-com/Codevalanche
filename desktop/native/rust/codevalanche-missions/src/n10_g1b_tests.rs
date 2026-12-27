//! n10-G1b: several repositories in one project and the base an agent's copy
//! is made from (K5.1, K5.9, K10.1, K10.2; G1b.1–G1b.5). Real repositories
//! made with the installed Git in a temp folder, the engine over the same host
//! answer the shell gives (`n10_g1a_tests::Host`).
use crate::engine_tests::{args, WS};
use crate::model::AgentState;
use crate::n10_g1a_tests::{repo, run, world, World};
use crate::tools;
use serde_json::{json, Value};
use std::path::Path;

fn start(w: &World, call: &str, agents: Value) -> Value {
    tools::call(&w.missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})))
}

fn shown(path: &Path) -> String {
    path.display().to_string()
}

#[test]
fn n10_g1b_01_repo_required_when_several() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a"));
    let b = repo(&project.path().join("b"));
    let w = world(project.path());
    let answer = start(&w, "call_1", json!([{"title": "Fix", "instructions": "Fix it.", "isolation": "worktree"}]));
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["code"], "repo_required", "{answer}");
    let error = answer["error"].as_str().unwrap();
    assert!(error.contains(&shown(&a)) && error.contains(&shown(&b)), "names both: {error}");
    assert_eq!(answer["repos"], json!([shown(&a), shown(&b)]), "{answer}");
    assert!(w.agents().is_empty(), "no agent made");
    assert!(w.host.made.lock().unwrap().is_empty(), "no checkout made");
    // The owner's own choice (the G1a card) stands for an agent that names none (R13 Q1).
    w.missions.choose_repo_root(WS, b.to_str().unwrap()).unwrap();
    let answer = start(&w, "call_2", json!([{"title": "Fix", "instructions": "Fix it.", "isolation": "worktree"}]));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(w.host.made.lock().unwrap()[0].0, b);
    // An agent without its own copy works in the project folder: no repository to name.
    let plain = start(&w, "call_3", json!([{"title": "Read", "instructions": "Read it."}]));
    assert_eq!(plain["ok"], true, "{plain}");
}

#[test]
fn n10_g1b_02_agent_bound_to_chosen_repo() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a"));
    let b = repo(&project.path().join("site"));
    let w = world(project.path());
    // By its path, and by its folder's name.
    let answer = start(&w, "call_1", json!([
        {"title": "Web", "instructions": "Do the site.", "isolation": "worktree", "repo": shown(&b)},
        {"title": "App", "instructions": "Do the app.", "isolation": "worktree", "repo": "A"},
    ]));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["agents"][0]["repo"], shown(&b), "{answer}");
    assert_eq!(answer["agents"][1]["repo"], shown(&a), "{answer}");
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 2, "{made:?}");
    assert_eq!(made[0].0, b, "the first copy comes from the repository it named");
    assert_eq!(made[1].0, a);
    // Both work at once: each in its own copy, nothing waits for the folder.
    assert!(w.agents().iter().all(|agent| agent.state == AgentState::Working), "{:?}", w.agents());
    // The agent stays bound to it: a later turn uses the same repository.
    let web = w.agents().into_iter().find(|agent| agent.title == "Web").unwrap();
    assert!(web.worktree_path.as_deref().unwrap().contains(".creator-worktrees"));
    let listed = tools::call(&w.missions, WS, "call_list", "missions_list_agents", &args(json!({})));
    let row = listed["agents"].as_array().unwrap().iter().find(|r| r["title"] == "Web").unwrap();
    assert_eq!(row["repo"], shown(&b), "{row}");
    // A repository is one place to work in, so it goes with its own copy.
    let without = start(&w, "call_2", json!([{"title": "Read", "instructions": "Read.", "repo": shown(&a)}]));
    assert_eq!(without["ok"], false, "{without}");
    assert!(without["error"].as_str().unwrap().contains("isolation"), "{without}");
}

#[test]
fn n10_g1b_03_unknown_repo_refused() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a"));
    let elsewhere = tempfile::tempdir().unwrap();
    let outside = repo(&elsewhere.path().join("other"));
    let w = world(project.path());
    for given in [shown(&outside), "nope".to_owned(), String::new()] {
        let answer = start(&w, &format!("call_{given}"), json!([{"title": "Fix", "instructions": "Fix it.", "isolation": "worktree", "repo": given}]));
        assert_eq!(answer["ok"], false, "{given}: {answer}");
        assert_eq!(answer["code"], "repo_unknown", "{answer}");
        assert_eq!(answer["repos"], json!([shown(&a)]), "the list it can choose from: {answer}");
    }
    assert!(w.agents().is_empty());
    assert!(w.host.made.lock().unwrap().is_empty());
}

#[test]
fn n10_g1b_04_partial_delivery_reported_per_repo() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("app"));
    let b = repo(&project.path().join("site"));
    let w = world(project.path());
    let answer = start(&w, "call_1", json!([
        {"title": "App", "instructions": "Do the app.", "isolation": "worktree", "repo": shown(&a)},
        {"title": "Site", "instructions": "Do the site.", "isolation": "worktree", "repo": shown(&b)},
    ]));
    assert_eq!(answer["ok"], true, "{answer}");
    let ids: Vec<String> = w.agents().into_iter().map(|agent| agent.agent_id).collect();
    let (app, site) = (ids[0].clone(), ids[1].clone());
    let (app_m, site_m) = (app.clone(), site.clone());
    w.missions.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(app_m, json!({"state": "delivered", "branch": "x", "target": "main", "atMs": 1}));
        p.settings.agent_merges.insert(site_m, json!({"state": "waiting", "reason": "conflict", "branch": "y", "target": "main", "atMs": 1}));
        Ok(())
    }).unwrap();
    let listed = tools::call(&w.missions, WS, "call_list", "missions_list_agents", &args(json!({})));
    let delivery = listed["delivery"].as_str().unwrap_or_default();
    assert!(delivery.contains(&format!("delivered in {}", shown(&a))), "{listed}");
    assert!(delivery.contains(&format!("waiting in {}", shown(&b))), "{listed}");
    // B failing does not take A back: no all-or-nothing between repositories.
    let site_f = site.clone();
    w.missions.store.update_project(WS, move |p| {
        p.settings.agent_merges.insert(site_f, json!({"state": "failed", "reason": "x", "branch": "y", "target": "main", "atMs": 2}));
        Ok(())
    }).unwrap();
    let listed = tools::call(&w.missions, WS, "call_list2", "missions_list_agents", &args(json!({})));
    let row = |id: &str| listed["agents"].as_array().unwrap().iter().find(|r| r["id"] == id).unwrap().clone();
    assert_eq!(row(&app)["merge"], "delivered", "{listed}");
    assert_eq!(row(&site)["merge"], "failed", "{listed}");
    let delivery = listed["delivery"].as_str().unwrap_or_default();
    assert!(delivery.contains(&format!("delivered in {}", shown(&a))), "{listed}");
    assert!(delivery.contains(&format!("failed in {}", shown(&b))), "{listed}");
}

/// The owner's three uncommitted files in the repository the copy comes from.
fn owner_changes(root: &Path) {
    std::fs::write(root.join("README.md"), "changed by the owner\n").unwrap();
    std::fs::create_dir_all(root.join("notes")).unwrap();
    std::fs::write(root.join("notes/a.txt"), "new\n").unwrap();
    std::fs::write(root.join("b.txt"), "new\n").unwrap();
}

#[test]
fn n10_g1b_05_header_warns_about_owner_changes() {
    let project = tempfile::tempdir().unwrap();
    let root = repo(project.path());
    owner_changes(&root);
    let w = world(project.path());
    let answer = start(&w, "call_1", json!([{"title": "Fix", "instructions": "Fix it.", "isolation": "worktree"}]));
    assert_eq!(answer["ok"], true, "{answer}");
    let prompt = w.agent_starts().remove(0).prompt;
    assert!(prompt.contains("Your copy does not contain the owner's uncommitted changes"), "{prompt}");
    assert!(prompt.contains("3 files"), "{prompt}");
    for path in ["README.md", "notes/a.txt", "b.txt"] {
        assert!(prompt.contains(path), "{path}: {prompt}");
    }
    // Nothing of the owner's is copied or touched.
    let copy = w.host.made.lock().unwrap()[0].1.clone();
    assert_eq!(std::fs::read_to_string(copy.join("README.md")).unwrap(), "fixture\n");
    assert!(!copy.join("b.txt").exists());
    assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "changed by the owner\n");
    // At most ten paths are named; the count is whole.
    for i in 0..12 {
        std::fs::write(root.join(format!("extra{i:02}.txt")), "x\n").unwrap();
    }
    start(&w, "call_2", json!([{"title": "More", "instructions": "More.", "isolation": "worktree"}]));
    let prompt = w.agent_starts().remove(1).prompt;
    assert!(prompt.contains("15 files"), "{prompt}");
    let named = (0..12).filter(|i| prompt.contains(&format!("extra{i:02}.txt"))).count()
        + ["README.md", "notes/a.txt", "b.txt"].iter().filter(|p| prompt.contains(*p)).count();
    assert_eq!(named, 10, "{prompt}");
}

#[test]
fn n10_g1b_06_no_owner_changes_no_warning() {
    let project = tempfile::tempdir().unwrap();
    repo(project.path());
    let w = world(project.path());
    start(&w, "call_1", json!([{"title": "Fix", "instructions": "Fix it.", "isolation": "worktree"}]));
    let prompt = w.agent_starts().remove(0).prompt;
    assert!(!prompt.contains("uncommitted"), "{prompt}");
    // An agent in the project folder sees the owner's files: it is not told.
    let dirty = tempfile::tempdir().unwrap();
    let root = repo(dirty.path());
    owner_changes(&root);
    let w = world(dirty.path());
    start(&w, "call_2", json!([{"title": "Read", "instructions": "Read it."}]));
    let prompt = w.agent_starts().remove(0).prompt;
    assert!(!prompt.contains("uncommitted"), "{prompt}");
}

#[test]
fn n10_g1b_07_repo_lock_is_per_root() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a"));
    let b = repo(&project.path().join("b"));
    run(&a, &["worktree", "add", "-q", "-b", "agent-a2", "../a2", "HEAD"]);
    let a2 = project.path().join("a2");
    let lock_a = crate::merge::repo_lock(&a);
    let held = lock_a.lock().unwrap();
    // B's deliveries go while A's runs.
    let lock_b = crate::merge::repo_lock(&b);
    assert!(lock_b.try_lock().is_ok(), "another repository is not held");
    // A second delivery in A (from another checkout of A) waits.
    let lock_a2 = crate::merge::repo_lock(&a2);
    assert!(lock_a2.try_lock().is_err(), "the same repository goes one at a time");
    drop(held);
    assert!(lock_a2.try_lock().is_ok());
}

#[test]
fn n10_g1b_08_catalog_and_playbook_offer_repo() {
    let catalog: Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let start = catalog["missions"].as_array().unwrap().iter().find(|t| t["name"] == "missions_start_agents").unwrap().clone();
    let repo = &start["inputSchema"]["properties"]["agents"]["items"]["properties"]["repo"];
    assert_eq!(repo["type"], "string", "{repo}");
    assert!(repo["description"].as_str().unwrap().contains("isolation"));
    let project = tempfile::tempdir().unwrap();
    let w = world(project.path());
    let playbook = crate::text::playbook(&w.missions.store.project(WS).unwrap().unwrap(), true);
    assert!(playbook.contains("Several Git repositories: give each own copy its repo"), "{playbook}");
}

/// Sol 24 Nov 2026, item 4: in a folder with several repositories and no
/// choice, an agent the Coordinator starts without `repo`, zone or
/// `isolation` no longer lands in the shared project folder (where the old
/// one-writer queue held it back). The start is refused with the list, the
/// Coordinator names the repository, and each agent gets its own copy, as a
/// Claude project thread does. `isolation: "folder"` stays an explicit choice.
#[test]
fn n10_g1b_01b_coordinator_agents_get_their_own_copy_not_the_shared_folder() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a"));
    let b = repo(&project.path().join("b"));
    let w = world(project.path());
    let answer = start(&w, "call_1", json!([{"title": "One", "instructions": "Change it."}, {"title": "Two", "instructions": "Change it too."}]));
    assert_eq!((answer["ok"].clone(), answer["code"].clone()), (json!(false), json!("repo_required")), "{answer}");
    assert_eq!(answer["repos"], json!([shown(&a), shown(&b)]), "{answer}");
    assert!(answer["error"].as_str().unwrap().contains("isolation \"folder\""), "{answer}");
    assert!(w.agents().is_empty() && w.host.made.lock().unwrap().is_empty(), "nothing made");
    let answer = start(&w, "call_2", json!([{"title": "One", "instructions": "Change it.", "repo": "a"}, {"title": "Two", "instructions": "Change it too.", "repo": "a"}]));
    assert_eq!(answer["ok"], false, "repo without isolation is still refused: {answer}");
    let answer = start(&w, "call_3", json!([
        {"title": "One", "instructions": "Change it.", "isolation": "worktree", "repo": "a"},
        {"title": "Two", "instructions": "Change it too.", "isolation": "worktree", "repo": "a"}]));
    assert_eq!(answer["ok"], true, "{answer}");
    w.missions.tick(WS).unwrap();
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 2, "each agent its own copy: {made:?}");
    assert!(made.iter().all(|(root, _)| root == &a));
    let agents = w.agents();
    assert!(agents.iter().all(|agent| agent.worktree_path.is_some() && agent.state == AgentState::Working), "{agents:?}");
    assert_ne!(agents[0].worktree_path, agents[1].worktree_path);
    // An agent that only reads works in the project folder when the Coordinator says so.
    let read = start(&w, "call_4", json!([{"title": "Read", "instructions": "Read it.", "isolation": "folder"}]));
    assert_eq!(read["ok"], true, "{read}");
}

/// 23 Dec 2026: a verifier works in the repository of the agent it checks.
#[test]
fn a_verifier_gets_its_copy_from_its_agents_repository() {
    let project = tempfile::tempdir().unwrap();
    repo(&project.path().join("a"));
    let b = repo(&project.path().join("site"));
    let w = world(project.path());
    crate::engine_tests::n10_d2_tests::with_models(&w.host.fake);
    let answer = start(&w, "call_1", json!([{"title": "Web", "instructions": "Do the site.", "isolation": "worktree", "repo": shown(&b), "model": "claude:claude-sonnet-5-5"}]));
    assert_eq!(answer["ok"], true, "{answer}");
    let web = w.agents().remove(0);
    w.finish(&web);
    let started = tools::call(&w.missions, WS, "call_2", "missions_start_verifier", &args(json!({"agent": web.agent_id, "model": "gpt-6-luna"})));
    assert_eq!(started["ok"], true, "{started}");
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!((made.len(), &made[1].0), (2, &b), "{made:?}");
}

/// Under "Ask me before merging", "folder" is no way out of naming a repository,
/// so the refusal does not offer it: the Coordinator would get it again and again.
#[test]
fn under_the_projects_switch_the_refusal_does_not_offer_the_project_folder() {
    let project = tempfile::tempdir().unwrap();
    repo(&project.path().join("a"));
    repo(&project.path().join("b"));
    let w = world(project.path());
    let revision = w.missions.store.project(WS).unwrap().unwrap().settings_revision;
    w.missions.set_settings(WS, revision, &json!({"askBeforeMerge": true})).unwrap();
    let answer = start(&w, "call_1", json!([{"title": "One", "instructions": "Change it.", "isolation": "folder"}]));
    assert_eq!((&answer["ok"], &answer["code"]), (&json!(false), &json!("repo_required")), "{answer}");
    assert!(!answer["error"].as_str().unwrap().contains("isolation \"folder\""), "{answer}");
    let answer = start(&w, "call_2", json!([{"title": "One", "instructions": "Change it.", "isolation": "worktree", "repo": "a"}]));
    assert_eq!(answer["ok"], true, "{answer}");
}
