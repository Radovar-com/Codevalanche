//! The browser ingress through the real proxy (moved from
//! tests/adapters/fn5-browser-ingress/tests/transport.rs).
use codevalanche_browser_runtime::BrowserAuthority;
use crate::sidecar_supervisor::{
    demand::{DemandConfig, DemandPhase},
    SidecarSupervisor, SupervisorPolicy,
};
use crate::{
    proxy::{
        host_capability_for_origin as host_capability,
        browser::BrowserIngress,
        cookies::{SessionAuthority, SessionCookieJar},
        AuthenticatedProxy, ProxyConfig,
    },
};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::Arc,
    time::Duration,
};
fn native_guest_provenance(jar: &SessionCookieJar) -> bool {
    jar.has_native_local_owner()
}
const SECRET: &str = "fn5-browser-ingress-synthetic-session-secret";
fn environment(root: &std::path::Path) -> HashMap<String, String> {
    HashMap::from([
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("CODEVALANCHE_SESSION_SECRET".into(), SECRET.into()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            root.display().to_string(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            root.join("workspaces").display().to_string(),
        ),
        ("NODE_ENV".into(), "test".into()),
    ])
}
fn request(
    proxy: &AuthenticatedProxy,
    method: &str,
    path: &str,
    headers: &str,
    body: &str,
) -> String {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",body.len()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}
fn headers(proxy: &AuthenticatedProxy) -> String {
    format!(
        "x-codevalanche-proxy-host-capability: {}\r\n",
        host_capability(proxy.origin()).unwrap()
    )
}
#[test]
fn six_routes_and_preview_never_open_upstream_even_when_native_refuses() {
    let dir = tempfile::tempdir().unwrap();
    let environment = environment(dir.path());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let authority =
        BrowserAuthority::from_values(&environment).expect("native browser selected by default");
    let starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observed = starts.clone();
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err("unexpected Node wake".into())
        }),
        SupervisorPolicy::default(),
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_secs(60),
            wait_timeout: Duration::from_secs(1),
        },
    );
    let demand = supervisor.node_demand().unwrap();
    let browser = BrowserIngress::new(authority, &environment);
    let config = ProxyConfig::new(
        format!("http://{}", upstream.local_addr().unwrap()),
        "fixture-launch-token",
    )
    .with_browser(Some(browser))
    .with_node_demand(Some(demand.clone()));
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET))),
    )
    .unwrap();
    for (method, path, body) in [
        (
            "GET",
            "/api/codevalanche-desktop/browser-reachability?url=invalid",
            "",
        ),
        ("GET", "/api/codevalanche-desktop/browser/consent", ""),
        ("GET", "/api/codevalanche-desktop/browser/downloads", ""),
        ("GET", "/api/codevalanche-desktop/browser/history", ""),
        ("POST", "/api/codevalanche-desktop/browser/screenshot", "{}"),
        (
            "GET",
            "/api/codevalanche-desktop/browser/studio-bootstrap",
            "",
        ),
        ("POST", "/api/codevalanche-desktop/browser/preview", "{}"),
    ] {
        let response = request(
            &proxy,
            method,
            path,
            &format!(
                "{}x-request-id: fixture-browser-request\r\n",
                headers(&proxy)
            ),
            body,
        );
        assert!(
            response
                .to_ascii_lowercase()
                .contains("x-request-id: fixture-browser-request"),
            "native response lost withSession request correlation: {response}"
        );
        assert!(
            !response.contains("sidecar_unavailable"),
            "{path}: {response}"
        );
        assert!(!response.starts_with("HTTP/1.1 401"), "{path}: {response}");
        assert!(!response.starts_with("HTTP/1.1 503"), "{path}: {response}");
        assert_eq!(
            upstream.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock,
            "native route opened upstream: {path}"
        );
    }
    for method in ["HEAD", "OPTIONS", "PUT"] {
        let response = request(
            &proxy,
            method,
            "/api/codevalanche-desktop/browser/consent",
            &headers(&proxy),
            "",
        );
        assert!(
            response.starts_with(if method == "HEAD" {
                "HTTP/1.1 200"
            } else if method == "OPTIONS" {
                "HTTP/1.1 204"
            } else {
                "HTTP/1.1 405"
            }),
            "{method}: {response}"
        );
    }
    assert!(upstream.accept().is_err());
    assert_eq!(starts.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(demand.phase(), DemandPhase::Dormant);
    assert_eq!(demand.active_count(), 0);
}
#[test]
fn forced_gate_and_proxy_capability_reject_csrf_and_ignore_renderer_identity() {
    let dir = tempfile::tempdir().unwrap();
    let environment = environment(dir.path());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let browser = BrowserIngress::new(
        BrowserAuthority::from_values(&environment).unwrap(),
        &environment,
    );
    // The global gate is intentionally absent: browser must run gate131 itself.
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "fixture-launch-token",
        )
        .with_browser(Some(browser)),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET))),
    )
    .unwrap();
    let path = "/api/codevalanche-desktop/browser/consent";
    assert!(request(&proxy, "GET", path, "", "").starts_with("HTTP/1.1 403"));
    for hostile in [
        "Origin: https://hostile.example\r\n",
        "Sec-Fetch-Site: cross-site\r\n",
        "Origin: null\r\n",
    ] {
        let response = request(
            &proxy,
            "POST",
            path,
            &format!("{}{hostile}", headers(&proxy)),
            "{}",
        );
        assert!(response.starts_with("HTTP/1.1 403"), "{response}");
    }
    let valid=request(&proxy,"GET",path,&format!("{}Origin: {}\r\nSec-Fetch-Site: same-origin\r\nx-codevalanche-tenant-id: attacker\r\nCookie: codevalanche_session=forged\r\n",headers(&proxy),proxy.origin()),"");
    assert!(valid.starts_with("HTTP/1.1 200"), "{valid}");
    assert!(upstream.accept().is_err());
}
#[test]
fn missing_invalid_expired_and_revoked_shell_credentials_never_forward() {
    let dir = tempfile::tempdir().unwrap();
    let environment = environment(dir.path());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
    let browser = BrowserIngress::new(
        BrowserAuthority::from_values(&environment).unwrap(),
        &environment,
    );
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "fixture-launch-token",
        )
        .with_browser(Some(browser)),
        jar.clone(),
    )
    .unwrap();
    let response = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    );
    assert!(response.starts_with("HTTP/1.1 401"));
    assert!(upstream.accept().is_err());
    // An account cookie is checked by the shell's own auth/session route on
    // the proxy origin (BrowserIngress::resolve_subject_projection), never by
    // the upstream: since 4573255777 nothing is forwarded to Node.
    jar.adopt_set_cookie("codevalanche_session=opaque-canonical-session", 0);
    let response = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    );
    assert!(!response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(upstream.accept().is_err(), "the upstream was asked to check the session");
}

