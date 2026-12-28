use super::*;

/// A pid that belonged to a process which has ended.
fn ended_pid() -> u32 {
    let mut child = std::process::Command::new(if cfg!(windows) { "cmd" } else { "true" })
        .args(if cfg!(windows) { vec!["/C", "exit"] } else { vec![] })
        .spawn()
        .unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
}

/// The boot settlement of the composed runtime: a record left by a process
/// that is gone is kept as dropped, and its run's trace line is Node's.
#[test]
fn boot_settles_parked_work_of_ended_processes_and_traces_like_node() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().canonicalize().unwrap();
    let directory = profile.join("claude-parked-work");
    std::fs::create_dir_all(&directory).unwrap();
    let pid = ended_pid();
    let session = "parked-session";
    let name = {
        use sha2::Digest;
        format!("{}.json", &format!("{:x}", sha2::Sha256::digest(session.as_bytes()))[..40])
    };
    std::fs::write(
        directory.join(&name),
        format!(r#"{{"v":1,"state":"parked","sessionId":"{session}","runId":"run_parked","workspaceId":"ws","conversationId":"conv","taskCount":2,"ownerPid":{pid},"ownerToken":"previous-process","parkedAt":"2026-10-29T08:00:00.000Z","droppedAt":null}}"#),
    )
    .unwrap();
    let values = BTreeMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.display().to_string())]);
    start(&values);
    let started = std::time::Instant::now();
    let record = loop {
        let text = std::fs::read_to_string(directory.join(&name)).unwrap();
        if text.contains("\"state\":\"dropped\"") {
            break text;
        }
        assert!(started.elapsed().as_secs() < 10, "the parked record was not settled: {text}");
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    let parsed: Value = serde_json::from_str(&record).unwrap();
    assert_eq!(parsed["ownerPid"], pid);
    assert!(parsed["droppedAt"].as_str().is_some_and(|at| at.ends_with('Z') && at.len() == 24));
    let line = std::fs::read_to_string(profile.join("logs").join("run-trace.log")).unwrap();
    let (time, rest) = line.split_once(r#","runId":"#).unwrap();
    assert!(time.starts_with(r#"{"time":""#), "{line}");
    assert_eq!(rest, "\"run_parked\",\"step\":\"child.background_work_dropped\",\"taskCount\":2,\"reason\":\"process_ended\"}\n");
    // The conversation's dropped-work read goes to the same ledger.
    let ledger = parked::process_ledger().expect("the process ledger is installed");
    assert_eq!(ledger.conversation_dropped("ws", "conv").unwrap(), Some(("run_parked".into(), 2)));
}

/// L3b: the tenant passes run as the scheduler identity in local-owner mode
/// only (`readCodevalancheDesktopSchedulerIdentityRefusal`).
#[test]
fn the_beat_visits_tenants_only_with_nodes_scheduler_identity() {
    let values = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<BTreeMap<_, _>>();
    assert!(scheduler_identity(&values(&[("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY", " Local-Owner ")])));
    assert!(!scheduler_identity(&values(&[])));
    assert!(!scheduler_identity(&values(&[("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY", "accounts")])));
    assert!(!scheduler_identity(&values(&[
        ("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY", "local-owner"),
        ("CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH", "1"),
    ])));
    assert_eq!((BEAT_INITIAL_DELAY.as_millis(), BEAT_INTERVAL.as_millis()), (15_000, 60_000), "Node's beat cadence");
}

/// L3b: one beat wakes the prompt queue with the shell's session, and visits
/// no tenant inside the startup window or without the scheduler identity.
#[test]
fn one_beat_wakes_the_queue_and_waits_out_the_startup_window() {
    use crate::native_composition::agents::{compose_runtime, tests::{complete_owners, Fixture}};
    let fixture = Fixture::new();
    let composed = compose_runtime(complete_owners(&fixture.root, &fixture.profile.join("journal"))).expect("every owner is live");
    let woke = std::sync::atomic::AtomicUsize::new(0);
    let wake = || {
        woke.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    };
    let base = codevalanche_projects::ProjectsContext {
        storage_root: fixture.profile.clone(),
        profile_dir: fixture.profile.clone(),
        home_dir: fixture.home.clone(),
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: None,
    };
    assert!(beat_once(&composed.runtime, Some(&base), false, None, &wake).is_empty());
    assert!(beat_once(&composed.runtime, Some(&base), true, None, &wake).is_empty(), "the startup window");
    assert!(beat_once(&composed.runtime, None, true, Some(("local-dev".into(), "local-user".into())), &wake).is_empty());
    assert_eq!(woke.load(std::sync::atomic::Ordering::SeqCst), 3, "unknown state keeps the wake");
}

#[test]
fn queue_beat_skips_only_proven_empty_ledgers_and_observes_cold_or_recovered_work() {
    use crate::native_composition::agents::{compose_runtime, tests::{complete_owners, Fixture}};
    use codevalanche_agent_runtime::workspace::{queue, queue_ledger_files as files};
    use serde_json::json;
    let fixture = Fixture::new();
    let composed = compose_runtime(complete_owners(&fixture.root, &fixture.profile.join("journal"))).unwrap();
    let mut ctx = fixture.base();
    ctx.tenant_id = "local-dev".into();
    ctx.owner_id = "local-user".into();
    let wakes = |base: &codevalanche_projects::ProjectsContext| {
        let count = std::cell::Cell::new(0);
        let owner = Some((base.tenant_id.clone(), base.owner_id.clone()));
        beat_once(&composed.runtime, Some(&fixture.base()), false, owner, &|| count.set(count.get() + 1));
        count.get()
    };

    let directory = files::directory(&fixture.root);
    let marker = fixture.root.join(".creator/registry-unreadable.json");
    std::fs::write(&marker, "{}").unwrap();
    assert_eq!(wakes(&ctx), 0, "a project without queues is already idle at boot");
    assert!(marker.is_file(), "the timer must never repair registry metadata");
    std::fs::create_dir_all(&directory).unwrap();
    let path = directory.join(format!("{}.json", files::path_segment("default").unwrap()));
    let empty = queue::empty(&json!(fixture.workspace), "default", "2026-10-29T10:00:00.000Z");
    std::fs::write(&path, empty.to_string()).unwrap();
    assert_eq!(wakes(&ctx), 0, "an empty durable queue stays idle");

    // Simulate recovery after a crash. No in-process mutation signal or
    // immediate dispatch callback accompanies a ledger already on disk.
    for state in ["pending", "claimed", "steering"] {
        let mut queued = empty.clone();
        queued["rows"] = json!([{"delivery":{"state":state}}]);
        std::fs::write(&path, queued.to_string()).unwrap();
        assert_eq!(wakes(&ctx), 1, "{state} still needs the authenticated tick");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), queued.to_string());
    }
    let mut other = ctx.clone();
    other.tenant_id = "acct-0123456789abcdef".into();
    assert_eq!(wakes(&other), 0, "another account's queues do not wake this one");
    assert_eq!(wakes(&ctx), 1, "the current account is checked anew");
    std::fs::write(&path, empty.to_string()).unwrap();
    assert_eq!(wakes(&ctx), 0, "settled work stops the periodic tick");
    let draft = directory.join("draft-new.json");
    std::fs::write(&draft, r#"{"conversationId":"draft-new","rows":[],"draftTransfer":{}}"#).unwrap();
    assert_eq!(wakes(&ctx), 1, "a draft transfer still needs recovery");
    std::fs::write(&draft, "{").unwrap();
    assert_eq!(wakes(&ctx), 1, "unreadable ledger means unknown");
    std::fs::write(&draft, r#"{"rows":[{}]}"#).unwrap();
    assert_eq!(wakes(&ctx), 1, "unattributed work means unknown");
    std::fs::remove_file(&draft).unwrap();
    std::fs::write(fixture.root.join(".creator/workspace.json"), "{").unwrap();
    assert_eq!(wakes(&ctx), 1, "unknown registry state must fall back to the admitted route");
}

/// A future timer lives in the wake store, separate from the prompt queue.
/// The real scheduler, persistence and queue writer run against a test clock
/// and an owner that only counts the immediate dispatch notifications.
#[test]
fn queue_beat_waits_for_a_saved_timer_and_the_first_due_tick_wakes_once() {
    use crate::native_composition::{agents::tests::Fixture, agents_tools_wake::{owner_key, ShellWakePorts}};
    use codevalanche_agent_runtime::{
        peers::service::wake_template,
        wakes::{scheduler::{Binding, Live, Outcome, Scheduler, WakePorts}, tools::Features},
        workspace::{ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope}, queue},
    };
    use codevalanche_projects::ProjectsResult;
    use serde_json::json;
    use std::{cell::Cell, sync::atomic::{AtomicUsize, Ordering}};

    struct Owner(AtomicUsize);
    struct Guard;
    impl QueueAdmissionGuard for Guard {}
    impl QueueRunOwner for Owner {
        fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
            Ok(Box::new(Guard))
        }
        fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> { Ok(false) }
        fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
            Ok(QueueRunStatus::Unknown)
        }
        fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
            Ok(ClaimRecoveryEvidence::Unknown)
        }
        fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
            Ok(false)
        }
        fn current_wake_template(&self, _: &Scope<'_>, saved: &Value) -> Option<Value> { Some(saved.clone()) }
        fn wake(&self, _: &Scope<'_>) { self.0.fetch_add(1, Ordering::SeqCst); }
    }

    struct Clock<'a> {
        now: Cell<i64>,
        shell: ShellWakePorts<'a>,
    }
    impl WakePorts for Clock<'_> {
        fn now(&self) -> i64 { self.now.get() }
        fn load(&self) -> Result<Vec<Value>, ()> { self.shell.load() }
        fn persist(&self, entries: &[Value]) -> Result<(), ()> { self.shell.persist(entries) }
        fn is_live(&self, entry: &Value) -> Live { self.shell.is_live(entry) }
        fn deliver(&self, entry: &Value, text: &str, reason: &str) -> Outcome {
            self.shell.deliver(entry, text, reason)
        }
        fn features(&self) -> Features { Features::read(|_| false) }
        fn new_id(&self, prefix: &str) -> String { format!("{prefix}_0123456789abcdef") }
        fn stat_size(&self, _: &str) -> Option<u64> { unreachable!() }
        fn read_range(&self, _: &str, _: u64, _: u64) -> Option<Vec<u8>> { unreachable!() }
        fn process_alive(&self, _: i64) -> bool { unreachable!() }
        fn resolve_path(&self, _: &str, _: &str) -> Option<String> { unreachable!() }
    }

    let fixture = Fixture::new();
    let mut ctx = fixture.base();
    ctx.tenant_id = "local-dev".into();
    ctx.owner_id = "local-user".into();
    ctx.now = "2026-10-29T10:00:00.000Z".into();
    let manifest = ctx.manifest(&fixture.workspace).unwrap();
    let store = codevalanche_conversations::Context::new(ctx.clone());
    let chat = codevalanche_conversations::conversations::create(&store, &fixture.workspace, &json!({"title":"Timer"})).unwrap();
    let binding = Binding {
        owner_key: owner_key(&ctx.tenant_id, &ctx.owner_id),
        workspace_id: fixture.workspace.clone(),
        workspace_root: fixture.root.to_string_lossy().into_owned(),
        conversation_id: chat["id"].as_str().unwrap().to_owned(),
    };
    let owner = Owner(AtomicUsize::new(0));
    let contexts = HashMap::from([(binding.owner_key.clone(), ctx.clone())]);
    let ports = Clock {
        now: Cell::new(1_800_000_000_000),
        shell: ShellWakePorts { contexts: &contexts, user_data: Some(&fixture.profile), owner: Some(&owner) },
    };
    let template = wake_template(&json!({"toolCalls":[{"capabilityId":"external_agent.run","input":{
        "mode":"write","modelChoice":{"kind":"agent_default","connectionId":"conn","driverId":"anthropic-cli","harnessId":"claude-code"}
    }}]})).unwrap();
    let mut scheduler = Scheduler::new(Default::default());
    let arguments = json!({"delaySeconds":3600,"reason":"check"});
    let scheduled = scheduler.schedule_timer(&ports, &binding, &template, arguments.as_object().unwrap());
    assert_eq!(scheduled["ok"], true, "{scheduled}");
    let due = ports.now() + 3_600_000;
    scheduler.stop();
    let mut restarted = Scheduler::new(Default::default());
    assert!(restarted.resume(&ports));
    assert_eq!(restarted.next_due(), Some(due));
    let needs_tick = || queue_needs_wake(Some(&fixture.base()), Some((ctx.tenant_id.clone(), ctx.owner_id.clone())));
    assert!(!needs_tick());
    ports.now.set(due - 1);
    restarted.tick(&ports);
    assert!(!needs_tick());
    assert_eq!(owner.0.load(Ordering::SeqCst), 0);
    ports.now.set(due);
    restarted.tick(&ports);
    assert_eq!(owner.0.load(Ordering::SeqCst), 1, "delivery wakes immediately without waiting for a minute beat");
    assert!(needs_tick(), "a missed immediate handoff is visible to the recovery beat");
    restarted.tick(&ports);
    assert_eq!(owner.0.load(Ordering::SeqCst), 1);
    assert!(ports.load().unwrap().is_empty());
    let delivered = queue::read(&ctx, &manifest, &binding.conversation_id).unwrap();
    assert_eq!(delivered["rows"].as_array().unwrap().len(), 1);
}

