//! Operation metadata only: isolated stores and inert adapters; no real login or key access.
use codevalanche_ai_connections::{
    accounts::owned_login::OwnedLoginControl,
    flows::{
        common::digest,
        login, setup,
        store::{Clock, Store},
    },
};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
const CONNECTION: &str = "cvconn_00000000-0000-4000-8000-000000000001";
const REQUEST: &str = "00000000-0000-4000-8000-000000000002";
const FLOW: &str = "00000000-0000-4000-8000-000000000003";
const SESSION: &str = "synthetic-session";
#[derive(Default)]
struct Inert {
    effects: AtomicUsize,
    observation: Option<(
        std::sync::mpsc::Sender<()>,
        std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
    )>,
    launches: AtomicUsize,
    child_root: Option<std::path::PathBuf>,
    controls: std::sync::Mutex<Vec<OwnedLoginControl>>,
    streams: std::sync::Mutex<Vec<codevalanche_ai_connections::accounts::owned_login::Streams>>,
}
impl Inert {
    fn launch_owned(&self, hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>) -> bool {
        self.effects.fetch_add(1, Ordering::SeqCst);
        self.launches.fetch_add(1, Ordering::SeqCst);
        let Some(root) = &self.child_root else {
            return false;
        };
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "captured_flow_fixture_child", "--nocapture"])
            .current_dir(root)
            .env_clear()
            .env("FLOW_METADATA_CHILD", "1")
            .env("FLOW_METADATA_CHILD_READY", root.join("child-ready"));
        if let Some(value) = std::env::var_os("FN3_SYSTEM_ROOT") {
            command.env("SystemRoot", value);
        }
        let Ok((control, streams)) = OwnedLoginControl::spawn(&mut command) else {
            return false;
        };
        self.controls.lock().unwrap().push(control.clone());
        self.streams.lock().unwrap().push(streams);
        if hook(&control).is_err() {
            let _ = control.stop_owned(std::time::Duration::from_secs(2));
            return false;
        }
        let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !root.join("child-ready").exists()
            && control.closed().is_none()
            && std::time::Instant::now() < until
        {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        root.join("child-ready").exists() && control.closed().is_none()
    }
}
struct StopLive(Arc<Inert>);
impl Drop for StopLive {
    fn drop(&mut self) {
        let controls = self.0.controls.lock().unwrap().clone();
        for control in controls {
            let _ = control.stop_owned(std::time::Duration::from_secs(2));
        }
    }
}
#[test]
fn captured_flow_fixture_child() {
    if std::env::var_os("FLOW_METADATA_CHILD").is_none() {
        return;
    }
    std::fs::write(
        std::env::var_os("FLOW_METADATA_CHILD_READY").unwrap(),
        b"ready",
    )
    .unwrap();
    loop {
        std::thread::park_timeout(std::time::Duration::from_secs(1));
    }
}
impl login::Deps for Inert {
    fn create_profile(
        &self,
        _: &'static str,
        _: &str,
        _: &str,
        _: &str,
        _: Option<&str>,
    ) -> Result<Option<login::Binding>, ()> {
        self.effects.fetch_add(1, Ordering::SeqCst);
        Err(())
    }
    fn resolve_profile(&self, harness: &'static str, id: &str) -> Option<login::Binding> {
        Some(login::Binding {
            connection_id: id.into(),
            profile_id: "acct_00000001".into(),
            harness,
        })
    }
    fn recover_profile(
        &self,
        _: &'static str,
        _: &str,
        _: &str,
        _: &str,
    ) -> Option<login::Binding> {
        None
    }
    fn is_current(&self, _: &login::Binding) -> bool {
        true
    }
    fn launch(
        &self,
        _: &login::Binding,
        hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>,
    ) -> bool {
        self.launch_owned(hook)
    }
    fn probe(&self, _: &login::Binding, _: &Arc<AtomicBool>) -> bool {
        self.effects.fetch_add(1, Ordering::SeqCst);
        false
    }
}
impl setup::Deps for Inert {
    fn resolve(
        &self,
        source: &'static str,
        _: bool,
        _: Option<&str>,
    ) -> Result<Option<setup::Binding>, ()> {
        Ok(Some(setup::Binding {
            source,
            connection_id: CONNECTION.into(),
            available: true,
            repair_only: false,
        }))
    }
    fn is_current(&self, _: &setup::Binding) -> bool {
        true
    }
    fn prepare(&self, _: &setup::Binding, _: &str) -> bool {
        self.effects.fetch_add(1, Ordering::SeqCst);
        self.child_root.is_some()
    }
    fn check_previous(&self, _: &setup::Binding) -> bool {
        true
    }
    fn launch(
        &self,
        _: &setup::Binding,
        hook: &mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>,
    ) -> bool {
        self.launch_owned(hook)
    }
    fn observe(&self, _: &setup::Binding, _: &Arc<AtomicBool>) -> &'static str {
        self.effects.fetch_add(1, Ordering::SeqCst);
        if let Some((entered, release)) = &self.observation {
            entered.send(()).unwrap();
            release.lock().unwrap().recv_timeout(std::time::Duration::from_secs(10)).unwrap();
        }
        "unknown"
    }
}
fn clock() -> Clock {
    Arc::new(|| 1_700_000_000_000)
}
#[test]
fn closed_login_metadata_is_settled_on_read_and_recovery_without_a_new_writer() {
    for recovery in [false, true] {
        let root =
            tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root"))
                .unwrap();
        let dir = root.path().to_path_buf();
        let path = dir.to_string_lossy().into_owned();
        let saved = dir.join("saved-key.fixture");
        std::fs::write(&saved, b"synthetic-saved-key").unwrap();
        let store = Store::<login::Record>::new(&path, clock()).unwrap();
        let record = login::Record {
            owner_hash: digest(SESSION),
            request_id: REQUEST.into(),
            request_fingerprint: "a".repeat(64),
            flow_id: FLOW.into(),
            profile_id: "acct_00000001".into(),
            connection_id: Some(CONNECTION.into()),
            harness: "claude-code",
            state: "pending",
            phase: "closed",
            error: None,
            created_at: 1,
            updated_at: 1,
            stored: false,
        };
        assert!(store.claim(&record).unwrap());
        let deps = Arc::new(Inert::default());
        let service = login::LoginService::new(deps.clone(), &path, clock()).unwrap();
        let result = if recovery {
            service.recover(
                &login::Recovery {
                    request_id: REQUEST.into(),
                    harness: "claude-code",
                    connection_id: Some(CONNECTION.into()),
                },
                SESSION,
            )
        } else {
            service.read(
                &login::Target {
                    flow_id: FLOW.into(),
                    connection_id: CONNECTION.into(),
                },
                SESSION,
            )
        };
        assert!(
            result
                .flow
                .as_ref()
                .is_some_and(|flow| flow.state == "failed"),
            "a proven closed orphan must have terminal operation metadata"
        );
        assert!(store
            .find_request(&digest(SESSION), REQUEST)
            .unwrap()
            .is_some_and(|row| row.phase == "settled"));
        assert_eq!(
            deps.effects.load(Ordering::SeqCst),
            0,
            "recovery must not launch or probe a writer"
        );
        assert!(std::fs::read(&saved).unwrap() == b"synthetic-saved-key");
    }
}

