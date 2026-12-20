use codevalanche_desktop_domain_api::*;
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
        session_id: "admitted".into(),
        user_id: "owner".into(),
        source: "local-owner".into(),
    }
}
#[test]
fn computer_use_binding_shares_lazy_runtime_and_stop_survives_expired_session() {
    use codevalanche_computer_use_domain::*;
    let host =
        NativeHost::with_backend::<codevalanche_computer_use_host::UnavailableBackend>(|| {
            panic!("disabled preference cannot start native capture host")
        });
    let runtime = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(false)),
        Arc::new(|| Ok(false)),
        Collaborators::default(),
    );
    let mut router = Router::new();
    router.bind_computer_use(runtime);
    let reply = router
        .dispatch(
            &request(
                "POST",
                "/api/codevalanche-desktop/computer-use",
                r#"{"action":"status","request":null}"#,
            ),
            &context(),
        )
        .unwrap()
        .unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body["enabled"], false);
    let mut expired = context();
    expired.session_id.clear();
    let reply = router
        .dispatch(
            &request(
                "POST",
                "/api/codevalanche-desktop/computer-use",
                r#"{"action":"stop","request":null}"#,
            ),
            &expired,
        )
        .unwrap()
        .unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body["ok"], true);
}
#[test]
fn sandbox_binding_keeps_unsupported_platform_shape_without_starting_a_session() {
    use codevalanche_local_host_domain::sandbox::*;
    struct Sources;
    impl PersonalCodexBinding for Sources {
        fn bind(&self) -> Result<Option<MetadataBinding>, String> {
            Ok(None)
        }
    }
    impl MetadataSessionFactory for Sources {
        fn open(&self, _: SessionOptions) -> Result<Box<dyn MetadataSession>, String> {
            panic!("unsupported binding cannot start app-server")
        }
    }
    impl SandboxCacheInvalidator for Sources {
        fn invalidate(&self) {
            panic!("no setup completed")
        }
    }
    let source = Arc::new(Sources);
    let mut router = Router::new();
    router.bind_sandbox(source.clone(), source.clone(), source, "test".into());
    assert_eq!(
        router
            .dispatch(
                &request("GET", "/api/codevalanche-desktop/codex/windows-sandbox", ""),
                &context()
            )
            .unwrap()
            .unwrap()
            .body,
        json!({"ok":true,"supported":false})
    );
    assert_eq!(
        router
            .dispatch(
                &request(
                    "POST",
                    "/api/codevalanche-desktop/codex/windows-sandbox",
                    r#"{"action":"setup"}"#
                ),
                &context()
            )
            .unwrap()
            .unwrap()
            .status,
        409
    );
}
