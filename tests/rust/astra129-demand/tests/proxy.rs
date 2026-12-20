use astra129_demand::{
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        AuthenticatedProxy, ProxyConfig,
    },
    sidecar_supervisor::{
        demand::{DemandConfig, IdleObservation},
        SidecarSupervisor, SupervisedChild, SupervisorPolicy,
    },
};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

struct ServerChild {
    stop: Arc<AtomicBool>,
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
    }
}
fn wait_until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(2);
    while !ready() {
        assert!(Instant::now() < deadline, "condition timed out");
        thread::sleep(Duration::from_millis(5));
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
fn start(
    streaming: bool,
) -> (
    SidecarSupervisor,
    AuthenticatedProxy,
    Arc<AtomicUsize>,
    Arc<AtomicUsize>,
    Arc<AtomicBool>,
) {
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = reserved.local_addr().unwrap();
    drop(reserved);
    let launches = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(AtomicUsize::new(0));
    let end = Arc::new(AtomicBool::new(false));
    let (lc, rc, ec) = (launches.clone(), requests.clone(), end.clone());
    let supervisor = SidecarSupervisor::dormant(
        Arc::new(move |_| {
            lc.fetch_add(1, Ordering::SeqCst);
            let listener = TcpListener::bind(address).unwrap();
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let sc = stop.clone();
            let rc = rc.clone();
            let ec = ec.clone();
            thread::spawn(move || {
                while !sc.load(Ordering::SeqCst) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    };
                    // Windows hands an accepted socket the listener's non-blocking mode.
                    stream.set_nonblocking(false).unwrap();
                    let rc = rc.clone();
                    let ec = ec.clone();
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
                        if streaming {
                            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n").unwrap();
                            while !ec.load(Ordering::SeqCst) {
                                thread::sleep(Duration::from_millis(2));
                            }
                            let _ = stream.write_all(b"0\r\n\r\n");
                        } else {
                            write!(stream,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\n\r\n",size).unwrap();
                            stream.write_all(&body).unwrap();
                        }
                    });
                }
            });
            Ok(Box::new(ServerChild { stop }))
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
    (supervisor, proxy, launches, requests, end)
}
#[test]
fn unauthorized_requests_do_not_wake_and_admitted_burst_sends_each_body_once() {
    let (supervisor, proxy, launches, requests, _) = start(false);
    assert!(response(raw(proxy.origin(), "/api/fallback", None, "{}")).contains("403 Forbidden"));
    assert_eq!(launches.load(Ordering::SeqCst), 0);
    let token = astra129_demand::host_capability(proxy.origin()).unwrap();
    let threads: Vec<_> = (0..8)
        .map(|id| {
            let origin = proxy.origin().to_owned();
            let token = token.clone();
            thread::spawn(move || {
                let body = format!("{{\"id\":{id}}}");
                let text = response(raw(&origin, "/api/fallback", Some(&token), &body));
                assert!(text.contains("200 OK"));
                assert!(text.ends_with(&body));
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
    assert_eq!(launches.load(Ordering::SeqCst), 1);
    assert_eq!(requests.load(Ordering::SeqCst), 8);
    wait_until(|| supervisor.node_demand().unwrap().active_count() == 0);
}
#[test]
fn streamed_response_holds_node_until_its_last_frame() {
    let (supervisor, proxy, _, _, end) = start(true);
    let demand = supervisor.node_demand().unwrap();
    demand.set_observer(Arc::new(|| IdleObservation::Idle));
    let token = astra129_demand::host_capability(proxy.origin()).unwrap();
    let mut stream = raw(proxy.origin(), "/events", Some(&token), "{}");
    let mut received = Vec::new();
    let mut byte = [0; 1];
    while !received.ends_with(b"hello\r\n") {
        stream.read_exact(&mut byte).unwrap();
        received.push(byte[0]);
    }
    assert_eq!(demand.active_count(), 1);
    assert!(!demand.try_sleep(Instant::now()).unwrap());
    end.store(true, Ordering::SeqCst);
    let mut rest = String::new();
    stream.read_to_string(&mut rest).unwrap();
    wait_until(|| demand.active_count() == 0);
    assert!(demand.try_sleep(Instant::now()).unwrap());
}
#[test]
fn a_lost_mutation_response_is_never_replayed() {
    let (_supervisor, proxy, launches, requests, _) = start(false);
    let token = astra129_demand::host_capability(proxy.origin()).unwrap();
    assert!(response(raw(
        proxy.origin(),
        "/lost",
        Some(&token),
        "{\"write\":true}"
    ))
    .contains("502 Bad Gateway"));
    assert_eq!(launches.load(Ordering::SeqCst), 1);
    assert_eq!(requests.load(Ordering::SeqCst), 1);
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
    astra129_demand::sidecar_supervisor::demand_registry::register(&origin, &demand);
    let response = astra129_demand::private_census(&origin).unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(demand.active_count(), 0);
}

#[test]
fn post_body_stays_unsent_while_generation_or_account_preparation_is_pending() {
    let (supervisor, proxy, _, requests, _) = start(false);
    let demand = supervisor.node_demand().unwrap();
    demand.require_readiness();
    let ready = Arc::new(AtomicBool::new(false));
    let rc = ready.clone();
    demand.set_readiness_probe(Arc::new(move || Ok(rc.load(Ordering::SeqCst))));
    let origin = proxy.origin().to_owned();
    let token = astra129_demand::host_capability(&origin).unwrap();
    let request = thread::spawn(move || {
        response(raw(&origin, "/mutation", Some(&token), "{\"write\":true}"))
    });
    thread::sleep(Duration::from_millis(40));
    assert_eq!(
        requests.load(Ordering::SeqCst),
        0,
        "POST reached server before preparation proof"
    );
    ready.store(true, Ordering::SeqCst);
    assert!(request.join().unwrap().contains("200 OK"));
    assert_eq!(requests.load(Ordering::SeqCst), 1);
}

#[test]
fn native_mutation_keeps_its_captured_identity_and_is_unsent_after_cookie_rotation() {
    let (supervisor, _proxy, _, requests, _) = start(false);
    let demand = supervisor.node_demand().unwrap();
    // Use the fixture server's direct origin, registered separately from its
    // authenticated proxy exactly as production bootstrap does.
    let reserved = TcpListener::bind("127.0.0.1:0").unwrap();
    let direct = format!("http://{}", reserved.local_addr().unwrap());
    astra129_demand::sidecar_supervisor::demand_registry::register(&direct, &demand);
    astra129_demand::sidecar_supervisor::demand_registry::register_session(
        &direct,
        &demand,
        Arc::new(|| Some("rotated-cookie".into())),
    );
    demand.require_readiness();
    let ready = Arc::new(AtomicBool::new(false));
    let rc = ready.clone();
    demand.set_readiness_probe(Arc::new(move || Ok(rc.load(Ordering::SeqCst))));
    let request =
        thread::spawn(move || astra129_demand::private_mutation(&direct, "captured-old-cookie"));
    thread::sleep(Duration::from_millis(30));
    ready.store(true, Ordering::SeqCst);
    assert!(request.join().unwrap().is_err());
    reserved.set_nonblocking(true).unwrap();
    assert!(
        reserved.accept().is_err(),
        "native request connected after identity changed"
    );
    assert_eq!(requests.load(Ordering::SeqCst), 0);
}

#[test]
fn queued_mutations_never_retarget_to_a_different_proxy_session() {
    for method in ["POST","PUT","PATCH","DELETE"] {
        let (supervisor,proxy,_,requests,_)=start(false);let demand=supervisor.node_demand().unwrap();demand.require_readiness();
        let ready=Arc::new(AtomicBool::new(false));let rc=ready.clone();demand.set_readiness_probe(Arc::new(move||Ok(rc.load(Ordering::SeqCst))));
        let origin=proxy.origin().to_owned();let token=astra129_demand::host_capability(&origin).unwrap();
        let request=thread::spawn(move||{let mut stream=TcpStream::connect(origin.trim_start_matches("http://")).unwrap();stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();write!(stream,"{method} /mutation HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {token}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",origin.trim_start_matches("http://")).unwrap();response(stream)});
        wait_until(||demand.active_count()>0);proxy.jar().adopt("rotated-account-cookie",Some(astra129_demand::proxy::cookies::now_ms()+60_000));ready.store(true,Ordering::SeqCst);
        let answer=request.join().unwrap();assert!(answer.contains("503 Service Unavailable"),"{method} retargeted: {answer}");assert!(answer.contains("node_demand_session_changed"));assert_eq!(requests.load(Ordering::SeqCst),0);
    }
}

#[test]
fn a_queued_get_can_read_the_freshly_restored_session() {
    let (supervisor,proxy,_,requests,_)=start(false);let demand=supervisor.node_demand().unwrap();demand.require_readiness();
    let ready=Arc::new(AtomicBool::new(false));let rc=ready.clone();demand.set_readiness_probe(Arc::new(move||Ok(rc.load(Ordering::SeqCst))));
    let origin=proxy.origin().to_owned();let token=astra129_demand::host_capability(&origin).unwrap();
    let request=thread::spawn(move||{let mut stream=TcpStream::connect(origin.trim_start_matches("http://")).unwrap();stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();write!(stream,"GET /read HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",origin.trim_start_matches("http://")).unwrap();response(stream)});
    wait_until(||demand.active_count()>0);proxy.jar().adopt("restored-account-cookie",Some(astra129_demand::proxy::cookies::now_ms()+60_000));ready.store(true,Ordering::SeqCst);
    assert!(request.join().unwrap().contains("200 OK"));assert_eq!(requests.load(Ordering::SeqCst),1);
}
fn get(origin: &str, path: &str, token: &str, background: bool) -> String {
    let mut stream = TcpStream::connect(origin.trim_start_matches("http://")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let marker = if background { "x-codevalanche-demand: background
" } else { "" };
    write!(stream,"GET {path} HTTP/1.1
Host: {}
x-codevalanche-proxy-host-capability: {token}
{marker}Connection: close

",origin.trim_start_matches("http://")).unwrap();
    response(stream)
}
#[test]
fn a_background_poll_is_refused_by_a_sleeping_node_and_answered_by_a_running_one() {
    let (supervisor, proxy, launches, requests, _) = start(false);
    let token = astra129_demand::host_capability(proxy.origin()).unwrap();
    let refused = get(proxy.origin(), "/api/codevalanche-desktop/usage", &token, true);
    assert!(refused.contains("503 Service Unavailable"), "{refused}");
    assert!(refused.contains("node_demand_background_dormant"), "{refused}");
    assert_eq!(launches.load(Ordering::SeqCst), 0, "a background poll never wakes Node");
    assert_eq!(requests.load(Ordering::SeqCst), 0);
    // An unmarked request wakes Node as before; the poll is then answered.
    assert!(response(raw(proxy.origin(), "/api/fallback", Some(&token), "{}")).contains("200 OK"));
    assert_eq!(launches.load(Ordering::SeqCst), 1);
    assert!(get(proxy.origin(), "/api/codevalanche-desktop/usage", &token, true).contains("200 OK"));
    assert_eq!(requests.load(Ordering::SeqCst), 2);
    assert_eq!(launches.load(Ordering::SeqCst), 1);
    wait_until(|| supervisor.node_demand().unwrap().active_count() == 0);
}
