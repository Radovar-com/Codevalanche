use astra129_account_bootstrap::{
    account_auth::{self, AccountAuthAuthorityImpl, AccountAuthConfig, AuthorityBinding},
    account_auth_backend,
    node_demand_account_bootstrap::AccountAuthBootstrap,
    proxy::cookies::{SessionAuthority, SessionCookieJar},
};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

fn wait_until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !ready() {
        assert!(Instant::now() < deadline, "condition timed out");
        thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn real_account_constructor_and_state_reads_send_no_http_before_first_healthy_demand() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let (count, end) = (requests.clone(), stop.clone());
    let server = thread::spawn(move || {
        while !end.load(Ordering::SeqCst) {
            let Ok((mut stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            // Windows hands an accepted socket the listener's non-blocking mode.
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = Vec::new();
            loop {
                let mut bytes = [0; 4096];
                let n = stream.read(&mut bytes).unwrap();
                request.extend_from_slice(&bytes[..n]);
                if n == 0 || request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                    break;
                }
            }
            assert!(String::from_utf8_lossy(&request)
                .starts_with("POST /api/codevalanche/auth/desktop/oidc "));
            count.fetch_add(1, Ordering::SeqCst);
            let body = json!({"ok":true,"status":"disabled","capabilities":{"signup":false,"enabledBrokers":[]}}).to_string();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        }
    });
    let account = AccountAuthBootstrap::deferred(
        Arc::new(move |state_sink| {
            let backend = account_auth_backend::connect_production_backend(
                origin.clone(),
                "a".repeat(64),
                "b".repeat(64),
                Arc::new(SessionCookieJar::new(SessionAuthority::Accounts)),
                None,
                AuthorityBinding::default(),
                Arc::new(|_| Ok(())),
            )?;
            Ok(Arc::new(AccountAuthAuthorityImpl::new(AccountAuthConfig {
                executable_path: None,
                binding: AuthorityBinding::default(),
                backend: Some(backend),
                state_sink,
            })))
        }),
        account_auth::null_state_sink(),
    );

    assert_eq!(
        requests.load(Ordering::SeqCst),
        0,
        "registration contacted the private OIDC route before first demand"
    );
    account.restore_at_boot();
    account.restore_after_backend_restart();
    for path in ["accountAuth.getState", "accountAuth.onState"] {
        assert_eq!(
            account.invoke(path, &Value::Null)["state"]["phase"],
            "restoring"
        );
    }
    assert_eq!(requests.load(Ordering::SeqCst), 0);

    account.start_for_healthy();
    account.start_for_healthy();
    wait_until(|| account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"] == "idle");
    assert_eq!(
        requests.load(Ordering::SeqCst),
        1,
        "first Healthy initializes the original broker once"
    );
    assert_eq!(
        account.invoke("accountAuth.onState", &Value::Null)["state"]["capabilities"]["accounts"],
        "disabled"
    );
    stop.store(true, Ordering::SeqCst);
    server.join().unwrap();
}

#[test]
fn unavailable_broker_configuration_keeps_restore_pending_and_a_later_healthy_can_retry() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let requests = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let configured = Arc::new(AtomicBool::new(false));
    let (count, end, available) = (requests.clone(), stop.clone(), configured.clone());
    let server = thread::spawn(move || {
        while !end.load(Ordering::SeqCst) {
            let Ok((mut stream, _)) = listener.accept() else {
                thread::sleep(Duration::from_millis(2));
                continue;
            };
            // Windows hands an accepted socket the listener's non-blocking mode.
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = Vec::new();
            loop {
                let mut bytes = [0; 4096];
                let n = stream.read(&mut bytes).unwrap();
                request.extend_from_slice(&bytes[..n]);
                if n == 0 || request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                    break;
                }
            }
            count.fetch_add(1, Ordering::SeqCst);
            let (status, body) = if available.load(Ordering::SeqCst) {
                (
                    "200 OK",
                    json!({"ok":true,"status":"disabled","capabilities":{"signup":false,"enabledBrokers":[]}}),
                )
            } else {
                (
                    "503 Service Unavailable",
                    json!({"ok":false,"reason":"sidecar_unreachable"}),
                )
            };
            let body = body.to_string();
            write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        }
    });
    let account = AccountAuthBootstrap::deferred(
        Arc::new(move |state_sink| {
            let backend = account_auth_backend::connect_production_backend(
                origin.clone(),
                "a".repeat(64),
                "b".repeat(64),
                Arc::new(SessionCookieJar::new(SessionAuthority::Accounts)),
                None,
                AuthorityBinding::default(),
                Arc::new(|_| Ok(())),
            )?;
            Ok(Arc::new(AccountAuthAuthorityImpl::new(AccountAuthConfig {
                executable_path: None,
                binding: AuthorityBinding::default(),
                backend: Some(backend),
                state_sink,
            })))
        }),
        account_auth::null_state_sink(),
    );
    account.start_for_healthy();
    wait_until(|| {
        let state = account.invoke("accountAuth.onState", &Value::Null)["state"].clone();
        state["phase"] != "restoring" || state["errorCode"].is_string()
    });
    let state = account.invoke("accountAuth.onState", &Value::Null)["state"].clone();
    assert_eq!(
        state["phase"], "restoring",
        "unknown broker configuration became Guest"
    );
    assert!(state["user"].is_null());
    assert!(
        state["errorCode"].is_string(),
        "bounded failures need a visible bootstrap error"
    );
    account.set_demand_gate(Arc::new(|| Ok(Box::new(()))));
    assert_eq!(
        account.invoke("accountAuth.skip", &Value::Null)["error"],
        "account_auth_not_ready"
    );
    let failed_attempts = requests.load(Ordering::SeqCst);
    assert!(
        (1..=3).contains(&failed_attempts),
        "configuration retry was not bounded"
    );
    configured.store(true, Ordering::SeqCst);
    account.start_for_healthy();
    wait_until(|| account.invoke("accountAuth.onState", &Value::Null)["state"]["phase"] == "idle");
    assert!(
        requests.load(Ordering::SeqCst) > failed_attempts,
        "failed bootstrap permanently consumed the factory"
    );
    assert_eq!(
        account.invoke("accountAuth.onState", &Value::Null)["state"]["capabilities"]["accounts"],
        "disabled"
    );
    stop.store(true, Ordering::SeqCst);
    server.join().unwrap();
}
