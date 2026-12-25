//! The wake-up service over the shell's real stores: the private store and
//! its row check, the monitor's path judged on real paths, a delivery as an
//! `enqueue` on the conversation's prompt queue (FN-4 and the queue real, the
//! queue owner a double) and FN-4's liveness; the run's host and its binding.
use super::*;
use codevalanche_agent_runtime::workspace::{
    ports::{self, ClaimRecoveryEvidence, QueueRunStatus, Scope},
    queue,
};
use codevalanche_projects::ProjectsResult;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    sync::atomic::{AtomicUsize, Ordering},
};

#[derive(Default)]
struct Owner {
    wakes: AtomicUsize,
    held: std::sync::atomic::AtomicBool,
}
struct Guard;
impl ports::QueueAdmissionGuard for Guard {}
impl ports::QueueRunOwner for Owner {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn ports::QueueAdmissionGuard + 'a>> {
        Ok(Box::new(Guard))
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(QueueRunStatus::Unknown)
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn wake(&self, _: &Scope<'_>) {
        self.wakes.fetch_add(1, Ordering::SeqCst);
    }
    fn current_wake_template(&self, _: &Scope<'_>, saved: &Value) -> Option<Value> {
        Some(saved.clone())
    }
    fn holds_automatic(&self, _: &Scope<'_>) -> bool {
        self.held.load(Ordering::SeqCst)
    }
}

struct Runs(RefCell<HashMap<String, Value>>);
impl RunStates for Runs {
    fn state(&self, run_id: &str) -> Value {
        self.0.borrow().get(run_id).cloned().unwrap_or_else(|| json!({"runId":run_id,"degradedEvents":[]}))
    }
    fn started(&self, _: &str) -> Vec<String> {
        self.0.borrow().keys().cloned().collect()
    }
}

fn run_state(run_id: &str, actor: &str, workspace: &str, conversation: &str, root: &str) -> Value {
    json!({"runId":run_id,"actor":{"id":actor},"workspace":{"id":workspace,"conversationId":conversation,"rootRef":format!("local:{root}")},
        "status":"running","degradedEvents":[],"engine":{"selectedModelId":"anthropic-cli:claude-sonnet","modelChoice":{"harnessId":"claude-code"}},
        "startedAt":"2026-10-30T12:00:00.000Z","toolCalls":[{"capabilityId":"external_agent.run","input":{"selectedModelId":"anthropic-cli:claude-sonnet",
        "modelChoice":{"driverId":"anthropic-cli","connectionId":"a","harnessId":"claude-code","modelId":"claude-sonnet"},"mode":"write"}}]})
}

fn temp_root() -> tempfile::TempDir {
    let base = std::env::var_os("FN3_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.fn3-tools/test-profiles"));
    std::fs::create_dir_all(&base).unwrap();
    tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap()
}

