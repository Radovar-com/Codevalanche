use super::*;
fn fixture_root() -> PathBuf {
    let root = std::env::var_os("TEMP")
        .map(PathBuf::from)
        .expect("test TEMP must point into the worktree")
        .join(format!("browser-config-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    root
}
fn cache_executable(root: &std::path::Path, revision: &str, headless: bool) -> PathBuf {
    let manifest: Value = serde_json::from_str(include_str!(
        "../../../desktop/native/rust/browser-runtime/src/pinned-browser.json"
    ))
    .unwrap();
    let host = if cfg!(windows) {
        "win-x64"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "mac-arm64"
        } else {
            "mac-x64"
        }
    } else if cfg!(target_arch = "aarch64") {
        "linux-arm64"
    } else {
        "linux-x64"
    };
    let entry = &manifest["browsers"][if headless { 1 } else { 0 }];
    root.join(format!(
        "{}-{revision}",
        entry["directoryName"].as_str().unwrap()
    ))
    .join(entry["executables"][host].as_str().unwrap())
}
#[test]
fn browser_cache_uses_exact_pinned_revision_and_explicit_override() {
    let root = fixture_root();
    for revision in ["1234", "1260", "9999"] {
        for headless in [false, true] {
            let path = cache_executable(&root, revision, headless);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"synthetic browser fixture").unwrap();
        }
    }
    let mut env = HashMap::from([(
        "PLAYWRIGHT_BROWSERS_PATH".into(),
        root.to_string_lossy().into_owned(),
    )]);
    let authority = BrowserAuthority::from_values(&env).unwrap();
    for headless in [false, true] {
        assert_eq!(
            authority.executable(headless),
            Some(cache_executable(&root, "1260", headless))
        );
    }
    env.insert(
        "CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE".into(),
        root.join("explicit-browser").to_string_lossy().into_owned(),
    );
    let authority = BrowserAuthority::from_values(&env).unwrap();
    assert_eq!(
        authority.executable(false),
        Some(root.join("explicit-browser"))
    );
    assert_eq!(
        authority.executable(true),
        Some(root.join("explicit-browser"))
    );
}
#[test]
fn other_cache_revisions_cannot_replace_a_missing_pinned_engine() {
    let root = fixture_root();
    for revision in ["1234", "9999"] {
        let path = cache_executable(&root, revision, true);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"synthetic browser fixture").unwrap();
    }
    let authority = BrowserAuthority::from_values(&HashMap::from([(
        "PLAYWRIGHT_BROWSERS_PATH".into(),
        root.to_string_lossy().into_owned(),
    )]))
    .unwrap();
    assert_eq!(authority.executable(true), None);
}
#[test]
fn pinned_manifest_matches_development_browser_package() {
    let manifest: Value = serde_json::from_str(include_str!(
        "../../../desktop/native/rust/browser-runtime/src/pinned-browser.json"
    ))
    .unwrap();
    let source: Value = serde_json::from_str(include_str!(
        "../../../node_modules/playwright-core/browsers.json"
    ))
    .unwrap();
    let package: Value = serde_json::from_str(include_str!(
        "../../../node_modules/playwright-core/package.json"
    ))
    .unwrap();
    assert_eq!(manifest["sourceVersion"], package["version"]);
    for browser in manifest["browsers"].as_array().unwrap() {
        let source = source["browsers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["name"] == browser["name"])
            .unwrap();
        assert_eq!(browser["revision"], source["revision"]);
        assert_eq!(browser["browserVersion"], source["browserVersion"]);
    }
}

fn runtime_request(body: Value, producer: Option<&str>) -> BrowserRequest {
    BrowserRequest {
        method: "POST".into(),
        path: "/api/codevalanche-desktop/browser/preview".into(),
        query: vec![],
        headers: producer
            .map(|value| vec![(PRODUCER_GENERATION_HEADER.into(), value.into())])
            .unwrap_or_default(),
        body: serde_json::to_vec(&body).unwrap(),
        subject: BrowserSubject {
            tenant_id: "tenant".into(),
            user_id: "actor".into(),
            roles: vec!["owner".into()],
            disabled_actions: vec![],
        },
        app_origin: String::new(),
    }
}

#[test]
fn active_operations_with_a_shared_cancellation_identity_do_not_overwrite_each_other() {
    let authority = BrowserAuthority::from_values(&HashMap::new()).unwrap();
    let request = runtime_request(json!({"workspaceId":"workspace"}), None);
    let scope = OperationScope::new(&request, &json!({"workspaceId":"workspace"}));
    let token = BrowserCancellation::default();
    let first = authority.begin_operation(scope.clone(), "launch".into(), &token, None, 0);
    let second = authority.begin_operation(scope, "launch".into(), &token, None, 0);
    assert_eq!(authority.active.lock().unwrap().len(), 2);
    drop(first);
    assert_eq!(authority.active.lock().unwrap().len(), 1);
    authority.retire_launch_capabilities("tenant", "workspace", "launch");
    assert!(token.consent.is_cancelled());
    drop(second);
    assert!(authority.active.lock().unwrap().is_empty());
}

#[test]
fn retired_generation_cannot_create_a_pending_question_after_queued_admission() {
    let root = fixture_root();
    std::fs::write(
        root.join("settings.json"),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
            .to_string(),
    )
    .unwrap();
    let authority = BrowserAuthority::from_values(&HashMap::from([(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        root.to_string_lossy().into_owned(),
    )]))
    .unwrap();
    let input = json!({"action":"consent_open","workspaceId":"workspace","sessionKey":"workspace:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true});
    let request = runtime_request(input.clone(), Some("retired-generation"));
    let token = BrowserCancellation::default();
    let guard = authority.bind_producer_request(&request, &token).unwrap();
    authority.retire_producer_generation("retired-generation");
    assert!(token.consent.is_cancelled());
    assert!(authority.may_open(&request, &input, &token).is_err());
    assert!(authority.consents.list(None).is_empty());
    assert!(authority.open_requests.lock().unwrap().is_empty());
    drop(guard);
}

#[test]
fn all_runs_control_uses_preview_scope_including_signed_tokens_and_other_artifact_workspaces() {
    let authority = BrowserAuthority::from_values(&HashMap::new()).unwrap();
    let request = runtime_request(json!({}), Some("producer"));
    let make = |artifact: &str, session: &str, run: &str| {
        authority.persistent_run_cancel(&request,&json!({"workspaceId":artifact,"sessionKey":session,"runKey":run,"runBoundLifetime":true}))
    };
    let a = make("artifact-a", "preview:one", "one");
    let b = make("artifact-b", "preview:two", "two");
    let other = make("artifact-c", "other-preview:three", "three");
    assert_eq!(
        authority
            .answer(runtime_request(
                json!({"action":"dispose","workspaceId":"preview","allRuns":true}),
                Some("producer")
            ))
            .status,
        200
    );
    assert!(a.consent.is_cancelled());
    assert!(b.consent.is_cancelled());
    assert!(!other.consent.is_cancelled());
}

#[test]
fn cancelling_a_signed_run_revokes_its_already_queued_download_save() {
    let root = fixture_root();
    let destination = root.join("saved");
    std::fs::write(root.join("settings.json"),json!({"schemaVersion":"1.0.0","providers":[],"browser":{"downloads":"ask","downloadDirectory":destination}}).to_string()).unwrap();
    let authority = BrowserAuthority::from_values(&HashMap::from([(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        root.to_string_lossy().into_owned(),
    )]))
    .unwrap();
    let request = runtime_request(json!({}), Some("producer"));
    let input = json!({"workspaceId":"artifact","sessionKey":"preview:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","origin":"https://example.test"});
    let token = authority.persistent_run_cancel(&request, &input);
    let source = root.join("owned-download.txt");
    std::fs::write(&source, b"fixture bytes").unwrap();
    authority.queue_download_save_with_lease(&input,&json!({"state":"completed","url":"https://example.test/file","suggestedFilename":"fixture.txt","filePath":source}),token.clone(),None);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while authority.consents.list(None).is_empty() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(authority.consents.list(None).len(), 1);
    let question = authority.consents.list(None)[0].id.clone();
    assert_eq!(authority.answer(runtime_request(json!({"action":"cancel","workspaceId":"preview","artifactWorkspaceId":"artifact","runKey":"run"}),Some("producer"))).status,200);
    assert!(token.consent.is_cancelled());
    assert!(authority
        .consents
        .decide(&question, "allow_always", None)
        .is_err());
    assert!(!destination.join("fixture.txt").exists());
    assert!(source.exists());
}

#[test]
fn cancelled_signal_bound_run_cannot_reopen_through_a_settings_allow_grant() {
    let root = fixture_root();
    std::fs::write(
        root.join("settings.json"),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow"}})
            .to_string(),
    )
    .unwrap();
    let authority = BrowserAuthority::from_values(&HashMap::from([(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        root.to_string_lossy().into_owned(),
    )]))
    .unwrap();
    let request = runtime_request(json!({}), Some("producer"));
    let input = json!({"workspaceId":"artifact","sessionKey":"preview:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test"});
    assert!(authority
        .may_open(&request, &input, &BrowserCancellation::default())
        .is_ok());
    authority.answer(runtime_request(json!({"action":"cancel","workspaceId":"preview","artifactWorkspaceId":"artifact","runKey":"run"}),Some("producer")));
    assert!(authority
        .may_open(&request, &input, &BrowserCancellation::default())
        .is_err());
}

#[test]
fn lossless_pretty_json_matches_readonly_node_probe() {
    let raw = r#"{"10":"ten","2":"two","\ud800":{"secret":"\udfff"},"numbers":[-0,1e-7,1e20,1e21,1e400],"unicode":"😀\u2028"}"#;
    let expected="{\n  \"2\": \"two\",\n  \"10\": \"ten\",\n  \"\\ud800\": {\n    \"secret\": \"\\udfff\"\n  },\n  \"numbers\": [\n    0,\n    1e-7,\n    100000000000000000000,\n    1e+21,\n    null\n  ],\n  \"unicode\": \"😀\u{2028}\"\n}";
    assert_eq!(
        codevalanche_browser_data::pretty_json(raw).unwrap(),
        expected
    );
}

fn scoped_authority(owner: &str, project: Option<&str>) -> Arc<BrowserAuthority> {
    let root = fixture_root();
    let workspace = root.join("workspaces/tenant/workspace");
    std::fs::create_dir_all(workspace.join(".creator")).unwrap();
    std::fs::create_dir_all(root.join("profile")).unwrap();
    let mut manifest = json!({"id":"workspace","tenantId":"tenant","ownerId":owner,"name":"Scoped fixture","slug":"fixture","templateId":"old_web_template","fidelityMode":"close","brief":"Synthetic scope fixture","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":workspace,"gitInitialized":false,"gitManagement":"codevalanche"});
    if let Some(project) = project {
        manifest["projectContextId"] = json!(project);
    }
    std::fs::write(
        workspace.join(".creator/workspace.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    std::fs::write(
        root.join("profile/settings.json"),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"allow"}})
            .to_string(),
    )
    .unwrap();
    BrowserAuthority::from_values(&HashMap::from([
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            root.join("workspaces").to_string_lossy().into_owned(),
        ),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            root.join("profile").to_string_lossy().into_owned(),
        ),
    ]))
    .unwrap()
}
fn scoped_request(action: &str) -> BrowserRequest {
    let mut request = runtime_request(
        json!({"action":action,"workspaceId":"workspace","sessionKey":"workspace:run","url":"https://example.test","runKey":"run","prepareOnly":true}),
        None,
    );
    request.subject.roles = vec!["viewer".into()];
    request
}