#[test]
fn orphan_setup_metadata_is_settled_on_read_and_recovery_without_preparing_credentials() {
    for recovery in [false, true] {
        let root =
            tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("owned test root"))
                .unwrap();
        let dir = root.path();
        let path = dir.to_string_lossy().into_owned();
        let saved = dir.join("saved-key.fixture");
        let prepared = dir.join("prepared-key.fixture");
        std::fs::write(&saved, b"synthetic-saved-key").unwrap();
        std::fs::write(&prepared, b"synthetic-prepared-key").unwrap();
        let store = Store::<setup::Record>::new(&path, clock()).unwrap();
        let record = setup::Record {
            owner_hash: digest(SESSION),
            request_id: REQUEST.into(),
            request_fingerprint: "a".repeat(64),
            flow_id: FLOW.into(),
            connection_id: CONNECTION.into(),
            source: "claude-primary",
            intent: "login",
            phase: "writer",
            state: "waiting",
            observation: "unknown",
            execution: "existing_route",
            repair: None,
            error: None,
            created_at: 1,
            updated_at: 1,
        };
        assert!(store.claim(&record).unwrap());
        let deps = Arc::new(Inert::default());
        let service = setup::SetupService::new(deps.clone(), &path, clock()).unwrap();
        let result = if recovery {
            service.recover(
                &setup::Recovery {
                    request_id: REQUEST.into(),
                    source: "claude-primary",
                    connection_id: Some(CONNECTION.into()),
                },
                SESSION,
            )
        } else {
            service.read(
                &setup::Target {
                    flow_id: FLOW.into(),
                    connection_id: CONNECTION.into(),
                },
                SESSION,
            )
        };
        assert!(
            result
                .setup
                .as_ref()
                .is_some_and(|flow| flow.state == "failed"),
            "an old operation without this sidecar's captured producer must be terminal metadata"
        );
        assert!(store
            .find_request(&digest(SESSION), REQUEST)
            .unwrap()
            .is_some_and(|row| row.phase == "settled"));
        assert_eq!(
            deps.effects.load(Ordering::SeqCst),
            0,
            "recovery must not prepare credentials, launch or observe a writer"
        );
        assert!(std::fs::read(&saved).unwrap() == b"synthetic-saved-key");
        assert!(std::fs::read(&prepared).unwrap() == b"synthetic-prepared-key");
    }
}