#[test]
fn native_owner_provenance_is_withdrawn_for_adopted_account_and_after_clear() {
    let jar = SessionCookieJar::new(SessionAuthority::local_owner(SECRET));
    let now = crate::proxy::cookies::now_ms();
    assert!(!native_guest_provenance(
        &jar
    ));
    jar.current(now).unwrap();
    assert!(native_guest_provenance(&jar));
    jar.adopt_set_cookie("codevalanche_session=opaque-account-cookie", now);
    assert_eq!(jar.mode(), "local-owner");
    assert!(!native_guest_provenance(
        &jar
    ));
    jar.clear();
    assert!(!native_guest_provenance(
        &jar
    ));
    jar.current(now).unwrap();
    assert!(native_guest_provenance(&jar));
}

fn cursor(response: &str) -> String {
    let body = response.split_once("\r\n\r\n").unwrap().1;
    serde_json::from_str::<serde_json::Value>(body).unwrap()["cursor"]
        .as_str()
        .unwrap()
        .into()
}
/// Until the held poll owns the proxy's only concurrency permit.
fn wait_until_the_poll_holds_the_permit(proxy: &AuthenticatedProxy) {
    let context = proxy.in_process.upgrade().unwrap();
    let admitted = std::time::Instant::now() + Duration::from_secs(10);
    while context.concurrency.available_permits() > 0 {
        assert!(std::time::Instant::now() < admitted, "the poll never took the permit");
        std::thread::yield_now();
    }
}
#[test]
fn session_replacement_cancels_a_held_native_get() {
    let dir = tempfile::tempdir().unwrap();
    let env = environment(dir.path());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET)));
    let browser = BrowserIngress::new(BrowserAuthority::from_values(&env).unwrap(), &env);
    let mut config = ProxyConfig::new(
        format!("http://{}", upstream.local_addr().unwrap()),
        "fixture-launch-token",
    )
    .with_browser(Some(browser.clone()));
    config.max_concurrent_requests = 1;
    let proxy = Arc::new(AuthenticatedProxy::start(config, jar.clone()).unwrap());
    let after = cursor(&request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    ));
    // Before the hand-over the poll still asks whose session it is, and a new
    // account would make it ask the one permit it already holds.
    let handed_over = || browser.handed_over.load(std::sync::atomic::Ordering::SeqCst);
    let before = handed_over();
    let clone = proxy.clone();
    let held = std::thread::spawn(move || {
        request(
            &clone,
            "GET",
            &format!("/api/codevalanche-desktop/browser/consent?after={after}&waitMs=25000"),
            &headers(&clone),
            "",
        )
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while handed_over() == before {
        assert!(std::time::Instant::now() < deadline, "the poll was never held");
        std::thread::yield_now();
    }
    let started = std::time::Instant::now();
    jar.adopt_set_cookie(
        "codevalanche_session=replacement-account",
        crate::proxy::cookies::now_ms(),
    );
    let response = held.join().unwrap();
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(response.starts_with("HTTP/1.1 401"));
    assert!(upstream.accept().is_err());
}
#[test]
fn disconnect_releases_native_hold_and_concurrency_permit() {
    let dir = tempfile::tempdir().unwrap();
    let env = environment(dir.path());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let mut config = ProxyConfig::new(
        format!("http://{}", upstream.local_addr().unwrap()),
        "fixture-launch-token",
    )
    .with_browser(Some(BrowserIngress::new(
        BrowserAuthority::from_values(&env).unwrap(),
        &env,
    )));
    config.max_concurrent_requests = 1;
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET))),
    )
    .unwrap();
    let after = cursor(&request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    ));
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    write!(stream,"GET /api/codevalanche-desktop/browser/consent?after={after}&waitMs=25000 HTTP/1.1\r\nHost: {authority}\r\n{}\r\n",headers(&proxy)).unwrap();
    // Dropping the connection from then on must give the permit back.
    wait_until_the_poll_holds_the_permit(&proxy);
    drop(stream);
    let started = std::time::Instant::now();
    let response = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    );
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(response.starts_with("HTTP/1.1 200"));
    assert!(upstream.accept().is_err());
}