/// Maintainer, 24 Nov 2026: chats deleted before the journal could forget them
/// are named at start from their tombstones, in every local account, and the
/// next pass empties their text; a live chat keeps its own.
#[test]
fn chats_deleted_earlier_are_forgotten_in_the_journal_after_the_start() {
    let temp = tempfile::tempdir().unwrap();
    let storage = temp.path().join("workspaces");
    let project = storage.join("acct-0123456789abcdef").join("cws_old").join(".creator");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(project.join("archive-deletions.json"), serde_json::json!([
        {"conversationId": "conv_old", "projectId": "p", "deletedAt": "2026-10-10T20:09:09.908Z", "runIds": ["run_old_1"]}
    ]).to_string()).unwrap();
    let root = temp.path().join("journal");
    std::fs::create_dir_all(&root).unwrap();
    let store = Arc::new(RuntimeStore::open(codevalanche_agent_runtime::JournalConfig {
        root_dir: root.canonicalize().unwrap(),
        owner_id: "forget-deleted-test".into(),
        external_key: None,
        created_at: "2026-11-24T00:00:00.000Z".into(),
    }).unwrap());
    // The tombstone is project cws_old's. A chat of the same id in another
    // project is another chat (24 Nov 2026: every project has a `default`).
    for (run, project, conversation, word) in [
        ("run_old_1", "cws_old", "conv_old", "ZEBRAOLDGONE"),
        ("run_live_1", "cws_old", "conv_live", "ZEBRALIVESTAYS"),
        ("run_other_1", "cws_other", "conv_old", "ZEBRAOTHERPROJECTSTAYS"),
    ] {
        store.append(run, "run.started", &serde_json::json!({"actor":{"id":"local-user","kind":"local_user"},
            "workspace":{"id":project,"rootRef":"local:C:/repo","conversationId":conversation},"goal":word,"permissionSnapshot":[]}),
            "2026-11-24T10:00:00.000Z").unwrap();
        store.append(run, "run.finished", &serde_json::json!({"summary": format!("{word} done")}), "2026-11-24T10:00:01.000Z").unwrap();
    }
    let base = codevalanche_projects::ProjectsContext {
        storage_root: storage.clone(),
        profile_dir: temp.path().to_owned(),
        home_dir: temp.path().to_owned(),
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: None,
    };
    forget_deleted_chats_later(&store, base, Duration::ZERO).unwrap().join().unwrap();
    store.compact_journal(Default::default()).unwrap();
    let events = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
    assert!(!events.contains("ZEBRAOLDGONE"), "{events}");
    assert!(events.contains("ZEBRALIVESTAYS"));
    assert!(events.contains("ZEBRAOTHERPROJECTSTAYS"), "the same chat id in another project keeps its words");
    store.drain_for_shutdown().unwrap();
}

