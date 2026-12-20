use codevalanche_desktop_domain_api::*;
use codevalanche_settings_domain::{NoRuntimeEvidence, SettingsEnvironment, SettingsStore};
use serde_json::json;
use std::sync::Arc;

fn request(method: &str, path: &str, body: &str) -> Request {
    Request {
        method: method.into(),
        path: path.into(),
        body: body.into(),
        query: vec![],
        headers: Default::default(),
        now_ms: 1_000,
    }
}
fn context() -> Context {
    Context {
        tenant_id: "local-dev".into(),
        session_id: "opaque-admitted-identity".into(),
        user_id: "owner".into(),
        source: "local-owner".into(),
    }
}
#[test]
fn unresolved_native_ownership_cannot_silently_fall_back_to_node_or_start_auth() {
    let router = Router::new();
    assert!(matches!(
        router.dispatch(
            &request("GET", "/api/codevalanche-desktop/settings", ""),
            &context()
        ),
        Err(DispatchError::Unbound(Domain::Settings))
    ));
    assert!(matches!(
        router.dispatch(
            &request("POST", "/api/codevalanche/auth/logout", "{}"),
            &context()
        ),
        Err(DispatchError::DeferredAuthentication)
    ));
    assert!(matches!(
        router.dispatch(
            &request("GET", "/api/codevalanche/accounts/admin", ""),
            &context()
        ),
        Err(DispatchError::ExternalAccountsService)
    ));
    assert!(router
        .dispatch(
            &request("GET", "/api/codevalanche/workspaces", ""),
            &context()
        )
        .unwrap()
        .is_none());
}
#[test]
fn registry_has_all_required_route_forms_and_preserves_stop_admission() {
    assert_eq!(ROUTES.len(), 32);
    for route in ROUTES {
        assert!(
            resolve(
                route
                    .path
                    .replace("[automationId]", "test")
                    .replace("[...segments]", "api/codevalanche/workspaces")
                    .as_str()
            )
            .is_some(),
            "{}",
            route.path
        );
    }
    assert_eq!(
        required_access(&request(
            "POST",
            "/api/codevalanche-desktop/computer-use",
            r#"{"action":"stop","request":null}"#
        )),
        Some(Access::LaunchToken)
    );
    assert_eq!(
        required_access(&request(
            "POST",
            "/api/codevalanche-desktop/computer-use",
            r#"{"action":"preview","request":{}}"#
        )),
        Some(Access::Tenant("tool.invoke"))
    );
    assert_eq!(
        required_access(&request("GET", "/api/codevalanche-desktop/update/idle", "")),
        Some(Access::NativePrivate)
    );
}
#[test]
fn native_settings_dispatch_persists_to_the_supplied_profile_and_returns_current_json() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&root).unwrap();
    let profile = tempfile::tempdir_in(root).unwrap();
    let mut router = Router::new();
    router.bind_settings(
        SettingsStore::new(SettingsEnvironment::user_data(profile.path())),
        Arc::new(NoRuntimeEvidence),
        Arc::new(|| {}),
    );
    let get = router
        .dispatch(
            &request("GET", "/api/codevalanche-desktop/settings", ""),
            &context(),
        )
        .unwrap()
        .unwrap();
    assert_eq!(get.status, 200);
    assert_eq!(get.body["loadState"], "missing_file");
    let mut settings = get.body["settings"].clone();
    settings["terminal"]["cursorStyle"] = json!("underline");
    let mut put = request(
        "PUT",
        "/api/codevalanche-desktop/settings",
        &settings.to_string(),
    );
    put.headers.insert(
        "x-codevalanche-settings-revision".into(),
        get.body["revision"].as_str().unwrap().into(),
    );
    let saved = router.dispatch(&put, &context()).unwrap().unwrap();
    assert_eq!(saved.status, 200);
    assert_eq!(
        saved.body["settings"]["terminal"]["cursorStyle"],
        "underline"
    );
    assert!(profile.path().join("settings.json").exists());
    assert_eq!(
        router.dispatch(&put, &context()).unwrap().unwrap().status,
        409
    );
}

