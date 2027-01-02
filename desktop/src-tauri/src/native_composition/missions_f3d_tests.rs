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
    let index = m.ports.memory_text(&project, "MEMORY.md").unwrap().unwrap();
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
    let prompt_a = crate::native_composition::missions::coordinator_memory_owned(profile, &m.root(&a), &a, None);
    assert!(prompt_a.block.contains("SECRET-A index"), "A's own prompt has A's memory: {}", prompt_a.block);
    let prompt_b = crate::native_composition::missions::coordinator_memory_owned(profile, &m.root(&b), &b, None);
    assert!(prompt_b.exists, "B has its memory");
    assert!(!prompt_b.block.contains("SECRET-A") && !prompt_b.label.contains(&a), "{prompt_b:?}");
    assert!(!m.ports.memory_text(&project_b, "rules.md").unwrap().unwrap().contains("SECRET-A"));
    assert!(m.ports.memory_text(&project_b, "rules.md").unwrap().unwrap().contains("- B rule"));
    let read = crate::native_route_extensions::missions::memory_read(&m.f.ctx.projects, &b, Some(&project_b),
        &BTreeMap::from([("view".into(), "memory_file".into()), ("name".into(), "rules.md".into())]))
        .unwrap();
    assert!(!read.to_string().contains("SECRET-A"), "{read}");
}

