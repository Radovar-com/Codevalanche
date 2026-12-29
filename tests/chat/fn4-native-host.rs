include!("fn4-native-host-fixture.rs");
#[test]
fn cached_import_is_live_scoped_and_authorized_before_sources_or_sink() {
    use services::NativeServices;
    let (temp, ctx, host, owners) = fixture();
    owners.denied.store(true, Ordering::SeqCst);
    let response = call(
        &host,
        &ctx,
        "/api/codevalanche-desktop/import/run",
        &json!({"sourceId":"claude-code"}),
    );
    assert_eq!(response.status, 403);
    assert!(!ctx.projects.profile_dir.exists());
    assert!(!ctx.projects.storage_root.exists());
    owners.denied.store(false, Ordering::SeqCst);
    let sources = temp.path().join("sources/claude/project");
    std::fs::create_dir_all(&sources).unwrap();
    std::fs::write(sources.join("session.jsonl"),"{\"type\":\"user\",\"uuid\":\"u\",\"timestamp\":\"2026-10-29T00:00:00.000Z\",\"message\":{\"content\":\"Synthetic question\"}}\n{\"type\":\"assistant\",\"uuid\":\"a\",\"timestamp\":\"2026-10-29T00:00:01.000Z\",\"message\":{\"content\":\"Synthetic answer\"}}\n").unwrap();
    let response = call(
        &host,
        &ctx,
        "/api/codevalanche-desktop/import/run",
        &json!({"sourceId":"claude-code"}),
    );
    assert_eq!(
        response.status,
        200,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    let service = host.import_service(&ctx).unwrap();
    assert!(Arc::ptr_eq(&service, &host.import_service(&ctx).unwrap()));
    let state = service.store.load();
    assert_eq!(state.conversations.len(), 1);
    let workspace = &state.conversations[0].workspace_id;
    let conversation = &state.conversations[0].conversation_id;
    let rows = messages::list(&ctx, workspace, conversation).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].body, "Synthetic answer");
    let outside = ctx.clone().with_now("2026-10-30T00:00:00.000Z");
    let mut outside = outside;
    outside.projects.profile_dir = temp.path().join("foreign-profile");
    assert_eq!(
        host.import_service(&outside).err().unwrap().code,
        "native_profile_mismatch"
    );
    host.shutdown().unwrap();
}
#[test]
fn construction_and_rejected_voice_do_not_load_models_or_create_a_profile() {
    let (_temp, ctx, host, owners) = fixture();
    assert!(!ctx.projects.profile_dir.exists());
    owners.denied.store(true, Ordering::SeqCst);
    let response = call(
        &host,
        &ctx,
        "/api/codevalanche-desktop/voice/synthesis",
        &json!({"action":"speak","text":"synthetic","voiceId":"local:F1","rate":1}),
    );
    assert_eq!(response.status, 403);
    assert!(!ctx.projects.profile_dir.exists());
    assert_eq!(host.resident_voice_sessions(), 0);
    host.shutdown().unwrap();
}
#[test]
fn automatic_methods_match_actual_next_without_calling_domain_owners() {
    let (_temp, ctx, host, owners) = fixture();
    owners.denied.store(true, Ordering::SeqCst);
    let inventory: Value = serde_json::from_str(include_str!("fn4-route-inventory.json")).unwrap();
    // Next's own automatic OPTIONS answer for each route of the inventory, recorded from its code.
    let expected = json!([
        {"path": "/api/codevalanche-desktop/voice/dialogue", "status": 204, "allow": "OPTIONS, POST"},
    ]);
    let expected = expected.as_array().unwrap();
    let paths = |rows: &Value| rows.as_array().unwrap().iter().map(|row| row["path"].clone()).collect::<Vec<_>>();
    assert_eq!(paths(&inventory["routes"]), expected.iter().map(|row| row["path"].clone()).collect::<Vec<_>>());
    for row in expected {
        let path = row["path"]
            .as_str()
            .unwrap()
            .replace("[workspaceId]", "w")
            .replace("[conversationId]", "c");
        let answer = host
            .handle(
                &ctx,
                &Request {
                    method: "OPTIONS",
                    path: &path,
                    query: &BTreeMap::new(),
                    headers: &BTreeMap::new(),
                    body: &[],
                },
                &AtomicBool::new(false),
            )
            .unwrap();
        assert_eq!(
            answer.status,
            row["status"].as_u64().unwrap() as u16,
            "{path}"
        );
        assert_eq!(
            answer.headers.get("allow").map(String::as_str),
            row["allow"].as_str(),
            "{path}"
        );
        assert!(answer.body.is_empty());
    }
    assert_eq!(owners.calls.load(Ordering::SeqCst), 0);
    assert!(!ctx.projects.profile_dir.exists());
}
#[test]
fn head_runs_the_get_action_and_suppresses_success_and_denial_bodies() {
    let (_temp, ctx, host, owners) = fixture();
    let path = "/api/codevalanche-desktop/import/status";
    let query = BTreeMap::new();
    let headers = BTreeMap::new();
    let get = host
        .handle(
            &ctx,
            &Request {
                method: "GET",
                path,
                query: &query,
                headers: &headers,
                body: &[],
            },
            &AtomicBool::new(false),
        )
        .unwrap();
    let head = host
        .handle(
            &ctx,
            &Request {
                method: "HEAD",
                path,
                query: &query,
                headers: &headers,
                body: &[],
            },
            &AtomicBool::new(false),
        )
        .unwrap();
    assert_eq!(head.status, get.status);
    assert_eq!(head.headers, get.headers);
    assert!(head.body.is_empty());
    owners.denied.store(true, Ordering::SeqCst);
    let head = host
        .handle(
            &ctx,
            &Request {
                method: "HEAD",
                path,
                query: &query,
                headers: &headers,
                body: &[],
            },
            &AtomicBool::new(false),
        )
        .unwrap();
    assert_eq!(head.status, 403);
    assert!(head.body.is_empty());
    host.shutdown().unwrap();
}
#[test]
fn shutdown_fences_cached_import_requests_and_future_boot_scheduling(){
    use services::NativeServices;
    let(_temp,ctx,host,_)=fixture();
    let cached=host.import_service(&ctx).unwrap();
    host.shutdown().unwrap();
    assert!(cached.set_autosync(true).is_err(),"A cached service must not rearm a stopped host");
    let result=host.import_service(&ctx);assert!(result.is_err(),"A stopped host may not issue cached native services");
    assert_eq!(result.err().unwrap().code,"native_host_stopped");
    assert_eq!(host.schedule_at_boot(&ctx,Arc::new(AtomicBool::new(true))).err().expect("A stopped host may not schedule work").code,"native_host_stopped");
    let response=call(&host,&ctx,"/api/codevalanche-desktop/import/run",&json!({"sourceId":"claude-code"}));
    assert_eq!(response.status,503);assert!(!cached.runtime().health().running);assert!(!ctx.projects.profile_dir.exists());
    host.shutdown().unwrap();
}

