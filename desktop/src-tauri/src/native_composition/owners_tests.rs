use super::*;
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::Mutex,
};

#[test]
fn studio_client_run_evidence_is_bound_at_native_startup() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let values = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), root.display().to_string()),
        ("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), root.join("settings.json").display().to_string()),
    ]);
    let owners = foreign_owners(&values, None, None);
    let missing = crate::native_route_extensions::fn4_missing_with(&owners);
    assert!(!missing.message_evidence, "finished native runs must have an actor-scoped message evidence owner");
    assert!(!missing.goal_evidence, "native goal evidence must be composed with the same journal owner");
}

fn projects(root: &std::path::Path) -> ProjectsContext {
    ProjectsContext {
        storage_root: root.join("workspaces"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    }
}
fn context(root: &std::path::Path) -> Context {
    Context::new(projects(root))
}

#[test]
fn provisional_guest_waits_for_a_settled_import_destination() {
    use crate::proxy::cookies::{SessionAuthority, SessionCookieJar};
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let mut guest = context(&root);
    let synthetic = "local-import-synthetic-session-for-tests";
    let values = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), guest.projects.profile_dir.display().to_string()),
        ("CODEVALANCHE_SESSION_SECRET".into(), synthetic.into()),
        ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
        ("NODE_ENV".into(), "production".into()),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(), root.join("unused").display().to_string()),
    ]);
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(synthetic)));
    let allowed = autosync_guard(&values, &jar);
    assert_eq!(allowed(&guest), None);
    let decision = Arc::new(Mutex::new(None));
    let read = decision.clone();
    assert!(jar.guest_autosync.set(Box::new(move || *read.lock().unwrap())).is_ok());
    assert_eq!(allowed(&guest), None);
    *decision.lock().unwrap() = Some(false);
    assert_eq!(allowed(&guest), Some(false));
    *decision.lock().unwrap() = Some(true);
    assert_eq!(allowed(&guest), Some(true));
    guest.projects.owner_id = "another-owner".into();
    assert_eq!(allowed(&guest), Some(false));
    guest.projects.owner_id = "local-user".into();
    guest.projects.tenant_id = "another-tenant".into();
    assert_eq!(allowed(&guest), Some(false));
    drop(jar);
    assert_eq!(allowed(&context(&root)), Some(false));
}

#[test]
fn archive_policy_reads_fn7_settings_and_the_automation_ledger() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    for dir in ["workspaces", "profile", "home", "code"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let profile = root.join("profile");
    let policy = Fn7ArchivePolicy {
        store: settings::SettingsStore::new(settings::SettingsEnvironment::user_data(&profile)),
    };
    let ctx = context(&root);
    let defaults = policy.settings(&ctx).expect("defaults when nothing is saved");
    assert!(!defaults.auto_archive_inactive_conversations);
    assert_eq!(defaults.archive_after_days, 7);
    let mut saved_file = policy.store.get_api(&settings::NoRuntimeEvidence).unwrap()["settings"].clone();
    saved_file["archive"] = json!({"autoArchiveInactiveConversations":true,"archiveAfterDays":45});
    std::fs::write(profile.join("settings.json"), saved_file.to_string()).unwrap();
    let saved = policy.settings(&ctx).unwrap();
    assert!(saved.auto_archive_inactive_conversations);
    assert_eq!(saved.archive_after_days, 45);

    let manifest = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Archive fixture","rootDir":root.join("code"),"fidelityMode":"close"}),
    )
    .unwrap()["workspace"]
        .clone();
    assert!(policy.automation_runs(&ctx, &manifest).unwrap().is_empty());
    let metadata = codevalanche_projects::registry::metadata_root(&ctx.projects, &manifest).unwrap();
    let run = |id: &str, outcome: &str, extra: Value| {
        let mut row = json!({"runId":id,"automationId":"auto-1","startedAt":format!("2026-10-2{id}T00:00:00.000Z"),
            "outcome":outcome,"triggerFired":"manual","mode":"local","findings":[],"changedPaths":[],
            "definition":{"kind":"thread_retention"}});
        for (k, v) in extra.as_object().unwrap() {
            row[k] = v.clone();
        }
        row
    };
    // L7a: Node's ledger lives under `.creator`; a file beside it is not the ledger.
    std::fs::create_dir_all(metadata.join("automations")).unwrap();
    std::fs::write(metadata.join("automations/runs.json"), serde_json::to_vec(&json!([run("9", "waiting_review", json!({"conversationId":"stray"}))])).unwrap()).unwrap();
    assert!(policy.automation_runs(&ctx, &manifest).unwrap().is_empty());
    std::fs::create_dir_all(metadata.join(".creator/automations")).unwrap();
    std::fs::write(
        metadata.join(".creator/automations/runs.json"),
        serde_json::to_vec(&json!([
            run("1", "waiting_review", json!({"conversationId":"conv-a"})),
            run("2", "success", json!({"conversationId":"conv-b","pendingDiffApprovalId":"d1"})),
            run("3", "success", json!({})),
        ]))
        .unwrap(),
    )
    .unwrap();
    let runs = policy.automation_runs(&ctx, &manifest).unwrap();
    assert_eq!(runs.len(), 3);
    let by = |c: &str| runs.iter().find(|r| r.conversation_id.as_deref() == Some(c)).unwrap();
    assert!(by("conv-a").waiting_review && !by("conv-a").pending_diff_approval);
    assert!(by("conv-b").pending_diff_approval && !by("conv-b").waiting_review);
    assert!(runs.iter().all(|r| r.kind.as_deref() == Some("thread_retention")));
    assert!(runs.iter().all(|r| r.automation_id == "auto-1"));
}

