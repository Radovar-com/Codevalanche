//! The agents the
//! Coordinator starts work like project threads:
//! 1. each gets its own copy (worktree on its own branch) by default;
//! 2. agents with their own copy start at once, in parallel, with no queue;
//! 3. one that waits for the owner holds only itself;
//! 4. its work comes back as one merge after the Coordinator's check;
//! 5. undo: its copy is thrown away before the merge, `git revert` after
//!    (`merge_tests::n10_threads_05*`).
//!
//! Inputs shaped as the live ones: `data/n10_threads_agents.json` has the
//! shape of the agents the Coordinator of the owner's real project started on
//! 1.1.69.5 (task folders and lab folders outside every repository, shared
//! files, no zone, an explicit copy), with no owner data in it, and the project
//! folder below is laid out as that project's is: the app's own repository in
//! `App\`, others two levels down. The check on the real rows runs only on the
//! the reference system (`n10_threads_09`, ignored here): private data never enters the
//! repository.

use crate::engine::{Observation, Phase, Ports, Role, RunStart};
use crate::engine_tests::{args, Fake, WS};
use crate::error::{MissionsError, MissionsResult};
use crate::model::{AgentState, Project};
use crate::n10_g1a_tests::{repo, run};
use crate::repo_choice::default_copy_of;
use crate::repo_roots::{self, RepoChoice};
use crate::{tools, CoordinatorTurn, Missions};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// The project folder as the fixture's instructions write it.
const LIVE_FOLDER: &str = r"C:\Users\owner\Projects\Studio";

fn live() -> Value {
    serde_json::from_str(include_str!("data/n10_threads_agents.json")).unwrap()
}

/// The live instructions, with the PC's folder replaced by `folder`.
fn instructions_in(agent: &Value, folder: &Path) -> String {
    agent["instructions"].as_str().unwrap().replace(LIVE_FOLDER, &folder.display().to_string())
}

fn zone_of(agent: &Value) -> Vec<String> {
    crate::zones::parse_zone(Some(&agent["zone"])).unwrap()
}

/// The live project's layout (repositories found down to depth 2, the
/// folders the zones name), in `top`.
fn creator_layout(top: &Path) -> (PathBuf, Vec<PathBuf>) {
    let mut repos = vec![];
    for at in ["App", "Mobile/cod", "Site/cod", "Ops/cod", "Other/web"] {
        repos.push(repo(&top.join(at)));
    }
    std::fs::create_dir_all(top.join("App/desktop/native")).unwrap();
    for agent in live()["agents"].as_array().unwrap() {
        for path in zone_of(agent) {
            std::fs::create_dir_all(top.join(path)).unwrap();
        }
    }
    repos.sort();
    (repo_roots::canonical(top).unwrap(), repos)
}

#[test]
fn n10_threads_01_live_shaped_agents_keep_working_where_they_worked() {
    let top = tempfile::tempdir().unwrap();
    let (folder, repos) = creator_layout(top.path());
    let choice = repo_roots::choose(&folder, &[]);
    assert!(matches!(choice, RepoChoice::Ask(ref found) if found.len() == 5), "{choice:?}");
    let live = live();
    let agents = live["agents"].as_array().unwrap();
    assert!(agents.len() >= 18, "{}", agents.len());
    assert!(agents.iter().filter(|a| a["zone"].is_array()).count() >= 14);
    // Every one of them: a task folder or a lab folder outside every
    // repository, or no zone in a folder of repositories: the project
    // folder, exactly as on 1.1.69.5, so no live task changes place.
    for agent in agents {
        let got = default_copy_of(Some(&folder), &choice, &repos, &zone_of(agent), &instructions_in(agent, &folder));
        assert_eq!(got, None, "{}", agent["title"]);
    }
}

#[test]
fn n10_threads_02_a_zone_inside_the_app_repository_gets_its_own_copy() {
    let top = tempfile::tempdir().unwrap();
    let (folder, repos) = creator_layout(top.path());
    let choice = repo_roots::choose(&folder, &[]);
    let app = repo_roots::canonical(&folder.join("App")).unwrap();
    // A real instruction of the live Coordinator, given a zone in the app's code.
    let live = live();
    let audit = live["agents"].as_array().unwrap().iter().find(|a| a["title"] == "Audit new code").expect("live agent");
    let relative = "Read the Rust code in App/desktop/native and report what changed.";
    let zone = vec!["App/desktop/native".to_owned()];
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &zone, relative), Some(Some(app.display().to_string())));
    // The live text names the app's repository by its full path: a copy would
    // leave it writing in the owner's folder anyway, so it stays there.
    let full = instructions_in(audit, &folder);
    assert!(full.contains(&app.display().to_string()) || full.contains(&folder.display().to_string()), "{full}");
    let named = format!("{relative} The code is in {}.", app.display().to_string().replace('/', "\\"));
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &zone, &named), None, "named by its full path, either slash");
    // A zone over two repositories, or partly outside: the project folder.
    let wide = vec!["App/desktop".to_owned(), "_build/lab-undo".to_owned()];
    assert_eq!(default_copy_of(Some(&folder), &choice, &repos, &wide, relative), None);
    // No folder known: nothing is guessed.
    assert_eq!(default_copy_of(None, &choice, &repos, &zone, relative), None);
}