#[test]
fn autosync_catch_up_belongs_to_the_current_workspace_owner() {
    check_autosync_owner(false);
}

#[test]
fn autosync_catch_up_rechecks_the_owner_before_writing() {
    check_autosync_owner(true);
}

fn check_autosync_owner(switch_during_scan: bool) {
    use services::NativeServices;
    use std::{fs, sync::Mutex};

    struct LiveOwner {
        current: Mutex<(String, String)>,
        next: Mutex<Option<(String, String)>>,
    }
    impl VoiceAuthorization for LiveOwner {
        fn authorize(&self, ctx: &Context, _: &str) -> Result<()> {
            let mut active = self.current.lock().unwrap();
            let matches = active.0 == ctx.projects.tenant_id && active.1 == ctx.projects.owner_id;
            if let Some(next) = self.next.lock().unwrap().take() {
                *active = next;
            }
            if matches {
                Ok(())
            } else {
                Err(Error::new(403, "", "The workspace owner changed."))
            }
        }
    }

    let temp = tempfile::Builder::new().prefix("autosync-owner-").tempdir().unwrap();
    let root = temp.path();
    let live = Arc::new(LiveOwner {
        current: Mutex::new(("local-dev".into(), "local-user".into())),
        next: Mutex::new(None),
    });
    let local = Context::new(ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let owners = Arc::new(Owners {
        denied: AtomicBool::new(false),
        calls: AtomicUsize::new(0),
    });
    let cfg = HostConfig {
        voice: VoiceConfig::for_profile(
            local.projects.profile_dir.clone(),
            root.join("unused-ort.dll"),
        ),
        import_roots: imports::SourceRoots {
            claude: root.join("sources/claude"),
            codex: root.join("sources/codex"),
            cursor_user: root.join("sources/cursor"),
            temporary: root.join("import-tmp"),
            working_directory: None,
            max_session_file_bytes: 64 * 1024 * 1024,
        },
    };
    let host = NativeHost::new(
        cfg,
        OwnerBindings {
            authorization: live.clone(),
            upload_admission: owners.clone(),
            workspace_authorization: Arc::new(codevalanche_projects::OwnerUnboundAuthorization),
            history_paging: owners.clone(),
            projection: owners.clone(),
            message_evidence: owners.clone(),
            goal_evidence: None,
            conversation_mutation: owners.clone(),
            archive_evidence: Arc::new(archive::UnavailableArchiveOwners),
            archive_policy: Arc::new(archive::UnavailableArchiveOwners),
            project_automation: Arc::new(
                codevalanche_projects::registry::NoScheduledProjectAuthorities,
            ),
            project_lifecycle: Arc::new(codevalanche_projects::registry::NoProjectAgentState),
            cloud: None,
            dialogue: None,
        },
    )
    .unwrap();
    let mut account = local.clone();
    account.projects.tenant_id = "synthetic-tenant".into();
    account.projects.owner_id = "synthetic-owner".into();
    let guest = host.import_service(&local).unwrap();
    guest.store.transaction(|state| {
        state.autosync.enabled = true;
        Ok(())
    }).unwrap();
    let folder = root.join("sources/claude/project");
    fs::create_dir_all(&folder).unwrap();
    let source = folder.join("closed.jsonl");
    let bytes = concat!(
        r#"{"type":"user","uuid":"u","timestamp":"2026-10-29T00:00:00.000Z","message":{"role":"user","content":"Choose a colour"}}"#, "\n",
        r#"{"type":"assistant","uuid":"a","timestamp":"2026-10-29T00:00:01.000Z","message":{"role":"assistant","content":"Blue"}}"#, "\n"
    );
    fs::write(&source, bytes).unwrap();
    let other = local.projects.profile_dir.join("unrelated.bin");
    fs::write(&other, [0, 17, 255]).unwrap();
    let before = fs::read(&guest.store.path).unwrap();
    let current = host.import_service(&account).unwrap();
    let destination = (account.projects.tenant_id.clone(), account.projects.owner_id.clone());
    if switch_during_scan {
        // Switch immediately after the watcher observes the previous owner.
        *live.next.lock().unwrap() = Some(destination);
    } else {
        *live.current.lock().unwrap() = destination;
    }
    let stale = guest.run(Some("claude-code"), "autosync");
    let after_guest = guest.store.load();
    let after_bytes = fs::read(&guest.store.path).unwrap();
    let catch_up = current.run(Some("claude-code"), "autosync").unwrap();
    let repeat = current.run(Some("claude-code"), "manual").unwrap();
    let state = current.store.load();
    assert_eq!(fs::read(&source).unwrap(), bytes.as_bytes());
    assert_eq!(fs::read(&other).unwrap(), [0, 17, 255]);
    assert_eq!(state.conversations.len(), 1);
    let copy = &state.conversations[0];
    assert!(after_guest.history.is_empty() && after_guest.conversations.is_empty(),
        "previous owner recorded {} conversations, current owner imported {}, manual retry imported {}",
        after_guest.conversations.len(), catch_up[0].conversations_imported, repeat[0].conversations_imported);
    assert!(after_guest.sources.is_empty());
    assert_eq!(after_bytes, before);
    assert!(stale.unwrap().is_empty());
    assert!(codevalanche_projects::registry::list(&local.projects).unwrap().is_empty());
    let rows = messages::list(&account, &copy.workspace_id, &copy.conversation_id)
        .expect("the restored account should own the imported conversation");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].body, "Choose a colour");
    assert_eq!(rows[1].body, "Blue");
    assert_eq!(catch_up[0].conversations_imported, 1);
    assert_eq!(repeat[0].conversations_imported, 0);
    assert!(repeat[0].error.is_none());
    host.shutdown().unwrap();
}
