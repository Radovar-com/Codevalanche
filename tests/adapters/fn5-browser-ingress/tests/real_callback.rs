use codevalanche_browser_runtime::BrowserAuthority;
use fn5_browser_ingress_contracts::{
    host_capability,
    proxy::{
        browser::BrowserIngress,
        cookies::{SessionAuthority, SessionCookieJar},
        AuthenticatedProxy, ProxyConfig,
    },
    register_real_browser_callback_fixture,
};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    sync::Arc,
    time::Duration,
};

fn request(
    proxy: &AuthenticatedProxy,
    method: &str,
    path: &str,
    headers: &str,
    body: &str,
) -> (u16, Value) {
    let authority = proxy.origin().strip_prefix("http://").unwrap();
    let mut socket = TcpStream::connect(authority).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(socket, "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}", body.len()).unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    let (head, body) = response.split_once("\r\n\r\n").unwrap();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).unwrap())
}
#[test]
fn production_control_dispatches_to_the_same_real_authority_as_public_consent_http() {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../scratchpad/fn5/temp");
    let root = base.join(format!("real-native-callback-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(root.join("profile")).unwrap();
    let canonical = fs::canonicalize(&root).unwrap();
    #[cfg(windows)]
    let root = std::path::PathBuf::from(
        canonical
            .to_string_lossy()
            .strip_prefix(r"\\?\")
            .unwrap_or(&canonical.to_string_lossy()),
    );
    #[cfg(not(windows))]
    let root = canonical;
    let workspace = root.join("workspaces/local-dev/fixture");
    fs::create_dir_all(workspace.join(".creator")).unwrap();
    fs::write(workspace.join(".creator/workspace.json"), json!({"id":"fixture","tenantId":"local-dev","ownerId":"local-user","name":"Native callback fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"close","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":workspace,"gitInitialized":false,"gitManagement":"codevalanche"}).to_string()).unwrap();
    fs::write(root.join("profile/settings.json"), json!({"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask","downloads":"block"}}).to_string()).unwrap();
    let secret = "synthetic-real-native-guest-fixture-secret";
    let environment = HashMap::from([
        ("NODE_ENV".into(), "test".into()),
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("CODEVALANCHE_SESSION_SECRET".into(), secret.into()),
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            root.join("profile").display().to_string(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            root.join("workspaces").display().to_string(),
        ),
        (
            "CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR".into(),
            root.join("browser").display().to_string(),
        ),
    ]);
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    upstream.set_nonblocking(true).unwrap();
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "synthetic-launch",
        )
        .with_browser(Some(BrowserIngress::new(
            BrowserAuthority::from_values(&environment).unwrap(),
            &environment,
        ))),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(secret))),
    )
    .unwrap();
    let callback = register_real_browser_callback_fixture(&proxy);
    let generation = callback.harness.bootstrap["sidecarGeneration"].clone();
    let key = callback.harness.bootstrap["capability"].as_str().unwrap();
    let key: Vec<_> = (0..key.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&key[at..at + 2], 16).unwrap())
        .collect();
    let operation = uuid::Uuid::new_v4();
    let body = json!({"action":"browserHandoff","request":{"generation":generation,"operationId":operation,"kind":"previewCommand","payload":{"action":"consent_open","workspaceId":"fixture","sessionKey":"fixture:run","runKey":"run","runBoundLifetime":true,"url":"https://fixture.example","prepareOnly":true,"expectedSubject":{"tenantId":"local-dev","userId":"local-user"}}}}).to_string();
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
    mac.update(b"codevalanche-backend-lifecycle-v1\0");
    mac.update(body.as_bytes());
    let signature: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let signed = format!("x-codevalanche-backend-signature: {signature}\r\n");
    let first = request(
        &proxy,
        "POST",
        "/__codevalanche_native/run-lifecycle/v1",
        &signed,
        &body,
    );
    assert_eq!(first.0, 200, "{}", first.1);
    assert_eq!(first.1["result"]["pending"], true);
    assert_eq!(
        request(
            &proxy,
            "POST",
            "/__codevalanche_native/run-lifecycle/v1",
            &signed,
            &body
        )
        .1,
        first.1
    );
    let public = format!(
        "x-codevalanche-proxy-host-capability: {}\r\n",
        host_capability(proxy.origin()).unwrap()
    );
    let listed = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &public,
        "",
    );
    assert_eq!(listed.0, 200);
    assert_eq!(listed.1["requests"].as_array().unwrap().len(), 1);
    assert_eq!(
        listed.1["requests"][0]["id"],
        first.1["result"]["requestId"]
    );
    assert!(
        upstream.accept().is_err(),
        "native guest browser paths must not wake or consult an upstream Node server"
    );
    callback.harness.stop();
    let listed = request(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/browser/consent",
        &public,
        "",
    );
    assert_eq!(
        listed.1["requests"],
        json!([]),
        "real producer retirement must reach the real pending registry"
    );
    // Retain the synthetic worktree-owned fixture; no filesystem cleanup here.
}
