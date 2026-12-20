#![cfg(feature = "local-ai")]
use codevalanche_ai_connections::{
    json::Value, local_ai::LocalAiService, transport::NativeTransport, Context, HttpRequest,
    HttpResponse, HttpTransport, Request, SecretCustody, TransportError,
};
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        unreachable!()
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        unreachable!()
    }
}

struct Hub {
    native: NativeTransport,
    calls: Arc<Mutex<Vec<(Instant, u64, String)>>>,
    scenario: &'static str,
}

impl HttpTransport for Hub {
    fn execute(&self, mut req: HttpRequest) -> Result<HttpResponse, TransportError> {
        assert_eq!(req.method, "GET");
        assert!(req.url.starts_with("https://huggingface.co/"));
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = socket.local_addr().unwrap();
        let timeout = req.timeout_ms;
        let calls = self.calls.clone();
        let scenario = self.scenario;
        let path = req.url.strip_prefix("https://huggingface.co").unwrap();
        req.url = format!("http://{addr}{path}");
        req.purpose = "loopback_runtime";
        let server = std::thread::spawn(move || {
            let (mut client, _) = socket.accept().unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&client);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert!(line.starts_with("GET /api/models"));
            for header in reader.lines() {
                if header.unwrap().is_empty() {
                    break;
                }
            }
            let n = {
                let mut seen = calls.lock().unwrap();
                seen.push((Instant::now(), timeout, line.clone()));
                seen.len()
            };
            let (status, body) = match scenario {
                "temporary" if n == 1 => ("503 Busy\r\nRetry-After: 1", ""),
                "disconnect" if n == 1 => return,
                "limited" => ("429 Slow\r\nRetry-After: 120", ""),
                "permanent" => ("403 Denied", ""),
                "persistent" | "all-down" => ("502 Gateway", ""),
                "staff" if line.contains("author=") => ("200 OK", "[]"),
                "staff" => {
                    std::thread::sleep(Duration::from_millis(80));
                    ("200 OK", "{}")
                }
                _ => ("200 OK", r#"[{"id":"fixture/tiny"}]"#),
            };
            write!(
                client,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let result = self.native.execute(req);
        if result.is_ok() || server.is_finished() {
            server.join().unwrap();
        }
        result
    }
}

fn probe(
    scenario: &'static str,
    expected: u16,
    count: Option<usize>,
) -> Vec<(Instant, u64, String)> {
    let dir = tempfile::tempdir().unwrap();
    let hub = Arc::new(Hub {
        native: NativeTransport::new().unwrap(),
        calls: Default::default(),
        scenario,
    });
    let ctx = Context::new(
        dir.path().into(),
        Default::default(),
        0,
        hub.clone(),
        Arc::new(NoSecrets),
    )
    .unwrap();
    let mut request = Request::new(
        "GET",
        "/api/codevalanche-desktop/local-ai/browse",
        Value::Null,
    );
    request.query.insert(
        "op".into(),
        if matches!(scenario, "staff" | "all-down") {
            "staff-picks"
        } else {
            "search"
        }
        .into(),
    );
    let service = LocalAiService::new();
    let start = Instant::now();
    let response = service.handle(&ctx, &request).unwrap();
    let calls = hub.calls.lock().unwrap().clone();
    eprintln!(
        "{scenario}: {} GET, {} ms, status {}, budgets {:?}",
        calls.len(),
        start.elapsed().as_millis(),
        response.status,
        calls.iter().map(|c| c.1).collect::<Vec<_>>()
    );
    assert_eq!(response.status, expected);
    if let Some(count) = count {
        assert_eq!(calls.len(), count);
    }
    calls
}

#[test]
fn retry_after_and_transport_share_one_search_budget() {
    let calls = probe("temporary", 200, Some(2));
    assert!(calls[1].0.duration_since(calls[0].0) >= Duration::from_secs(1));
    assert!(calls[1].1 <= 19_000);
}
#[test]
fn dropped_search_recovers_once() {
    let calls = probe("disconnect", 200, Some(2));
    assert!(calls[1].0.duration_since(calls[0].0) >= Duration::from_millis(100));
}
#[test]
fn persistent_gateway_failure_stops_after_one_retry() {
    probe("persistent", 502, Some(2));
}
#[test]
fn long_retry_after_and_forbidden_never_replay() {
    probe("limited", 502, Some(1));
    probe("permanent", 502, Some(1));
}
#[test]
fn recommendations_do_not_restart_the_budget_for_fresh_models() {
    let calls = probe("staff", 200, None);
    let last = calls.last().unwrap();
    assert!(last.2.contains("author="));
    assert!(last.1 <= 19_930);
}

#[test]
fn parallel_failures_share_a_single_retry() {
    let count = codevalanche_ai_connections::json::from_str::<Value>(include_str!(
        "../src/local_ai/staff.generated.json"
    ))
    .unwrap()
    .as_array()
    .unwrap()
    .len();
    probe("all-down", 502, Some(count + 1));
}
#[cfg(feature = "connections")]
mod closed_catalog {
    use super::*;
    use codevalanche_ai_connections::{
        domain::AiConnections,
        services::{NativeServicesAuthority, ServiceScope},
        wire::WireRequest,
    };
    use std::{
        path::PathBuf,
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    impl NativeServicesAuthority for NoSecrets {
        fn workspace_root(&self, _: &str) -> Result<PathBuf, String> {
            unreachable!()
        }
        fn conversation_scope(&self, _: &str, _: &str) -> Result<Option<ServiceScope>, String> {
            unreachable!()
        }
    }

    struct CloseView {
        calls: AtomicUsize,
        gone: Arc<AtomicBool>,
    }
    impl HttpTransport for CloseView {
        fn execute(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
            assert_eq!(req.method, "GET");
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.gone.store(true, Ordering::Release);
            Ok(HttpResponse {
                status: 503,
                headers: Default::default(),
                body: Vec::new(),
            })
        }
    }

    fn count(closed: bool) -> usize {
        let dir = tempfile::tempdir().unwrap();
        let host = Arc::new(CloseView {
            calls: AtomicUsize::new(0),
            gone: Arc::new(AtomicBool::new(closed)),
        });
        let ctx = Context::new(
            dir.path().into(),
            Default::default(),
            0,
            host.clone(),
            Arc::new(NoSecrets),
        )
        .unwrap();
        let domain = AiConnections::new(&ctx);
        let wire = WireRequest {
            path: "/api/codevalanche-desktop/local-ai/browse",
            method: "GET",
            raw_query: "op=search&q=tiny",
            headers: &[],
            body: &[],
        };
        let response = domain
            .handle_wire_with_session(
                &ctx,
                &wire,
                Arc::new(NoSecrets),
                "tenant",
                "user",
                host.gone.clone(),
            )
            .unwrap();
        assert_eq!(response.status, 502);
        host.calls.load(Ordering::SeqCst)
    }
    #[test]
    fn pre_cancelled_search_does_not_dispatch() {
        assert_eq!(count(true), 0);
    }
    #[test]
    fn cancellation_after_headers_suppresses_retry() {
        assert_eq!(count(false), 1);
    }
}
