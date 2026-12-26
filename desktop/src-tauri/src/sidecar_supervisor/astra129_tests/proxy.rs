//! The proxy and Node residency. Since 4573255777 every admitted request
//! ends in a native owner or the static Studio and an unknown path is a
//! native 404 (proxy/mod.rs): no request through the proxy wakes Node or
//! reaches it. The shell's own private requests to Node still go through
//! the demand gate (demand_registry).
use crate::commands::authorities::sidecar_http;
use crate::proxy::{
    cookies::{SessionAuthority, SessionCookieJar},
    host_capability_for_origin, AuthenticatedProxy, ProxyConfig,
};
use crate::sidecar_supervisor::{
    demand::DemandConfig, demand_registry, SidecarSupervisor, SupervisedChild, SupervisorPolicy,
};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

struct ServerChild {
    stop: Arc<AtomicBool>,
    /// The listener a blocked accept waits on, woken once `stop` is set.
    listening: Option<std::net::SocketAddr>,
}
impl SupervisedChild for ServerChild {
    fn pid(&self) -> u32 {
        99
    }
    fn exit_code(&self) -> Option<u32> {
        None
    }
}
impl Drop for ServerChild {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(address) = self.listening {
            let _ = TcpStream::connect(address);
        }
    }
}
fn raw(origin: &str, path: &str, token: Option<&str>, body: &str) -> TcpStream {
    let mut stream = TcpStream::connect(origin.trim_start_matches("http://")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let auth = token
        .map(|token| format!("x-codevalanche-proxy-host-capability: {token}\r\n"))
        .unwrap_or_default();
    write!(stream,"POST {path} HTTP/1.1\r\nHost: {}\r\n{auth}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",origin.trim_start_matches("http://"),body.len()).unwrap();
    stream
}
fn response(mut stream: TcpStream) -> String {
    let mut text = String::new();
    stream.read_to_string(&mut text).unwrap();
    text
}
fn start() -> (
    SidecarSupervisor,
    AuthenticatedProxy,
    Arc<AtomicUsize>,
    Arc<AtomicUsize>,
) {
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reserved.local_addr().unwrap();
    drop(reserved);
    let launches = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(AtomicUsize::new(0));
    let (lc, rc) = (launches.clone(), requests.clone());
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            lc.fetch_add(1, Ordering::SeqCst);
            let listener = TcpListener::bind(address).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let sc = stop.clone();
            let rc = rc.clone();
            thread::spawn(move || {
                // A blocking accept; dropping the child sets `stop` and
                // connects once to wake it.
                while let Ok((mut stream, _)) = listener.accept() {
                    if sc.load(Ordering::SeqCst) {
                        break;
                    }
                    let rc = rc.clone();
                    thread::spawn(move || {
                        let mut head = Vec::new();
                        let mut byte = [0; 1];
                        while !head.ends_with(b"\r\n\r\n") {
                            stream.read_exact(&mut byte).unwrap();
                            head.push(byte[0]);
                        }
                        let head = String::from_utf8(head).unwrap();
                        let size: usize = head
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse().ok())
                            })
                            .unwrap_or(0);
                        let mut body = vec![0; size];
                        stream.read_exact(&mut body).unwrap();
                        rc.fetch_add(1, Ordering::SeqCst);
                        if head.starts_with("POST /lost ") {
                            return;
                        }
                        write!(stream,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\n\r\n",size).unwrap();
                        stream.write_all(&body).unwrap();
                    });
                }
            });
            Ok(Box::new(ServerChild {
                stop,
                listening: Some(address),
            }))
        }),
        SupervisorPolicy::default(),
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::ZERO,
            wait_timeout: Duration::from_secs(2),
        },
    );
    let config = ProxyConfig::new(format!("http://{address}"), "a".repeat(64))
        .supervised_by(supervisor.status())
        .with_node_demand(supervisor.node_demand());
    let proxy = AuthenticatedProxy::start(
        config,
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            "test-local-owner-secret-must-have-32-characters",
        ))),
    )
    .unwrap();
    (supervisor, proxy, launches, requests)
}
#[test]
fn no_request_through_the_proxy_wakes_or_reaches_node() {
    let (supervisor, proxy, launches, requests) = start();
    let demand = supervisor.node_demand().unwrap();
    assert!(response(raw(proxy.origin(), "/api/fallback", None, "{}")).contains("403 Forbidden"));
    let token = host_capability_for_origin(proxy.origin()).unwrap();
    // A burst of admitted writes, a write whose answer Node would lose, a
    // write queued behind account preparation and an ordinary read: each is
    // answered natively, so no body is ever sent and none can be replayed.
    demand.require_readiness();
    demand.set_readiness_probe(Arc::new(|| Ok(false)));
    let threads: Vec<_> = (0..8)
        .map(|id| {
            let origin = proxy.origin().to_owned();
            let token = token.clone();
            thread::spawn(move || {
                let path = ["/api/fallback", "/lost", "/mutation"][id % 3];
                let text = response(raw(&origin, path, Some(&token), &format!("{{\"id\":{id}}}")));
                assert!(text.starts_with("HTTP/1.1 404 Not Found"), "{path}: {text}");
                assert!(text.contains("native_route_not_found"), "{path}: {text}");
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
    for method in ["PUT", "PATCH", "DELETE"] {
        let mut stream = TcpStream::connect(proxy.origin().trim_start_matches("http://")).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        write!(stream, "{method} /mutation HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {token}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}", proxy.origin().trim_start_matches("http://")).unwrap();
        assert!(response(stream).contains("native_route_not_found"), "{method}");
    }
    for background in [false, true] {
        let text = get(proxy.origin(), "/read", &token, background);
        assert!(text.contains("native_route_not_found"), "background={background}: {text}");
    }
    assert_eq!(launches.load(Ordering::SeqCst), 0, "a request through the proxy woke Node");
    assert_eq!(requests.load(Ordering::SeqCst), 0, "a request through the proxy reached Node");
    assert_eq!(demand.active_count(), 0);
}

#[test]
fn native_private_census_shares_the_request_wake_gate() {
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reserved.local_addr().unwrap();
    drop(reserved);
    let origin = format!("http://{address}");
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            observed.fetch_add(1, Ordering::SeqCst);
            let listener = TcpListener::bind(address).unwrap();
            thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut byte = [0];
                while !request.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                let request = String::from_utf8(request).unwrap();
                assert!(request
                    .starts_with("GET /api/codevalanche-desktop/node-lifecycle/idle HTTP/1.1"));
                assert!(!request.to_ascii_lowercase().contains("cookie:"));
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}").unwrap();
            });
            Ok(Box::new(ServerChild {
                stop: Arc::new(AtomicBool::new(false)),
                listening: None,
            }))
        }),
        SupervisorPolicy::default(),
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::ZERO,
            wait_timeout: Duration::from_secs(2),
        },
    );
    let demand = supervisor.node_demand().unwrap();
    demand_registry::register(&origin, &demand);
    let response = sidecar_http::request_private_get_json(&origin, "/api/codevalanche-desktop/node-lifecycle/idle", &"a".repeat(64), &"b".repeat(64), Some(Duration::from_secs(3))).unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(demand.active_count(), 0);
}