// Maintainer, 24 Nov 2026 (drum-25 sweep): a chat deleted by an older version left
// its unsent draft in the project's file and, when it ran on a local model,
// Claude's transcript in the app's own profile. One start after the update
// takes both, and takes nothing of a chat that is still there.
#[test]
fn what_chats_deleted_earlier_left_outside_their_messages_is_erased_after_the_start() {
    let temp = tempfile::tempdir().unwrap();
    let real = temp.path().canonicalize().unwrap();
    let storage = real.join("workspaces");
    let profile = real.join("profile");
    let base = codevalanche_projects::ProjectsContext {
        storage_root: storage.clone(),
        profile_dir: profile.clone(),
        home_dir: real.join("home"),
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: None,
    };
    let mut owner = base.clone();
    owner.tenant_id = "acct-0123456789abcdef".into();
    owner.owner_id = "local-user".into();
    owner.now = "2026-11-07T00:00:00.000Z".into();
    let row = codevalanche_projects::registry::handle(&owner, "POST", None, &BTreeMap::new(), &serde_json::json!({"name":"Old deletes"})).unwrap();
    let wid = row["workspace"]["id"].as_str().unwrap().to_owned();
    let manifest = owner.manifest(&wid).unwrap();
    let creator = owner.metadata_root(&manifest).unwrap().join(".creator");
    std::fs::create_dir_all(&creator).unwrap();
    std::fs::write(creator.join("archive-deletions.json"), serde_json::json!([
        {"conversationId": "conv_old", "projectId": wid, "deletedAt": "2026-10-10T20:09:09.908Z", "runIds": []}
    ]).to_string()).unwrap();
    let draft = |body: &str| serde_json::json!({"body":body,"modelId":"","reasoningEffort":null,"mode":"chat","references":[],"workspaceRevision":"","updatedAt":"2026-10-10T00:00:00.000Z"});
    std::fs::write(creator.join("studio-ui-state.json"), serde_json::json!({"schemaVersion":1,"workspaceId":wid,"composerDraftClearedAt":{},"updatedAt":"2026-10-10T00:00:00.000Z",
        "composerDrafts":{"conv_old": draft("ZEBRAOLDDRAFT"), "conv_live": draft("ZEBRALIVEDRAFT")}}).to_string()).unwrap();
    let home = |digit: &str, conversation: &str, word: &str| {
        let home = profile.join("claude-local-sessions").join(digit.repeat(64));
        std::fs::create_dir_all(home.join("projects/C--repo")).unwrap();
        std::fs::write(home.join("codevalanche-local-session.json"), serde_json::json!({"version":1,"identity":[wid, conversation, "local-model", "http://127.0.0.1:8080"]}).to_string()).unwrap();
        std::fs::write(home.join("projects/C--repo/session.jsonl"), word).unwrap();
        home
    };
    let old_home = home("a", "conv_old", "ZEBRAOLDHOME");
    let live_home = home("b", "conv_live", "ZEBRALIVEHOME");
    let root = real.join("journal");
    std::fs::create_dir_all(&root).unwrap();
    let store = Arc::new(RuntimeStore::open(codevalanche_agent_runtime::JournalConfig {
        root_dir: root,
        owner_id: "forget-leftovers-test".into(),
        external_key: None,
        created_at: "2026-11-24T00:00:00.000Z".into(),
    }).unwrap());

    forget_deleted_chats_later(&store, base, Duration::ZERO).unwrap().join().unwrap();

    let state = std::fs::read_to_string(creator.join("studio-ui-state.json")).unwrap();
    assert!(!state.contains("ZEBRAOLDDRAFT"), "{state}");
    assert!(state.contains("ZEBRALIVEDRAFT"), "a live chat keeps its draft");
    assert!(!old_home.exists(), "the deleted chat's Claude home is gone from the profile");
    assert!(live_home.join("projects/C--repo/session.jsonl").exists(), "a live chat keeps its home");
    store.drain_for_shutdown().unwrap();
}