#[test]
fn cloud_targets_follow_node_routing_with_fn2_credentials() {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let profile_text = profile.to_string_lossy().into_owned();
    let values: HashMap<&str, &str> = HashMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", profile_text.as_str()),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "fn4-cloud-fixture"),
        ("GROQ_API_KEY", "synthetic-groq"),
    ]);
    let ai = crate::native_route_extensions::ai_connections::prepare(&values)
        .expect("FN-2 owner composes");
    let owner = Fn2CloudTargets { credentials: ai };
    let ctx = context(&profile);
    let keys = owner.keys(&ctx).unwrap();
    assert!(keys.groq && !keys.openai);
    match owner.resolve(&ctx, "groq", "claude-opus").unwrap() {
        CloudResolution::Available { target, provider_id } => {
            assert_eq!(provider_id, "groq");
            assert_eq!(target.api_key.as_deref(), Some("synthetic-groq"));
            assert_eq!(target.base_url, "https://api.groq.com/openai/v1");
        }
        CloudResolution::Unavailable { code, .. } => panic!("groq refused: {code}"),
    }
    let code = |model: &str| match owner.resolve(&ctx, "openai", model).unwrap() {
        CloudResolution::Unavailable { code, .. } => code,
        CloudResolution::Available { .. } => "available".into(),
    };
    assert_eq!(code("claude-opus-5-5"), "openai-needs-openai-model");
    assert_eq!(code("auto"), "openai-needs-openai-model");
    assert_eq!(code("gpt-5"), "no-openai-key");
    assert_eq!(code("openai:gpt-5"), "no-openai-key");
    assert!(owner.resolve(&ctx, "unknown", "gpt-5").is_err());
}

