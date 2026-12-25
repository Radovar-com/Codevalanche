//! Moved from tests/rust/astra129-demand/tests/readiness.rs.
use super::{ready_probe, BackendBootstrapConfig};
use crate::proxy::cookies::{now_ms, SessionAuthority, SessionCookieJar};
use crate::sidecar_supervisor::demand::{DemandConfig, NodeDemand};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

#[test]
fn native_ready_proof_cannot_outlive_its_account_or_cookie_context() {
    for change_account in [true, false] {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", server.local_addr().unwrap());
        let jar = Arc::new(SessionCookieJar::new(SessionAuthority::Accounts));
        jar.adopt_set_cookie("codevalanche_session=same-cookie; Path=/; HttpOnly", now_ms());
        let account = Arc::new(Mutex::new(json!({
            "ok":true,"state":{"phase":"success","user":{"id":"account-a"}}
        })));
        let (account_server, jar_server) = (account.clone(), jar.clone());
        let response = thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
            }
            // While Node answers, the account or the jar's lifecycle changes.
            if change_account {
                account_server.lock().unwrap()["state"]["phase"] = json!("restoring");
            } else {
                jar_server.clear();
                jar_server.adopt_set_cookie("codevalanche_session=same-cookie; Path=/; HttpOnly", now_ms());
            }
            let body = r#"{"schema":"codevalanche.node-lifecycle-ready@1","backendReady":true,"sessionReady":true}"#;
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        let d = NodeDemand::new(
            DemandConfig { enabled: true, idle_timeout: Duration::from_secs(60), wait_timeout: Duration::from_millis(300) },
            true,
            Arc::new(|| Ok(())),
            Arc::new(|| Ok(())),
        );
        d.require_readiness();
        let state = account.clone();
        d.set_readiness_probe(ready_probe(
            Arc::new(move || -> Value { state.lock().unwrap().clone() }),
            jar,
            Arc::new(BackendBootstrapConfig {
                proxy_origin: origin.clone(),
                sidecar_origin: origin,
                launch_token: "a".repeat(64),
                admission_secret: "b".repeat(64),
            }),
        ));
        assert!(d.wait_ready().is_err(), "old proof escaped after account_changed={change_account}");
        response.join().unwrap();
    }
}