#[test]
fn replacing_jar_retires_persistent_prepared_questions_before_next_read() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("settings.json"),serde_json::json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}}).to_string()).unwrap();
    let env = environment(dir.path());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET)));
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "fixture-launch-token",
        )
        .with_browser(Some(BrowserIngress::new(
            BrowserAuthority::from_values(&env).unwrap(),
            &env,
        ))),
        jar.clone(),
    )
    .unwrap();
    let workspace_root = dir
        .path()
        .join("workspaces")
        .join("local-dev")
        .join("fixture-workspace");
    std::fs::create_dir_all(workspace_root.join(".creator")).unwrap();
    std::fs::write(workspace_root.join(".creator/workspace.json"),serde_json::json!({"id":"fixture-workspace","tenantId":"local-dev","ownerId":"local-user","name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"close","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":workspace_root,"gitInitialized":false,"gitManagement":"codevalanche"}).to_string()).unwrap();
    let prepared=request(&proxy,"POST","/api/codevalanche-desktop/browser/preview",&headers(&proxy),&serde_json::json!({"action":"consent_open","workspaceId":"fixture-workspace","sessionKey":"fixture-session","runKey":"fixture-run","url":"https://example.test","prepareOnly":true}).to_string());
    assert!(prepared.contains("\"pending\":true"), "{prepared}");
    let before = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    );
    assert!(!before.contains("\"requests\":[]"), "{before}");
    jar.adopt_set_cookie(
        "codevalanche_session=replacement-account",
        crate::proxy::cookies::now_ms(),
    );
    jar.clear();
    let after = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    );
    assert!(after.contains("\"requests\":[]"), "{after}");
    assert!(upstream.accept().is_err());
}

