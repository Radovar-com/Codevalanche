//! n10-G1a: the project's Git root (K10.1, K10.2, G1a.1). The scan and the
//! choice, on real repositories made with the installed Git in a temp folder.
use crate::repo_roots::{self, RepoChoice, RepoScan};
use std::path::{Path, PathBuf};
use std::process::Command;

pub(crate) fn run(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Fixture")
        .env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
        .env("GIT_COMMITTER_NAME", "Fixture")
        .env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}
/// A repository with one commit at `dir` (created if missing).
pub(crate) fn repo(dir: &Path) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    run(dir, &["init", "-q", "-b", "main"]);
    // n11697: Git for Windows sets core.autocrlf=true system-wide, so a copy
    // would check README.md out as "fixture\r\n". The fixture pins the bytes
    // it commits, as merge_tests and n10_s1_tests do.
    run(dir, &["config", "--local", "core.autocrlf", "false"]);
    std::fs::write(dir.join("README.md"), "fixture\n").unwrap();
    run(dir, &["add", "README.md"]);
    run(dir, &["commit", "-q", "-m", "first"]);
    repo_roots::canonical(dir).unwrap()
}

#[test]
fn n10_g1a_05_scan_skips_build_dirs() {
    let project = tempfile::tempdir().unwrap();
    // Repositories only where the scan must not look.
    for skipped in ["node_modules/x", "target/y", "_build/z"] {
        repo(&project.path().join(skipped));
    }
    assert_eq!(repo_roots::scan(project.path()), RepoScan::NotFound);
    // A checkout made by `git worktree` is not a repository of the project.
    let found = repo(&project.path().join("app"));
    run(&found, &["worktree", "add", "-q", "-b", "agent", "../agent-copy"]);
    assert_eq!(repo_roots::scan(project.path()), RepoScan::One(found));
    // Depth 3 is deeper than the scan goes without the owner.
    let deep = tempfile::tempdir().unwrap();
    repo(&deep.path().join("a/b/c"));
    assert_eq!(repo_roots::scan(deep.path()), RepoScan::NotFound);
    repo(&deep.path().join("a/b2"));
    assert!(matches!(repo_roots::scan(deep.path()), RepoScan::One(ref root) if root.ends_with("a/b2")));
}

#[test]
fn n10_g1a_07_no_repo_text_names_depth() {
    let project = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(project.path().join("docs/notes")).unwrap();
    let choice = repo_roots::choose(project.path(), &[]);
    assert_eq!(choice, RepoChoice::Folder { code: repo_roots::NOT_FOUND_CODE });
    assert_eq!(repo_roots::NOT_FOUND_CODE, "missions_repo_not_found_at_depth_2");
    assert!(repo_roots::NOT_FOUND_TEXT.contains("up to depth 2"), "{}", repo_roots::NOT_FOUND_TEXT);
    let lower = repo_roots::NOT_FOUND_TEXT.to_lowercase();
    assert!(!lower.contains("there is no") && !lower.contains("no repository exists"), "never 'there is no repository'");
    // Nothing was created: the app never runs `git init`.
    assert!(!project.path().join(".git").exists());
}

// ------------------------------------------------------------ the engine
//
// The engine over the same host answer the shell gives (`repo_roots::choose`
// on the project folder, with the owner's `repoRoots`), and checkouts made by
// the installed Git from the chosen repository into
// `<project>/.creator-worktrees/` (as `git::handle_worktree_in` does).

use crate::engine::{Observation, Phase, Ports, Role, RunStart};
use crate::engine_tests::{args, Fake, WS};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{AgentState, Project, COORDINATOR};
use crate::{tools, CoordinatorTurn, Missions};
use serde_json::json;
use std::sync::{Arc, Mutex};

pub(crate) struct Host {
    pub(crate) fake: Fake,
    project: PathBuf,
    starts: Mutex<Vec<RunStart>>,
    /// (the repository Git ran in, the checkout made)
    pub(crate) made: Mutex<Vec<(PathBuf, PathBuf)>>,
    local_copies: Mutex<std::collections::HashSet<String>>,
}