#[test]
fn native_mutation_keeps_its_captured_identity_and_is_unsent_after_cookie_rotation() {
    let (supervisor, _proxy, _, requests) = start();
    let demand = supervisor.node_demand().unwrap();
    // Use the fixture server's direct origin, registered separately from its
    // authenticated proxy exactly as production bootstrap does.
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let direct = format!("http://{}", reserved.local_addr().unwrap());
    demand_registry::register(&direct, &demand);
    demand_registry::register_session(
        &direct,
        &demand,
        Arc::new(|| Some("rotated-cookie".into())),
    );
    demand.require_readiness();
    let ready = Arc::new(AtomicBool::new(false));
    let rc = ready.clone();
    let (probed, probes) = std::sync::mpsc::channel();
    demand.set_readiness_probe(Arc::new(move || {
        let _ = probed.send(());
        Ok(rc.load(Ordering::SeqCst))
    }));
    let request =
        thread::spawn(move || sidecar_http::request_private_json(&direct, "/mutation", &serde_json::json!({"write":true}), &"a".repeat(64), &"b".repeat(64), Some("captured-old-cookie"), Some(Duration::from_secs(2))));
    // The request is waiting on readiness once it has been told "not yet".
    probes.recv_timeout(Duration::from_secs(2)).unwrap();
    ready.store(true, Ordering::SeqCst);
    assert!(request.join().unwrap().is_err());
    reserved.set_nonblocking(true).unwrap();
    assert!(
        reserved.accept().is_err(),
        "native request connected after identity changed"
    );
    assert_eq!(requests.load(Ordering::SeqCst), 0);
}

fn get(origin: &str, path: &str, token: &str, background: bool) -> String {
    let mut stream = TcpStream::connect(origin.trim_start_matches("http://")).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let marker = if background { "x-codevalanche-demand: background\r\n" } else { "" };
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {token}\r\n{marker}Connection: close\r\n\r\n",
        origin.trim_start_matches("http://")
    )
    .unwrap();
    response(stream)
}
