use crate::{
    native_route_fn7::{NativeFn7, MAX_BODY},
    proxy::http_ingress::{
        extensions::{ExtensionHandler, ExtensionRequest},
        session::{AdmittedSession, SessionSource},
    },
};
use codevalanche_desktop_domain_api::{Context, DispatchError, Domain, HttpReply, Router};
use http::{HeaderMap, Method, Uri};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        provider: "codevalanche-desktop".into(),
        source: SessionSource::LocalDev,
        jti: "native-jti".into(),
        issued_at_ms: 1,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}
fn call(
    adapter: &NativeFn7,
    method: Method,
    path: &str,
    body: &[u8],
    headers: &HeaderMap,
) -> Result<crate::proxy::http_ingress::extensions::ExtensionResponse, &'static str> {
    adapter.serve(&ExtensionRequest {
        method: &method,
        uri: &path.parse::<Uri>().unwrap(),
        headers,
        action: "fn7.dispatch",
        session: &session(),
        body,
    })
}
#[test]
fn router_availability_and_raw_utf16_body_are_preserved() {
    let mut router = Router::new();
    router.bind(
        Domain::Settings,
        Arc::new(|request, context: &Context| {
            assert_eq!(
                request.query,
                vec![
                    ("id".into(), "first".into()),
                    ("id".into(), "second".into()),
                    ("plus".into(), "a b".into())
                ]
            );
            assert_eq!(
                request.header("x-codevalanche-settings-revision"),
                Some("revision-a")
            );
            assert_eq!(request.body, r#"{"text":"\ud800"}"#);
            assert_eq!(
                (
                    &*context.tenant_id,
                    &*context.session_id,
                    &*context.user_id,
                    &*context.source
                ),
                ("local-dev", "native-jti", "local-user", "local-dev")
            );
            Ok(HttpReply::raw_json(200, r#"{"text":"\ud800"}"#.into()))
        }),
    );
    assert!(router.is_bound(Domain::Settings));
    assert!(!router.is_bound(Domain::Accounts));
    let adapter = NativeFn7::new(router, "launch".into(), "admission".into());
    assert!(adapter.matches("/api/codevalanche-desktop/settings"));
    assert!(!adapter.matches("/api/codevalanche/auth/session"));
    assert!(!adapter.matches("/api/codevalanche/accounts"));
    let headers = HeaderMap::from_iter([(
        "x-codevalanche-settings-revision".parse().unwrap(),
        "revision-a".parse().unwrap(),
    )]);
    let reply = call(
        &adapter,
        Method::PUT,
        "/api/codevalanche-desktop/settings?id=first&id=second&plus=a+b",
        br#"{"text":"\ud800"}"#,
        &headers,
    )
    .unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, br#"{"text":"\ud800"}"#);
    for method in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE] {
        assert_eq!(adapter.max_body(&method, "fn7.dispatch"), MAX_BODY);
    }
    for method in [Method::GET, Method::OPTIONS, Method::HEAD] {
        assert_eq!(adapter.max_body(&method, "fn7.dispatch"), 0);
    }
}
#[test]
fn a_domain_failure_after_effects_is_answered_without_replay() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    let mut router = Router::new();
    router.bind(
        Domain::Settings,
        Arc::new(move |_, _| {
            counted.fetch_add(1, Ordering::SeqCst);
            Err(DispatchError::DomainFailure(
                Domain::Settings,
                "settings_io_failed",
            ))
        }),
    );
    let adapter = NativeFn7::new(router, String::new(), String::new());
    let response = call(
        &adapter,
        Method::PUT,
        "/api/codevalanche-desktop/settings",
        b"{}",
        &HeaderMap::new(),
    )
    .unwrap();
    assert_eq!(response.status, 500);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&response.body).unwrap()["error"],
        "settings_io_failed"
    );
    assert_eq!(
        call(
            &adapter,
            Method::DELETE,
            "/api/codevalanche-desktop/settings",
            b"{}",
            &HeaderMap::new()
        )
        .err(),
        Some("fn7_method")
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}
#[test]
fn terminal_and_private_census_keep_their_existing_caller_boundary() {
    let mut router = Router::new();
    router.bind(
        Domain::Terminal,
        Arc::new(|_, _| Ok(HttpReply::json(200, serde_json::json!({"ok":true})))),
    );
    router.bind(
        Domain::Updates,
        Arc::new(|_, _| Ok(HttpReply::json(200, serde_json::json!({"ok":true})))),
    );
    let adapter = NativeFn7::new(router, "launch".into(), "admission".into());
    let mut headers = HeaderMap::new();
    assert_eq!(
        call(
            &adapter,
            Method::GET,
            "/api/codevalanche-desktop/update/idle",
            b"",
            &headers
        )
        .err(),
        Some("fn7_private_caller")
    );
    headers.insert(
        "x-codevalanche-desktop-launch-token",
        "launch".parse().unwrap(),
    );
    assert!(call(
        &adapter,
        Method::GET,
        "/api/codevalanche-desktop/terminal/api",
        b"",
        &headers
    )
    .is_ok());
    assert!(call(
        &adapter,
        Method::GET,
        "/api/codevalanche-desktop/update/idle",
        b"",
        &headers
    )
    .is_err());
    headers.insert(
        "x-codevalanche-desktop-admission",
        "admission".parse().unwrap(),
    );
    assert!(call(
        &adapter,
        Method::GET,
        "/api/codevalanche-desktop/update/idle",
        b"",
        &headers
    )
    .is_ok());
    headers.insert("sec-fetch-site", "same-origin".parse().unwrap());
    assert!(call(
        &adapter,
        Method::GET,
        "/api/codevalanche-desktop/terminal/api",
        b"",
        &headers
    )
    .is_err());
    assert!(call(
        &adapter,
        Method::GET,
        "/api/codevalanche-desktop/update/idle",
        b"",
        &headers
    )
    .is_err());
}
#[test]
fn stop_keeps_the_browser_launch_token_boundary() {
    let mut router = Router::new();
    router.bind(
        Domain::ComputerUse,
        Arc::new(|_, _| Ok(HttpReply::json(200, serde_json::json!({"ok":true})))),
    );
    let adapter = NativeFn7::new(router, "launch".into(), String::new());
    let headers = HeaderMap::from_iter([
        (
            "x-codevalanche-desktop-launch-token".parse().unwrap(),
            "launch".parse().unwrap(),
        ),
        (
            "sec-fetch-site".parse().unwrap(),
            "same-origin".parse().unwrap(),
        ),
    ]);
    assert_eq!(
        call(
            &adapter,
            Method::POST,
            "/api/codevalanche-desktop/computer-use",
            br#"{"action":"stop"}"#,
            &headers
        )
        .unwrap()
        .status,
        200
    );
}
#[test]
fn duplicate_or_unrepresentable_revision_cannot_become_an_unconditional_write() {
    use codevalanche_desktop_domain_api::settings::{
        default_settings, NoRuntimeEvidence, SettingsEnvironment, SettingsStore,
    };
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test-results/fn7");
    std::fs::create_dir_all(&root).unwrap();
    let profile = tempfile::tempdir_in(root).unwrap();
    let path = profile.path().join("settings.json");
    let store = SettingsStore::new(SettingsEnvironment::user_data(profile.path()));
    let body = serde_json::to_string(&default_settings()).unwrap();
    store.put_raw(&body, None, &NoRuntimeEvidence).unwrap();
    let initial = std::fs::read(&path).unwrap();
    let state: serde_json::Value =
        serde_json::from_str(&store.get_raw(&NoRuntimeEvidence).unwrap()).unwrap();
    let mut router = Router::new();
    router.bind_settings(store, Arc::new(NoRuntimeEvidence), Arc::new(|| {}));
    let adapter = NativeFn7::new(router, String::new(), String::new());
    let mut duplicate = HeaderMap::new();
    duplicate.append("x-codevalanche-settings-revision", "stale".parse().unwrap());
    duplicate.append(
        "x-codevalanche-settings-revision",
        state["revision"].as_str().unwrap().parse().unwrap(),
    );
    assert_eq!(
        call(
            &adapter,
            Method::PUT,
            "/api/codevalanche-desktop/settings",
            body.as_bytes(),
            &duplicate
        )
        .err(),
        Some("fn7_header_values")
    );
    assert_eq!(std::fs::read(&path).unwrap(), initial);
    let mut non_ascii = HeaderMap::new();
    non_ascii.insert(
        "x-codevalanche-settings-revision",
        http::HeaderValue::from_bytes(&[0xe9]).unwrap(),
    );
    assert_eq!(
        call(
            &adapter,
            Method::PUT,
            "/api/codevalanche-desktop/settings",
            body.as_bytes(),
            &non_ascii
        )
        .err(),
        Some("fn7_header_encoding")
    );
    assert_eq!(std::fs::read(&path).unwrap(), initial);
}
