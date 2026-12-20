//! Cross the production proxy/header boundary into the real native queue tick.
//! Empty, owned fixture queues need no CLI, network provider or user credential.
use super::*;
use crate::commands::authorities::sidecar_http::request_private_json;

const TICK: &str = "/api/codevalanche-desktop/prompt-queue/tick";
const PRIVATE_CHILD: &str = "CODEVALANCHE_PRIVATE_TICK_TEST_CHILD";

fn isolated(case: &str) -> bool {
    let name = format!("native_composition::agents::pressure_tests::private_tick::{case}");
    if std::env::var(PRIVATE_CHILD).as_deref() == Ok(name.as_str()) {
        return false;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &name, "--nocapture"])
        .env(PRIVATE_CHILD, &name)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "isolated private-tick test failed:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("running 1 test"));
    true
}

fn private_tick(world: &World, cookie: Option<&str>) -> (u16, Value) {
    let response = request_private_json(
        world.proxy.origin(),
        TICK,
        &json!({"wakeId": uuid::Uuid::new_v4().to_string()}),
        &"a".repeat(64),
        "isolated-real-start-admission-secret",
        cookie,
        Some(Duration::from_secs(5)),
    )
    .expect("owned private HTTP request completed");
    (response.status, response.body.unwrap_or(Value::Null))
}

fn assert_native_tick(world: &World, cookie: Option<&str>) {
    let (status, body) = private_tick(world, cookie);
    assert_eq!(status, 200, "real native tick status; reason={}", body["reason"]);
    assert_eq!(body["ok"], true, "the real native tick accepted this wake");
    assert!(
        matches!(world.upstream.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
        "the native tick must not contact the retired backend"
    );
}

#[test]
fn authenticated_private_tick_crosses_the_real_proxy() {
    if isolated("authenticated_private_tick_crosses_the_real_proxy") {
        return;
    }
    let world = World::new();
    let cookie = world.jar.current(crate::proxy::cookies::now_ms()).unwrap();
    assert_native_tick(&world, Some(&cookie));
}

#[test]
fn private_tick_uses_the_native_current_session_when_no_cookie_arrives() {
    if isolated("private_tick_uses_the_native_current_session_when_no_cookie_arrives") {
        return;
    }
    let world = World::new();
    assert!(world.jar.current(crate::proxy::cookies::now_ms()).is_some());
    assert_native_tick(&world, None);
}

#[test]
fn browser_origin_still_cannot_call_the_private_tick() {
    if isolated("browser_origin_still_cannot_call_the_private_tick") {
        return;
    }
    let world = World::new();
    // This helper supplies same-origin browser headers AND the host capability,
    // so the real tick's browser exclusion must still be enforced after admission.
    let answer = reply(
        world.connect("POST", TICK, &serde_json::to_vec(&json!({"wakeId": uuid::Uuid::new_v4().to_string()})).unwrap()),
        true,
    );
    assert_eq!(answer.status, 403);
    assert_eq!(answer.body["reason"], "native_current_session_required",
        "expected private handler rejection; error={}, reasons={}", answer.body["error"], answer.body["reasons"]);
    assert!(
        matches!(world.upstream.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
        "a rejected browser wake must not contact the retired backend"
    );
}

fn raw_native_request(
    world: &World,
    method: &str,
    path: &str,
    host: &str,
    origin: Option<&str>,
    referer: Option<&str>,
    body: &[u8],
) -> TcpStream {
    let authority = world.proxy.origin().strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write!(stream,
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        crate::proxy::host_capability_for_origin(world.proxy.origin()).unwrap(), body.len(),
    ).unwrap();
    if let Some(origin) = origin { write!(stream, "Origin: {origin}\r\n").unwrap(); }
    if let Some(referer) = referer { write!(stream, "Referer: {referer}\r\n").unwrap(); }
    stream.write_all(b"\r\n").unwrap();
    stream.write_all(body).unwrap();
    stream
}

#[test]
fn browser_get_with_referer_and_no_origin_reads_the_real_visual_frame() {
    if isolated("browser_get_with_referer_and_no_origin_reads_the_real_visual_frame") {
        return;
    }
    let world = World::new();
    let host = world.proxy.origin().strip_prefix("http://").unwrap();
    let referer = format!("{}/studio", world.proxy.origin());
    let response = reply(raw_native_request(&world, "GET", VISUAL, host, None, Some(&referer), &[]), false);
    assert_eq!(response.status, 200, "real browser GET with Referer must remain readable");
}

#[test]
fn hostile_origin_cannot_be_rewritten_into_a_native_read() {
    if isolated("hostile_origin_cannot_be_rewritten_into_a_native_read") {
        return;
    }
    let world = World::new();
    let host = world.proxy.origin().strip_prefix("http://").unwrap();
    let response = reply(raw_native_request(&world, "GET", VISUAL, host, Some("https://not-the-studio.invalid"), None, &[]), false);
    assert_eq!(response.status, 403, "hostile Origin must not be laundered into the proxy origin");
}

#[test]
fn a_raw_host_mismatch_cannot_be_rewritten_into_a_native_read() {
    if isolated("a_raw_host_mismatch_cannot_be_rewritten_into_a_native_read") {
        return;
    }
    let world = World::new();
    let response = reply(raw_native_request(&world, "GET", VISUAL, "not-the-studio.invalid", None, None, &[]), false);
    assert_eq!(response.status, 403, "the real desktop gate must see and reject the caller's Host");
}

#[test]
fn browser_referer_without_origin_still_cannot_call_the_private_tick() {
    if isolated("browser_referer_without_origin_still_cannot_call_the_private_tick") {
        return;
    }
    let world = World::new();
    let host = world.proxy.origin().strip_prefix("http://").unwrap();
    let referer = format!("{}/studio", world.proxy.origin());
    let body = serde_json::to_vec(&json!({"wakeId": uuid::Uuid::new_v4().to_string()})).unwrap();
    let response = reply(raw_native_request(&world, "POST", TICK, host, None, Some(&referer), &body), true);
    assert_eq!(response.status, 403);
    assert_eq!(response.body["reason"], "native_current_session_required");
}

#[test]
fn a_duplicate_hostile_origin_cannot_be_discarded_before_the_native_gate() {
    if isolated("a_duplicate_hostile_origin_cannot_be_discarded_before_the_native_gate") {
        return;
    }
    let world = World::new();
    let host = world.proxy.origin().strip_prefix("http://").unwrap();
    // Two actual HTTP fields: the legitimate first value must not hide the
    // hostile second value when the real desktop gate combines fetch metadata.
    let origins = format!("{}\r\nOrigin: https://not-the-studio.invalid", world.proxy.origin());
    let response = reply(raw_native_request(&world, "GET", VISUAL, host, Some(&origins), None, &[]), false);
    assert_eq!(response.status, 403, "all supplied Origin values must reach the native gate");
    assert!(
        matches!(world.upstream.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
        "hostile duplicate provenance must not contact the retired backend"
    );
}