fn projects(temp: &Path) -> ProjectsContext {
    let ctx = ProjectsContext {
        storage_root: temp.join("workspaces"),
        profile_dir: temp.join("profile"),
        home_dir: temp.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-30T12:00:00.000Z".into(),
        authorization: None,
    };
    for dir in [&ctx.storage_root, &ctx.profile_dir, &ctx.home_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    ctx
}

#[test]
fn the_owner_key_is_nodes_json_pair() {
    assert_eq!(owner_key("local-dev", "local-user"), r#"["local-dev","local-user"]"#);
    assert_eq!(owner_key("t\"x", "u"), r#"["t\"x","u"]"#);
    // No profile reads no kill switch: both on.
    let on = features(None);
    assert!(on.wake_tool && on.process_monitor);
}

#[test]
fn a_monitored_file_is_judged_on_real_paths_inside_the_project() {
    let temp = temp_root();
    let root = temp.path().join("project");
    std::fs::create_dir_all(root.join("logs")).unwrap();
    std::fs::write(root.join("logs/app.log"), "x").unwrap();
    let real_root = root.canonicalize().unwrap();
    let r = root.to_string_lossy().into_owned();
    let inside = |file: &str| resolve_inside(&r, file);
    assert_eq!(inside("logs/app.log").as_deref(), Some(real_root.join("logs/app.log").to_str().unwrap()));
    // Not there yet: judged by its nearest existing parent.
    assert_eq!(inside("build/out/next.log").as_deref(), Some(real_root.join("build/out/next.log").to_str().unwrap()));
    assert_eq!(inside(&real_root.join("logs/app.log").to_string_lossy()).as_deref(), Some(real_root.join("logs/app.log").to_str().unwrap()));
    assert_eq!(inside("../outside.log"), None);
    assert_eq!(inside("logs/../../outside.log"), None);
    assert_eq!(inside(&temp.path().join("outside.log").to_string_lossy()), None);
    assert_eq!(inside("."), None, "the project itself is not a file to watch");
    assert_eq!(resolve_inside("relative/root", "a.log"), None);
    #[cfg(unix)]
    {
        std::fs::create_dir_all(temp.path().join("elsewhere")).unwrap();
        std::os::unix::fs::symlink(temp.path().join("elsewhere"), root.join("linked")).unwrap();
        assert_eq!(inside("linked/secret.log"), None, "a link inside the project cannot point the monitor outside it");
    }
}

#[test]
fn the_store_is_private_keeps_only_whole_rows_and_round_trips_what_the_scheduler_saved() {
    let temp = temp_root();
    let profile = temp.path().join("profile");
    let contexts = HashMap::new();
    let ports = ShellWakePorts { contexts: &contexts, user_data: Some(&profile), owner: None };
    // No file yet: nothing saved. A damaged file is a load failure (the
    // scheduler retries), never an empty list it would then overwrite.
    assert_eq!(ports.load(), Ok(vec![]));
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(profile.join(STORE_FILE), "{not json").unwrap();
    assert_eq!(ports.load(), Err(()));

    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let project_text = project.canonicalize().unwrap().to_string_lossy().into_owned();
    let binding = Binding { owner_key: owner_key("local-dev", "local-user"), workspace_id: "w".into(), workspace_root: project_text.clone(), conversation_id: "c".into() };
    let template = json!({"selectedModelId":"anthropic-cli:claude-sonnet"});
    let mut scheduler = Scheduler::new(Limits::default());
    let timer = scheduler.schedule_timer(&ports, &binding, &template, json!({"delaySeconds":600,"reason":"check the build"}).as_object().unwrap());
    assert_eq!(timer["ok"], true, "{timer}");
    let monitor = scheduler.start_monitor(&ports, &binding, &template, json!({"file":"build.log","filter":"ERROR","maxMinutes":5,"reason":"watch the build"}).as_object().unwrap());
    assert_eq!(monitor["ok"], true, "{monitor}");
    scheduler.stop();

    let raw: Value = serde_json::from_str(&std::fs::read_to_string(profile.join(STORE_FILE)).unwrap()).unwrap();
    assert_eq!(raw["version"], 1);
    let saved = raw["entries"].as_array().unwrap();
    assert_eq!(saved.len(), 2);
    assert!(saved.iter().all(is_entry), "every row the scheduler saves passes the load check: {raw}");
    assert!(saved.iter().all(|e| e["id"].as_str().unwrap().len() > 17));
    // The OS separator: the store keeps the path the OS resolved (`\\` on Windows).
    assert_eq!(saved[1]["monitor"]["target"]["path"], std::path::Path::new(&project_text).join("build.log").to_string_lossy().as_ref());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(profile.join(STORE_FILE)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // A damaged row is skipped; the rest still load.
    let mut rows = saved.clone();
    rows.push(json!({"id":"broken","kind":"timer"}));
    rows.push(json!({"id":"m","kind":"monitor","ownerKey":"k","workspaceId":"w","workspaceRoot":"/r","conversationId":"c","note":"n","createdAt":"t","template":{},
        "monitor":{"target":{"kind":"process","pid":"12"},"expiresAt":"t","offset":0,"filter":null}}));
    ports.persist(&rows).unwrap();
    let loaded = ports.load().unwrap();
    assert_eq!(loaded.len(), 2);
    assert_eq!(&loaded[..], &saved[..]);

    // A new process re-arms what was saved.
    let mut next = Scheduler::new(Limits::default());
    next.resume(&ports);
    let listed = next.list(&ports, &binding);
    assert_eq!(listed["result"]["pending"].as_array().map(Vec::len), Some(2), "{listed}");
    next.stop();
}

#[test]
fn a_delivery_is_an_enqueue_under_the_wake_actor_and_liveness_is_fn4s() {
    let temp = temp_root();
    let ctx = projects(temp.path());
    let manifest = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Wake fixture"})).unwrap()["workspace"].clone();
    let wid = manifest["id"].as_str().unwrap().to_owned();
    let root = ctx.root(&manifest).unwrap().to_string_lossy().into_owned();
    let store = codevalanche_conversations::Context::new(ctx.clone());
    let create = |title: &str| {
        codevalanche_conversations::conversations::create(&store, &wid, &json!({"title":title})).unwrap()["id"].as_str().unwrap().to_owned()
    };
    let (kept, archived, deleted) = (create("Build watcher"), create("Old task"), create("Gone task"));
    let key = owner_key("local-dev", "local-user");
    let contexts = HashMap::from([(key.clone(), ctx.clone())]);
    let owner = Owner::default();
    let ports = ShellWakePorts { contexts: &contexts, user_data: None, owner: Some(&owner) };
    let template = wake_template(&run_state("run_a", "local-user", &wid, &kept, &root)).expect("template");
    let entry = |conversation: &str, owner: &str| {
        json!({"id":"wake_0123456789abcdef","kind":"timer","ownerKey":owner,"workspaceId":wid,"workspaceRoot":root,"conversationId":conversation,
            "note":"check","createdAt":"2026-10-30T12:00:00.000Z","dueAt":"2026-10-30T12:10:00.000Z","template":template})
    };

    // F04: in a paused project, or for an agent its owner stopped, nothing is queued and nothing is lost.
    owner.held.store(true, Ordering::SeqCst);
    assert_eq!(ports.deliver(&entry(&kept, &key), "Codevalanche: your wake-up is due.", "timer"), Outcome::Waits);
    assert!(queue::read(&ctx, &manifest, &kept).unwrap()["rows"].as_array().unwrap().is_empty());
    owner.held.store(false, Ordering::SeqCst);
    assert_eq!(ports.deliver(&entry(&kept, &key), "Codevalanche: your wake-up is due.", "timer"), Outcome::Delivered);
    let queued = queue::read(&ctx, &manifest, &kept).unwrap();
    let rows = queued["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{queued}");
    let id = rows[0]["payload"]["id"].as_str().unwrap();
    let (prefix, ms) = id.rsplit_once('_').unwrap();
    assert_eq!(prefix, "wake_0123456789abcdef");
    assert!(ms.parse::<i64>().is_ok_and(|ms| ms > 1_700_000_000_000), "{id}");
    assert_eq!(rows[0]["payload"]["body"], "Codevalanche: your wake-up is due.");
    assert_eq!(rows[0]["payload"]["conversationId"], kept.as_str());
    assert!(queued.to_string().contains("codevalanche-wake"), "{queued}");
    assert_eq!(owner.wakes.load(Ordering::SeqCst), 1, "the settle wake is the queue owner's own");

    // An owner with no context in this process waits; so does a missing queue owner.
    assert_eq!(ports.deliver(&entry(&kept, "[\"other\",\"user\"]"), "x", "timer"), Outcome::Retry);
    assert_eq!(ShellWakePorts { contexts: &contexts, user_data: None, owner: None }.deliver(&entry(&kept, &key), "x", "timer"), Outcome::Retry);

    assert_eq!(ports.is_live(&entry(&kept, &key)), Live::Live);
    assert_eq!(ports.is_live(&entry(&kept, "[\"other\",\"user\"]")), Live::Unknown);
    assert_eq!(ports.is_live(&entry("conv_missing", &key)), Live::Gone);
    codevalanche_conversations::conversations::update(&store, &wid, &archived, &json!({"archived":true})).unwrap();
    assert_eq!(ports.is_live(&entry(&archived, &key)), Live::Gone);
    codevalanche_conversations::conversations::delete(&store, &wid, &deleted).unwrap();
    assert_eq!(ports.is_live(&entry(&deleted, &key)), Live::Gone);
    // A workspace whose manifest is gone, read as Node reads the error.
    assert!(manifest_missing("ENOENT", ""));
    assert!(manifest_missing("x", "Workspace ws_1 not found."));
    assert!(manifest_missing("x", "ENOENT: no such file or directory, open '/w/workspace.json'"));
    assert!(!manifest_missing("folder_unavailable", "This folder is no longer available. Restore it or choose its new location and try again."));
}

#[test]
fn the_runs_host_needs_a_caller_a_conversation_and_a_selection_only() {
    let temp = temp_root();
    let ctx = projects(temp.path());
    let root = temp.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let root_text = root.to_string_lossy().into_owned();
    let runs = Runs(RefCell::new(HashMap::from([
        ("run_a".to_owned(), run_state("run_a", "local-user", "w", "c", &root_text)),
        ("run_other".to_owned(), run_state("run_other", "someone-else", "w", "c", &root_text)),
    ])));
    let scope = RunScope { tenant_id: "local-dev".into(), actor_id: "local-user".into(), workspace_id: "w".into(), workspace_root: root.clone(), conversation_id: "c".into() };
    let host = resolve(None, &ctx, &runs, &scope, "run_a").expect("host");
    assert!(host.monitors_offered);
    // 1.1.19 (LOT2 0004, as Node): the run's actor, workspace, conversation
    // and root are not re-derived against the binding; a disagreement no
    // longer takes the wake tool away.
    assert!(resolve(None, &ctx, &runs, &scope, "run_other").is_some(), "another actor's run state");
    assert!(resolve(None, &ctx, &runs, &RunScope { conversation_id: "d".into(), ..scope.clone() }, "run_a").is_some(), "another conversation");
    assert!(resolve(None, &ctx, &runs, &RunScope { conversation_id: String::new(), ..scope.clone() }, "run_a").is_none(), "no conversation");
    assert!(resolve(None, &ctx, &runs, &RunScope { workspace_id: "x".into(), ..scope.clone() }, "run_a").is_some(), "another workspace id");
    assert!(resolve(None, &ctx, &runs, &RunScope { workspace_root: temp.path().into(), ..scope.clone() }, "run_a").is_some(), "another root");
    assert!(resolve(None, &ProjectsContext { owner_id: String::new(), ..ctx.clone() }, &runs, &scope, "run_a").is_none(), "no caller");
    runs.0.borrow_mut().get_mut("run_a").unwrap()["toolCalls"] = json!([]);
    runs.0.borrow_mut().get_mut("run_a").unwrap()["engine"] = json!({});
    assert!(resolve(None, &ctx, &runs, &scope, "run_a").is_none(), "no selection to wake with");

    let call = |run_id: &str, tool: &str, arguments: Value, cancelled: bool| ToolCall {
        run_id: run_id.into(),
        workspace_id: "w".into(),
        workspace_root: root.clone(),
        conversation_id: "c".into(),
        call_id: "1".into(),
        tool: tool.into(),
        arguments: arguments.as_object().cloned().unwrap_or_default(),
        cancelled: Arc::new(move || cancelled),
    };
    // The call's own check throws first (an unknown argument, a stopped run,
    // a monitor not offered), then the binding answers.
    assert_eq!(execute(None, &host, &call("run_a", "wake_after", json!({"delay":5}), false)), Err("wake_tool_arguments_invalid".into()));
    assert_eq!(execute(None, &host, &call("run_a", "wake_list", json!({}), true)), Err("AbortError".into()));
    let no_monitors = WakeHost { monitors_offered: false, ..host };
    assert_eq!(execute(None, &no_monitors, &call("run_a", "monitor_start", json!({"pid":1}), false)), Err("wake_tool_unavailable".into()));
    let host = WakeHost { monitors_offered: true, ..no_monitors };
    assert_eq!(execute(None, &host, &call("run_b", "wake_list", json!({}), false)), Ok(json!({"ok":false,"error":"wake_tool_binding_mismatch"})));
    // Without a composed runtime there is no service to answer.
    assert_eq!(execute(None, &host, &call("run_a", "wake_list", json!({}), false)), Ok(json!({"ok":false,"error":"wake_tool_unavailable"})));
}

#[test]
fn archive_and_delete_cancel_the_conversations_wake_ups_at_once_and_persist_it() {
    let temp = temp_root();
    let profile = temp.path().join("profile");
    let project = temp.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let root = project.canonicalize().unwrap().to_string_lossy().into_owned();
    let contexts = HashMap::new();
    let ports = ShellWakePorts { contexts: &contexts, user_data: Some(&profile), owner: None };
    let key = owner_key("local-dev", "local-user");
    let binding = |conversation: &str| Binding { owner_key: key.clone(), workspace_id: "w".into(), workspace_root: root.clone(), conversation_id: conversation.into() };
    let template = json!({"selectedModelId":"anthropic-cli:claude-sonnet"});
    let mut scheduler = Scheduler::new(Limits::default());
    for conversation in ["to-archive", "to-delete", "kept"] {
        let answer = scheduler.schedule_timer(&ports, &binding(conversation), &template, json!({"delaySeconds":3600,"reason":format!("wake {conversation}")}).as_object().unwrap());
        assert_eq!(answer["ok"], true, "{answer}");
    }
    let monitor = scheduler.start_monitor(&ports, &binding("to-archive"), &template, json!({"file":"build.log","maxMinutes":5,"reason":"watch"}).as_object().unwrap());
    assert_eq!(monitor["ok"], true, "{monitor}");
    let stored = || -> Vec<String> {
        let raw: Value = serde_json::from_str(&std::fs::read_to_string(profile.join(STORE_FILE)).unwrap()).unwrap();
        raw["entries"].as_array().unwrap().iter().map(|e| e["conversationId"].as_str().unwrap().to_owned()).collect()
    };
    assert_eq!(cancel_in(&mut scheduler, &ports, "w", "to-archive"), 2, "the timer and the monitor");
    assert_eq!(stored(), ["to-delete", "kept"]);
    assert_eq!(cancel_in(&mut scheduler, &ports, "other-workspace", "to-delete"), 0, "another workspace's conversation is not this one");
    assert_eq!(cancel_in(&mut scheduler, &ports, "w", "to-delete"), 1);
    assert_eq!(stored(), ["kept"], "and the cancellation is persisted");
    assert_eq!(cancel_in(&mut scheduler, &ports, "w", "never-existed"), 0);
    scheduler.stop();

    // A process that has not loaded the store yet loads it first, so a
    // wake-up an earlier process saved goes too.
    let mut next = Scheduler::new(Limits::default());
    assert_eq!(cancel_in(&mut next, &ports, "w", "kept"), 1);
    assert_eq!(stored(), Vec::<String>::new());
    next.stop();
    // Without the composed runtime this process holds no store: nothing is
    // touched, and the route's retirement never fails.
    assert_eq!(cancel_conversation(Some(&profile), "w", "kept"), 0);
}

#[path = "agents_tools_wake_loss_tests.rs"]
mod loss;
