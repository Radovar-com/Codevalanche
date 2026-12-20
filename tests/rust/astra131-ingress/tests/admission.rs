use codevalanche_desktop_shell::proxy::{
    cookies::{SessionAuthority, SessionCookieJar},
    http_ingress::HttpIngress,
    AuthenticatedProxy, ProxyConfig,
};
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

fn config(flag: Option<&str>) -> Option<Arc<HttpIngress>> {
    HttpIngress::from_values(
        flag,
        &HashMap::from([
            (
                "CODEVALANCHE_IDENTITY_ADAPTER".into(),
                "desktop-cookie".into(),
            ),
            ("NODE_ENV".into(), "production".into()),
        ]),
    )
}
fn proxy(upstream: &str, flag: Option<&str>) -> AuthenticatedProxy {
    AuthenticatedProxy::start(
        ProxyConfig::new(upstream, "a".repeat(64)).with_http_ingress(config(flag)),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            "isolated-fixture-session-secret-32-characters",
        ))),
    )
    .unwrap()
}
fn call(proxy: &AuthenticatedProxy, path: &str, headers: &str) -> String {
    let capability = codevalanche_desktop_shell::host_capability(proxy.origin()).unwrap();
    let mut stream = TcpStream::connect(proxy.origin().trim_start_matches("http://")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {capability}\r\n{headers}Connection: close\r\n\r\n", proxy.origin().trim_start_matches("http://")).unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).unwrap();
    answer
}
#[test]
fn only_literal_one_enables_native_gate() {
    for value in [
        None,
        Some(""),
        Some("0"),
        Some("true"),
        Some(" 1"),
        Some("1 "),
    ] {
        assert!(config(value).is_none());
    }
    assert!(config(Some("1")).is_some());
}
#[test]
fn rust_refusal_precedes_every_upstream_connection_and_keeps_the_proxy_envelope() {
    // A closed port proves that no successful upstream request explains the 403.
    let proxy = proxy("http://127.0.0.1:1", Some("1"));
    for path in [
        "/api/codevalanche/profile",
        "/api/codevalanche-desktop/feature-flags",
        "/api/creator/profile",
        "/api/creator-desktop/third-party-notices",
    ] {
        let answer = call(
            &proxy,
            path,
            "Sec-Fetch-Site: cross-site\r\nx-request-id: fixed-131\r\n",
        );
        assert!(answer.starts_with("HTTP/1.1 403 Forbidden"), "{answer}");
        assert!(answer.contains("sec-fetch-site rejected by desktop request gate"));
        assert!(answer.to_lowercase().contains("x-request-id: fixed-131"));
        assert!(answer.contains(
            "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        ));
        assert!(!answer.contains("a".repeat(64).as_str()));
    }
}
#[test]
fn document_refusal_renders_the_existing_page_without_redirect_or_node() {
    let proxy = proxy("http://127.0.0.1:1", Some("1"));
    let answer = call(
        &proxy,
        "/studio",
        "Sec-Fetch-Site: cross-site\r\nAccept: text/html\r\nx-request-id: fixed-131\r\n",
    );
    assert!(answer.starts_with("HTTP/1.1 403 Forbidden"), "{answer}");
    assert!(answer.contains("Codevalanche cannot open this window"));
    assert!(answer.contains("data-codevalanche-gate-refusal=\"1\""));
    assert!(answer.contains("Request: fixed-131"));
    assert!(!answer.to_lowercase().contains("location:"));
    assert!(answer
        .to_lowercase()
        .contains("content-type: text/html; charset=utf-8"));
}
#[test]
fn flag_off_keeps_the_old_relay_and_flag_on_forwards_an_admitted_request_once() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let records = seen.clone();
    let worker = thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            let mut bytes = Vec::new();
            let mut byte = [0; 1];
            while !bytes.ends_with(b"\r\n\r\n") {
                stream.read_exact(&mut byte).unwrap();
                bytes.push(byte[0]);
            }
            records
                .lock()
                .unwrap()
                .push(String::from_utf8(bytes).unwrap());
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnode")
                .unwrap();
        }
    });
    let legacy = proxy(&origin, None);
    assert!(call(
        &legacy,
        "/api/codevalanche/profile",
        "Sec-Fetch-Site: cross-site\r\n"
    )
    .ends_with("node"));
    drop(legacy);
    let native = proxy(&origin, Some("1"));
    assert!(call(
        &native,
        "/api/codevalanche/profile",
        "Sec-Fetch-Site: same-origin\r\n"
    )
    .ends_with("node"));
    drop(native);
    worker.join().unwrap();
    let records = seen.lock().unwrap();
    assert_eq!(records.len(), 2);
    assert!(records[0]
        .to_lowercase()
        .contains("sec-fetch-site: cross-site"));
    assert!(records[1]
        .to_lowercase()
        .contains("sec-fetch-site: same-origin"));
    for request in records.iter() {
        assert!(request.contains("x-codevalanche-desktop-launch-token: "));
        assert!(request.contains("codevalanche_session="));
        assert!(!request.contains("x-codevalanche-proxy-host-capability"));
    }
}

#[test]
fn duplicate_and_latin1_fetch_metadata_cannot_disappear_at_native_admission() {
    use http::{HeaderMap, HeaderValue, Method, Uri};
    let ingress = config(Some("1")).unwrap();
    let uri: Uri = "/studio".parse().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("host", HeaderValue::from_static("localhost"));
    headers.insert(
        "x-codevalanche-desktop-launch-token",
        HeaderValue::from_static("launch"),
    );
    headers.append("sec-fetch-site", HeaderValue::from_static("cross-site"));
    headers.append("sec-fetch-site", HeaderValue::from_static("same-origin"));
    // The duplicate case is checked after the Latin-1 case below.
    headers.remove("sec-fetch-site");
    headers.insert(
        "sec-fetch-site",
        HeaderValue::from_bytes(b"\xa0cross-site\xa0").unwrap(),
    );
    assert!(
        ingress
            .check(&Method::GET, &uri, &headers, "launch")
            .is_some(),
        "Latin-1 metadata was discarded instead of parsed like Node"
    );
    headers.remove("sec-fetch-site");
    headers.append("sec-fetch-site", HeaderValue::from_static("cross-site"));
    headers.append("sec-fetch-site", HeaderValue::from_static("same-origin"));
    assert!(
        ingress
            .check(&Method::GET, &uri, &headers, "launch")
            .is_some(),
        "duplicate browser metadata was reduced to its last value"
    );
}

#[test]
fn native_gate_accepts_the_actual_ordered_sidecar_environment() {
    let environment = std::collections::BTreeMap::from([(
        "CODEVALANCHE_IDENTITY_ADAPTER".to_owned(),
        "desktop-cookie".to_owned(),
    )]);
    assert!(HttpIngress::from_values(Some("1"), &environment).is_some());
}