impl Ports for Host {
    fn now_ms(&self) -> i64 {
        self.fake.now_ms()
    }
    fn create_conversation(&self, project: &Project, title: &str, key: &str) -> MissionsResult<String> {
        self.fake.create_conversation(project, title, key)
    }
    fn resolve_model(&self, project: &Project, model: &str, effort: Option<&str>) -> MissionsResult<serde_json::Value> {
        self.fake.resolve_model(project, model, effort)
    }
    fn repo_choice(&self, project: &Project) -> RepoChoice {
        repo_roots::choose(&self.project, &project.settings.repo_roots)
    }
    fn worktrees_supported(&self, project: &Project) -> bool {
        matches!(self.repo_choice(project), RepoChoice::Repo { .. })
    }
    fn create_worktree(&self, project: &Project, conversation_id: &str) -> MissionsResult<String> {
        self.create_worktree_at(project, conversation_id, "HEAD")
    }
    fn create_worktree_at(&self, project: &Project, conversation_id: &str, start_point: &str) -> MissionsResult<String> {
        let RepoChoice::Repo { root, .. } = self.repo_choice(project) else {
            return Err(MissionsError::conflict("missions_worktree_failed", "no repository"));
        };
        let checkout = self.project.join(".creator-worktrees").join(conversation_id);
        run(&root, &["worktree", "add", "-q", "-b", &format!("projects/worker-{conversation_id}"), checkout.to_str().unwrap(), start_point]);
        self.made.lock().unwrap().push((root, checkout.clone()));
        Ok(checkout.display().to_string())
    }
    fn create_worktree_from_local(&self, project: &Project, conversation_id: &str) -> MissionsResult<String> {
        let path = self.create_worktree(project, conversation_id)?;
        self.local_copies.lock().unwrap().insert(path.clone());
        Ok(path)
    }
    fn worktree_source(&self, path: &str) -> Option<serde_json::Value> {
        if self.local_copies.lock().unwrap().contains(path) {
            Some(json!({"mode": "local", "skippedLinks": {"count": 1, "paths": ["nested/symlink.txt"]}}))
        } else {
            Some(json!({"mode": "commit"}))
        }
    }
    fn start_run(&self, project: &Project, start: &RunStart) -> MissionsResult<String> {
        // 1.1.70.2 hang: the engine starts a run under its own lock.
        if crate::engine::serial_held_here(WS) {
            START_UNDER_LOCK.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        self.starts.lock().unwrap().push(start.clone());
        self.fake.start_run(project, start)
    }
    fn observe(&self, run_id: &str) -> Option<Observation> {
        self.fake.observe(run_id)
    }
    fn steer(&self, run_id: &str, message: &str) -> bool {
        self.fake.steer(run_id, message)
    }
    fn cancel(&self, run_id: &str) {
        self.fake.cancel(run_id)
    }
    fn post(&self, project: &Project, message_id: &str, body: &str) -> MissionsResult<()> {
        self.fake.post(project, message_id, body)
    }
    fn append_memory(&self, project: &Project, file: &str, line: &str) -> MissionsResult<String> {
        self.fake.append_memory(project, file, line)
    }
}

/// Set once a start reached the host while the engine held its lock.
pub(crate) static START_UNDER_LOCK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) struct World {
    _store: tempfile::TempDir,
    pub(crate) missions: Missions,
    pub(crate) host: Arc<Host>,
}

pub(crate) fn world(project: &Path) -> World {
    let store = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.advance_for_tests(1_000_000);
    let host = Arc::new(Host {
        fake,
        project: project.to_path_buf(),
        starts: Mutex::default(),
        made: Mutex::default(),
        local_copies: Mutex::default(),
    });
    let missions = Missions::new(crate::store_tests::open(&store), host.clone());
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: "run_coord_1".into(),
            model_id: Some("anthropic/claude".into()),
            words: "Build it.".into(),
            by_missions: false,
        })
        .unwrap();
    World { _store: store, missions, host }
}

