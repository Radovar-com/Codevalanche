use codevalanche_conversations::{
    imports::{autosync::Autosync, ImportService, SourceRoots},
    Context, ProjectsContext,
};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Barrier,
    },
    thread,
    time::{Duration, Instant},
};

fn root() -> tempfile::TempDir {
    std::env::var_os("CARGO_TARGET_DIR").expect("CARGO_TARGET_DIR required");
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    tempfile::tempdir_in(root).expect("create isolated FN4 import lifecycle profile")
}
fn roots(path: &Path) -> SourceRoots {
    SourceRoots {
        claude: path.join("claude"),
        codex: path.join("codex"),
        cursor_user: path.join("cursor"),
        temporary: path.join("tmp"),
        working_directory: None,
        max_session_file_bytes: 1024 * 1024,
    }
}
fn context(path: &Path, tenant: &str, owner: &str, ids: Arc<AtomicUsize>) -> Context {
    Context::with_ids(
        ProjectsContext {
            storage_root: path.join("workspaces"),
            profile_dir: path.join("profile"),
            home_dir: path.join("home"),
            tenant_id: tenant.into(),
            owner_id: owner.into(),
            now: "2026-10-29T12:00:00.000Z".into(),
            authorization: None,
        },
        Arc::new(move || {
            format!(
                "00000000-0000-4000-8000-{:012x}",
                ids.fetch_add(1, Ordering::SeqCst)
            )
        }),
    )
}
struct Stop(Vec<Autosync>);
impl Drop for Stop {
    fn drop(&mut self) {
        for runtime in &self.0 {
            runtime.stop();
        }
    }
}

#[test]
fn disabling_autosync_retires_other_watchers_of_the_profile() {
    let dir = root();
    let other = root();
    let ids = Arc::new(AtomicUsize::new(0x33700));
    let service = |path: &Path, tenant: &str, owner: &str| {
        ImportService::new(context(path, tenant, owner, ids.clone()), roots(path))
            .with_stop_flag(Arc::new(AtomicBool::new(false)))
    };
    let boot = service(dir.path(), "local-dev", "local-user");
    let settings = service(dir.path(), "tenant", "owner");
    let unrelated = service(other.path(), "local-dev", "local-user");
    let _stop = Stop(vec![boot.runtime(), settings.runtime(), unrelated.runtime()]);
    boot.set_autosync(true).unwrap();
    unrelated.set_autosync(true).unwrap();
    assert_eq!(settings.ensure_started(false), "started");
    assert!(boot.runtime().health().running);
    boot.runtime().schedule("codex");
    settings.set_autosync(false).unwrap();

    let status: serde_json::Value = serde_json::from_str(&boot.status().unwrap()).unwrap();
    assert_eq!(status["autosync"]["enabled"], false);
    assert_eq!(status["sync"]["running"], false);
    assert!(boot.runtime().watched_paths().is_empty());
    assert!(!settings.runtime().health().running);
    assert!(unrelated.runtime().health().running);
    assert_eq!(boot.ensure_started(true), "disabled");

    // Explicit imports remain available and leave the profile switch off.
    std::fs::create_dir_all(&settings.roots.codex).unwrap();
    std::fs::write(settings.roots.codex.join("rollout-manual.jsonl"), concat!(
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"manual\"}}\n",
        "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"manual only\"}]}}\n"
    )).unwrap();
    let runs = settings.run(Some("codex"), "manual").unwrap();
    assert_eq!(runs[0].messages_imported, 1);
    assert!(!settings.store.load().autosync.enabled);
}

#[test]
fn same_profile_runtimes_are_isolated_by_tenant_and_owner() {
    let dir = root();
    let ids = Arc::new(AtomicUsize::new(1));
    let a = ImportService::new(
        context(dir.path(), "tenant-a", "owner-a", ids.clone()),
        roots(dir.path()),
    );
    for (tenant, owner) in [("tenant-b", "owner-a"), ("tenant-a", "owner-b")] {
        let b = ImportService::new(
            context(dir.path(), tenant, owner, ids.clone()),
            roots(dir.path()),
        );
        let a_runtime = a.runtime();
        let b_runtime = b.runtime();
        let _stop = Stop(vec![a_runtime.clone(), b_runtime.clone()]);
        assert!(a_runtime.start(false));
        assert!(
            !b_runtime.health().running,
            "{tenant}/{owner} inherited another actor's running runtime"
        );
        assert!(
            a.runtime().health().running,
            "the same admitted actor must reuse its runtime"
        );
        assert!(b_runtime.start(false));
        a_runtime.stop();
        assert!(b_runtime.health().running, "stopping A must not stop B");
    }
    assert!(
        !a.ctx.projects.storage_root.exists(),
        "runtime admission must not create projects"
    );
}