#[test]
fn verified_native_renewal_keeps_run_bound_browser_questions_alive() {
    let fixture = tempfile::tempdir().unwrap();
    std::fs::write(fixture.path().join("settings.json"),serde_json::json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}}).to_string()).unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let workspace = root.join("workspaces/local-dev/fixture");
    std::fs::create_dir_all(workspace.join(".creator")).unwrap();
    std::fs::write(workspace.join(".creator/workspace.json"), serde_json::json!({"id":"fixture","tenantId":"local-dev","ownerId":"local-user","name":"Renewal fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"close","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":workspace,"gitInitialized":false,"gitManagement":"codevalanche"}).to_string()).unwrap();
    let mut env = environment(&root);
    env.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), root.join("settings.json").display().to_string());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let jar = Arc::new(
        SessionCookieJar::new(SessionAuthority::local_owner(SECRET))
            .with_verified_mutation_renewals(SECRET.into()),
    );
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "fixture-launch-token",
        )
        .with_browser(Some(BrowserIngress::new(
            BrowserAuthority::from_values(&env).unwrap(),
            &env,
        ))),
        jar.clone(),
    )
    .unwrap();
    let prepared=request(&proxy,"POST","/api/codevalanche-desktop/browser/preview",&headers(&proxy),&serde_json::json!({"action":"consent_open","workspaceId":"fixture","sessionKey":"fixture:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true}).to_string());
    assert!(prepared.contains("\"pending\":true"), "{prepared}");
    let now = crate::proxy::cookies::now_ms();
    jar.current(now + 23 * 60 * 60 * 1000 + 1).unwrap();
    let after = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &headers(&proxy),
        "",
    );
    assert!(
        !after.contains("\"requests\":[]"),
        "verified same-principal renewal retired an outstanding run question: {after}"
    );
    assert!(after.contains("\"expiresAt\":null"));
    assert!(upstream.accept().is_err());
}

#[test]
fn producer_admission_cannot_retarget_after_account_replacement() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("settings.json"),serde_json::json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}}).to_string()).unwrap();
    let env = environment(root.path());
    let authority = BrowserAuthority::from_values(&env).unwrap();
    let ingress = BrowserIngress::new(authority.clone(), &env);
    let jar = Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET)));
    let admitted = ingress
        .admit_producer(&jar, "http://127.0.0.1:3000")
        .unwrap();
    assert_eq!(admitted.subject().user_id, "local-user");
    jar.adopt_set_cookie(
        "codevalanche_session=replacement-account",
        crate::proxy::cookies::now_ms(),
    );
    let request=codevalanche_browser_runtime::BrowserRequest{method:"POST".into(),path:"/api/codevalanche-desktop/browser/preview".into(),query:vec![],headers:vec![],body:serde_json::to_vec(&serde_json::json!({"action":"consent_open","workspaceId":"fixture","sessionKey":"fixture:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true})).unwrap(),subject:admitted.subject().clone(),app_origin:String::new()};
    let answer = ingress.producer_answer_admitted(jar, "http://127.0.0.1:3000", admitted, request);
    assert_eq!(answer.status, 401);
    let get = codevalanche_browser_runtime::BrowserRequest {
        method: "GET".into(),
        path: "/api/codevalanche-desktop/browser/consent".into(),
        query: vec![],
        headers: vec![],
        body: vec![],
        subject: codevalanche_browser_runtime::BrowserSubject {
            tenant_id: "local-dev".into(),
            user_id: "local-user".into(),
            roles: vec!["owner".into()],
            disabled_actions: vec![],
        },
        app_origin: String::new(),
    };
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&authority.answer(get).body).unwrap()
            ["requests"],
        serde_json::json!([])
    );
}

#[test]
fn first_ingress_read_does_not_retire_an_existing_native_question() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("settings.json"),serde_json::json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}}).to_string()).unwrap();
    let env = environment(root.path());
    let authority = BrowserAuthority::from_values(&env).unwrap();
    let ingress = BrowserIngress::new(authority.clone(), &env);
    let jar = SessionCookieJar::new(SessionAuthority::local_owner(SECRET));
    jar.current(crate::proxy::cookies::now_ms())
        .unwrap();
    let prepared=authority.answer(codevalanche_browser_runtime::BrowserRequest{method:"POST".into(),path:"/api/codevalanche-desktop/browser/preview".into(),query:vec![],headers:vec![],body:serde_json::to_vec(&serde_json::json!({"action":"consent_open","workspaceId":"fixture","sessionKey":"fixture:run","runKey":"run","runBoundLifetime":true,"url":"https://example.test","prepareOnly":true})).unwrap(),subject:codevalanche_browser_runtime::BrowserSubject{tenant_id:"local-dev".into(),user_id:"local-user".into(),roles:vec!["owner".into()],disabled_actions:vec![]},app_origin:String::new()});
    assert_eq!(prepared.status, 200);
    let id = serde_json::from_slice::<serde_json::Value>(&prepared.body).unwrap()["result"]
        ["requestId"]
        .as_str()
        .unwrap()
        .to_owned();
    ingress
        .admit_producer(&jar, "http://127.0.0.1:3000")
        .unwrap();
    let mut get = codevalanche_browser_runtime::BrowserRequest {
        method: "GET".into(),
        path: "/api/codevalanche-desktop/browser/consent".into(),
        query: vec![],
        headers: vec![],
        body: vec![],
        subject: codevalanche_browser_runtime::BrowserSubject {
            tenant_id: "local-dev".into(),
            user_id: "local-user".into(),
            roles: vec!["owner".into()],
            disabled_actions: vec![],
        },
        app_origin: String::new(),
    };
    let before = authority.answer(get.clone());
    assert!(String::from_utf8(before.body).unwrap().contains(&id));
    get.method = "GET".into();
    assert_eq!(authority.answer(get).status, 200);
}