#[test]
fn terminal_alias_calls_the_existing_native_handler_in_process_and_keeps_bare_refusal() {
    let mut router = Router::new();
    router.bind_terminal(Arc::new(|request, _| {
        Ok(HttpReply::json(200, json!({"nativePath":request.path})))
    }));
    let reply = router
        .dispatch(
            &request(
                "GET",
                "/api/codevalanche-desktop/terminal/api/codevalanche/workspaces",
                "",
            ),
            &context(),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        reply.body["nativePath"],
        "/__codevalanche/terminal/api/codevalanche/workspaces"
    );
    assert_eq!(
        router
            .dispatch(
                &request("GET", "/api/codevalanche-desktop/terminal", ""),
                &context()
            )
            .unwrap()
            .unwrap()
            .status,
        403
    );
}

#[test]
fn local_server_binding_forwards_lossless_native_json() {
    use codevalanche_local_host_domain::local_servers::*;
    struct Sources(std::path::PathBuf);
    impl PreviewPidSource for Sources {
        fn authoritative_preview_pids(&self, _: &str) -> Result<Vec<u64>, String> {
            Ok(vec![])
        }
    }
    impl WorkspaceRegistry for Sources {
        fn workspace_root(&self, tenant: &str, id: &str) -> Result<std::path::PathBuf, String> {
            assert_eq!(tenant, "local-dev");
            assert_eq!(id, "test");
            Ok(self.0.clone())
        }
    }
    impl Collectors for Sources {
        fn collect(&self, _: Collector) -> Result<String, String> {
            panic!("no authoritative PID must not scan")
        }
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&root).unwrap();
    let workspace = tempfile::tempdir_in(root).unwrap();
    std::fs::create_dir(workspace.path().join(".claude")).unwrap();
    std::fs::write(
        workspace.path().join(".claude/launch.json"),
        json!({"configurations":[{"name":format!("{}😀","A".repeat(79)),"port":54321}]})
            .to_string(),
    )
    .unwrap();
    let source = Arc::new(Sources(workspace.path().into()));
    let mut router = Router::new();
    router.bind_local_servers(source.clone(), source.clone(), source);
    let mut query = request("GET", "/api/codevalanche-desktop/local-servers", "");
    query.query.push(("workspaceId".into(), "test".into()));
    let response = router.dispatch(&query, &context()).unwrap().unwrap();
    assert_eq!(response.status, 200);
    let raw = String::from_utf8(response.encoded_body()).unwrap();
    assert!(raw.contains("\\ud83d"));
    assert!(!raw.contains('�'));
}

#[test]
fn settings_binding_keeps_utf16_clipping_and_legacy_opaque_units_on_the_wire() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test-results/fn7");
    std::fs::create_dir_all(&root).unwrap();
    let profile = tempfile::tempdir_in(root).unwrap();
    let mut router = Router::new();
    router.bind_settings(
        SettingsStore::new(SettingsEnvironment::user_data(profile.path())),
        Arc::new(NoRuntimeEvidence),
        Arc::new(|| {}),
    );
    let initial = router
        .dispatch(
            &request("GET", "/api/codevalanche-desktop/settings", ""),
            &context(),
        )
        .unwrap()
        .unwrap();
    let mut settings = initial.body["settings"].clone();
    settings["profile"]["fullName"] = json!(format!("{}😀", "A".repeat(119)));
    let saved = router
        .dispatch(
            &request(
                "PUT",
                "/api/codevalanche-desktop/settings",
                &settings.to_string(),
            ),
            &context(),
        )
        .unwrap()
        .unwrap();
    assert_eq!(saved.status, 200);
    let raw = String::from_utf8(saved.encoded_body()).unwrap();
    assert!(raw.contains("\\ud83d"));
    assert!(!raw.contains('�'));
    let get = router
        .dispatch(
            &request("GET", "/api/codevalanche-desktop/settings", ""),
            &context(),
        )
        .unwrap()
        .unwrap();
    assert_eq!(get.status, 200);
    assert!(String::from_utf8(get.encoded_body())
        .unwrap()
        .contains("\\ud83d"));
}
