use super::*;
use crate::proxy::http_ingress::session::{AdmittedSession, SessionSource};
use http::{HeaderValue, Uri};

fn nodeless_env() -> HashMap<&'static str, &'static str> {
    HashMap::from([(super::super::fn8::FLAG, "1")])
}

fn session() -> AdmittedSession {
    AdmittedSession {
        tenant_id: "local".into(),
        user_id: "owner".into(),
        provider: "local".into(),
        source: SessionSource::LocalDev,
        jti: "jti".into(),
        issued_at_ms: 0,
        expires_at_ms: i64::MAX,
        source_version: None,
        account_subject: None,
    }
}

fn serve(handler: &dyn ExtensionHandler, method: Method, path: &str, headers: HeaderMap, body: &[u8]) -> (u16, String, Vec<(String, String)>) {
    let uri: Uri = path.parse().unwrap();
    let admitted = session();
    let served = handler
        .serve(&ExtensionRequest { method: &method, uri: &uri, headers: &headers, action: "x", session: &admitted, body })
        .unwrap();
    (served.status, String::from_utf8(served.body).unwrap(), served.headers)
}

#[test]
fn the_rows_exist_only_under_the_fn8_flag_without_node() {
    let with_node = HashMap::from([(super::super::fn8::FLAG, "1"), ("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE", "/opt/node")]);
    let flag_off = HashMap::from([(super::super::fn8::FLAG, "0")]);
    for environment in [&with_node, &flag_off] {
        assert!(build_web_remote(environment).is_none());
        assert!(build_panes(environment).is_none());
        assert!(build_android_shutdown(environment).is_none());
        assert!(build_accounts_admin(environment).is_none());
    }
    let nodeless = nodeless_env();
    assert!(build_web_remote(&nodeless).is_some());
    assert!(build_panes(&nodeless).is_some());
    assert!(build_android_shutdown(&nodeless).is_some());
    assert!(build_accounts_admin(&nodeless).is_some());
}

#[test]
fn the_panes_answer_as_node_does_where_they_cannot_run() {
    let panes = build_panes(&nodeless_env()).unwrap();
    // The Android pane ships (8 Nov 2026): its own owner answers, never this row.
    assert!(!panes.matches("/api/codevalanche/workspaces/ws-1/android-device"));
    assert!(panes.matches("/api/codevalanche/workspaces/ws-1/ios-preview"));
    assert!(!panes.matches("/api/codevalanche/workspaces//ios-preview"));
    assert!(!panes.matches("/api/codevalanche/workspaces/ws-1/ios-preview/extra"));
    assert!(!panes.matches("/api/codevalanche/workspaces/ws-1/projects"));
    let ios = "/api/codevalanche/workspaces/ws-1/ios-preview";
    let (status, body, _) = serve(&*panes, Method::GET, ios, HeaderMap::new(), b"");
    assert_eq!((status, body.as_str()), (200, r#"{"available":false,"devices":[]}"#));
    let (status, body, _) = serve(&*panes, Method::POST, ios, HeaderMap::new(), b"{}");
    assert_eq!((status, body.as_str()), (409, r#"{"ok":false,"error":"ios_preview_unavailable"}"#));
}

#[test]
fn the_web_remote_is_off_and_never_enables() {
    let route = build_web_remote(&nodeless_env()).unwrap();
    let path = super::super::web_remote::PATH;
    let mut host = HeaderMap::new();
    host.insert("host", HeaderValue::from_static("127.0.0.1:4317"));
    let (status, body, _) = serve(&*route, Method::GET, path, host, b"");
    assert_eq!(status, 200);
    let state: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(state["state"]["available"], false);
    assert_eq!(state["state"]["enabled"], false);
    let mut headers = HeaderMap::new();
    headers.insert("host", HeaderValue::from_static("127.0.0.1:4317"));
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    let (status, body, _) = serve(&*route, Method::POST, path, headers.clone(), br#"{"action":"enable"}"#);
    assert_eq!((status, body.as_str()), (409, r#"{"ok":false,"error":"web_remote_unavailable"}"#));
    let (status, _, _) = serve(&*route, Method::POST, path, headers, br#"{"action":"nope"}"#);
    assert_eq!(status, 400);
}

#[test]
fn the_accounts_admin_route_is_the_operator_s_and_never_answers_here() {
    let admin = build_accounts_admin(&nodeless_env()).unwrap();
    assert!(matches!(admin.admission(&Method::GET, "accounts.admin"), Admission::PreSession));
    let (status, body, headers) = serve(&*admin, Method::GET, ADMIN_PATH, HeaderMap::new(), b"");
    assert_eq!((status, body.as_str()), (401, r#"{"ok":false,"reason":"admin_unauthorized"}"#));
    assert!(headers.contains(&("x-content-type-options".into(), "nosniff".into())));
    let (status, body, headers) = serve(&*admin, Method::OPTIONS, ADMIN_PATH, HeaderMap::new(), b"");
    assert_eq!((status, body.as_str(), headers.len()), (204, "", 0));

    let mut origin = HeaderMap::new();
    origin.insert("origin", HeaderValue::from_static("https://accounts.example"));
    let listed = AdminConfig { allowed_origins: vec!["https://accounts.example".into()], ..AdminConfig::default() };
    let answer = listed.answer(&Method::OPTIONS, &origin);
    assert!(answer.headers.contains(&("access-control-allow-origin".into(), "https://accounts.example".into())));
    assert!(AdminConfig::default().answer(&Method::OPTIONS, &origin).headers.is_empty());

    let v2 = AdminConfig::from_environment(&HashMap::from([
        ("CODEVALANCHE_ACCOUNT_V2_ENABLED", "1"),
        ("CODEVALANCHE_ACCOUNTS_BACKEND", "supabase"),
    ]));
    let answer = v2.answer(&Method::POST, &HeaderMap::new());
    assert_eq!((answer.status, answer.body.as_slice()), (409, br#"{"ok":false,"reason":"backend_not_supported"}"#.as_slice()));

    let mut operator = nodeless_env();
    operator.insert("CODEVALANCHE_ACCOUNTS_ADMIN_TOKEN", "0123456789abcdef0123456789abcdef");
    assert!(build_accounts_admin(&operator).is_none());
}