#[test]
fn legacy_browser_aliases_use_native_routes_and_preserve_the_rewrite_marker() {
    let dir = tempfile::tempdir().unwrap();
    let env = environment(dir.path());
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "fixture-launch-token",
        )
        .with_browser(Some(BrowserIngress::new(
            BrowserAuthority::from_values(&env).unwrap(),
            &env,
        ))),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(SECRET))),
    )
    .unwrap();
    for suffix in [
        "browser/history",
        "browser/downloads",
        "browser/consent",
        "browser-reachability",
        "browser/studio-bootstrap",
        "browser/screenshot",
        "browser/preview",
    ] {
        let current = request(
            &proxy,
            "GET",
            &format!("/api/codevalanche-desktop/{suffix}"),
            &headers(&proxy),
            "",
        );
        let legacy = request(
            &proxy,
            "GET",
            &format!("/api/creator-desktop/{suffix}"),
            &headers(&proxy),
            "",
        );
        assert_eq!(current.lines().next(), legacy.lines().next());
        assert_eq!(
            current.split_once("\r\n\r\n").unwrap().1,
            legacy.split_once("\r\n\r\n").unwrap().1
        );
        assert!(
            legacy
                .to_ascii_lowercase()
                .contains("x-codevalanche-legacy-route: /api/creator-desktop"),
            "{legacy}"
        );
    }
    assert!(upstream.accept().is_err());
}