struct Reservation(Arc<Mutex<Vec<&'static str>>>);
impl ProjectQuiescence for Reservation {
    fn check_current(&self) -> ProjectsResult<()> {
        self.0.lock().unwrap().push("check");
        Ok(())
    }
}
struct Runtime(Arc<Mutex<Vec<&'static str>>>);
impl RuntimeQuiescence for Runtime {
    fn reserve(
        &self,
        _: &ProjectsContext,
        _: &ProjectLifecycleScope,
    ) -> ProjectsResult<Box<dyn ProjectQuiescence>> {
        self.0.lock().unwrap().push("reserve");
        Ok(Box::new(Reservation(self.0.clone())))
    }
}
struct Preview(Arc<Mutex<Vec<&'static str>>>);
impl PreviewStop for Preview {
    fn stop_workspace(&self, _: &ProjectsContext, id: &str) -> ProjectsResult<()> {
        assert_eq!(id, "cws_1");
        self.0.lock().unwrap().push("preview");
        Ok(())
    }
}

#[test]
fn quiescence_requires_fn3_and_fn6_and_reserves_before_stopping_preview() {
    let temp = tempfile::tempdir().unwrap();
    let ctx = projects(temp.path());
    let scope = ProjectLifecycleScope {
        workspace_id: "cws_1".into(),
        metadata_root: PathBuf::from("/m"),
        code_roots: vec![],
        conversation_ids: vec![],
    };
    let calls = Arc::new(Mutex::new(vec![]));
    let preview: Arc<dyn PreviewStop> = Arc::new(Preview(calls.clone()));
    let missing = ProjectQuiescenceOwner {
        runtime: None,
        preview: Some(preview.clone()),
    };
    assert_eq!(
        missing.quiesce_project(&ctx, &scope).err().map(|e| e.status),
        Some(503)
    );
    assert!(calls.lock().unwrap().is_empty(), "no partial quiescence");
    let bound = ProjectQuiescenceOwner {
        runtime: Some(Arc::new(Runtime(calls.clone()))),
        preview: Some(preview),
    };
    let guard = bound.quiesce_project(&ctx, &scope).ok().unwrap();
    assert!(guard.check_current().is_ok());
    assert_eq!(*calls.lock().unwrap(), ["reserve", "preview", "check", "check"]);
}

struct SlowRuntime(Arc<Mutex<Vec<&'static str>>>);
impl RuntimeQuiescence for SlowRuntime {
    fn reserve(&self, _: &ProjectsContext, _: &ProjectLifecycleScope) -> ProjectsResult<Box<dyn ProjectQuiescence>> {
        std::thread::sleep(std::time::Duration::from_millis(300));
        Ok(Box::new(Reservation(self.0.clone())))
    }
}

/// DRUM-ZI-28n: 38 s of the 28 Nov deletion went to stopping the project; the
/// slow-answer line now says whether the runs or the preview held it.
#[test]
fn quiescing_a_project_names_how_long_its_runs_took_to_reserve() {
    let temp = tempfile::tempdir().unwrap();
    let ctx = projects(temp.path());
    let scope = ProjectLifecycleScope {
        workspace_id: "cws_1".into(),
        metadata_root: PathBuf::from("/m"),
        code_roots: vec![],
        conversation_ids: vec![],
    };
    let calls = Arc::new(Mutex::new(vec![]));
    let owner = ProjectQuiescenceOwner {
        runtime: Some(Arc::new(SlowRuntime(calls.clone()))),
        preview: Some(Arc::new(Preview(calls))),
    };
    codevalanche_projects::answer_steps::begin();
    assert!(owner.quiesce_project(&ctx, &scope).is_ok());
    let steps = codevalanche_projects::answer_steps::finish().expect("quiescence timed its steps");
    let runs: u64 = steps
        .split(',')
        .find_map(|step| step.strip_prefix("quiesce_runs:"))
        .expect("the runs' reservation is named")
        .parse()
        .unwrap();
    assert!(runs >= 300, "{steps}");
    assert!(steps.contains("quiesce_recheck:"), "{steps}");
}

#[test]
fn fn4_row_relays_the_archive_plan_until_fn3_run_evidence_is_bound() {
    use crate::proxy::http_ingress::{
        extensions::ExtensionRequest,
        session::{AdmittedSession, SessionSource},
    };
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    for dir in ["workspaces", "profile", "home"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let text = |p: &str| root.join(p).to_string_lossy().into_owned();
    let values: BTreeMap<String, String> = [
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), text("profile")),
        ("CODEVALANCHE_WORKSPACE_ROOT".to_owned(), text("workspaces")),
        ("CODEVALANCHE_NATIVE_FN4_HOME_DIR".to_owned(), text("home")),
        ("CODEVALANCHE_NATIVE_ROUTES_FN4".to_owned(), "1".to_owned()),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".to_owned(), "fn4-owners".to_owned()),
    ]
    .into_iter()
    .collect();
    let owners = foreign_owners(&values, None, None);
    assert!(owners.archive_policy.is_some(), "FN-7 settings owner composes");
    assert!(owners.cloud.is_some(), "FN-2 credential owner composes");
    assert!(owners.project_lifecycle.is_none(), "no FN-3 reservation: deletion relays");
    let calls = Arc::new(Mutex::new(vec![]));
    let complete = foreign_owners(
        &values,
        Some(Arc::new(Preview(calls.clone()))),
        Some(Arc::new(Runtime(calls))),
    );
    assert!(complete.project_lifecycle.is_some(), "FN-3 + FN-6 compose the gate");
    // One binding per process; a sibling test may have bound the same shape.
    let _ = crate::native_route_extensions::bind_fn4_foreign_owners(owners);
    let refs: HashMap<&str, &str> = values.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let row = crate::native_route_extensions::REGISTERED
        .iter()
        .find(|row| row.name == "fn4")
        .unwrap();
    let handler = (row.build)(&refs).expect("fn4 row builds");
    let session = AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "fn4-owners".into(),
        issued_at_ms: 1,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    };
    let uri: http::Uri = "http://127.0.0.1:9/api/codevalanche-desktop/archive/sweep-plan"
        .parse()
        .unwrap();
    // FN-7's archive settings are bound, but the plan also needs FN-3's run
    // evidence (active/queued conversations); without it every workspace
    // would come back unevaluated, so Node keeps answering.
    let answer = handler.serve(&ExtensionRequest {
        method: &http::Method::GET,
        uri: &uri,
        headers: &http::HeaderMap::new(),
        action: "workspace.read",
        session: &session,
        body: &[],
    });
    assert_eq!(answer.err(), Some("fn4_archive_sweep_owner_missing"));
}

#[test]
fn prepared_fn2_owner_joins_the_single_legacy_reload() {
    use crate::native_route_extensions::ai_connections::{compose_reloader, native_reloader, prepare, ReloadMode};
    use std::sync::atomic::{AtomicUsize, Ordering};
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let text = profile.to_string_lossy().into_owned();
    let values: HashMap<&str, &str> = HashMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", text.as_str()),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "fn2-reload-fixture"),
    ]);
    let calls = Arc::new(AtomicUsize::new(0));
    let legacy = |ok: bool| {
        let calls = calls.clone();
        Arc::new(move |_: &str, _: &str| {
            calls.fetch_add(1, Ordering::SeqCst);
            ok
        }) as Arc<dyn Fn(&str, &str) -> bool + Send + Sync>
    };
    // No native owner for this launch: the legacy reload alone answers.
    assert!(native_reloader(&profile, "fn2-reload-fixture").is_none());
    assert!(compose_reloader(&profile, "fn2-reload-fixture", legacy(true), ReloadMode::NativeAndLegacy)("set", "groq"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let _owner = prepare(&values).expect("FN-2 owner composes");
    assert!(native_reloader(&profile, "fn2-reload-fixture").is_some());
    // With the owner held, both run once; a failed legacy reload stays restart_required.
    assert!(!compose_reloader(&profile, "fn2-reload-fixture", legacy(false), ReloadMode::NativeAndLegacy)("set", "groq"));
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn history_paging_follows_the_signed_kill_switch() {
    let temp = tempfile::tempdir().unwrap();
    let owner = RemotePagingSwitch { profile: temp.path().to_path_buf() };
    let ctx = context(temp.path());
    assert!(owner.enabled(&ctx).unwrap(), "no feed ever applied: paging on");
    let state = |disabled: bool| {
        json!({"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":1,
            "features":{"conversationHistoryPaging":{"disabled":disabled,"issuedAtMs":1}}})
        .to_string()
    };
    std::fs::write(crate::remote_features::remote_kill_switch_path(temp.path()), state(true)).unwrap();
    assert!(!owner.enabled(&ctx).unwrap());
    std::fs::write(crate::remote_features::remote_kill_switch_path(temp.path()), state(false)).unwrap();
    assert!(owner.enabled(&ctx).unwrap());
}

#[test]
fn provisional_guest_waits_for_a_slow_restore() {
    use crate::proxy::cookies::{SessionAuthority, SessionCookieJar};
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let guest = context(&root);
    let synthetic = "local-import-synthetic-session-for-tests";
    let values = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), guest.projects.profile_dir.display().to_string()),
        ("CODEVALANCHE_SESSION_SECRET".into(), synthetic.into()),
        ("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into()),
        ("NODE_ENV".into(), "production".into()),
        ("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".into(), root.join("unused").display().to_string()),
    ]);
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(synthetic)));
    let allowed = autosync_guard(&values, &jar);
    // The local session is valid, but the account owner has not finished restoring.
    let pending = Arc::new(Mutex::new(None));
    let state = pending.clone();
    assert!(jar.guest_autosync.set(Box::new(move || *state.lock().unwrap())).is_ok());
    for _ in 0..3 {
        assert_eq!(allowed(&guest), None, "a provisional Guest must wait for restoration");
    }
    // A settled account owns the catch-up even before another callback observes it.
    *pending.lock().unwrap() = Some(false);
    assert_eq!(allowed(&guest), Some(false));
    assert!(!guest.projects.storage_root.exists());
}
