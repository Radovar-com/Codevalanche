//! The socket itself: TLS with the per-install identity, the handler seam,
//! deadlines, limits and shutdown. Ports the transport half of
//! desktop/bridge/__tests__/shell-host.test.mjs and host-lifecycle.test.mjs.

mod listener_support;

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use codevalanche_phone_bridge::listener::*;
use listener_support::*;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

fn loopback(port: u16, tls: Option<LoadedTls>, limits: ListenerLimits) -> ListenerConfig {
    ListenerConfig {
        host: IpAddr::V4(Ipv4Addr::LOCALHOST),
        port,
        tls: tls.map(|loaded| loaded.config),
        limits,
    }
}

#[tokio::test]
async fn serves_the_handler_over_plain_http_on_loopback() {
    let listener = bind(loopback(0, None, ListenerLimits::default()), echo_handler())
        .await
        .unwrap();
    let reply = send(listener.local_addr(), false, "GET", "/health", b"")
        .await
        .unwrap();
    assert_eq!(reply.status, 200);
    let body: Value = serde_json::from_str(&reply.text).unwrap();
    assert_eq!(body, json!({ "ok": true, "path": "/health", "tls": false }));
    // sendJson: the exact length and no-store on everything a phone receives.
    assert_eq!(reply.headers["cache-control"], "no-store");
    assert_eq!(
        reply.headers["content-type"],
        "application/json; charset=utf-8"
    );
    assert_eq!(
        reply.headers["content-length"],
        reply.text.len().to_string().as_str()
    );
    listener.stop().await;
}

/// shell-host "mints a v3 envelope whose pin matches the certificate it
/// actually serves" / host-lifecycle "Actual served certificate pin differs".
#[tokio::test]
async fn serves_https_with_the_per_install_certificate_the_pin_describes() {
    let profile = tempfile::tempdir().unwrap();
    let minted = mint(profile.path());
    let material = resolve_tls_material(Some(&minted.material)).unwrap();
    let loaded = load_tls(&material).unwrap();
    assert_eq!(loaded.spki_sha256, minted.spki);
    assert_eq!(loaded.certificate_der, minted.cert_der);
    let listener = bind(
        loopback(0, Some(loaded), ListenerLimits::default()),
        echo_handler(),
    )
    .await
    .unwrap();
    let reply = send(listener.local_addr(), true, "GET", "/health", b"")
        .await
        .unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&reply.text).unwrap()["tls"],
        json!(true)
    );
    assert_eq!(
        reply.served_certificate.as_deref(),
        Some(minted.cert_der.as_slice()),
        "the served certificate is not the stored one"
    );
    // A plaintext client gets nothing usable from a TLS socket.
    assert!(send(listener.local_addr(), false, "GET", "/health", b"")
        .await
        .is_err());
    listener.stop().await;
}

#[test]
fn tls_material_is_the_full_triple_or_nothing() {
    // resolveTlsMaterial: anything short of the full triple is no TLS at all.
    assert_eq!(resolve_tls_material(None), None);
    assert_eq!(
        resolve_tls_material(Some(&json!({ "certPemPath": "a", "keyPemPath": "b" }))),
        None
    );
    assert_eq!(
        resolve_tls_material(Some(
            &json!({ "certPemPath": "a", "keyPemPath": "", "spkiSha256": "c" })
        )),
        None
    );
    assert_eq!(resolve_tls_material(Some(&json!("tls"))), None);
    // createBridge: a blank-once-trimmed field is an invalid option, by name.
    let blank = resolve_tls_material(Some(
        &json!({ "certPemPath": " ", "keyPemPath": "b", "spkiSha256": "c" }),
    ))
    .unwrap();
    assert_eq!(
        load_tls(&blank).unwrap_err().detail(),
        "bridge_tls_options_invalid"
    );
    let missing = resolve_tls_material(Some(&json!({ "certPemPath": "Z:/missing/cert.pem", "keyPemPath": "Z:/missing/key.pem", "spkiSha256": "c" }))).unwrap();
    assert_eq!(
        load_tls(&missing).unwrap_err().detail(),
        "bridge_tls_material_unreadable"
    );
    // Debug never carries a path.
    assert!(!format!("{missing:?}").contains("missing"));
}

#[test]
fn a_pem_that_is_not_a_servable_pair_is_a_closed_start_failure() {
    let dir = tempfile::tempdir().unwrap();
    let cert = dir.path().join("cert.pem");
    let key = dir.path().join("key.pem");
    std::fs::write(&cert, "not a certificate").unwrap();
    std::fs::write(&key, "not a key").unwrap();
    let material = TlsMaterial {
        cert_pem_path: cert.to_string_lossy().into_owned(),
        key_pem_path: key.to_string_lossy().into_owned(),
        spki_sha256: format!("{}=", "A".repeat(43)),
    };
    assert_eq!(
        load_tls(&material).unwrap_err().detail(),
        "bridge_start_failed"
    );
}