fn browser_data_fixture() -> (Arc<BrowserAuthority>, PathBuf) {
    let authority = scoped_authority("actor", None);
    let profile = authority.profile_directory().unwrap();
    let original = authority.storage_root.join("tenant/workspace/.creator/workspace.json");
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(original).unwrap()).unwrap();
    let second = authority.storage_root.join("second/other");
    std::fs::create_dir_all(second.join(".creator")).unwrap();
    manifest["id"] = json!("other");
    manifest["tenantId"] = json!("second");
    manifest["ownerId"] = json!("second-owner");
    manifest["rootDir"] = json!(second);
    std::fs::write(second.join(".creator/workspace.json"), manifest.to_string()).unwrap();
    for (workspace, time) in [
        ("workspace", "2026-10-28T12:01:00.000Z"),
        ("other", "2026-10-28T12:02:00.000Z"),
    ] {
        let entry = json!({
            "workspaceId": workspace, "url": "https://example.test/shared", "id": workspace,
            "title": workspace, "filename": "sample.txt", "startedAt": time, "status": "saved"
        });
        assert!(codevalanche_browser_data::record_history_at(&profile, &entry, time));
        assert!(codevalanche_browser_data::record_download(&profile, &entry));
    }
    (authority, profile)
}

fn browser_data_request(route: &str, method: &str, query: &[(&str, &str)]) -> BrowserRequest {
    let mut request = runtime_request(Value::Null, None);
    request.method = method.into();
    request.path = format!("/api/codevalanche-desktop/browser/{route}");
    request.query = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    request
}