impl World {
    pub(crate) fn start_isolated(&self, call: &str, n: usize) -> serde_json::Value {
        let answer = self.request_isolated(call, n);
        assert_eq!(answer["ok"], true, "{answer}");
        answer
    }
    fn request_isolated(&self, call: &str, n: usize) -> serde_json::Value {
        let agents: Vec<_> = (0..n).map(|i| json!({"title": format!("{call} {i}"), "instructions": format!("Do part {i}."), "isolation": "worktree"})).collect();
        tools::call(&self.missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})))
    }
    /// n10-G1b: since the Coordinator names the repository when there are
    /// several (`repo_required`), an agent with its own copy and no repository
    /// is one an older build started; the G1a question still answers for it.
    pub(crate) fn start_isolated_unbound(&self, call: &str, n: usize) {
        let agents = (0..n)
            .map(|i| crate::models::AgentSpec { index: i, title: format!("{call} {i}"), instructions: format!("Do part {i}."), isolated: true, ..Default::default() })
            .collect();
        self.missions.start_agents_with_models(WS, call, None, agents).unwrap();
    }
    /// Agents without `isolation`: they work in the project folder.
    pub(crate) fn start_plain(&self, call: &str, n: usize) -> serde_json::Value {
        let agents: Vec<_> = (0..n).map(|i| json!({"title": format!("{call} {i}"), "instructions": format!("Do part {i}.")})).collect();
        let answer = tools::call(&self.missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})));
        assert_eq!(answer["ok"], true, "{answer}");
        answer
    }
    pub(crate) fn agents(&self) -> Vec<crate::model::Agent> {
        self.missions.store.agents(WS).unwrap()
    }
    fn project(&self) -> Project {
        self.missions.store.project(WS).unwrap().unwrap()
    }
    /// The agents' own runs, in the order they started.
    pub(crate) fn agent_starts(&self) -> Vec<RunStart> {
        self.host.starts.lock().unwrap().iter().filter(|s| s.role == Role::Agent).cloned().collect()
    }
    /// How many times the Coordinator was told about the repository: still
    /// waiting in its inbox, or already in a wake turn's prompt.
    fn told(&self, words: &str) -> usize {
        let waiting = self.missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter()
            .filter(|i| i.body.contains(words)).count();
        let delivered = self.host.starts.lock().unwrap().iter()
            .filter(|s| s.role == Role::Coordinator && s.prompt.contains(words)).count();
        waiting + delivered
    }
    pub(crate) fn finish(&self, agent: &crate::model::Agent) {
        self.host.fake.set(agent.run_id.as_deref().unwrap(), Phase::Finished, "Done.", 3);
        self.missions.tick(WS).unwrap();
    }
}

