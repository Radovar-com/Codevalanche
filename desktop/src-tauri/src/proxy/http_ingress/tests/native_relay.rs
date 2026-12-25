use crate::{
    proxy::host_capability_for_origin as host_capability,
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::HttpIngress,
        AuthenticatedProxy, ProxyConfig,
    },
};
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::Arc,
    thread,
    time::Duration,
};
fn proxy(origin: &str) -> AuthenticatedProxy {
    let env = BTreeMap::from([
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("NODE_ENV".into(), "production".into()),
    ]);
    AuthenticatedProxy::start(
        ProxyConfig::new(origin, "a".repeat(64))
            .with_http_ingress(HttpIngress::from_values(Some("1"), &env)),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            "isolated-native-relay-test-secret-32-chars",
        ))),
    )
    .unwrap()
}
fn connect(proxy: &AuthenticatedProxy, method: &str, path: &str, extra: &str) -> TcpStream {
    let mut stream = TcpStream::connect(proxy.origin().trim_start_matches("http://")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\n{extra}\r\n",proxy.origin().trim_start_matches("http://"),host_capability(proxy.origin()).unwrap()).unwrap();
    stream
}
// Since 4573255777 the proxy relays nothing to Node. What these tests once
// guarded (uploads, SSE and lost responses carried through the relay) has no
// path left; what remains is that a burst the native path does not answer
// is refused for every request, once, and none of it reaches the upstream.
#[test]
fn concurrent_unknown_requests_are_each_refused_natively_and_none_reach_node() {
    const COUNT: usize = 24;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let proxy = Arc::new(proxy(&origin));
    let mut clients = Vec::new();
    for id in 0..COUNT {
        let proxy = proxy.clone();
        clients.push(thread::spawn(move || {
            let mut client = connect(
                &proxy,
                "GET",
                &format!("/api/codevalanche-desktop/fallback?id={id}"),
                "Connection: close\r\n",
            );
            let mut answer = String::new();
            client.read_to_string(&mut answer).unwrap();
            assert!(answer.starts_with("HTTP/1.1 404 Not Found"), "{answer}");
            assert!(answer.ends_with("native_route_not_found"), "{answer}");
        }));
    }
    for client in clients {
        client.join().unwrap();
    }
    assert!(listener.accept().is_err(), "a request reached the upstream");
}