#[test]
fn history_and_downloads_only_list_visible_workspaces() {
    let (authority, _) = browser_data_fixture();
    for route in ["history", "downloads"] {
        let read = |request| {
            let reply = authority.answer(request);
            assert_eq!(reply.status, 200);
            let payload: Value = serde_json::from_slice(&reply.body).unwrap();
            payload["entries"].as_array().unwrap().iter()
                .map(|row| row["workspaceId"].clone()).collect::<Vec<_>>()
        };
        assert_eq!(read(browser_data_request(route, "GET", &[])), vec![json!("workspace")]);
        assert_eq!(read(browser_data_request(route, "GET", &[("limit", "1")])), vec![json!("workspace")]);
        assert!(read(browser_data_request(route, "GET", &[("workspaceId", "other")])).is_empty());
        let mut next = browser_data_request(route, "GET", &[]);
        next.subject.tenant_id = "second".into();
        next.subject.user_id = "second-owner".into();
        assert_eq!(read(next), vec![json!("other")]);
    }
}

#[test]
fn clearing_visible_browser_data_preserves_unrelated_rows() {
    for (route, file, query) in [
        ("history", "browser-history.json", vec![]),
        ("history", "browser-history.json", vec![("url", "https://example.test/shared")]),
        ("downloads", "browser-downloads.json", vec![]),
    ] {
        let (authority, profile) = browser_data_fixture();
        let rows = || serde_json::from_slice::<Vec<Value>>(&std::fs::read(profile.join(file)).unwrap()).unwrap();
        let before = rows();
        let other = before.iter().find(|row| row["workspaceId"] == "other").unwrap().clone();
        let scoped = browser_data_request(route, "DELETE", &[("workspaceId", "other")]);
        assert_eq!(authority.answer(scoped).status, 200);
        assert_eq!(rows(), before);
        assert_eq!(authority.answer(browser_data_request(route, "DELETE", &query)).status, 200);
        assert_eq!(rows(), vec![other]);
    }
}