fn head(dir: &Path) -> String {
    let out = Command::new("git").current_dir(dir).args(["rev-parse", "HEAD"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn state(agent: &crate::model::Agent) -> AgentState {
    agent.state
}

#[test]
fn n10_g1a_01_repo_in_subfolder_is_found() {
    let project = tempfile::tempdir().unwrap();
    let repo = repo(&project.path().join("Creator"));
    let w = world(project.path());
    w.start_isolated("call_1", 1);
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 1, "one checkout");
    assert_eq!(made[0].0, repo, "made from the repository in the subfolder");
    assert_eq!(head(&made[0].1), head(&repo));
    let agent = w.agents().remove(0);
    assert_eq!(state(&agent), AgentState::Working);
    assert_eq!(agent.worktree_path.as_deref(), Some(made[0].1.to_str().unwrap()));
    assert_eq!(w.agent_starts()[0].workspace_root.as_deref(), Some(made[0].1.to_str().unwrap()));
    // Said once, also when more agents start and the poll runs.
    w.start_isolated("call_2", 1);
    w.missions.tick(WS).unwrap();
    assert_eq!(w.told("found one in its subfolder"), 1);
    assert_eq!(w.host.made.lock().unwrap().len(), 2);
}

#[test]
fn n10_g1a_02_two_repos_ask_once() {
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a"));
    let b = repo(&project.path().join("b"));
    let w = world(project.path());
    w.start_isolated_unbound("call_1", 1);
    w.start_isolated_unbound("call_2", 1);
    w.missions.tick(WS).unwrap();
    let asked = vec![a.display().to_string(), b.display().to_string()];
    assert_eq!(w.project().settings.repo_question, asked, "one question naming both");
    assert_eq!(w.told("several Git repositories"), 1, "one card");
    assert!(w.host.made.lock().unwrap().is_empty(), "no checkout before the answer");
    // The owner answers: kept in repoRoots, the question is gone.
    let answered = w.missions.choose_repo_root(WS, b.to_str().unwrap()).unwrap();
    assert_eq!(answered.settings.repo_roots, vec![b.display().to_string()]);
    assert!(answered.settings.repo_question.is_empty());
    // Both agents already work in the project folder (no queue since 24 Nov
    // 2026); the next one that asks for a copy gets its own of that repository.
    assert_eq!(w.agents().iter().filter(|a| a.state == AgentState::Working).count(), 2);
    w.start_isolated_unbound("call_3", 1);
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 1, "{made:?}");
    assert_eq!(made[0].0, b);
    assert_eq!(w.told("several Git repositories"), 1, "never asked again");
}

#[test]
fn n10_g1a_03_unanswered_question_holds_nobody() {
    // Sol 24 Nov 2026, item 4: the project folder holds several repositories
    // and the owner has not chosen yet. Both agents work at once in the
    // project folder, like two Claude Code sessions in one folder: no queue.
    let project = tempfile::tempdir().unwrap();
    repo(&project.path().join("a"));
    repo(&project.path().join("b"));
    let w = world(project.path());
    w.start_isolated_unbound("call_1", 2);
    let agents = w.agents();
    assert_eq!(agents.iter().filter(|a| a.state == AgentState::Working).count(), 2, "{agents:?}");
    assert!(agents.iter().all(|a| a.waiting_reason.is_none()), "{agents:?}");
    assert!(agents.iter().all(|a| a.worktree_path.is_none()), "they work in the project folder");
    assert_eq!(w.agent_starts().len(), 2);
    assert!(w.agent_starts().iter().all(|s| s.workspace_root.is_none()));
    // The Coordinator is told how to give an agent its own copy itself.
    assert_eq!(w.told("isolation \"worktree\" and repo"), 1);
}

#[test]
fn n10_g1a_04_subfolder_project_starts_in_subfolder() {
    let top = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(top.path().join("apps/web")).unwrap();
    std::fs::write(top.path().join("apps/web/index.html"), "<p>web</p>\n").unwrap();
    let root = repo(top.path());
    run(&root, &["add", "apps"]);
    run(&root, &["commit", "-q", "-m", "web"]);
    let project = repo_roots::canonical(&top.path().join("apps/web")).unwrap();
    let w = world(&project);
    w.start_isolated("call_1", 1);
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 1);
    let expected = made[0].1.join("apps").join("web");
    assert!(expected.join("index.html").is_file(), "the same subfolder in the checkout");
    let start = w.agent_starts().remove(0);
    assert_eq!(start.workspace_root.as_deref(), Some(expected.to_str().unwrap()));
    assert!(start.prompt.contains(expected.to_str().unwrap()), "{}", start.prompt);
    // The agent's checkout stays the checkout's root (its merge works there).
    assert_eq!(w.agents()[0].worktree_path.as_deref(), Some(made[0].1.to_str().unwrap()));
}

#[test]
fn n10_g1a_06_owner_can_point_deeper() {
    let project = tempfile::tempdir().unwrap();
    let deep = repo(&project.path().join("a/b/c/d"));
    let w = world(project.path());
    // Deeper than the app looks by itself: not found, said with the depth.
    let refusal = w.request_isolated("call_1", 1);
    assert_eq!(refusal["ok"], false, "{refusal}");
    assert_eq!(refusal["results"][0]["status"], "error");
    assert!(w.host.made.lock().unwrap().is_empty());
    let failed = w.agents().remove(0);
    assert_eq!(refusal["results"][0]["id"], failed.agent_id);
    assert_eq!(refusal["results"][0]["error"], failed.last_answer.as_deref().unwrap());
    assert_eq!(failed.state, AgentState::Failed);
    assert!(failed.last_answer.as_deref().unwrap().contains("up to depth 2"), "{:?}", failed.last_answer);
    // The owner names it: it is used.
    w.missions.choose_repo_root(WS, deep.to_str().unwrap()).unwrap();
    w.start_isolated("call_2", 1);
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 1);
    assert_eq!(made[0].0, deep);
    // A folder that is not a repository's root is refused, nothing kept.
    let refused = w.missions.choose_repo_root(WS, project.path().join("a/b").to_str().unwrap());
    assert!(refused.is_err());
    assert_eq!(w.project().settings.repo_roots, vec![deep.display().to_string()]);
}