// Startup retires local bindings and private copies only. Shared histories stay external.
#[test]
fn startup_removes_local_bindings_and_private_copies_only() {
    use codevalanche_agent_runtime::runtime::plan_stores::{claude_sessions, codex_threads};
    let temp = tempfile::tempdir().unwrap();
    let real = temp.path().canonicalize().unwrap();
    let (storage, profile, home) = (real.join("workspaces"), real.join("profile"), real.join("home"));
    std::fs::create_dir_all(&profile).unwrap();
    let base = codevalanche_projects::ProjectsContext {
        storage_root: storage.clone(),
        profile_dir: profile.clone(),
        home_dir: home.clone(),
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: None,
    };
    let mut owner = base.clone();
    owner.tenant_id = "acct-0123456789abcdef".into();
    owner.owner_id = "local-user".into();
    owner.now = "2026-11-07T00:00:00.000Z".into();
    let row = codevalanche_projects::registry::handle(&owner, "POST", None, &BTreeMap::new(), &serde_json::json!({"name":"Old deletes"})).unwrap();
    let wid = row["workspace"]["id"].as_str().unwrap().to_owned();
    let manifest = owner.manifest(&wid).unwrap();
    let creator = owner.metadata_root(&manifest).unwrap().join(".creator");
    std::fs::create_dir_all(&creator).unwrap();
    std::fs::write(creator.join("archive-deletions.json"), serde_json::json!([
        {"conversationId": "conv_old", "projectId": wid, "deletedAt": "2026-10-10T20:09:09.908Z", "runIds": []}
    ]).to_string()).unwrap();

    // Claude Code: the app's own row, and Claude's transcript under its config folder.
    let claude_store = profile.join(claude_sessions::STORE_FILE_NAME);
    let config = home.join(".claude");
    let session = |conversation: &str, word: &str| {
        let record = claude_sessions::upsert(&claude_store, &claude_sessions::UpsertInput {
            workspace_id: wid.clone(),
            conversation_id: conversation.into(),
            model_id: "opus".into(),
            credential_fingerprint: "fingerprint".into(),
            session_id: claude_sessions::new_session_id(),
            account_scope: Some(claude_sessions::AccountScope { account_ref: "account".into(), config_dir: config.to_string_lossy().into_owned() }),
        }, None).unwrap();
        let transcript = config.join("projects/C--repo").join(format!("{}.jsonl", record.session_id));
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, word).unwrap();
        transcript
    };
    let (old_transcript, live_transcript) = (session("conv_old", "ZEBRAOLDCLAUDE"), session("conv_live", "ZEBRALIVECLAUDE"));

    // Codex: the app's own row, and Codex's session file in the app's own Codex home.
    let codex_store = codex_threads::store_path_in(&profile);
    let (old_thread, live_thread) = ("019a0000-0000-7000-8000-00000000000a", "019a0000-0000-7000-8000-00000000000b");
    std::fs::write(&codex_store, serde_json::json!({"format": "codevalanche.desktop.codex_threads.v2", "records": [
        {"workspaceId": wid, "conversationId": "conv_old", "threadId": old_thread, "updatedAt": "2026-11-24T10:00:00.000Z"},
        {"workspaceId": wid, "conversationId": "conv_live", "threadId": live_thread, "updatedAt": "2026-11-24T10:00:01.000Z"},
    ]}).to_string()).unwrap();
    let rollout = |thread: &str, word: &str| {
        let day = profile.join("providers/codex-subscription/sessions/2026/11/24");
        std::fs::create_dir_all(&day).unwrap();
        let file = day.join(format!("rollout-2026-11-24T10-00-00-{thread}.jsonl"));
        std::fs::write(&file, format!("{}\n{word}\n", serde_json::json!({"type": "session_meta", "payload": {"id": thread, "originator": "codevalanche"}}))).unwrap();
        file
    };
    let (old_rollout, live_rollout) = (rollout(old_thread, "ZEBRAOLDCODEX"), rollout(live_thread, "ZEBRALIVECODEX"));

    let root = real.join("journal");
    std::fs::create_dir_all(&root).unwrap();
    let store = Arc::new(RuntimeStore::open(codevalanche_agent_runtime::JournalConfig {
        root_dir: root,
        owner_id: "forget-cli-copies-test".into(),
        external_key: None,
        created_at: "2026-11-24T00:00:00.000Z".into(),
    }).unwrap());
    forget_deleted_chats_later(&store, base, Duration::ZERO).unwrap().join().unwrap();

    assert!(old_transcript.exists(), "external Claude history stays intact");
    assert!(!old_rollout.exists(), "Codex's session file of the deleted chat is gone");
    assert!(live_transcript.exists() && live_rollout.exists(), "a live chat keeps both");
    let claude_rows = std::fs::read_to_string(&claude_store).unwrap();
    let codex_rows = std::fs::read_to_string(&codex_store).unwrap();
    assert!(!claude_rows.contains("conv_old") && claude_rows.contains("conv_live"), "{claude_rows}");
    assert!(!codex_rows.contains("conv_old") && !codex_rows.contains(old_thread) && codex_rows.contains(live_thread), "{codex_rows}");
    store.drain_for_shutdown().unwrap();
}