fn ambiguous_browser_rows(route: &str, file: &str, clear: bool) {
    // At write time only tenant/workspace exists with this id. A second tenant
    // later creates its own workspace using the same id but a different root.
    let (authority, profile) = browser_data_fixture();
    let original = authority.storage_root.join("second/other/.creator/workspace.json");
    let mut second: Value = serde_json::from_slice(&std::fs::read(original).unwrap()).unwrap();
    let root = authority.storage_root.join("second/workspace");
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    second["id"] = json!("workspace");
    second["rootDir"] = json!(root);
    std::fs::write(root.join(".creator/workspace.json"), second.to_string()).unwrap();
    let make = |method: &str, query: &[(&str, &str)]| {
        let mut request = browser_data_request(route, method, query);
        request.subject.tenant_id = "second".into();
        request.subject.user_id = "second-owner".into();
        request
    };
    let path = profile.join(file);
    let read = || serde_json::from_slice::<Vec<Value>>(&std::fs::read(&path).unwrap()).unwrap();
    let before = read();
    assert_eq!(before.len(), 2);
    assert!(before.iter().any(|row| row["workspaceId"] == "workspace"));
    let own = authority.answer(make("GET", &[("workspaceId", "other")]));
    assert_eq!(own.status, 200);
    let visible: Value = serde_json::from_slice(&own.body).unwrap();
    assert_eq!(visible["entries"].as_array().unwrap().len(), 1);
    assert_eq!(visible["entries"][0]["workspaceId"], "other");
    let reply = authority.answer(make(if clear { "DELETE" } else { "GET" }, &[("workspaceId", "workspace")]));
    if clear {
        assert_eq!(read(), before, "ambiguous {route} deletion crossed tenants");
    }
    if reply.status == 200 {
        if !clear {
            let payload: Value = serde_json::from_slice(&reply.body).unwrap();
            assert!(payload["entries"].as_array().unwrap().is_empty(), "ambiguous {route} disclosed");
        }
    } else {
        assert!(matches!(reply.status, 403 | 404), "unexpected {route} response");
    }
    assert_eq!(read(), before);
}