#[test]
fn second_actor_autosync_materializes_messages_only_in_its_own_tenant() {
    let dir = root();
    let roots = roots(dir.path());
    std::fs::create_dir_all(&roots.codex).unwrap();
    std::fs::write(roots.codex.join("rollout-actor.jsonl"), concat!(
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"actor-proof\"}}\n",
        "{\"type\":\"response_item\",\"timestamp\":\"2026-10-29T10:00:00.000Z\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"belongs to admitted B\"}]}}\n"
    )).unwrap();
    let ids = Arc::new(AtomicUsize::new(1));
    let a = ImportService::new(
        context(dir.path(), "tenant-a", "owner-a", ids.clone()),
        roots.clone(),
    );
    let b = ImportService::new(context(dir.path(), "tenant-b", "owner-b", ids), roots);
    // A initializes the cache first; only B subsequently admits work.
    let a_runtime = a.runtime();
    let b_runtime = b.runtime();
    let _stop = Stop(vec![a_runtime, b_runtime.clone()]);
    assert!(b_runtime.start(true));
    let deadline = Instant::now() + Duration::from_secs(5);
    while b.store.load().history.is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
    let state = b.store.load();
    assert!(
        !state.history.is_empty(),
        "real autosync callback did not finish"
    );
    assert!(
        state.history[0].error.is_none(),
        "{:?}",
        state.history[0].error
    );
    let b_workspaces = codevalanche_projects::registry::list(&b.ctx.projects).unwrap();
    let a_workspaces = codevalanche_projects::registry::list(&a.ctx.projects).unwrap();
    assert_eq!(
        b_workspaces.len(),
        1,
        "B's callback ran with A's cached context"
    );
    assert!(
        a_workspaces.is_empty(),
        "B must not publish under A's tenant"
    );
    let record = state
        .conversations
        .values()
        .next()
        .expect("imported record");
    let rows = codevalanche_conversations::messages::list(
        &b.ctx,
        &record.workspace_id,
        &record.conversation_id,
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].body, "belongs to admitted B");
}

fn stopped<T>(result: codevalanche_conversations::Result<T>) {
    let error = result
        .err()
        .expect("stopped cached service accepted new work");
    assert_eq!(error.status, 503);
    assert_eq!(error.code, "native_host_stopped");
}

#[test]
fn cached_stopped_service_refuses_all_new_work_before_io() {
    let dir = root();
    let flag = Arc::new(AtomicBool::new(false));
    let service = ImportService::new(
        context(dir.path(), "tenant", "owner", Arc::new(AtomicUsize::new(1))),
        roots(dir.path()),
    )
    .with_stop_flag(flag.clone());
    let cached = service.clone();
    let _stop = Stop(vec![service.runtime()]);
    flag.store(true, Ordering::Release);
    stopped(cached.set_autosync(true));
    stopped(cached.run(Some("codex"), "manual"));
    stopped(cached.import_file(&dir.path().join("conversations.json")));
    stopped(cached.sync("missing", "conversation"));
    stopped(cached.provenance("missing", "conversation", true));
    stopped(cached.status());
    stopped(cached.detections());
    assert_eq!(cached.ensure_started(true), "stopped");
    assert!(!cached.schedule_at_boot(Arc::new(AtomicBool::new(true))));
    assert!(!cached.runtime().health().running);
    assert!(!service.ctx.projects.profile_dir.exists());
    assert!(!service.ctx.projects.storage_root.exists());
    assert!(!service.roots.temporary.exists());
}