// Maintainer, 24 Nov 2026: Remove project deleted the project's data folder and,
// with it, the only list of its chats. The text of their runs stayed in the
// agent journal and Claude Code's transcripts stayed on disk, with nothing
// left to find them by. The ids are kept before the folder goes; this is the
// pass that runs right after the deletion (and at every start until done).
#[test]
fn a_deleted_projects_chats_are_forgotten_in_the_local_journal_and_binding_store() {
    use codevalanche_agent_runtime::runtime::plan_stores::claude_sessions;
    use codevalanche_projects::registry;
    struct Quiet;
    impl registry::ProjectQuiescence for Quiet {
        fn check_current(&self) -> codevalanche_projects::ProjectsResult<()> {
            Ok(())
        }
    }
    struct Lifecycle;
    impl registry::ProjectLifecycleService for Lifecycle {
        fn quiesce_project(&self, _: &codevalanche_projects::ProjectsContext, _: &registry::ProjectLifecycleScope) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            Ok(Box::new(Quiet))
        }
    }
    let temp = tempfile::tempdir().unwrap();
    let real = temp.path().canonicalize().unwrap();
    let (profile, home) = (real.join("profile"), real.join("home"));
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let owner = codevalanche_projects::ProjectsContext {
        storage_root: real.join("workspaces"),
        profile_dir: profile.clone(),
        home_dir: home.clone(),
        tenant_id: "acct-0123456789abcdef".into(),
        owner_id: "local-user".into(),
        now: "2026-11-24T00:00:00.000Z".into(),
        authorization: None,
    };
    // Two projects of the old kind: each has a chat whose id is `default`.
    let project = |name: &str| {
        let row = registry::handle(&owner, "POST", None, &BTreeMap::new(), &serde_json::json!({ "name": name })).unwrap();
        let id = row["workspace"]["id"].as_str().unwrap().to_owned();
        std::fs::write(owner.workspace_dir(&id).unwrap().join(".creator/conversations.json"), r#"{"conversations":[{"id":"default"}]}"#).unwrap();
        id
    };
    let (removed, kept) = (project("Removed"), project("Kept"));

    let root = real.join("journal");
    std::fs::create_dir_all(&root).unwrap();
    let store = Arc::new(RuntimeStore::open(codevalanche_agent_runtime::JournalConfig {
        root_dir: root.clone(),
        owner_id: "forget-project-test".into(),
        external_key: None,
        created_at: "2026-11-24T00:00:00.000Z".into(),
    }).unwrap());
    for (run, project, word) in [("run_removed_1", &removed, "ZEBRAREMOVEDPROJECT"), ("run_kept_1", &kept, "ZEBRAKEPTPROJECT")] {
        store.append(run, "run.started", &serde_json::json!({"actor":{"id":"local-user","kind":"local_user"},
            "workspace":{"id":project,"rootRef":"local:C:/repo","conversationId":"default"},"goal":word,"permissionSnapshot":[]}),
            "2026-11-24T10:00:00.000Z").unwrap();
        store.append(run, "run.finished", &serde_json::json!({"summary": format!("{word} done")}), "2026-11-24T10:00:01.000Z").unwrap();
    }
    let claude_store = profile.join(claude_sessions::STORE_FILE_NAME);
    let config = home.join(".claude");
    let session = |project: &str, word: &str| {
        let record = claude_sessions::upsert(&claude_store, &claude_sessions::UpsertInput {
            workspace_id: project.into(),
            conversation_id: "default".into(),
            model_id: "opus".into(),
            credential_fingerprint: "fingerprint".into(),
            session_id: claude_sessions::new_session_id(),
            account_scope: Some(claude_sessions::AccountScope { account_ref: "account".into(), config_dir: config.to_string_lossy().into_owned() }),
        }, None).unwrap();
        let transcript = config.join("projects/C--repo").join(format!("{}.jsonl", record.session_id));
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, word).unwrap();
        transcript
    };
    let (removed_transcript, kept_transcript) = (session(&removed, "ZEBRAREMOVEDCLAUDE"), session(&kept, "ZEBRAKEPTCLAUDE"));

    // Nothing is deleted yet: nothing is forgotten.
    forget_deleted_chats(&store, vec![owner.clone()]);
    assert!(std::fs::read_to_string(root.join("events.jsonl")).unwrap().contains("ZEBRAREMOVEDPROJECT"));
    assert!(removed_transcript.exists());

    registry::handle_with_runtime_services(&owner, "DELETE", Some(&removed), &BTreeMap::new(), &Value::Null,
        &codevalanche_projects::preferences::ExistingProjectsSettings, &registry::NoScheduledProjectAuthorities, &Lifecycle).unwrap();
    assert_eq!(registry::deleted_project_chats(&owner).keys().collect::<Vec<_>>(), vec![&removed], "the ids were kept before the folder went");

    forget_deleted_chats(&store, vec![owner.clone()]);

    let events = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
    assert!(!events.contains("ZEBRAREMOVEDPROJECT"), "the removed project's runs lost their text: {events}");
    assert!(events.contains("ZEBRAKEPTPROJECT"), "the other project's `default` chat keeps its words");
    assert!(removed_transcript.exists(), "external Claude history stays intact");
    assert!(kept_transcript.exists(), "the other project's stays");
    let rows = std::fs::read_to_string(&claude_store).unwrap();
    assert!(!rows.contains(&removed) && rows.contains(&kept), "{rows}");
    assert!(registry::deleted_project_chats(&owner).is_empty(), "handled everywhere: the list is empty again");
    assert!(!profile.join("deleted-project-chats.json").exists());
    store.drain_for_shutdown().unwrap();
}