#[test]
fn n10_g1a_08_repo_without_commits_runs_together() {
    let project = tempfile::tempdir().unwrap();
    run(project.path(), &["init", "-q", "-b", "main"]);
    let w = world(project.path());
    let answer = w.start_isolated("call_1", 2);
    let states: Vec<&str> = answer["agents"].as_array().unwrap().iter().map(|a| a["state"].as_str().unwrap()).collect();
    assert!(!states.contains(&"failed"), "no error: {answer}");
    let agents = w.agents();
    assert_eq!(agents.iter().filter(|a| a.state == AgentState::Working).count(), 2, "{agents:?}");
    assert!(agents.iter().all(|a| a.waiting_reason.is_none()), "{agents:?}");
    w.missions.tick(WS).unwrap();
    w.start_isolated("call_2", 1);
    assert_eq!(w.told("no commit yet"), 1, "the line appears once");
    assert!(w.host.made.lock().unwrap().is_empty());
    assert!(project.path().join(".git").is_dir() && !repo_roots::has_commit(project.path()), "nothing committed by the app");
}

#[cfg(windows)]
#[test]
fn n10_g1a_09_junction_path_is_canonical() {
    let base = tempfile::tempdir().unwrap();
    let real = base.path().join("Creator");
    let repo = repo(&real.join("Creator"));
    let junction = base.path().join("Legat");
    let out = Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&junction).arg(&real).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    // The project opened on the real path and through the junction: one root.
    let RepoChoice::Repo { root: by_real, .. } = repo_roots::choose(&real, &[]) else { panic!("real path") };
    let RepoChoice::Repo { root: by_link, .. } = repo_roots::choose(&junction, &[]) else { panic!("junction") };
    assert_eq!((&by_real, &by_link), (&repo, &repo));
    // Two agents, one through each path: one entry in repoRoots.
    let w = world(&junction);
    w.missions.choose_repo_root(WS, real.join("Creator").to_str().unwrap()).unwrap();
    w.missions.choose_repo_root(WS, junction.join("Creator").to_str().unwrap()).unwrap();
    assert_eq!(w.project().settings.repo_roots, vec![repo.display().to_string()]);
    w.start_isolated("call_1", 2);
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.iter().map(|m| m.0.clone()).collect::<Vec<_>>(), vec![repo.clone(), repo.clone()]);
}

#[test]
fn p2_10_start_agents_reports_and_persists_the_selected_copy_source() {
    let fixture = tempfile::tempdir().unwrap();
    repo(fixture.path());
    let world = world(fixture.path());
    let output = tools::call(&world.missions, WS, "copy-modes", "missions_start_agents", &args(json!({
        "agents": [
            { "title": "Commit copy", "instructions": "Observe the committed file.", "worktreeSource": "commit" },
            { "title": "Local copy", "instructions": "Observe the working file.", "worktreeSource": "local" }
        ]
    })));
    assert_eq!(output["ok"], true, "{output}");
    assert_eq!(output["agents"][0]["worktreeSource"]["mode"], "commit", "{output}");
    assert_eq!(output["agents"][1]["worktreeSource"]["mode"], "local", "{output}");
    let links = json!({"count": 1, "paths": ["nested/symlink.txt"]});
    assert_eq!(output["agents"][1]["worktreeSource"]["skippedLinks"], links, "{output}");
    let agents = world.agents();
    let mut overview = json!({"tasks": [{"assignmentId": output["agents"][1]["id"]}]});
    world.missions.mark_steps(&agents, &mut overview);
    assert_eq!(overview["tasks"][0]["worktreeSource"]["mode"], "local", "{overview}");
    assert_eq!(overview["tasks"][0]["worktreeSource"]["skippedLinks"], links, "{overview}");
    let settings = world.project().settings;
    assert!(!settings.agent_local_worktree_sources.contains(output["agents"][0]["id"].as_str().unwrap()));
    assert!(settings.agent_local_worktree_sources.contains(output["agents"][1]["id"].as_str().unwrap()));
}