#[test]
fn metadata_compare_and_save_cannot_overwrite_a_completed_request() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let path = root.path().to_string_lossy().into_owned();
    let store = Store::<login::Record>::new(&path, clock()).unwrap();
    let old = login::Record {
        owner_hash: digest(SESSION),
        request_id: REQUEST.into(),
        request_fingerprint: "a".repeat(64),
        flow_id: FLOW.into(),
        profile_id: "acct_00000001".into(),
        connection_id: Some(CONNECTION.into()),
        harness: "claude-code",
        state: "pending",
        phase: "closed",
        error: None,
        created_at: 1,
        updated_at: 1,
        stored: false,
    };
    assert!(store.claim(&old).unwrap());
    let completed = login::Record {
        state: "completed",
        phase: "settled",
        updated_at: 2,
        ..old.clone()
    };
    store.save(&completed).unwrap();
    let stale = login::Record {
        state: "failed",
        phase: "settled",
        error: Some("connection_login_owner_lost"),
        updated_at: 3,
        ..old.clone()
    };
    assert!(!store.compare_and_save(&old, &stale).unwrap());
    assert!(store
        .find_request(&digest(SESSION), REQUEST)
        .unwrap()
        .is_some_and(|record| record.state == "completed" && record.error.is_none()));
}
#[test]
fn a_captured_live_login_writer_survives_recovery_and_prevents_duplicate_launch() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let path = root.path().to_string_lossy().into_owned();
    let deps = Arc::new(Inert {
        child_root: Some(root.path().into()),
        ..Default::default()
    });
    let _cleanup = StopLive(deps.clone());
    let original = login::LoginService::new(deps.clone(), &path, clock()).unwrap();
    let started = original.execute(
        &login::Action::Start {
            request_id: REQUEST.into(),
            harness: "claude-code",
            connection_id: Some(CONNECTION.into()),
            alias: None,
        },
        SESSION,
    );
    assert!(started
        .flow
        .as_ref()
        .is_some_and(|flow| flow.state == "waiting" && flow.can_cancel));
    let flow = started.flow.unwrap();
    let recovered = login::LoginService::new(deps.clone(), &path, clock()).unwrap();
    recovered.read(
        &login::Target {
            flow_id: flow.flow_id.clone(),
            connection_id: CONNECTION.into(),
        },
        SESSION,
    );
    recovered.recover(
        &login::Recovery {
            request_id: REQUEST.into(),
            harness: "claude-code",
            connection_id: Some(CONNECTION.into()),
        },
        SESSION,
    );
    recovered.execute(
        &login::Action::Start {
            request_id: "00000000-0000-4000-8000-000000000004".into(),
            harness: "claude-code",
            connection_id: Some(CONNECTION.into()),
            alias: None,
        },
        SESSION,
    );
    let foreign = recovered.read(
        &login::Target {
            flow_id: flow.flow_id,
            connection_id: CONNECTION.into(),
        },
        "different-session",
    );
    assert!(foreign.flow.is_none());
    assert_eq!(
        deps.launches.load(Ordering::SeqCst),
        1,
        "recovery must never start another official writer"
    );
    assert!(deps.controls.lock().unwrap()[0].closed().is_none());
    let store = Store::<login::Record>::new(&path, clock()).unwrap();
    assert!(store
        .find_request(&digest(SESSION), REQUEST)
        .unwrap()
        .is_some_and(|record| record.phase == "running"));
}
#[test]
fn a_captured_live_setup_writer_survives_recovery_and_prevents_duplicate_launch() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let path = root.path().to_string_lossy().into_owned();
    let deps = Arc::new(Inert {
        child_root: Some(root.path().into()),
        ..Default::default()
    });
    let _cleanup = StopLive(deps.clone());
    let original = setup::SetupService::new(deps.clone(), &path, clock()).unwrap();
    let started = original.execute(
        &setup::Action::Start {
            request_id: REQUEST.into(),
            source: "claude-primary",
            intent: "login",
            connection_id: Some(CONNECTION.into()),
        },
        SESSION,
    );
    assert!(started
        .setup
        .as_ref()
        .is_some_and(|flow| flow.state == "waiting" && flow.can_cancel));
    let flow = started.setup.unwrap();
    let recovered = setup::SetupService::new(deps.clone(), &path, clock()).unwrap();
    recovered.read(
        &setup::Target {
            flow_id: flow.flow_id.clone(),
            connection_id: CONNECTION.into(),
        },
        SESSION,
    );
    recovered.recover(
        &setup::Recovery {
            request_id: REQUEST.into(),
            source: "claude-primary",
            connection_id: Some(CONNECTION.into()),
        },
        SESSION,
    );
    recovered.execute(
        &setup::Action::Start {
            request_id: "00000000-0000-4000-8000-000000000004".into(),
            source: "claude-primary",
            intent: "login",
            connection_id: Some(CONNECTION.into()),
        },
        SESSION,
    );
    let foreign = recovered.read(
        &setup::Target {
            flow_id: flow.flow_id,
            connection_id: CONNECTION.into(),
        },
        "different-session",
    );
    assert!(foreign.setup.is_none());
    assert_eq!(
        deps.launches.load(Ordering::SeqCst),
        1,
        "recovery must never start another official writer"
    );
    assert!(deps.controls.lock().unwrap()[0].closed().is_none());
    let store = Store::<setup::Record>::new(&path, clock()).unwrap();
    assert!(store
        .find_request(&digest(SESSION), REQUEST)
        .unwrap()
        .is_some_and(|record| record.phase == "writer"));
}

