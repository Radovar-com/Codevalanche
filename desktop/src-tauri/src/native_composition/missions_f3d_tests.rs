//! n10 F3 (d), K11.1: where a project's memory lives. A repository that
//! already has `docs/project-memory/` keeps it there (F3.18); every other
//! project gets its memory in the app's data folder, made with the project
//! (F3.14), so the repository stays clean (F3.17); one project never sees
//! another's memory (F3.22). Over the real shell ports, a real run journal,
//! the real Missions engine and store, and the real Memory routes.
use super::*;
use codevalanche_agent_runtime::{runtime::*, RealClock};
use codevalanche_missions::{memory, Missions, MissionsStore, Ports};
use std::path::Path;
use std::sync::Arc;

#[allow(dead_code)]
#[path = "../../../native/rust/codevalanche-agent-runtime/tests/support/run_runtime.rs"]
mod runtime_support;

use crate::native_composition::missions::ShellPorts;

struct Memory {
    f: Fixture,
    ports: Arc<ShellPorts>,
    missions: Missions,
}

impl Memory {
    fn new() -> Self {
        let mut f = Fixture::new();
        f.ctx.projects.authorization = Some(Arc::new(crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization));
        let conversation = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
        let scope = Fn4RunConversations.resolve(&f.ctx, &f.workspace, Some(&conversation), None).unwrap();
        let journal = RuntimeStore::open(JournalConfig {
            root_dir: f.ctx.projects.profile_dir.join("journal-f3d"),
            owner_id: "f3d-fixture".into(),
            external_key: None,
            created_at: f.ctx.now.clone(),
        })
        .unwrap();
        let mut services = runtime_support::fixture_services(&scope.workspace_root);
        services.conversations = Arc::new(Fn4RunConversations);
        let runtime = NativeRuntime::new(journal, services, Arc::new(RealClock));
        let ports = Arc::new(ShellPorts::new(runtime, f.ctx.projects.clone()));
        let (db, _) = codevalanche_store::Store::open(f.ctx.projects.profile_dir.join("missions-f3d.db"), Default::default()).unwrap();
        let missions = Missions::new(MissionsStore::new(Arc::new(db)), ports.clone());
        Memory { f, ports, missions }
    }

    fn workspace(&self, name: &str) -> String {
        let made = registry::handle(&self.f.ctx.projects, "POST", None, &BTreeMap::new(), &json!({ "name": name })).unwrap();
        made["workspace"]["id"].as_str().unwrap().to_owned()
    }

    fn root(&self, workspace: &str) -> PathBuf {
        let manifest = registry::read_manifest(&self.f.ctx.projects, workspace).unwrap();
        self.f.ctx.projects.root(&manifest).unwrap()
    }

    fn app_data_folder(&self, workspace: &str) -> PathBuf {
        memory::base_for(&self.root(workspace), &self.f.ctx.projects.profile_dir, workspace).join(memory::ROOT)
    }

    /// The project made the way the app makes it: the coordinator turned on.
    fn open(&self, workspace: &str) -> codevalanche_missions::Project {
        let p = &self.f.ctx.projects;
        self.missions.open_coordinator(workspace, &p.tenant_id, &p.owner_id, &crate::native_composition::missions::coordinator_conversation(workspace)).unwrap()
    }
}