#[test]
fn n10_threads_03_a_project_that_is_a_repository_copies_by_default() {
    let top = tempfile::tempdir().unwrap();
    let root = repo(top.path());
    let choice = repo_roots::choose(&root, &[]);
    assert_eq!(default_copy_of(Some(&root), &choice, &[root.clone()], &[], "Fix the login page."), Some(None));
    // Inside it (`apps/web` of a repository): a copy too, in the same subfolder.
    std::fs::create_dir_all(root.join("apps/web")).unwrap();
    let inner = repo_roots::canonical(&root.join("apps/web")).unwrap();
    let choice = repo_roots::choose(&inner, &[]);
    assert_eq!(default_copy_of(Some(&inner), &choice, &[], &["src".into()], "Fix it."), Some(None));
    // No commit yet, or no repository: the project folder.
    let empty = tempfile::tempdir().unwrap();
    run(empty.path(), &["init", "-q", "-b", "main"]);
    let folder = repo_roots::canonical(empty.path()).unwrap();
    let choice = repo_roots::choose(&folder, &[]);
    assert_eq!(default_copy_of(Some(&folder), &choice, &[], &[], "Fix it."), None);
}

// ------------------------------------------------------------ the engine
//
// The engine over the host the shell is (`repo_roots::choose` on the project
// folder, `project_folder` = that folder) and checkouts made by the installed
// Git, as `n10_g1a_tests` does.

pub(crate) struct Host {
    pub(crate) fake: Fake,
    pub(crate) project: PathBuf,
    pub(crate) starts: Mutex<Vec<RunStart>>,
    pub(crate) made: Mutex<Vec<(PathBuf, PathBuf)>>,
}