/// F08: rules that are there and cannot be read are an error for whoever
/// starts an agent, never "the owner has no rules".
#[test]
fn rules_that_cannot_be_read_are_not_taken_for_none() {
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    let project = m.open(&ws);
    assert_eq!(m.ports.memory_text(&project, "no-such-file.md").unwrap(), None);
    std::fs::write(m.app_data_folder(&ws).join("rules.md"), b"- Never deploy \xff\n").unwrap();
    assert_eq!(m.ports.memory_text(&project, "rules.md").unwrap_err().code, "missions_memory_unreadable");
    assert!(m.ports.memory_files(&project).contains(&"rules.md".to_owned()));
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
    let index = m.ports.memory_text(&project, "MEMORY.md").unwrap().unwrap();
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

/// F08: over the real ports and Memory routes, a project whose folder was moved says what was
/// found and what is missing; a file deleted in the app is not missing, and the owner's
/// "OK" ends it.
#[test]
fn a_moved_project_folder_says_what_memory_was_found_and_what_is_missing() {
    use crate::native_route_extensions::missions::{memory_read, memory_write};
    let m = Memory::new();
    let ws = m.f.workspace.clone();
    let ctx = &m.f.ctx.projects;
    let from = ctx.profile_dir.join("moved-before");
    let docs = from.join(memory::ROOT);
    std::fs::create_dir_all(&docs).unwrap();
    std::fs::write(docs.join("MEMORY.md"), "# Project memory\n\n- kept\n").unwrap();
    let made = registry::read_manifest(ctx, &ws).unwrap();
    let set_root = |root: &Path| {
        let mut manifest = made.clone();
        manifest["rootDir"] = json!(root);
        let kept = ctx.workspace_dir(&ws).unwrap().join(".creator");
        let pointer = json!({"schemaVersion": 2, "rootDir": root, "rootIdentity": registry::capture_folder_identity(root).unwrap()});
        std::fs::write(kept.join("workspace-root.json"), pointer.to_string()).unwrap();
        std::fs::write(kept.join("workspace.json"), manifest.to_string()).unwrap();
    };
    set_root(&from);
    let conversation = Fn4RunConversations.create(&m.f.ctx, &ws, None).unwrap();
    let project = m.missions.open_coordinator(&ws, &ctx.tenant_id, &ctx.owner_id, &conversation).unwrap();
    let view = || memory_read(ctx, &ws, Some(&project), &BTreeMap::from([("view".into(), "memory".into())])).unwrap();
    let write = |body: Value| memory_write(ctx, &ws, Some(&project), &body).unwrap();
    m.ports.append_memory(&project, "decisions.md", "- SQLite").unwrap();
    let saved = write(json!({"action": "memory_file", "name": "old.md", "content": "x", "expectedVersion": "absent"})).unwrap();
    write(json!({"action": "memory_delete", "name": "old.md", "expectedVersion": saved["version"]}));
    assert_eq!(view()["seen"], Value::Null, "nothing moved, and the deleted file is not missing");

    let to = ctx.profile_dir.join("moved-after");
    std::fs::rename(&from, &to).unwrap();
    std::fs::remove_file(to.join(memory::ROOT).join("decisions.md")).unwrap();
    set_root(&to);
    m.ports.append_memory(&project, "agents-log.md", "- a turn after the move").unwrap();
    let told = view()["seen"].clone();
    assert_eq!((&told["moved"], &told["missing"], &told["changed"]), (&json!("project"), &json!(["decisions.md"]), &json!([])));
    assert_eq!(told["found"][0], "MEMORY.md", "the app's own line after the move is no difference: {told}");
    assert_eq!(write(json!({"action": "memory_seen", "version": told["version"]})), Some(Value::Null));
    assert_eq!(view()["seen"], Value::Null);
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

fn record_wake_turn(f: &Fixture, runtime: &NativeRuntime, chat: &str, run: &str, input: &Value) {
    let scope = Fn4RunConversations.read_scope(&f.ctx, &f.workspace, Some(chat), None).unwrap();
    let append = |kind: &str, payload: Value| {
        runtime.store.append(run, kind, &payload, &f.ctx.now).unwrap();
    };
    append("run.started", json!({"actor":{"id":scope.actor_id,"kind":"local_user"},
        "workspace":scope.workspace(),"permissionSnapshot":[],"engine":{"modelChoice":input["modelChoice"]}}));
    append("tool.requested", json!({"toolCallId":"tool_wake","capabilityId":"external_agent.run",
        "providerId":"external-agent","input":input,"cancelPolicy":"boundary_only"}));
    append("tool.resolved", json!({"toolCallId":"tool_wake","capabilityId":"external_agent.run",
        "providerId":"external-agent","output":{"summary":"Done"}}));
    append("run.finished", json!({"reason":"completed"}));
}

fn wake_input(connection: &str, model: &str, level: &str) -> Value {
    json!({"selectedModelId":format!("anthropic-cli:{model}"),"mode":"write",
        "modelChoice":{"connectionId":connection,"driverId":"anthropic-cli","modelId":model,"harnessId":"claude-code"},
        "nativePermission":{"contractId":"claude-code","value":level,"native":{"permissionMode":level}}})
}

#[test]
fn wake_delivery_respects_the_current_conversation_policy() {
    use crate::native_composition::agents_tools_wake::{owner_key, ShellWakePorts};
    use codevalanche_agent_runtime::{peers::service::wake_template, wakes::scheduler::{Outcome, WakePorts}, workspace::{queue_dispatch, queue_tick, queue_transport}};

    let Memory { f, ports, .. } = Memory::new();
    let runtime = ports.runtime.as_ref();
    let ctx = &f.ctx.projects;
    let create = || Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let chat = create();
    let key = owner_key(&ctx.tenant_id, &ctx.owner_id);
    let contexts = std::collections::HashMap::from([(key.clone(), ctx.clone())]);
    let wakes = ShellWakePorts { contexts: &contexts, user_data: None, owner: Some(runtime) };
    let old = wake_input("previous", "claude-sonnet", "bypassPermissions");
    let mut current = wake_input("current", "claude-opus", "default");
    current["reasoningEffort"] = json!("high");
    let record = |id: &str, input: &Value| record_wake_turn(&f, runtime, &chat, id, input);
    record("run_source", &old);
    let saved = wake_template(&json!({"toolCalls":[{"capabilityId":"external_agent.run","input":old}]})).unwrap();
    let mut entry = json!({"kind":"monitor","id":"wake_0123456789abcdef","ownerKey":key,"workspaceId":f.workspace,
        "conversationId":chat,"workspaceRoot":f.manifest["rootDir"],"template":saved,"monitor":{"batch":"a1"}});
    // Equal timestamps: journal order decides, within this conversation only.
    record("run_current", &current);
    record_wake_turn(&f, runtime, &create(), "run_other", &old);
    let read = || queue::read(ctx, &f.manifest, &chat).unwrap();
    assert_eq!(wakes.deliver(&entry, "First line", "monitor_line"), Outcome::Delivered);
    let first = read();
    assert_eq!(first["rows"].as_array().unwrap().len(), 1);
    let request = queue_dispatch::prepare_dispatch(&first["rows"][0]).unwrap();
    assert_eq!(request["nativePermission"], current["nativePermission"]);
    assert_eq!(request["modelChoice"], current["modelChoice"]);
    assert_eq!(request["modelId"], current["selectedModelId"]);
    assert_eq!(request["reasoningEffort"], "high");

    let input = queue_tick::run_input(&request, &json!({"claimId":"claim-wake"}), &f.manifest["rootDir"], &f.workspace, &chat);
    let body = queue_transport::input_body(&input, "run_woken", "req_wake").unwrap();
    assert_eq!(body["toolInput"]["nativePermission"], current["nativePermission"]);
    assert_eq!(body["toolInput"]["modelChoice"], current["modelChoice"]);
    assert_eq!(body["toolInput"]["selectedModelId"], current["selectedModelId"]);
    assert_eq!(body["toolInput"]["reasoningEffort"], "high");

    // A new batch is a new decision. An older queued row must not start unchanged.
    let plan = wake_input("current", "claude-opus", "plan");
    record("run_plan", &plan);
    let claim = json!({"kind":"claim","conversationId":chat,"rowId":first["rows"][0]["rowId"],
        "expectedGeneration":first["queueGeneration"],"expectedSequence":first["sequence"],
        "claimId":"claim-wake","claimantId":"studio","idempotencyKey":"claim-wake"});
    assert_eq!(queue::apply(ctx, &f.manifest, &chat, &claim, runtime).unwrap_err().message, "head_not_claimable");
    assert_eq!(read()["claims"], json!([]));
    entry["monitor"]["batch"] = json!("a2");
    assert_eq!(wakes.deliver(&entry, "Next line", "monitor_line"), Outcome::Delivered);
    assert_eq!(queue_dispatch::prepare_dispatch(&read()["rows"][1]).unwrap()["nativePermission"], plan["nativePermission"]);

    // A timer cannot gain the wider access of a later owner message.
    record("run_wider", &old);
    let timer = json!({"kind":"timer","id":"wake_123456789abcdef0","ownerKey":key,"workspaceId":f.workspace,
        "conversationId":chat,"workspaceRoot":f.manifest["rootDir"],"dueAt":"2026-10-29T10:01:00.000Z",
        "template":wake_template(&json!({"toolCalls":[{"capabilityId":"external_agent.run","input":current}]})).unwrap()});
    assert_eq!(wakes.deliver(&timer, "Timer due", "timer"), Outcome::Delivered);
    let request = queue_dispatch::prepare_dispatch(&read()["rows"][2]).unwrap();
    assert_eq!(request["modelChoice"], old["modelChoice"]);
    assert_eq!(request["nativePermission"], current["nativePermission"]);
    let other_harness = json!({"selectedModelId":"codex:example","mode":"write",
        "modelChoice":{"connectionId":"other","driverId":"codex","modelId":"example","harnessId":"codex"},
        "nativePermission":{"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}}});
    record("run_switch", &other_harness);
    entry["monitor"]["batch"] = json!("switch");
    assert_eq!(wakes.deliver(&entry, "Changed harness", "monitor_line"), Outcome::Retry);
    record("run_incomplete", &json!({}));
    entry["monitor"]["batch"] = json!("a3");
    assert_eq!(wakes.deliver(&entry, "Last line", "monitor_line"), Outcome::Retry);
    assert_eq!(read()["rows"].as_array().unwrap().len(), 3);

    // The very same row is claimable when the selection matches again.
    record("run_restored", &current);
    let mut again = claim;
    again["expectedSequence"] = read()["sequence"].clone();
    queue::apply(ctx, &f.manifest, &chat, &again, runtime).unwrap();
    assert_eq!(read()["claims"][0]["snapshotSha256"], first["rows"][0]["snapshotSha256"]);
}

#[test]
fn wake_delivery_respects_the_current_conversation_policy_without_confirmed_permission() {
    use crate::native_composition::agents_tools_wake::{owner_key, ShellWakePorts};
    use codevalanche_agent_runtime::{peers::service::wake_template, wakes::scheduler::{Outcome, WakePorts}};

    let Memory { f, ports, .. } = Memory::new();
    let runtime = ports.runtime.as_ref();
    let ctx = &f.ctx.projects;
    let chat = Fn4RunConversations.create(&f.ctx, &f.workspace, None).unwrap();
    let key = owner_key(&ctx.tenant_id, &ctx.owner_id);
    let contexts = std::collections::HashMap::from([(key.clone(), ctx.clone())]);
    let wakes = ShellWakePorts { contexts: &contexts, user_data: None, owner: Some(runtime) };
    let input = wake_input("current", "claude-sonnet", "default");
    record_wake_turn(&f, runtime, &chat, "run_confirmed", &input);
    let template = wake_template(&json!({"toolCalls":[{"capabilityId":"external_agent.run","input":input}]})).unwrap();
    let mut entry = json!({"kind":"monitor","id":"wake_0123456789abcdef","ownerKey":key,"workspaceId":f.workspace,
        "conversationId":chat,"workspaceRoot":f.manifest["rootDir"],"template":template,"monitor":{"batch":"first"}});
    assert_eq!(wakes.deliver(&entry, "First line", "monitor_line"), Outcome::Delivered);
    let read = || queue::read(ctx, &f.manifest, &chat).unwrap();
    let first = read();
    assert_eq!(first["rows"].as_array().unwrap().len(), 1);
    // Keep the model and connection. Only the current permission is missing.
    let mut missing = input.clone();
    missing.as_object_mut().unwrap().remove("nativePermission");
    record_wake_turn(&f, runtime, &chat, "run_missing_permission", &missing);
    let claim = json!({"kind":"claim","conversationId":chat,"rowId":first["rows"][0]["rowId"],
        "expectedGeneration":first["queueGeneration"],"expectedSequence":first["sequence"],
        "claimId":"claim-missing","claimantId":"studio","idempotencyKey":"claim-missing"});
    let attempt = queue::apply(ctx, &f.manifest, &chat, &claim, runtime);
    entry["monitor"]["batch"] = json!("next");
    let outcome = wakes.deliver(&entry, "Next line", "monitor_line");
    assert_eq!(read()["claims"], json!([]));
    assert_eq!(attempt.unwrap_err().message, "head_not_claimable");
    assert_eq!(outcome, Outcome::Retry);
    assert_eq!(read()["rows"], first["rows"]);
    // A legacy entry without an access snapshot cannot borrow current access.
    record_wake_turn(&f, runtime, &chat, "run_current_again", &input);
    entry["template"].as_object_mut().unwrap().remove("nativePermission");
    entry["monitor"]["batch"] = json!("legacy");
    assert_eq!(wakes.deliver(&entry, "Legacy line", "monitor_line"), Outcome::Retry);
    assert_eq!(read()["rows"], first["rows"]);
    assert_eq!(read()["claims"], json!([]));
}

/// F04-D1: over the real engine, runtime, queue and wake store: a paused
/// project starts no turn from an agent's timer or another agent's message,
/// loses none, and Resume asks for them at once.
#[test]
fn f04_a_paused_project_keeps_timers_and_peer_messages_until_resume() {
    use crate::native_composition::agents_tools_wake::{owner_key, ShellWakePorts};
    use codevalanche_agent_runtime::{peers::turn, wakes::scheduler::{Outcome, WakePorts}, workspace::{queue, queue_tick}};
    use std::sync::atomic::{AtomicUsize, Ordering};
    let Memory { f, ports, missions } = Memory::new();
    let missions = Arc::new(missions);
    let runtime = ports.runtime.clone();
    let engine = missions.clone();
    runtime.set_automatic_hold(Box::new(move |workspace, conversation| engine.automatic_turn_hold(workspace, conversation).ok()));
    let ctx = f.ctx.projects.clone();
    let ws = f.workspace.clone();
    let project = missions.open_coordinator(&ws, &ctx.tenant_id, &ctx.owner_id, &crate::native_composition::missions::coordinator_conversation(&ws)).unwrap();
    let chat = ports.create_conversation(&project, "Agent F04", "agent-f04").unwrap();
    let manifest = registry::read_manifest(&ctx, &ws).unwrap();
    let template = json!({"modelId":"claude-sonnet","reasoningEffort":null,"mode":"write",
        "modelChoice":{"connectionId":"a","driverId":"anthropic-cli","modelId":"claude-sonnet","harnessId":"claude-code"}});
    let key = owner_key(&ctx.tenant_id, &ctx.owner_id);
    let contexts = std::collections::HashMap::from([(key.clone(), ctx.clone())]);
    let wakes = ShellWakePorts { contexts: &contexts, user_data: None, owner: Some(runtime.as_ref()) };
    let input = wake_input("a", "claude-sonnet", "default");
    record_wake_turn(&f, &runtime, &chat, "run_before_pause", &input);
    let mut timer = json!({"id":"wake_0123456789abcdef","kind":"timer","ownerKey":key,"workspaceId":ws,"conversationId":chat,"template":template});
    timer["template"]["nativePermission"] = input["nativePermission"].clone();
    let peer = |id: &str| {
        let payload = turn::payload(&template, &format!("peer_{id}"), &chat, "Use the new token.", &ctx.now);
        turn::enqueue(&ctx, &manifest, &chat, &payload, &format!("peer-message:{id}"), turn::PEER_ACTOR, runtime.as_ref()).unwrap()
    };
    let claim = |id: &str| {
        let now = queue::read(&ctx, &manifest, &chat).unwrap();
        let intent = json!({"kind":"claim","claimantId":"studio","claimId":id,"rowId":now["rows"][0]["rowId"],"idempotencyKey":id,
            "expectedGeneration":now["queueGeneration"],"expectedSequence":now["sequence"]});
        queue::apply(&ctx, &manifest, &chat, &intent, runtime.as_ref()).map(|_| ()).map_err(|error| error.message)
    };
    static ASKED: AtomicUsize = AtomicUsize::new(0);
    queue_tick::set_settle_wake_requester(Arc::new(|| { ASKED.fetch_add(1, Ordering::SeqCst); }));

    peer("before");
    missions.pause_project(&ws).unwrap();
    assert_eq!(wakes.deliver(&timer, "due", "timer"), Outcome::Waits);
    peer("during");
    assert_eq!(queue::read(&ctx, &manifest, &chat).unwrap()["rows"].as_array().unwrap().len(), 2, "the messages are kept");
    assert_eq!(claim("studio_1"), Err("head_not_claimable".to_owned()));
    queue_tick::await_settle_wake();
    let asked = ASKED.load(Ordering::SeqCst);

    missions.resume_project(&ws, &[]).unwrap();
    queue_tick::await_settle_wake();
    assert!(ASKED.load(Ordering::SeqCst) > asked, "Resume looks at what waited now");
    assert_eq!(claim("studio_2"), Ok(()));
    assert_eq!(wakes.deliver(&timer, "due", "timer"), Outcome::Delivered);
}

/// A9: the queue as a Stop leaves it, over the real engine, runtime, ledger and
/// wakeup. Only the start of a run is counted instead of made.
mod stopped_queue {
    use super::*;
    use crate::native_composition::agents_queue::Fn4QueueDrafts;
    use codevalanche_agent_runtime::{peers::turn, workspace::{ports::{DraftConversationOwner, QueueRunOwner}, queue, queue_tick::{self, QueueTickPorts}}};
    use codevalanche_projects::{ProjectsContext, ProjectsResult};
    use std::sync::Mutex;

    struct Tick {
        runtime: Arc<NativeRuntime>,
        chat: String,
        started: Mutex<Vec<String>>,
    }
    impl QueueTickPorts for Tick {
        fn queue_owner(&self) -> Arc<dyn QueueRunOwner> {
            self.runtime.clone()
        }
        fn conversations(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Vec<String>> {
            Ok(vec![self.chat.clone()])
        }
        fn drafts(&self) -> Arc<dyn DraftConversationOwner> {
            Arc::new(Fn4QueueDrafts)
        }
        fn run_worker_active(&self, _: &str) -> bool {
            false
        }
        fn start(&self, _: &ProjectsContext, input: &Value) -> Option<String> {
            self.started.lock().unwrap().push(input["prompt"].as_str().unwrap_or("").to_owned());
            None
        }
        fn input(&self, _: &ProjectsContext, _: &str, _: &Value) -> bool {
            true
        }
        fn run(&self, _: &ProjectsContext, _: &str, requested: &dyn Fn()) -> bool {
            requested();
            true
        }
        fn clock(&self) -> queue_tick::Clock {
            Arc::new(|| "2026-12-24T08:00:00.000Z".to_owned())
        }
    }

    struct Place {
        f: Fixture,
        ports: Arc<ShellPorts>,
        missions: Arc<Missions>,
        manifest: Value,
        tick: Arc<Tick>,
    }
    impl Place {
        fn new() -> Self {
            let Memory { f, ports, missions } = Memory::new();
            let missions = Arc::new(missions);
            let engine = missions.clone();
            ports.runtime.set_automatic_hold(Box::new(move |workspace, conversation| engine.automatic_turn_hold(workspace, conversation).ok()));
            let p = &f.ctx.projects;
            let project = missions.open_coordinator(&f.workspace, &p.tenant_id, &p.owner_id, &crate::native_composition::missions::coordinator_conversation(&f.workspace)).unwrap();
            let chat = ports.create_conversation(&project, "Agent A9", "agent-a9").unwrap();
            let manifest = registry::read_manifest(&f.ctx.projects, &f.workspace).unwrap();
            let tick = Arc::new(Tick { runtime: ports.runtime.clone(), chat, started: Mutex::default() });
            Place { f, ports, missions, manifest, tick }
        }
        fn ctx(&self) -> &ProjectsContext {
            &self.f.ctx.projects
        }
        fn now(&self) -> Value {
            queue::read(self.ctx(), &self.manifest, &self.tick.chat).unwrap()
        }
        fn apply(&self, mut intent: Value) {
            let now = self.now();
            intent["conversationId"] = json!(self.tick.chat);
            intent["expectedGeneration"] = now["queueGeneration"].clone();
            intent["expectedSequence"] = now["sequence"].clone();
            queue::apply(self.ctx(), &self.manifest, &self.tick.chat, &intent, self.ports.runtime.as_ref()).unwrap();
        }
        fn payload(&self, id: &str) -> Value {
            let template = json!({"modelId":"opaque/model","reasoningEffort":null,"mode":"write",
                "modelChoice":{"connectionId":"conn","driverId":"gemini","modelId":"opaque/model","harnessId":"gemini-cli"}});
            turn::payload(&template, id, &self.tick.chat, id, &self.ctx().now)
        }
        fn from_an_agent(&self, id: &str) {
            turn::enqueue(self.ctx(), &self.manifest, &self.tick.chat, &self.payload(id), &format!("peer-message:{id}"), turn::PEER_ACTOR, self.ports.runtime.as_ref()).unwrap();
        }
        fn from_the_owner(&self, id: &str) {
            self.apply(json!({"kind":"enqueue","idempotencyKey":format!("owner-{id}"),"priority":"back","payload":self.payload(id)}));
        }
        fn stop(&self) {
            self.apply(json!({"kind":"pause","idempotencyKey":format!("stop-{}", self.now()["sequence"])}));
        }
        /// One wakeup; the prompts it started.
        fn wake(&self) -> Vec<String> {
            let (done, answered) = std::sync::mpsc::channel();
            queue_tick::tick(self.ctx(), self.tick.clone(), "123e4567-e89b-12d3-a456-426614174000", self.tick.clock(),
                Box::new(move |result: Result<Value, &'static str>| { let _ = done.send(result.is_ok()); }));
            assert!(answered.recv_timeout(std::time::Duration::from_secs(30)).unwrap(), "the wakeup answers");
            queue_tick::await_settle_wake();
            std::mem::take(&mut self.tick.started.lock().unwrap())
        }
        /// The project's state cannot be read while `f` runs, then it can again.
        fn unreadable<T>(&self, f: impl FnOnce() -> T) -> T {
            let sql = |statement: &'static str| self.missions.store.transaction(move |conn, _| Ok(conn.execute_batch(statement)?)).unwrap();
            sql("ALTER TABLE missions_watch_state RENAME TO unreadable");
            assert!(self.missions.store.pause_of(&self.f.workspace).is_err(), "the read fails");
            let out = f();
            sql("ALTER TABLE unreadable RENAME TO missions_watch_state");
            self.missions.store.pause_of(&self.f.workspace).expect("it reads again");
            out
        }
    }

    #[test]
    fn a9_a_read_that_failed_once_is_not_the_owners_leave_to_go_on_after_stop() {
        for owners in [false, true] {
            let place = Place::new();
            place.from_an_agent("from an agent");
            if owners {
                place.from_the_owner("mine");
            }
            place.stop();
            assert_eq!(place.wake(), Vec::<String>::new(), "control: every read works");
            assert_eq!(place.unreadable(|| place.wake()), Vec::<String>::new());
            for _ in 0..2 {
                assert_eq!(place.wake(), Vec::<String>::new(), "nobody asked to go on (owner's message too: {owners})");
            }
            // Something else changes in the project.
            place.ports.runtime.release_ended_holds(&place.f.workspace);
            assert_eq!(place.wake(), Vec::<String>::new());
            assert_eq!(place.now()["dispatchPauseReason"], "stopped");
        }
    }

    #[test]
    fn a9_a_read_that_fails_at_the_stop_itself_starts_nothing_later() {
        let place = Place::new();
        place.from_an_agent("from an agent");
        place.unreadable(|| place.stop());
        assert_eq!(place.wake(), Vec::<String>::new());
        assert_eq!(place.now()["dispatchPauseReason"], "stopped");
    }

    #[test]
    fn a9_the_owners_resume_still_lets_the_agents_messages_go_after_a_failed_read() {
        let place = Place::new();
        let ws = place.f.workspace.clone();
        place.from_an_agent("from an agent");
        place.missions.pause_project(&ws).unwrap();
        place.stop();
        assert_eq!(place.wake(), Vec::<String>::new());
        assert_eq!(place.unreadable(|| place.wake()), Vec::<String>::new());
        assert_eq!(place.wake(), Vec::<String>::new(), "still paused");
        place.missions.resume_project(&ws, &[]).unwrap();
        assert_eq!(place.wake(), ["from an agent"]);
    }

    /// A pause that ended with nothing left in line answers for no later Stop.
    #[test]
    fn a9_a_resume_from_before_the_stop_does_not_undo_it() {
        let place = Place::new();
        let ws = place.f.workspace.clone();
        place.from_an_agent("old");
        place.missions.pause_project(&ws).unwrap();
        assert_eq!(place.wake(), Vec::<String>::new());
        place.apply(json!({"kind":"clear","idempotencyKey":"clear-1"}));
        place.missions.resume_project(&ws, &[]).unwrap();
        assert_eq!(place.wake(), Vec::<String>::new());
        place.from_an_agent("new");
        place.stop();
        assert_eq!(place.wake(), Vec::<String>::new());
        assert_eq!(place.now()["dispatchPauseReason"], "stopped");
    }
}