fn git(root: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=f3d", "-c", "user.email=f3d@example.invalid", "-c", "core.autocrlf=false"])
        .args(args)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// F3.14: a new project has its memory from the start, in the app's data.
#[test]
fn n10_f3_14_memory_created_with_project() {
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    m.open(&ws);
    let folder = m.app_data_folder(&ws);
    assert!(folder.starts_with(&m.f.ctx.projects.profile_dir), "in the app's data: {folder:?}");
    for name in ["MEMORY.md", "rules.md", "goal.md"] {
        assert!(folder.join(name).is_file(), "{name} made with the project in {folder:?}");
    }
    let docs = m.root(&ws).join("docs");
    assert!(!docs.join("project-memory").exists(), "nothing written in the project's folder: {:?}", std::fs::read_dir(&docs).map(|d| d.flatten().map(|e| e.file_name()).collect::<Vec<_>>()));
    // Turned on again: what the owner wrote stays.
    std::fs::write(folder.join("rules.md"), "# Rules\n\n- mine\n").unwrap();
    m.open(&ws);
    assert_eq!(std::fs::read_to_string(folder.join("rules.md")).unwrap(), "# Rules\n\n- mine\n");
}

/// F3.17: five agents note at once, the owner saves and deletes on the
/// Memory screen: all of it lands in the app's data; `git status` is clean.
#[test]
fn n10_f3_17_app_data_root_leaves_repo_clean() {
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    let root = m.root(&ws);
    git(&root, &["init", "-q"]);
    std::fs::write(root.join("README.md"), "hello\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "start"]);
    let project = m.open(&ws);

    std::thread::scope(|s| {
        for agent in 0..5 {
            let (ports, project) = (&m.ports, &project);
            s.spawn(move || {
                let said = ports.append_memory(project, "MEMORY.md", &format!("- agent {agent} note")).unwrap();
                assert!(!said.starts_with("docs/"), "the coordinator is told the real folder: {said}");
            });
        }
    });
    let index = m.ports.memory_text(&project, "MEMORY.md").unwrap();
    for agent in 0..5 {
        assert!(index.contains(&format!("- agent {agent} note")), "{index}");
    }

    let ctx = &m.f.ctx.projects;
    let saved = crate::native_route_extensions::missions::memory_write(ctx, &ws, Some(&project),
        &json!({"action": "memory_file", "name": "topic.md", "content": "- from the screen\n", "expectedVersion": "absent"}))
        .unwrap()
        .unwrap();
    assert_eq!(saved["content"], "- from the screen\n");
    let read = crate::native_route_extensions::missions::memory_read(ctx, &ws, Some(&project),
        &BTreeMap::from([("view".into(), "memory_file".into()), ("name".into(), "topic.md".into())]))
        .unwrap();
    assert_eq!(read["content"], "- from the screen\n", "the screen reads what it saved");
    let stale = crate::native_route_extensions::missions::memory_write(ctx, &ws, Some(&project),
        &json!({"action": "memory_file", "name": "topic.md", "content": "lost", "expectedVersion": "absent"}));
    assert!(stale.is_err(), "a save over a version the owner did not read is refused");
    crate::native_route_extensions::missions::memory_write(ctx, &ws, Some(&project),
        &json!({"action": "memory_delete", "name": "topic.md", "expectedVersion": read["version"]}))
        .unwrap();
    assert!(!m.app_data_folder(&ws).join("topic.md").exists(), "deleted from the app's data");

    assert_eq!(git(&root, &["status", "--porcelain", "--untracked-files=all"]), "", "the repository stays clean");
    assert!(!git(&root, &["status", "--porcelain", "--ignored"]).contains("project-memory"), "not even an ignored memory file");
}

/// F3.18: a repository that already keeps `docs/project-memory/` keeps it:
/// notes and saves go there, nothing is moved or copied to the app's data.
#[test]
fn n10_f3_18_existing_docs_memory_stays_in_place() {
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    let docs = m.root(&ws).join(memory::ROOT);
    std::fs::create_dir_all(&docs).unwrap();
    std::fs::write(docs.join("MEMORY.md"), "# Project memory\n\n- kept\n").unwrap();
    let project = m.open(&ws);
    let said = m.ports.append_memory(&project, "MEMORY.md", "- new").unwrap();
    assert_eq!(said, "docs/project-memory/MEMORY.md");
    assert_eq!(std::fs::read_to_string(docs.join("MEMORY.md")).unwrap(), "# Project memory\n\n- kept\n- new\n");
    let ctx = &m.f.ctx.projects;
    crate::native_route_extensions::missions::memory_write(ctx, &ws, Some(&project),
        &json!({"action": "memory_file", "name": "topic.md", "content": "x", "expectedVersion": "absent"}))
        .unwrap()
        .unwrap();
    assert!(docs.join("topic.md").is_file(), "saved where the memory already was");
    assert!(!ctx.profile_dir.join(memory::APP_DATA_DIR).exists(), "nothing moved to the app's data");
}

/// 1.1.73.4 (Maintainer's probe, 22 Nov 2026): a second project on a folder that
/// keeps `docs/project-memory` got the first project's rules. The oldest
/// project keeps the folder's memory; the newer one has its own.
#[test]
fn a_second_project_on_the_same_folder_has_its_own_memory() {
    let m = Memory::new();
    let ctx = &m.f.ctx.projects;
    let folder = ctx.profile_dir.join("shared-folder");
    let docs = folder.join(memory::ROOT);
    std::fs::create_dir_all(&docs).unwrap();
    std::fs::write(docs.join("rules.md"), "# Owner's rules

- OLD-RULE
").unwrap();
    // As on Maintainer's PC: "Creator" (1 Sep) and the probe "Comparatie-A-22n"
    // (22 Nov) on the same folder. The registry no longer makes a second
    // project on one folder, so the rows are given here.
    let first = m.f.workspace.clone();
    let second = m.workspace("Comparatie-A-22n");
    let shown = folder.display().to_string();
    let rows = vec![
        json!({"id": second, "rootDir": shown.replace('\\', "/"), "createdAt": "2026-11-22T15:37:51.168Z"}),
        json!({"id": first, "rootDir": shown, "createdAt": "2026-09-01T18:42:25.258Z"}),
        json!({"id": "cws_elsewhere", "rootDir": ctx.profile_dir.join("other").display().to_string(), "createdAt": "2026-01-01T00:00:00Z"}),
    ];
    assert_eq!(crate::native_composition::missions::memory_owner_in(&rows, &folder).as_deref(), Some(first.as_str()), "the oldest project owns the folder's memory");
    assert_eq!(crate::native_composition::missions::memory_owner_in(&rows[..1], &folder), None, "one project alone: no owner to pick");
    let root = folder.clone();
    let old = crate::native_composition::missions::coordinator_memory_owned(&ctx.profile_dir, &root, &first, Some(&first));
    assert!(old.block.contains("OLD-RULE"), "the oldest project keeps the folder's memory: {}", old.block);
    let fresh = crate::native_composition::missions::coordinator_memory_owned(&ctx.profile_dir, &root, &second, Some(&first));
    assert!(!fresh.block.contains("OLD-RULE"), "the probe project starts clean: {}", fresh.block);
    assert_ne!(fresh.label, old.label, "its memory is in the app's data");
}

/// 1.1.73.6 (retest 23 Nov): the agents' path (`ShellPorts`) reads projects with
/// the engine's context, bound to no viewer; the plain list dropped every
/// project there, so the probe project's agents read and wrote Creator's memory.
#[test]
fn the_engine_context_still_sees_every_project_on_a_folder() {
    let m = Memory::new();
    let mut engine = m.f.ctx.projects.clone();
    engine.authorization = None;
    engine.owner_id = "engine-not-a-viewer".into();
    let b = m.workspace("Project B");
    assert!(codevalanche_projects::registry::list(&engine).unwrap().is_empty(), "the viewer list hides them here");
    let all: Vec<String> = codevalanche_projects::registry::list_for_folder_owner(&engine).unwrap().iter()
        .filter_map(|row| row["id"].as_str().map(str::to_owned)).collect();
    assert!(all.contains(&m.f.workspace) && all.contains(&b), "{all:?}");
}

/// F3.22: projects A and B, each with its rules: B's coordinator prompt,
/// B's ports and B's Memory screen hold nothing of A's.
#[test]
fn n10_f3_22_project_memory_is_isolated() {
    let m = Memory::new();
    let a = m.f.workspace.clone();
    let b = m.workspace("Project B");
    let (project_a, project_b) = (m.open(&a), m.open(&b));
    m.ports.append_memory(&project_a, "MEMORY.md", "- SECRET-A index").unwrap();
    m.ports.append_memory(&project_a, "rules.md", "- SECRET-A rule").unwrap();
    m.ports.append_memory(&project_b, "rules.md", "- B rule").unwrap();
    assert_ne!(m.app_data_folder(&a), m.app_data_folder(&b));
    for (ws, name) in [(&a, "A"), (&b, "B")] {
        assert!(m.app_data_folder(ws).join("rules.md").is_file() && !m.root(ws).join(memory::ROOT).exists(), "{name}'s memory is its own, in the app's data");
    }

    let profile = &m.f.ctx.projects.profile_dir;
    let prompt_a = crate::native_composition::missions::coordinator_memory(profile, &m.root(&a), &a);
    assert!(prompt_a.block.contains("SECRET-A index"), "A's own prompt has A's memory: {}", prompt_a.block);
    let prompt_b = crate::native_composition::missions::coordinator_memory(profile, &m.root(&b), &b);
    assert!(prompt_b.exists, "B has its memory");
    assert!(!prompt_b.block.contains("SECRET-A") && !prompt_b.label.contains(&a), "{prompt_b:?}");
    assert!(!m.ports.memory_text(&project_b, "rules.md").unwrap().contains("SECRET-A"));
    assert!(m.ports.memory_text(&project_b, "rules.md").unwrap().contains("- B rule"));
    let read = crate::native_route_extensions::missions::memory_read(&m.f.ctx.projects, &b, Some(&project_b),
        &BTreeMap::from([("view".into(), "memory_file".into()), ("name".into(), "rules.md".into())]))
        .unwrap();
    assert!(!read.to_string().contains("SECRET-A"), "{read}");
}

/// RV5 N1: a save on the Memory screen while the Coordinator keeps noting
/// into the same file (memory in the app's data) never overwrites a note:
/// the version check and the write are one step under the memory's lock.
#[test]
fn n10_f3_17c_a_screen_save_never_overwrites_a_note_appended_meanwhile() {
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    let project = m.open(&ws);
    let ctx = &m.f.ctx.projects;
    let file = |name: &str| BTreeMap::from([("view".into(), "memory_file".into()), ("name".into(), name.into())]);
    std::thread::scope(|s| {
        let (ports, project) = (&m.ports, &project);
        s.spawn(move || {
            for n in 0..300 {
                ports.append_memory(project, "MEMORY.md", &format!("- coordinator note {n}")).unwrap();
            }
        });
        let (ws, file) = (&ws, &file);
        s.spawn(move || {
            let mut saved = 0;
            for n in 0..300 {
                let read = crate::native_route_extensions::missions::memory_read(ctx, ws, Some(project), &file("MEMORY.md")).unwrap();
                let content = format!("{}- owner edit {n}\n", read["content"].as_str().unwrap_or_default());
                let save = crate::native_route_extensions::missions::memory_write(ctx, ws, Some(project),
                    &json!({"action": "memory_file", "name": "MEMORY.md", "content": content, "expectedVersion": read["version"]}));
                match save {
                    Ok(_) => saved += 1,
                    Err(error) => assert_eq!(error.code, "projects_memory_version_stale"),
                }
            }
            assert!(saved > 0, "some saves went through");
        });
    });
    let index = m.ports.memory_text(&project, "MEMORY.md").unwrap();
    let lost: Vec<usize> = (0..300).filter(|n| !index.contains(&format!("- coordinator note {n}\n"))).collect();
    assert!(lost.is_empty(), "notes lost under a save: {lost:?}");
}

/// RV5 N2: a memory file the owner deletes on the Memory screen (memory in
/// the app's data) is kept, not removed: its text is in the base's
/// `deleted/` folder, outside the memory the screen and prompt show.
#[test]
fn n10_f3_17d_a_screen_delete_is_kept_not_removed() {
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    let project = m.open(&ws);
    let ctx = &m.f.ctx.projects;
    let write = |body: Value| crate::native_route_extensions::missions::memory_write(ctx, &ws, Some(&project), &body).unwrap();
    let saved = write(json!({"action": "memory_file", "name": "decisions.md", "content": "- keep me\n", "expectedVersion": "absent"})).unwrap();
    write(json!({"action": "memory_delete", "name": "decisions.md", "expectedVersion": saved["version"]}));
    let folder = m.app_data_folder(&ws);
    assert!(!folder.join("decisions.md").exists(), "gone from the memory");
    let base = folder.parent().unwrap().parent().unwrap();
    let kept: Vec<String> = std::fs::read_dir(base.join("deleted"))
        .map(|d| d.flatten().filter_map(|e| std::fs::read_to_string(e.path()).ok()).collect())
        .unwrap_or_default();
    assert_eq!(kept, ["- keep me\n"], "the deleted text can be brought back");
}

/// The same pattern as the other memory ports: taking an entry out (a
/// replaced rule) works on the memory where it lives, the app's data too.
#[test]
fn n10_f3_17e_an_entry_is_taken_out_where_the_memory_lives() {
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    let project = m.open(&ws);
    m.ports.append_memory(&project, "rules.md", "- old rule").unwrap();
    m.ports.append_memory(&project, "rules.md", "- kept rule").unwrap();
    m.ports.remove_memory_entry(&project, "rules.md", "- old rule").unwrap();
    let rules = std::fs::read_to_string(m.app_data_folder(&ws).join("rules.md")).unwrap();
    assert!(!rules.contains("- old rule") && rules.contains("- kept rule"), "{rules}");
}

/// 1.1.73.9 (retest 23 Nov, project R4 on the Creator folder): the engine's
/// context belongs to no account, so it saw no other project on the folder and
/// the probe's agents-log lines went into the folder's (Creator's) memory while
/// the Memory screen showed none. The project's account decides the owner.
#[test]
fn a_second_projects_agents_log_never_reaches_the_folder_memory_from_the_engine() {
    let m = Memory::new();
    let first = m.f.workspace.clone();
    let second = m.workspace("Comparatie-A-23n-R4");
    let project = m.open(&second);
    // The engine's base context, as the app builds it: another tenant than the
    // owner's account, which holds the projects.
    let mut engine = m.f.ctx.projects.clone();
    engine.tenant_id = "engine-base".into();
    engine.owner_id = "engine-not-a-viewer".into();
    let ids = |ctx: &codevalanche_projects::ProjectsContext| -> Vec<String> {
        registry::list_for_folder_owner(ctx).unwrap_or_default().iter().filter_map(|row| row["id"].as_str().map(str::to_owned)).collect()
    };
    assert!(ids(&engine).is_empty(), "the engine's own context lists none of the owner's projects");
    let ports = ShellPorts::new(m.ports.runtime.clone(), engine);
    let listed = ids(&ports.memory_owner_context(&project));
    assert!(listed.contains(&first) && listed.contains(&second), "the owner is picked among the account's projects: {listed:?}");
    // And the pick itself, on rows like Maintainer's (Creator 1 Sep, R4 23 Nov).
    let folder = m.root(&first);
    let rows = vec![
        json!({"id": second, "rootDir": folder.display().to_string(), "createdAt": "2026-11-23T11:41:34.670Z"}),
        json!({"id": first, "rootDir": folder.display().to_string(), "createdAt": "2026-09-01T18:42:25.258Z"}),
    ];
    let owner = crate::native_composition::missions::memory_owner_in(&rows, &folder);
    assert_eq!(owner.as_deref(), Some(first.as_str()));
    let r4 = memory::base_for_owner(&folder, &m.f.ctx.projects.profile_dir, &second, owner.as_deref());
    assert_ne!(r4, folder, "R4's agents-log goes to its own memory, not the folder's");
}

/// 1.1.73.9 (retest P5): a coordinator message taken into an agent's running
/// turn is a row in that agent's own chat, written once.
#[test]
fn a_delivered_coordinator_message_is_saved_in_the_agents_chat() {
    use codevalanche_missions::engine::Ports;
    let m = Memory::new();
    let project = m.open(&m.f.workspace.clone());
    let chat = m.ports.create_conversation(&project, "Agent P5", "agent-p5").unwrap();
    for _ in 0..2 {
        m.ports.post_in(&project, &chat, "missions-delivered:run_1:intent_1", "partea ta: P5").unwrap();
    }
    let store = codevalanche_conversations::Context::new(m.ports.context(&project, "req_test").projects);
    let rows = codevalanche_conversations::messages::list(&store, &project.workspace_id, &chat).unwrap();
    let kept: Vec<_> = rows.iter().filter(|r| r.id == "missions-delivered:run_1:intent_1").collect();
    assert_eq!(kept.len(), 1, "one row, however often it is written");
    assert!(serde_json::to_value(kept[0]).unwrap()["body"].as_str().unwrap().contains("partea ta: P5"));
}