#[test]
fn ambiguous_history_cannot_be_read_by_the_second_tenant() {
    ambiguous_browser_rows("history", "browser-history.json", false);
}

#[test]
fn ambiguous_downloads_cannot_be_read_by_the_second_tenant() {
    ambiguous_browser_rows("downloads", "browser-downloads.json", false);
}

#[test]
fn ambiguous_history_cannot_be_cleared_by_the_second_tenant() {
    ambiguous_browser_rows("history", "browser-history.json", true);
}

#[test]
fn ambiguous_downloads_cannot_be_cleared_by_the_second_tenant() {
    ambiguous_browser_rows("downloads", "browser-downloads.json", true);
}

#[test]
fn private_workspace_owner_viewer_is_allowed_without_a_global_owner_role() {
    let authority = scoped_authority("actor", None);
    let request = scoped_request("consent_open");
    let token = BrowserCancellation::default();
    let access = authority
        .authorize_preview_workspace(&request, &HashMap::new(), true, &token)
        .unwrap();
    let answer = authority.answer_with_workspace_access(request.clone(), token, access);
    assert_eq!(answer.status, 200);
    assert_eq!(request.subject.roles, vec!["viewer"]);
    let mut public = request;
    public.path = "/api/codevalanche-desktop/browser/screenshot".into();
    assert_eq!(authority.answer(public).status, 403);
}
#[test]
fn private_project_editor_is_allowed_but_project_owner_without_membership_is_not() {
    let authority = scoped_authority("actor", Some("project"));
    let request = scoped_request("consent_open");
    let token = BrowserCancellation::default();
    assert_eq!(
        authority
            .authorize_preview_workspace(&request, &HashMap::new(), true, &token)
            .unwrap_err()
            .status,
        403
    );
    let roles = HashMap::from([("project".into(), vec!["editor".into()])]);
    let access = authority
        .authorize_preview_workspace(&request, &roles, true, &token)
        .unwrap();
    assert_eq!(
        authority
            .answer_with_workspace_access(request, token, access)
            .status,
        200
    );
}
#[test]
fn own_revocation_survives_tool_disable_and_deleted_workspace_while_human_uses_edit() {
    let authority = scoped_authority("actor", None);
    let mut request = scoped_request("human_control");
    request.subject.disabled_actions = vec!["tool.invoke".into()];
    let token = BrowserCancellation::default();
    assert!(authority
        .authorize_preview_workspace(&request, &HashMap::new(), true, &token)
        .is_ok());
    let mut agent = request.clone();
    agent.body =
        serde_json::to_vec(&json!({"action":"consent_open","workspaceId":"workspace"})).unwrap();
    assert_eq!(
        authority
            .authorize_preview_workspace(&agent, &HashMap::new(), true, &token)
            .unwrap_err()
            .status,
        403
    );
    let mut cancel = request;
    cancel.body =
        serde_json::to_vec(&json!({"action":"cancel","workspaceId":"deleted-workspace"})).unwrap();
    let active = BrowserCancellation::default();
    let _operation = authority.begin_operation(
        OperationScope::new(&cancel, &json!({"workspaceId":"deleted-workspace"})),
        "launch".into(),
        &active,
        None,
        0,
    );
    let grant = authority
        .authorize_preview_workspace(&cancel, &HashMap::new(), false, &token)
        .unwrap();
    assert_eq!(
        authority
            .answer_with_workspace_access(cancel, token, grant)
            .status,
        200
    );
    assert!(active.consent.is_cancelled());
}
#[test]
fn launch_publication_uses_workspace_preview_instead_of_tenant_tool_invoke() {
    let authority = scoped_authority("other", None);
    let request = scoped_request("observe");
    assert!(authority
        .authorize_published_launch(&request.subject, "workspace", &HashMap::new(), true)
        .is_ok());
    let authority = scoped_authority("actor", Some("project"));
    assert_eq!(
        authority
            .authorize_published_launch(&request.subject, "workspace", &HashMap::new(), true)
            .unwrap_err()
            .status,
        403
    );
    assert!(authority
        .authorize_published_launch(
            &request.subject,
            "workspace",
            &HashMap::from([("project".into(), vec!["viewer".into()])]),
            true
        )
        .is_ok());
}