#[test]
fn stopped_flag_fences_start_after_admitted_toggle_finishes_io() {
    let dir = root();
    let flag = Arc::new(AtomicBool::new(false));
    let gate = Arc::new(Barrier::new(2));
    let release = gate.clone();
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let service = ImportService::new(
        context(dir.path(), "tenant", "owner", Arc::new(AtomicUsize::new(1))),
        roots(dir.path()),
    )
    .with_stop_flag(flag.clone())
    .with_clock(Arc::new(move || {
        entered_tx.send(()).unwrap();
        release.wait();
        "2026-10-29T12:00:00.000Z".into()
    }));
    let runtime = service.runtime();
    let _stop = Stop(vec![runtime.clone()]);
    let worker = thread::spawn(move || service.set_autosync(true));
    entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    // No stop()/epoch change can rescue this case: start itself must consume
    // the current flag after the admitted persistence operation finishes.
    flag.store(true, Ordering::Release);
    gate.wait();
    worker.join().unwrap().unwrap();
    assert!(
        !runtime.health().running,
        "late foreground start ignored the Host stop flag"
    );
}

#[test]
fn fresh_host_lifetime_gets_its_own_callback_after_previous_host_stops() {
    let dir = root();
    let roots = roots(dir.path());
    std::fs::create_dir_all(&roots.codex).unwrap();
    std::fs::write(roots.codex.join("rollout-resume.jsonl"), concat!(
        "{\"type\":\"session_meta\",\"payload\":{\"id\":\"fresh-host\"}}\n",
        "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"fresh host callback\"}]}}\n"
    )).unwrap();
    let old_flag = Arc::new(AtomicBool::new(false));
    let old = ImportService::new(
        context(dir.path(), "tenant", "owner", Arc::new(AtomicUsize::new(1))),
        roots.clone(),
    )
    .with_stop_flag(old_flag.clone());
    let old_runtime = old.runtime();
    old_flag.store(true, Ordering::Release);
    old_runtime.stop();
    let fresh =
        ImportService::new(old.ctx.clone(), roots).with_stop_flag(Arc::new(AtomicBool::new(false)));
    let fresh_runtime = fresh.runtime();
    let _stop = Stop(vec![old_runtime.clone(), fresh_runtime.clone()]);
    assert!(fresh_runtime.start(true));
    assert!(
        !old_runtime.health().running,
        "new Host reused its retired predecessor's runtime"
    );
    old.runtime().stop();
    assert!(
        fresh_runtime.health().running,
        "old Host cleanup stopped the new Host"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while fresh.store.load().history.is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
    let state = fresh.store.load();
    assert!(
        !state.history.is_empty(),
        "new Host retained the old stopped callback"
    );
    assert!(
        state.history[0].error.is_none(),
        "{:?}",
        state.history[0].error
    );
    let record = state.conversations.values().next().unwrap();
    let rows = codevalanche_conversations::messages::list(
        &fresh.ctx,
        &record.workspace_id,
        &record.conversation_id,
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].body, "fresh host callback");
}

#[test]
fn an_import_admitted_before_stop_finishes_while_later_work_is_refused() {
    let dir = root();
    let flag = Arc::new(AtomicBool::new(false));
    let gate = Arc::new(Barrier::new(2));
    let release = gate.clone();
    let (entered_tx, entered_rx) = mpsc::sync_channel(1);
    let first_clock = AtomicBool::new(true);
    let service = ImportService::new(
        context(dir.path(), "tenant", "owner", Arc::new(AtomicUsize::new(1))),
        roots(dir.path()),
    )
    .with_stop_flag(flag.clone())
    .with_clock(Arc::new(move || {
        if first_clock.swap(false, Ordering::AcqRel) {
            entered_tx.send(()).unwrap();
            release.wait();
        }
        "2026-10-29T12:00:00.000Z".into()
    }));
    let admitted = service.clone();
    let worker = thread::spawn(move || admitted.run(Some("codex"), "manual"));
    entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    flag.store(true, Ordering::Release);
    gate.wait();
    let runs = worker.join().unwrap().unwrap();
    assert_eq!(
        runs.len(),
        1,
        "admitted import must finish its state transaction"
    );
    assert_eq!(service.store.load().history.len(), 1);
    stopped(service.run(Some("codex"), "manual"));
}
