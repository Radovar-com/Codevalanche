//! Actual proxy and lifecycle HMAC/generation gates; only business waits are fixtures.
use fn5_browser_handoff_control_contracts::{
    enable_held_callbacks, release_held_callbacks, wait_for_held_callbacks, wait_for_idle_callbacks,
};
use fn5_browser_ingress_contracts::{
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        AuthenticatedProxy, ProxyConfig,
    },
    register_callback_fixture,
};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::Arc,
    time::{Duration, Instant},
};
const PATH: &str = "/__codevalanche_native/run-lifecycle/v1";
fn signature(bootstrap: &Value, body: &[u8]) -> String {
    let key = bootstrap["capability"].as_str().unwrap();
    let key: Vec<_> = (0..key.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&key[at..at + 2], 16).unwrap())
        .collect();
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
    mac.update(b"codevalanche-backend-lifecycle-v1\0");
    mac.update(body);
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
fn start(proxy: &AuthenticatedProxy, body: &[u8], signature: &str) -> TcpStream {
    let address = proxy.origin().strip_prefix("http://").unwrap();
    let mut socket = TcpStream::connect(address).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(socket, "POST {PATH} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\nContent-Length: {}\r\nx-codevalanche-backend-signature: {signature}\r\n\r\n", body.len()).unwrap();
    socket.write_all(body).unwrap();
    socket
}
fn response(mut socket: TcpStream) -> String {
    let mut text = String::new();
    socket.read_to_string(&mut text).unwrap();
    text
}
struct Release;
impl Drop for Release {
    fn drop(&mut self) {
        release_held_callbacks();
    }
}
#[test]
fn four_process_polls_plus_four_browser_waits_preserve_cancel_and_stop_capacity() {
    let upstream = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = AuthenticatedProxy::start(
        ProxyConfig::new(
            format!("http://{}", upstream.local_addr().unwrap()),
            "fixture-launch",
        ),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            "fixture-session-secret",
        ))),
    )
    .unwrap();
    let fixture = register_callback_fixture(&proxy);
    let generation = fixture.harness.bootstrap["sidecarGeneration"].clone();
    let browser = |action| {
        serde_json::to_vec(&json!({"action":"browserHandoff","request":{"generation":generation,"operationId":uuid::Uuid::new_v4(),"kind":"previewCommand","payload":{"workspaceId":"fixture","action":action}}})).unwrap()
    };
    let process = |action| {
        serde_json::to_vec(&json!({"action":action,"request":{"generation":generation}})).unwrap()
    };
    enable_held_callbacks();
    let _release = Release;
    let mut held = Vec::new();
    for _ in 0..4 {
        let body = process("processIo");
        held.push(start(
            &proxy,
            &body,
            &signature(&fixture.harness.bootstrap, &body),
        ));
    }
    assert!(wait_for_held_callbacks(4, 0));
    for _ in 0..4 {
        let body = browser("consent_open");
        held.push(start(
            &proxy,
            &body,
            &signature(&fixture.harness.bootstrap, &body),
        ));
    }
    assert!(wait_for_held_callbacks(4, 4));
    // A disconnected HTTP consumer must not free a permit owned by a live worker.
    let disconnected = held.pop().unwrap();
    drop(disconnected);
    let body = browser("consent_open");
    assert!(response(start(
        &proxy,
        &body,
        &signature(&fixture.harness.bootstrap, &body)
    ))
    .contains("backend_lifecycle_busy"));
    for action in ["cancel", "dispose", "human_control"] {
        let body = browser(action);
        let at = Instant::now();
        let text = response(start(
            &proxy,
            &body,
            &signature(&fixture.harness.bootstrap, &body),
        ));
        assert!(at.elapsed() < Duration::from_secs(2));
        assert!(text.contains("browser_handoff_fixture_dispatch"), "{text}");
        assert!(!text.contains("backend_lifecycle_busy"));
    }
    let launch = serde_json::to_vec(&json!({"action":"browserHandoff","request":{"generation":generation,"operationId":uuid::Uuid::new_v4(),"kind":"launch","payload":{"workspaceId":"fixture"}}})).unwrap();
    assert!(response(start(
        &proxy,
        &launch,
        &signature(&fixture.harness.bootstrap, &launch)
    ))
    .contains("browser_handoff_fixture_dispatch"));
    let body = process("cancelProcess");
    assert!(response(start(
        &proxy,
        &body,
        &signature(&fixture.harness.bootstrap, &body)
    ))
    .starts_with("HTTP/1.1 200"));
    let body = browser("cancel");
    assert!(response(start(&proxy, &body, &"0".repeat(64))).starts_with("HTTP/1.1 403"));
    let mut stale: Value = serde_json::from_slice(&body).unwrap();
    stale["request"]["generation"] = json!(uuid::Uuid::new_v4());
    let stale = serde_json::to_vec(&stale).unwrap();
    assert!(response(start(
        &proxy,
        &stale,
        &signature(&fixture.harness.bootstrap, &stale)
    ))
    .contains("backend_generation_stale"));
    let malformed = b"{";
    assert!(response(start(
        &proxy,
        malformed,
        &signature(&fixture.harness.bootstrap, malformed)
    ))
    .starts_with("HTTP/1.1 400"));
    let oversized = vec![b'x'; 262_145];
    assert!(response(start(&proxy, &oversized, &"0".repeat(64))).starts_with("HTTP/1.1 413"));
    release_held_callbacks();
    for socket in held {
        let _ = response(socket);
    }
    assert!(wait_for_idle_callbacks());
    // The completed/disconnected worker returns its held-browser permit.
    let body = browser("observe");
    assert!(response(start(
        &proxy,
        &body,
        &signature(&fixture.harness.bootstrap, &body)
    ))
    .contains("browser_handoff_fixture_dispatch"));
    // Native Stop must also remain available while both wait families are full.
    enable_held_callbacks();
    let mut held = Vec::new();
    for _ in 0..4 {
        let body = process("processIo");
        held.push(start(
            &proxy,
            &body,
            &signature(&fixture.harness.bootstrap, &body),
        ));
    }
    assert!(wait_for_held_callbacks(4, 0));
    for _ in 0..4 {
        let body = browser("consent_open");
        held.push(start(
            &proxy,
            &body,
            &signature(&fixture.harness.bootstrap, &body),
        ));
    }
    assert!(wait_for_held_callbacks(4, 4));
    let at = Instant::now();
    fixture.harness.stop();
    assert!(at.elapsed() < Duration::from_secs(2));
    release_held_callbacks();
    for socket in held {
        let _ = response(socket);
    }
    assert!(wait_for_idle_callbacks());
}
