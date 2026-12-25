use codevalanche_projects::{files, registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}};
fn fixture() -> (tempfile::TempDir, ProjectsContext, Value) {
    let base =
        Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    fs::create_dir_all(&base).unwrap();
    let t = tempfile::tempdir_in(base).unwrap();
    let c = ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: None,
    };
    let m = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Review fixture"}),
    )
    .unwrap()["workspace"]
        .clone();
    (t, c, m)
}
#[test]
fn missing_lifecycle_authority_refuses_populated_canonical_agent_state_without_legacy_markers() {
    let (_t, c, m) = fixture();
    let root = c.workspace_dir(m["id"].as_str().unwrap()).unwrap();
    fs::create_dir_all(c.profile_dir.join("agent-event-log")).unwrap();
    fs::write(c.profile_dir.join("agent-event-log/events.jsonl"),format!("{}\n",json!({"kind":"run.started","payload":{"workspaceId":m["id"],"conversationId":"default","status":"interrupted"}}))).unwrap();
    let r = registry::handle(
        &c,
        "DELETE",
        m["id"].as_str(),
        &BTreeMap::new(),
        &Value::Null,
    );
    assert!(
        r.is_err(),
        "missing native Agent owner must not prove the project unoccupied"
    );
    assert!(root.join(".creator/workspace.json").exists());
    assert!(!root.join("registry-removed.json").exists());
}
#[test]
fn creation_and_duplicate_activity_keep_trusted_actor_claims() {
    let (_t, c, _) = fixture();
    let trusted = json!({"actorUserId":c.owner_id,"actorTenantId":c.tenant_id,"requestId":"trusted-request","authProvider":"native-session","entitlementSource":"native-grants"});
    let new=files::with_actor_metadata(&c,trusted.clone(),||registry::handle(&c,"POST",None,&BTreeMap::new(),&json!({"name":"Attributed","requestId":"forged","authProvider":"forged","entitlementSource":"forged"}))).unwrap();
    let source = &new["workspace"];
    for m in [
        source.clone(),
        files::with_actor_metadata(&c, trusted.clone(), || {
            registry::duplicate(
                &c,
                source["id"].as_str().unwrap(),
                &json!({"name":"Attributed copy"}),
            )
        })
        .unwrap(),
    ] {
        let root = c.workspace_dir(m["id"].as_str().unwrap()).unwrap();
        let activity: Value =
            serde_json::from_slice(&fs::read(root.join(".creator/activity.json")).unwrap())
                .unwrap();
        for (k, v) in trusted.as_object().unwrap() {
            assert_eq!(&activity["entries"][0][k], v);
        }
        let index: Value =
            serde_json::from_slice(&fs::read(root.join(".creator/snapshots/index.json")).unwrap())
                .unwrap();
        let snapshot: Value = serde_json::from_slice(
            &fs::read(root.join(".creator/snapshots").join(format!(
                "{}.json",
                index["snapshots"][0]["id"].as_str().unwrap()
            )))
            .unwrap(),
        )
        .unwrap();
        for (k, v) in trusted.as_object().unwrap() {
            assert_eq!(&snapshot[k], v);
        }
    }
}
#[test]
fn deletion_serializes_with_the_shared_files_mutation_owner() {
    use std::time::Duration;
    let (_t, c, m) = fixture();
    let id = m["id"].as_str().unwrap().to_string();
    let root = c.workspace_dir(&id).unwrap();
    fs::write(
        root.join(".creator/inflight-journal-sentinel"),
        b"recovery evidence",
    )
    .unwrap();
    let hold = files::mutation_lock();
    fs::write(
        root.join("committed-save.txt"),
        b"the save committed this code before deletion",
    )
    .unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        started_tx.send(()).unwrap();
        tx.send(registry::handle(
            &c,
            "DELETE",
            Some(&id),
            &BTreeMap::new(),
            &Value::Null,
        ))
        .unwrap();
    });
    started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(
        rx.recv_timeout(Duration::from_millis(150)).is_err(),
        "DELETE bypassed Files mutation owner"
    );
    assert_eq!(
        fs::read(root.join(".creator/inflight-journal-sentinel")).unwrap(),
        b"recovery evidence"
    );
    assert!(!root.join("registry-removed.json").exists());
    drop(hold);
    assert!(rx.recv_timeout(Duration::from_secs(8)).unwrap().is_ok());
    worker.join().unwrap();
    assert!(!root.join(".creator").exists());
    assert!(root.join("registry-removed.json").is_file());
    assert_eq!(
        fs::read(root.join("committed-save.txt")).unwrap(),
        b"the save committed this code before deletion"
    );
}
#[test]
fn deletion_honors_the_compatible_workspace_lease() {
    use std::time::Duration;
    let (_t, c, m) = fixture();
    let id = m["id"].as_str().unwrap().to_string();
    let root = c.workspace_dir(&id).unwrap();
    let hold = files::lease::DirectoryLease::workspace(&c, &m).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        started_tx.send(()).unwrap();
        tx.send(registry::handle(
            &c,
            "DELETE",
            Some(&id),
            &BTreeMap::new(),
            &Value::Null,
        ))
        .unwrap();
    });
    started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(
        rx.recv_timeout(Duration::from_millis(150)).is_err(),
        "DELETE bypassed compatible workspace lease"
    );
    assert!(root.join(".creator/workspace.json").exists());
    drop(hold);
    assert!(rx.recv_timeout(Duration::from_secs(8)).unwrap().is_ok());
    worker.join().unwrap();
    assert!(!root.join(".creator").exists());
}
#[test]
fn authoritative_agent_reservation_refuses_without_legacy_files() {
    struct Occupied;
    impl registry::ProjectLifecycleService for Occupied {
        fn quiesce_project(
            &self,
            _: &ProjectsContext,
            scope: &registry::ProjectLifecycleScope,
        ) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            assert!(scope.conversation_ids.contains(&"default".into()));
            Err(codevalanche_projects::ProjectsError::new(
                409,
                "project_delete_running",
                "project_delete_running",
            )
            .with_details(json!({"paths":[]})))
        }
    }
    let (_t, c, m) = fixture();
    let id = m["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    let before = fs::read(root.join("README.md")).unwrap();
    let error = registry::handle_with_runtime_services(
        &c,
        "DELETE",
        Some(id),
        &BTreeMap::new(),
        &Value::Null,
        &codevalanche_projects::preferences::ExistingProjectsSettings,
        &registry::NoScheduledProjectAuthorities,
        &Occupied,
    )
    .unwrap_err();
    let response = codevalanche_projects::http::error_response(error);
    assert_eq!(response.status, 409);
    assert_eq!(
        response.body,
        json!({"ok":false,"code":"project_delete_running","error":"project_delete_running","paths":[]})
    );
    assert_eq!(fs::read(root.join("README.md")).unwrap(), before);
    assert!(root.join(".creator/workspace.json").exists());
    assert!(!root.join("registry-removed.json").exists());
    assert!(!root.join(".creator/workspace.lease.json").exists());
}
#[test]
fn quiescence_runs_after_preflight_and_remains_held_through_retirement() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    };
    struct Lifecycle {
        held: Arc<AtomicBool>,
        events: Arc<Mutex<Vec<String>>>,
    }
    struct Guard {
        held: Arc<AtomicBool>,
        events: Arc<Mutex<Vec<String>>>,
    }
    impl registry::ProjectQuiescence for Guard {
        fn check_current(&self) -> codevalanche_projects::ProjectsResult<()> {
            assert!(self.held.load(Ordering::SeqCst));
            self.events.lock().unwrap().push("check".into());
            Ok(())
        }
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            assert!(self.held.swap(false, Ordering::SeqCst));
            self.events.lock().unwrap().push("release".into());
        }
    }
    impl registry::ProjectLifecycleService for Lifecycle {
        fn quiesce_project(
            &self,
            _: &ProjectsContext,
            s: &registry::ProjectLifecycleScope,
        ) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            assert!(s.metadata_root.join(".creator/workspace.json").exists());
            assert!(s
                .metadata_root
                .join(".creator/workspace.lease.json")
                .exists());
            assert!(!s.metadata_root.join("registry-removed.json").exists());
            assert!(s.conversation_ids.contains(&"conversation-one".into()));
            assert!(s.conversation_ids.contains(&"default".into()));
            assert!(!self.held.swap(true, Ordering::SeqCst));
            self.events.lock().unwrap().push("quiesce".into());
            Ok(Box::new(Guard {
                held: self.held.clone(),
                events: self.events.clone(),
            }))
        }
    }
    struct Automation {
        held: Arc<AtomicBool>,
        events: Arc<Mutex<Vec<String>>>,
        root: PathBuf,
    }
    impl registry::ProjectAutomationService for Automation {
        fn prepare_project_deletion(
            &self,
            _: &ProjectsContext,
            _: &[PathBuf],
        ) -> codevalanche_projects::ProjectsResult<()> {
            assert!(!self.held.load(Ordering::SeqCst));
            self.events.lock().unwrap().push("preflight".into());
            Ok(())
        }
        fn retire_project_authorities(
            &self,
            _: &ProjectsContext,
            _: &[PathBuf],
        ) -> codevalanche_projects::ProjectsResult<Vec<String>> {
            assert!(self.held.load(Ordering::SeqCst));
            assert!(!self.root.join(".creator").exists());
            self.events.lock().unwrap().push("retire".into());
            Ok(vec![])
        }
    }
    let (_t, c, m) = fixture();
    let root = c.workspace_dir(m["id"].as_str().unwrap()).unwrap();
    fs::write(
        root.join(".creator/conversations.json"),
        serde_json::to_vec(
            &json!({"workspaceId":m["id"],"conversations":[{"id":"conversation-one"}]}),
        )
        .unwrap(),
    )
    .unwrap();
    let held = Arc::new(AtomicBool::new(false));
    let events = Arc::new(Mutex::new(Vec::new()));
    let lifecycle = Lifecycle {
        held: held.clone(),
        events: events.clone(),
    };
    let automation = Automation {
        held: held.clone(),
        events: events.clone(),
        root: root.clone(),
    };
    let r = registry::handle_with_runtime_services(
        &c,
        "DELETE",
        m["id"].as_str(),
        &BTreeMap::new(),
        &Value::Null,
        &codevalanche_projects::preferences::ExistingProjectsSettings,
        &automation,
        &lifecycle,
    )
    .unwrap();
    assert_eq!(r["result"]["warnings"], json!([]));
    assert!(!held.load(Ordering::SeqCst));
    let events = events.lock().unwrap();
    assert_eq!(events.first().unwrap(), "preflight");
    assert_eq!(events[1], "quiesce");
    assert_eq!(events[events.len() - 2], "retire");
    assert_eq!(events.last().unwrap(), "release");
    assert!(events.iter().filter(|e| e.as_str() == "check").count() >= 3);
}
#[test]
fn corrupt_agent_authority_without_provider_is_not_empty_occupancy() {
    let (_t, c, m) = fixture();
    fs::create_dir_all(c.profile_dir.join("agent-events-v2")).unwrap();
    fs::write(
        c.profile_dir.join("agent-events-v2/events.jsonl"),
        b"{corrupt canonical run journal\n",
    )
    .unwrap();
    let id = m["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    let error =
        registry::handle(&c, "DELETE", Some(id), &BTreeMap::new(), &Value::Null).unwrap_err();
    assert_eq!(error.code, "project_delete_running");
    assert_eq!(error.status, 409);
    assert!(root.join(".creator/workspace.json").exists());
    assert!(!root.join("registry-removed.json").exists());
}
#[test]
fn revoked_quiescence_aborts_staging_and_releases_reservation() {
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    struct Lifecycle {
        checks: Arc<AtomicUsize>,
        released: Arc<AtomicBool>,
    }
    struct Guard {
        checks: Arc<AtomicUsize>,
        released: Arc<AtomicBool>,
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            self.released.store(true, Ordering::SeqCst);
        }
    }
    impl registry::ProjectQuiescence for Guard {
        fn check_current(&self) -> codevalanche_projects::ProjectsResult<()> {
            if self.checks.fetch_add(1, Ordering::SeqCst) >= 1 {
                return Err(codevalanche_projects::ProjectsError::new(
                    409,
                    "project_delete_running",
                    "project_delete_running",
                )
                .with_details(json!({"paths":[]})));
            }
            Ok(())
        }
    }
    impl registry::ProjectLifecycleService for Lifecycle {
        fn quiesce_project(
            &self,
            _: &ProjectsContext,
            _: &registry::ProjectLifecycleScope,
        ) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            Ok(Box::new(Guard {
                checks: self.checks.clone(),
                released: self.released.clone(),
            }))
        }
    }
    let (_t, c, m) = fixture();
    let id = m["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    let lifecycle = Lifecycle {
        checks: Arc::new(AtomicUsize::new(0)),
        released: Arc::new(AtomicBool::new(false)),
    };
    let error = registry::handle_with_runtime_services(
        &c,
        "DELETE",
        Some(id),
        &BTreeMap::new(),
        &Value::Null,
        &codevalanche_projects::preferences::ExistingProjectsSettings,
        &registry::NoScheduledProjectAuthorities,
        &lifecycle,
    )
    .unwrap_err();
    assert_eq!(error.code, "project_delete_running");
    assert!(root.join(".creator/workspace.json").exists());
    assert!(!fs::read_dir(&root).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".creator.deleting-")
    }));
    assert!(lifecycle.released.load(Ordering::SeqCst));
    assert!(!root.join("registry-removed.json").exists());
    assert!(!root.join("registry-deletion-intent.json").exists());
    assert!(!root.join(".creator/workspace.lease.json").exists());
}