impl Ports for Host {
    fn now_ms(&self) -> i64 {
        self.fake.now_ms()
    }
    fn create_conversation(&self, project: &Project, title: &str, key: &str) -> MissionsResult<String> {
        self.fake.create_conversation(project, title, key)
    }
    fn repo_choice(&self, project: &Project) -> RepoChoice {
        repo_roots::choose(&self.project, &project.settings.repo_roots)
    }
    fn worktrees_supported(&self, project: &Project) -> bool {
        matches!(self.repo_choice(project), RepoChoice::Repo { .. })
    }
    fn project_folder(&self, _: &Project) -> Option<String> {
        Some(self.project.display().to_string())
    }
    fn create_worktree(&self, project: &Project, conversation_id: &str) -> MissionsResult<String> {
        let RepoChoice::Repo { root, .. } = self.repo_choice(project) else {
            return Err(MissionsError::conflict("missions_worktree_failed", "no repository"));
        };
        let checkout = self.project.join(".creator-worktrees").join(conversation_id);
        run(&root, &["worktree", "add", "-q", "-b", &format!("projects/worker-{conversation_id}"), checkout.to_str().unwrap(), "HEAD"]);
        self.made.lock().unwrap().push((root, checkout.clone()));
        Ok(checkout.display().to_string())
    }
    fn start_run(&self, project: &Project, start: &RunStart) -> MissionsResult<String> {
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

pub(crate) struct World {
    _store: tempfile::TempDir,
    pub(crate) missions: Missions,
    pub(crate) host: Arc<Host>,
}

pub(crate) fn world(project: &Path) -> World {
    let store = tempfile::tempdir().unwrap();
    let fake = Fake::default();
    fake.advance_for_tests(1_000_000);
    let host = Arc::new(Host { fake, project: project.to_path_buf(), starts: Mutex::default(), made: Mutex::default() });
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
    pub(crate) fn start(&self, call: &str, agents: Vec<Value>) -> Value {
        let answer = tools::call(&self.missions, WS, call, "missions_start_agents", &args(json!({"agents": agents})));
        assert_eq!(answer["ok"], true, "{answer}");
        answer
    }
    pub(crate) fn agent(&self, title: &str) -> crate::model::Agent {
        self.missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap_or_else(|| panic!("{title}"))
    }
    pub(crate) fn agent_starts(&self) -> usize {
        self.host.starts.lock().unwrap().iter().filter(|s| s.role == Role::Agent).count()
    }
}

/// Three tasks (2, 3, 4) as the Coordinator writes them, their
/// folders named relative to the project as the playbook now asks.
fn live_tasks(folder: &Path) -> Vec<Value> {
    let live = live();
    ["Task 2 function with test", "Task 3 count CSV rows", "Task 4 summary with quotes"]
        .iter()
        .map(|title| {
            let agent = live["agents"].as_array().unwrap().iter().find(|a| a["title"] == *title).unwrap_or_else(|| panic!("{title}"));
            let text = instructions_in(agent, folder).replace(&format!("{}\\", folder.display()), "").replace(&format!("{}/", folder.display()), "");
            json!({"title": title, "instructions": text})
        })
        .collect()
}

#[test]
fn n10_threads_04_agents_get_their_own_copies_and_start_at_once() {
    let top = tempfile::tempdir().unwrap();
    let root = repo(top.path());
    let w = world(&root);
    let answer = w.start("call_1", live_tasks(&root));
    assert_eq!(answer["agents"].as_array().unwrap().len(), 3);
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 3, "one copy each, without being asked: {made:?}");
    let mut copies = std::collections::BTreeSet::new();
    for title in ["Task 2 function with test", "Task 3 count CSV rows", "Task 4 summary with quotes"] {
        let agent = w.agent(title);
        assert_eq!(agent.state, AgentState::Working, "{title} starts at once, no queue");
        assert!(agent.waiting_reason.is_none(), "{title}: {:?}", agent.waiting_reason);
        let copy = agent.worktree_path.clone().expect("its own copy");
        assert!(Path::new(&copy).join("README.md").is_file(), "a real checkout");
        assert!(copies.insert(copy), "copies are not shared");
    }
    assert_eq!(w.agent_starts(), 3);
    // Nothing reached the owner's folder: it is as it was.
    assert!(repo_roots::uncommitted(&root).is_empty(), "{:?}", repo_roots::uncommitted(&root));
    // "folder" keeps one in the project folder, like the CLI.
    w.start("call_2", vec![json!({"title": "Read only", "instructions": "Count the files.", "isolation": "folder"})]);
    let reader = w.agent("Read only");
    assert!(reader.worktree_path.is_none());
    assert_eq!(reader.state, AgentState::Working, "a repository keeps folder agents in parallel");
    assert_eq!(w.host.made.lock().unwrap().len(), 3);
}

#[test]
fn n10_threads_06_in_the_live_layout_a_zone_in_the_app_repository_is_copied_and_bound() {
    let top = tempfile::tempdir().unwrap();
    let (folder, _) = creator_layout(top.path());
    let app = repo_roots::canonical(&folder.join("App")).unwrap();
    let w = world(&folder);
    let live = live();
    let r3 = live["agents"].as_array().unwrap().iter().find(|a| a["title"] == "Task 3 count CSV rows").unwrap();
    w.start("call_1", vec![
        json!({"title": "App fix", "instructions": "Fix the Rust code in App/desktop/native.", "zone": ["App/desktop/native"]}),
        // Task 3 as the live Coordinator starts such a task: its task folder, outside every repository.
        json!({"title": "Task 3 count CSV rows", "instructions": instructions_in(r3, &folder), "zone": r3["zone"]}),
    ]);
    let fix = w.agent("App fix");
    assert_eq!(fix.state, AgentState::Working);
    let made = w.host.made.lock().unwrap().clone();
    assert_eq!(made.len(), 1, "{made:?}");
    assert_eq!(made[0].0, app, "its copy comes from the repository its zone is in");
    assert_eq!(fix.worktree_path.as_deref(), Some(made[0].1.to_str().unwrap()));
    let settings = w.missions.store.project(WS).unwrap().unwrap().settings;
    assert_eq!(settings.agent_repos.get(&fix.agent_id), Some(&app.display().to_string()));
    // Task 3 works where it did on 1.1.69.5, at the same time.
    let r3 = w.agent("Task 3 count CSV rows");
    assert!(r3.worktree_path.is_none());
    assert_eq!(r3.state, AgentState::Working);
}

/// Rule 3 and rule 2 (Sol 24 Nov 2026, item 4). The real case of the 16 Nov
/// grading (A8): in the live project folder (several repositories, no choice)
/// an agent that asks the owner and one with a zone both work at once, and
/// the one waiting for the owner holds nobody.
#[test]
fn n10_threads_07_an_agent_waiting_for_the_owner_holds_only_itself() {
    let top = tempfile::tempdir().unwrap();
    let (folder, _) = creator_layout(top.path());
    let w = world(&folder);
    let live = live();
    let a8 = live["agents"].as_array().unwrap().iter().find(|a| a["title"] == "Probe ask the owner").expect("live A8");
    let g2a = live["agents"].as_array().unwrap().iter().find(|a| a["title"] == "Probe shared file A").expect("live G2a");
    w.start("call_1", vec![json!({"title": a8["title"], "instructions": instructions_in(a8, &folder), "isolation": "folder"})]);
    w.start("call_2", vec![json!({"title": g2a["title"], "instructions": instructions_in(g2a, &folder), "zone": g2a["zone"]})]);
    let asking = w.agent("Probe ask the owner");
    assert_eq!(asking.state, AgentState::Working);
    let other = w.agent("Probe shared file A");
    assert_eq!((other.state, other.waiting_reason.as_deref()), (AgentState::Working, None), "no queue while A8 works");
    // A8 asks the owner and waits; the other keeps working.
    w.host.fake.set(asking.run_id.as_deref().unwrap(), Phase::Waiting, "", 2);
    w.missions.tick(WS).unwrap();
    assert_eq!(w.agent("Probe ask the owner").state, AgentState::Waiting);
    assert_eq!(w.agent("Probe shared file A").state, AgentState::Working);
    assert_eq!(w.agent_starts(), 2);
}

/// The same check on the owner's real rows, on his PC only (ignored here):
/// `CODEVALANCHE_LIVE_AGENTS_JSON` names a file of rows in the fixture's
/// shape read from the app's database, `CODEVALANCHE_LIVE_PROJECT` the real
/// project folder. Every agent whose zone is outside the folder's
/// repositories keeps working where it did; the others are printed.
#[test]
#[ignore = "the reference system only: real data never enters the repository"]
fn n10_threads_09_owner_pc_real_agents_keep_working_where_they_worked() {
    let rows = std::env::var_os("CODEVALANCHE_LIVE_AGENTS_JSON").expect("CODEVALANCHE_LIVE_AGENTS_JSON");
    let folder = std::env::var_os("CODEVALANCHE_LIVE_PROJECT").expect("CODEVALANCHE_LIVE_PROJECT");
    let live: Value = serde_json::from_str(&std::fs::read_to_string(rows).unwrap()).unwrap();
    let folder = repo_roots::canonical(Path::new(&folder)).unwrap();
    let choice = repo_roots::choose(&folder, &[]);
    let repos: Vec<PathBuf> = match &choice {
        RepoChoice::Ask(found) => found.clone(),
        RepoChoice::Repo { root, .. } => vec![root.clone()],
        RepoChoice::Folder { .. } => vec![],
    };
    let agents = live["agents"].as_array().unwrap();
    assert!(!agents.is_empty());
    let mut kept = 0;
    for agent in agents {
        let zone = zone_of(agent);
        let in_repo = |path: &String| repos.iter().any(|root| root.strip_prefix(&folder).is_ok_and(|rel| crate::zones::covers(&rel.to_string_lossy().replace('\\', "/"), path)));
        let got = default_copy_of(Some(&folder), &choice, &repos, &zone, agent["instructions"].as_str().unwrap());
        if !zone.iter().any(in_repo) {
            assert_eq!(got, None, "{}", agent["title"]);
            kept += 1;
        }
        println!("{} -> {:?}", agent["title"], got);
    }
    println!("{kept} of {} keep working where they did", agents.len());
}

/// 1.1.69.9 re-probe (R5-P4): an agent with its own copy of a repository
/// nested in a project folder that is not one gets its zone as its copy
/// names it, and its header says where the Coordinator's paths are, so
/// `App/desktop/native/x` is not written to `<copy>/App/desktop/native/x`.
#[test]
fn n10_r5_04_a_copy_of_a_nested_repository_gets_its_zone_without_the_repositorys_place() {
    let top = tempfile::tempdir().unwrap();
    let (folder, _) = creator_layout(top.path());
    let w = world(&folder);
    w.start("call_1", vec![json!({"title": "App fix", "instructions": "Fix App/desktop/native/p4.txt.", "zone": ["App/desktop/native"]})]);
    let fix = w.agent("App fix");
    assert!(fix.worktree_path.is_some());
    let start = w.host.starts.lock().unwrap().iter().find(|s| s.role == Role::Agent).cloned().unwrap();
    assert_eq!(start.zone, vec!["desktop/native".to_owned()], "the zone inside its copy");
    assert!(start.prompt.contains("Your zone: desktop/native"), "{}", start.prompt);
    assert!(start.prompt.contains("copy of the repository at App/ in the project folder"), "{}", start.prompt);
    // Its zone as the Coordinator gave it is kept for the project's own rules.
    assert_eq!(crate::zones::zone_of(&w.missions.store.project(WS).unwrap().unwrap(), &fix.agent_id), vec!["App/desktop/native".to_owned()]);
}