/// safeHandleRequest: a handler that blows up answers 500 internal_error, and
/// the listener keeps serving.
#[tokio::test]
async fn a_failing_handler_answers_internal_error_and_the_listener_lives_on() {
    let handler: Arc<dyn BridgeHandler> = Arc::new(|request: BridgeRequest| async move {
        if request.uri().path() == "/boom" {
            panic!("route failed");
        }
        json_response(hyper::StatusCode::OK, &json!({ "ok": true }))
    });
    let listener = bind(loopback(0, None, ListenerLimits::default()), handler)
        .await
        .unwrap();
    let reply = send(listener.local_addr(), false, "GET", "/boom", b"")
        .await
        .unwrap();
    assert_eq!(reply.status, 500);
    assert_eq!(
        serde_json::from_str::<Value>(&reply.text).unwrap(),
        json!({ "ok": false, "error": "internal_error" })
    );
    assert_eq!(
        send(listener.local_addr(), false, "GET", "/ok", b"")
            .await
            .unwrap()
            .status,
        200
    );
    listener.stop().await;
}

/// shell-host "recovers after a transient port conflict": EADDRINUSE by name.
#[tokio::test]
async fn a_busy_port_is_port_in_use() {
    let blocker = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = blocker.local_addr().unwrap().port();
    let refused = bind(
        loopback(port, None, ListenerLimits::default()),
        echo_handler(),
    )
    .await;
    assert_eq!(refused.err(), Some(BindError::PortInUse));
    drop(blocker);
    let recovered = bind(
        loopback(port, None, ListenerLimits::default()),
        echo_handler(),
    )
    .await
    .unwrap();
    assert_eq!(recovered.local_addr().port(), port);
    recovered.stop().await;
}

/// host.mjs stop: `server.close()` + `closeAllConnections()`. The port is free
/// and an idle keep-alive connection is closed, not left behind.
#[tokio::test]
async fn stop_closes_the_port_and_every_open_connection() {
    let listener = bind(loopback(0, None, ListenerLimits::default()), echo_handler())
        .await
        .unwrap();
    let addr = listener.local_addr();
    let mut idle = TcpStream::connect(addr).await.unwrap();
    idle.write_all(b"GET /health HTTP/1.1\r\nhost: bridge\r\n\r\n")
        .await
        .unwrap();
    let mut buffer = vec![0u8; 4096];
    let read = idle.read(&mut buffer).await.unwrap();
    assert!(String::from_utf8_lossy(&buffer[..read]).starts_with("HTTP/1.1 200"));
    listener.stop().await;
    assert!(!can_connect(addr).await, "bridge port survived stop");
    let closed = tokio::time::timeout(Duration::from_secs(2), idle.read(&mut buffer))
        .await
        .unwrap();
    assert!(
        matches!(closed, Ok(0) | Err(_)),
        "a keep-alive connection outlived the listener"
    );
    // The same port can be bound again at once: nothing is orphaned on it.
    let again = bind(
        loopback(addr.port(), None, ListenerLimits::default()),
        echo_handler(),
    )
    .await
    .unwrap();
    again.stop().await;
}

/// host-lifecycle "Listener did not survive EOF": dropping the listener (the
/// owner going away without a stop) closes the socket too.
#[tokio::test]
async fn dropping_the_listener_closes_the_socket() {
    let listener = bind(loopback(0, None, ListenerLimits::default()), echo_handler())
        .await
        .unwrap();
    let addr = listener.local_addr();
    drop(listener);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!can_connect(addr).await, "the socket outlived its listener");
}

/// readBody: over the limit → 413 body_too_large after draining; far past it
/// (more than the limit again) → the connection is dropped.
#[tokio::test]
async fn request_bodies_are_bounded_like_read_body() {
    let handler: Arc<dyn BridgeHandler> = Arc::new(|request: BridgeRequest| async move {
        match read_body_limited(request.into_body(), 16).await {
            Ok(bytes) => json_response(
                hyper::StatusCode::OK,
                &json!({ "ok": true, "length": bytes.len() }),
            ),
            Err(BodyError::TooLarge) => json_response(
                hyper::StatusCode::PAYLOAD_TOO_LARGE,
                &json!({ "ok": false, "error": "body_too_large" }),
            ),
            Err(BodyError::Aborted) => json_response(
                hyper::StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "error": "aborted" }),
            ),
        }
    });
    let listener = bind(loopback(0, None, ListenerLimits::default()), handler)
        .await
        .unwrap();
    let addr = listener.local_addr();
    let within = send(addr, false, "POST", "/pair", &[b'x'; 16])
        .await
        .unwrap();
    assert_eq!(
        (within.status, within.text.as_str()),
        (200, r#"{"ok":true,"length":16}"#)
    );
    let over = send(addr, false, "POST", "/pair", &[b'x'; 30])
        .await
        .unwrap();
    assert_eq!(over.status, 413);
    assert_eq!(
        serde_json::from_str::<Value>(&over.text).unwrap()["error"],
        "body_too_large"
    );
    let abuse = send(addr, false, "POST", "/pair", &[b'x'; 40])
        .await
        .unwrap();
    assert_eq!(
        abuse.status, 400,
        "a body past twice the limit is not drained to the end"
    );
    listener.stop().await;
}