#[test]
fn consent_cancel_reuses_scratch_and_embedded_session_namespaces() {
    let authority = scoped_authority("actor", None);
    std::fs::write(
        authority.profile.settings_path.as_ref().unwrap(),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
            .to_string(),
    )
    .unwrap();
    for session in ["scratch:run", "native:workspace:run"] {
        authority.retire_sessions();
        let mut prepare = scoped_request("consent_open");
        prepare.subject.roles = vec!["tenant_admin".into()];
        prepare.body=serde_json::to_vec(&json!({"action":"consent_open","workspaceId":"workspace","sessionKey":session,"runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true})).unwrap();
        let answer = authority.answer(prepare.clone());
        assert_eq!(answer.status, 200);
        let id = serde_json::from_slice::<Value>(&answer.body).unwrap()["result"]["requestId"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut control = prepare;
        control.body=serde_json::to_vec(&json!({"action":"cancel","workspaceId":"workspace","sessionKey":session,"runKey":"run"})).unwrap();
        assert_eq!(authority.answer(control).status, 200);
        assert!(authority
            .consents
            .list(None)
            .iter()
            .all(|request| request.id != id));
    }
}

#[test]
fn public_preview_checks_foreign_preview_as_well_as_owned_artifact_without_changing_prepared_callers(
) {
    let authority = scoped_authority("actor", None);
    let root = authority.storage_root.join("tenant/foreign-preview");
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(root.join(".creator/workspace.json"),serde_json::to_vec(&json!({"id":"foreign-preview","tenantId":"tenant","ownerId":"other","name":"Foreign preview","slug":"foreign","templateId":"old_web_template","fidelityMode":"close","brief":"Synthetic scope fixture","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":root,"gitInitialized":false,"gitManagement":"codevalanche"})).unwrap()).unwrap();
    let mut request = scoped_request("consent_open");
    request.body=serde_json::to_vec(&json!({"action":"consent_open","workspaceId":"foreign-preview","artifactWorkspaceId":"workspace","sessionKey":"foreign-preview:run","url":"https://example.test","prepareOnly":true})).unwrap();
    let cancel = BrowserCancellation::default();
    assert!(authority
        .authorize_preview_workspace(&request, &HashMap::new(), true, &cancel)
        .is_ok());
    assert_eq!(
        authority
            .authorize_public_preview_workspace(&request, &HashMap::new(), true, &cancel)
            .unwrap_err()
            .status,
        403
    );
    request.body=serde_json::to_vec(&json!({"action":"cancel","workspaceId":"foreign-preview","artifactWorkspaceId":"workspace"})).unwrap();
    request.subject.disabled_actions = vec!["tool.invoke".into()];
    assert!(authority
        .authorize_public_preview_workspace(&request, &HashMap::new(), true, &cancel)
        .is_ok());
}

#[test]
fn cancellation_ack_keeps_real_pending_metadata_even_when_resume_finishes_concurrently() {
    let authority = scoped_authority("actor", None);
    std::fs::write(
        authority.profile.settings_path.as_ref().unwrap(),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
            .to_string(),
    )
    .unwrap();
    let body = json!({"action":"consent_open","workspaceId":"workspace","sessionKey":"scratch:run","runKey":"run","url":"https://example.test/private?secret=fixture","runBoundLifetime":true,"prepareOnly":true});
    let request = runtime_request(body.clone(), None);
    let answer = authority.answer(request.clone());
    let id = serde_json::from_slice::<Value>(&answer.body).unwrap()["result"]["requestId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut resume = body;
    resume.as_object_mut().unwrap().remove("prepareOnly");
    resume["requestId"] = json!(id);
    let caller = authority.clone();
    let thread = std::thread::spawn(move || caller.answer(runtime_request(resume, None)));
    let ack=authority.answer(runtime_request(json!({"action":"cancel","workspaceId":"workspace","sessionKey":"scratch:run","runKey":"run","requestId":id}),None));
    let ack: Value = serde_json::from_slice(&ack.body).unwrap();
    let events = ack["result"]["consentEvents"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["step"], "browser.consent_waiting");
    assert_eq!(events[0]["details"]["requestId"], id);
    assert_eq!(events[0]["details"]["origin"], "https://example.test");
    assert_eq!(events[0]["details"]["timeoutMs"], Value::Null);
    assert_eq!(events[1]["step"], "browser.consent_refused");
    assert_eq!(events[1]["details"]["answeredBy"], "aborted");
    assert_eq!(events[1]["details"]["decision"], "block_once");
    assert_eq!(events[1]["details"]["requestId"], id);
    assert!(events[1]["details"]["waitedMs"].as_u64().is_some());
    assert!(!serde_json::to_string(events).unwrap().contains("secret"));
    assert_eq!(thread.join().unwrap().status, 403);
}

#[test]
fn preview_open_gate_keeps_the_same_pending_question_until_a_real_answer() {
    let authority = scoped_authority("actor", None);
    std::fs::write(
        authority.profile.settings_path.as_ref().unwrap(),
        json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
            .to_string(),
    )
    .unwrap();
    let mut input = json!({"workspaceId":"workspace","sessionKey":"preview:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test/private","prepareOnly":true});
    let request = runtime_request(input.clone(), Some("producer"));
    let cancel = BrowserCancellation::default();

    // A pending handshake must leave the preview gate, never reach session_for.
    // Before the fix this returned Ok(pending), the same value produced when a
    // normal finish_open_page exhausts its transport page budget.
    let answer = authority
        .may_open_for_preview(&request, &input, &cancel)
        .unwrap_err();
    assert_eq!(answer.status, 202);
    let first: Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(first["ok"], true);
    assert_eq!(first["result"]["pending"], true);
    assert_eq!(first["result"]["workspaceId"], "workspace");
    assert_eq!(first["result"]["sessionKey"], "preview:run");
    assert_eq!(first["result"]["runKey"], "run");
    let id = first["result"]["requestId"].as_str().unwrap().to_owned();
    assert_eq!(authority.consents.list(None).len(), 1);
    assert_eq!(authority.consents.list(None)[0].id, id);
    assert!(!cancel.consent.is_cancelled());
    assert!(authority.sessions.lock().unwrap().is_empty());
    assert!(authority.generations.lock().unwrap().is_empty());
    assert!(authority.granted_origins.lock().unwrap().is_empty());

    // Exercise the real budget-exhausted result deterministically, without a
    // 50-second wall-clock wait or a synthetic consent decision.
    let pending = authority
        .finish_open_page(
            &request,
            &input,
            Some("https://example.test"),
            &id,
            &cancel,
            std::time::Duration::ZERO,
        )
        .unwrap();
    assert_eq!(pending["pending"], true);
    assert_eq!(pending["requestId"], id);
    input["requestId"] = json!(id);
    let answer = authority
        .may_open_for_preview(&request, &input, &cancel)
        .unwrap_err();
    assert_eq!(answer.status, 202);
    let repeated: Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(repeated["result"]["requestId"], id);
    assert_eq!(authority.consents.list(None).len(), 1);

    authority.consents.decide(&id, "allow_once", None).unwrap();
    let granted = authority
        .may_open_for_preview(&request, &input, &cancel)
        .unwrap();
    assert_eq!(granted["grantedBy"], "prompt: allowed once");
    assert_ne!(granted["pending"], true);
    assert!(authority.consents.list(None).is_empty());
    assert!(authority.open_requests.lock().unwrap().is_empty());
    assert!(authority.sessions.lock().unwrap().is_empty());
}

#[test]
fn preview_open_gate_preserves_real_refusal_and_run_cancellation() {
    for stop_run in [false, true] {
        let authority = scoped_authority("actor", None);
        std::fs::write(
            authority.profile.settings_path.as_ref().unwrap(),
            json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}})
                .to_string(),
        )
        .unwrap();
        let mut input = json!({"workspaceId":"workspace","sessionKey":"preview:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true});
        let request = runtime_request(input.clone(), Some("producer"));
        let cancel = BrowserCancellation::default();
        let prepared = authority
            .may_open_for_preview(&request, &input, &cancel)
            .unwrap_err();
        assert_eq!(prepared.status, 202);
        let prepared: Value = serde_json::from_slice(&prepared.body).unwrap();
        let id = prepared["result"]["requestId"].as_str().unwrap().to_owned();
        if stop_run {
            let control = runtime_request(
                json!({"action":"cancel","workspaceId":"workspace","sessionKey":"preview:run","runKey":"run"}),
                Some("producer"),
            );
            assert_eq!(authority.answer(control).status, 200);
            assert!(authority.consents.decide(&id, "allow_once", None).is_err());
        } else {
            authority.consents.decide(&id, "block_once", None).unwrap();
        }
        input["requestId"] = json!(id);
        let refusal = authority
            .may_open_for_preview(&request, &input, &cancel)
            .unwrap_err();
        assert_eq!(refusal.status, 403);
        let refusal: Value = serde_json::from_slice(&refusal.body).unwrap();
        assert_eq!(refusal["code"], "browser_open_site_blocked");
        assert!(authority.sessions.lock().unwrap().is_empty());
        assert!(authority.granted_origins.lock().unwrap().is_empty());
    }
}