#[test]
fn completed_unknown_setup_observation_is_terminal_and_is_not_polled_again() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let path = root.path().to_string_lossy().into_owned();
    let deps = Arc::new(Inert::default());
    let service = setup::SetupService::new(deps.clone(), &path, clock()).unwrap();
    let result = service.execute(
        &setup::Action::Start {
            request_id: REQUEST.into(),
            source: "claude-primary",
            intent: "observe",
            connection_id: Some(CONNECTION.into()),
        },
        SESSION,
    );
    assert!(
        result.setup.as_ref().is_some_and(
            |flow| flow.state == "failed" && flow.error == Some("native_setup_readback_failed")
        ),
        "a completed inconclusive observation must not remain pending"
    );
    let flow = result.setup.unwrap();
    let effects = deps.effects.load(Ordering::SeqCst);
    service.read(
        &setup::Target {
            flow_id: flow.flow_id,
            connection_id: CONNECTION.into(),
        },
        SESSION,
    );
    service.recover(
        &setup::Recovery {
            request_id: REQUEST.into(),
            source: "claude-primary",
            connection_id: Some(CONNECTION.into()),
        },
        SESSION,
    );
    assert_eq!(
        deps.effects.load(Ordering::SeqCst),
        effects,
        "poll and recovery must not restart a completed observation"
    );
    let store = Store::<setup::Record>::new(&path, clock()).unwrap();
    assert!(store
        .find_request(&digest(SESSION), REQUEST)
        .unwrap()
        .is_some_and(|record| record.phase == "settled" && record.state == "failed"));
}
#[test]
fn legacy_idle_and_settled_pending_setup_markers_recover_without_probing() {
    for phase in ["idle", "settled"] {
        let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let path = root.path().to_string_lossy().into_owned();
        let store = Store::<setup::Record>::new(&path, clock()).unwrap();
        let record = setup::Record {
            owner_hash: digest(SESSION),
            request_id: REQUEST.into(),
            request_fingerprint: "a".repeat(64),
            flow_id: FLOW.into(),
            connection_id: CONNECTION.into(),
            source: "claude-primary",
            intent: "observe",
            phase,
            state: "pending",
            observation: "unknown",
            execution: "existing_route",
            repair: None,
            error: None,
            created_at: 1,
            updated_at: 1,
        };
        assert!(store.claim(&record).unwrap());
        let deps = Arc::new(Inert::default());
        let service = setup::SetupService::new(deps.clone(), &path, clock()).unwrap();
        let outcome = service.recover(
            &setup::Recovery {
                request_id: REQUEST.into(),
                source: "claude-primary",
                connection_id: Some(CONNECTION.into()),
            },
            SESSION,
        );
        assert!(
            outcome
                .setup
                .as_ref()
                .is_some_and(|flow| flow.state == "failed"),
            "legacy pending observation metadata must terminate"
        );
        assert_eq!(deps.effects.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn setup_duplicate_waiter_does_not_block_the_original_reply() {
    use std::{sync::mpsc, time::Duration};

    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let (entered, observing) = mpsc::channel();
    let (release, resume) = mpsc::channel();
    let deps = Arc::new(Inert {
        observation: Some((entered, std::sync::Mutex::new(resume))),
        ..Default::default()
    });
    let path = root.path().to_string_lossy();
    let service = setup::SetupService::new(deps.clone(), &path, clock()).unwrap();
    let (done, replies) = mpsc::channel();
    let (started, ready) = mpsc::channel();
    let timeout = Duration::from_secs(5);
    let submit = || {
        let (service, started, done) = (service.clone(), started.clone(), done.clone());
        std::thread::spawn(move || {
            let action = setup::Action::Start {
                request_id: REQUEST.into(),
                source: "claude-primary",
                intent: "observe",
                connection_id: Some(CONNECTION.into()),
            };
            started.send(()).unwrap();
            done.send(service.execute(&action, SESSION)).unwrap();
        })
    };
    let original = submit();
    ready.recv_timeout(timeout).unwrap();
    observing.recv_timeout(timeout).unwrap();
    let duplicate = submit();
    ready.recv_timeout(timeout).unwrap();
    // Both callers must remain pending until the single observation completes.
    assert_eq!(
        replies.recv_timeout(Duration::from_millis(200)),
        Err(mpsc::RecvTimeoutError::Timeout)
    );
    release.send(()).unwrap();
    let first = replies.recv_timeout(timeout).expect("setup stalled while publishing");
    let second = replies.recv_timeout(timeout).expect("duplicate never received the reply");
    original.join().unwrap();
    duplicate.join().unwrap();
    assert_eq!(first.error, Some("native_setup_readback_failed"));
    assert_eq!(first, second);
    assert_eq!(deps.effects.load(Ordering::SeqCst), 1);
}

#[test]
fn setup_cancel_and_retry_are_bound_to_the_original_session() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let deps = Arc::new(Inert::default());
    let path = root.path().to_string_lossy();
    let service = setup::SetupService::new(deps.clone(), &path, clock()).unwrap();
    let start = setup::Action::Start {
        request_id: REQUEST.into(),
        source: "claude-primary",
        intent: "observe",
        connection_id: Some(CONNECTION.into()),
    };
    let failed = service.execute(&start, SESSION);
    assert_eq!(failed.status(), 409);
    assert_eq!(failed.error, Some("native_setup_readback_failed"));
    assert_eq!(service.execute(&start, SESSION), failed);
    let flow_id = failed.setup.unwrap().flow_id;
    let cancel = setup::Action::Cancel {
        flow_id: flow_id.clone(),
        connection_id: CONNECTION.into(),
    };
    let retry = setup::Action::Retry {
        request_id: "00000000-0000-4000-8000-000000000004".into(),
        flow_id: flow_id.clone(),
        connection_id: CONNECTION.into(),
    };
    for action in [&cancel, &retry] {
        assert_eq!(service.execute(action, "other").status(), 404);
    }
    let target = setup::Target { flow_id: flow_id.clone(), connection_id: CONNECTION.into() };
    let recovery = setup::Recovery {
        request_id: REQUEST.into(),
        source: "claude-primary",
        connection_id: Some(CONNECTION.into()),
    };
    for key in ["", &"x".repeat(4097)] {
        let invalid = service.execute(&cancel, key);
        assert_eq!(invalid.status(), 400);
        assert_eq!(invalid.error, Some("native_setup_request_invalid"));
        assert_eq!(service.read(&target, key), invalid);
        assert_eq!(service.recover(&recovery, key), invalid);
    }
    let cancelled = service.execute(&cancel, SESSION);
    assert_eq!(cancelled.status(), 200);
    assert_eq!(cancelled.setup.as_ref().unwrap().state, "cancelled");
    assert_eq!(service.read(&target, SESSION), cancelled);
    assert_eq!(service.recover(&recovery, SESSION), cancelled);
    assert_eq!(deps.effects.load(Ordering::SeqCst), 1);
    let retried = service.execute(&retry, SESSION);
    assert_eq!(retried.error, Some("native_setup_readback_failed"));
    assert_ne!(retried.setup.unwrap().flow_id, flow_id);
    assert_eq!(deps.effects.load(Ordering::SeqCst), 2);
    assert_eq!(deps.launches.load(Ordering::SeqCst), 0);
}

#[test]
fn setup_storage_errors_match_across_commands_and_queries() {
    let root = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let file = root.path().join("not-a-directory");
    std::fs::write(&file, b"fixture").unwrap();
    let deps = Arc::new(Inert::default());
    let service = setup::SetupService::new(deps.clone(), &file.to_string_lossy(), clock()).unwrap();
    let start = setup::Action::Start {
        request_id: REQUEST.into(),
        source: "claude-primary",
        intent: "observe",
        connection_id: Some(CONNECTION.into()),
    };
    let target = setup::Target { flow_id: FLOW.into(), connection_id: CONNECTION.into() };
    let recovery = setup::Recovery {
        request_id: REQUEST.into(),
        source: "claude-primary",
        connection_id: Some(CONNECTION.into()),
    };
    let failed = service.execute(&start, SESSION);
    assert_eq!(failed.status(), 409);
    assert_eq!(failed.error, Some("native_setup_store_unavailable"));
    assert_eq!(service.read(&target, SESSION), failed);
    assert_eq!(service.recover(&recovery, SESSION), failed);
    assert_eq!(deps.effects.load(Ordering::SeqCst), 0);
}