#[tokio::test]
async fn discarding_a_refused_body_is_bounded_too() {
    use http_body_util::{BodyExt, Full};
    let body = |size: usize| {
        Full::new(bytes::Bytes::from(vec![0u8; size]))
            .map_err(|never| match never {})
            .boxed()
    };
    assert!(codevalanche_phone_bridge::listener::body::discard_body(body(8), 4).await);
    assert!(!codevalanche_phone_bridge::listener::body::discard_body(body(9), 4).await);
}

/// Node headersTimeout: a peer that connects and says nothing is closed.
#[tokio::test]
async fn a_silent_peer_is_closed_after_the_header_deadline() {
    let limits = ListenerLimits {
        header_read_timeout: Duration::from_millis(200),
        ..ListenerLimits::default()
    };
    let listener = bind(loopback(0, None, limits), echo_handler())
        .await
        .unwrap();
    let mut silent = TcpStream::connect(listener.local_addr()).await.unwrap();
    let mut buffer = [0u8; 256];
    let closed = tokio::time::timeout(Duration::from_secs(3), silent.read(&mut buffer)).await;
    assert!(
        closed.is_ok(),
        "a silent peer held its connection past the header deadline"
    );
    listener.stop().await;
}

/// A TLS peer that never finishes its handshake is closed too.
#[tokio::test]
async fn a_stalled_tls_handshake_is_closed() {
    let profile = tempfile::tempdir().unwrap();
    let minted = mint(profile.path());
    let loaded = load_tls(&resolve_tls_material(Some(&minted.material)).unwrap()).unwrap();
    let limits = ListenerLimits {
        tls_handshake_timeout: Duration::from_millis(200),
        ..ListenerLimits::default()
    };
    let listener = bind(loopback(0, Some(loaded), limits), echo_handler())
        .await
        .unwrap();
    let mut stalled = TcpStream::connect(listener.local_addr()).await.unwrap();
    let mut buffer = [0u8; 256];
    let closed = tokio::time::timeout(Duration::from_secs(3), stalled.read(&mut buffer)).await;
    assert!(closed.is_ok(), "a stalled handshake held its connection");
    listener.stop().await;
}

/// Node requestTimeout: a body that never finishes fails the read.
#[tokio::test]
async fn a_body_that_never_finishes_fails_at_the_request_deadline() {
    let handler: Arc<dyn BridgeHandler> = Arc::new(|request: BridgeRequest| async move {
        let outcome = read_body_limited(request.into_body(), 1024).await;
        json_response(
            hyper::StatusCode::OK,
            &json!({ "aborted": outcome == Err(BodyError::Aborted) }),
        )
    });
    let limits = ListenerLimits {
        request_timeout: Duration::from_millis(200),
        ..ListenerLimits::default()
    };
    let listener = bind(loopback(0, None, limits), handler).await.unwrap();
    let mut slow = TcpStream::connect(listener.local_addr()).await.unwrap();
    slow.write_all(b"POST /x HTTP/1.1\r\nhost: bridge\r\ncontent-length: 100\r\n\r\nabc")
        .await
        .unwrap();
    let mut buffer = vec![0u8; 4096];
    let read = tokio::time::timeout(Duration::from_secs(3), slow.read(&mut buffer))
        .await
        .unwrap()
        .unwrap();
    let text = String::from_utf8_lossy(&buffer[..read]);
    assert!(text.contains(r#"{"aborted":true}"#), "{text}");
    listener.stop().await;
}

/// Past the connection cap a new socket is closed unanswered; the held one
/// still works.
#[tokio::test]
async fn connections_past_the_cap_are_closed() {
    let limits = ListenerLimits {
        max_connections: 1,
        ..ListenerLimits::default()
    };
    let listener = bind(loopback(0, None, limits), echo_handler())
        .await
        .unwrap();
    let addr: SocketAddr = listener.local_addr();
    let mut held = TcpStream::connect(addr).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mut extra = TcpStream::connect(addr).await.unwrap();
    let mut buffer = vec![0u8; 1024];
    let _ = extra.write_all(b"GET / HTTP/1.1\r\nhost: b\r\n\r\n").await;
    let refused = tokio::time::timeout(Duration::from_secs(2), extra.read(&mut buffer))
        .await
        .unwrap();
    assert!(
        matches!(refused, Ok(0) | Err(_)),
        "a connection past the cap was served"
    );
    held.write_all(b"GET /held HTTP/1.1\r\nhost: b\r\n\r\n")
        .await
        .unwrap();
    let read = held.read(&mut buffer).await.unwrap();
    assert!(String::from_utf8_lossy(&buffer[..read]).starts_with("HTTP/1.1 200"));
    listener.stop().await;
}
