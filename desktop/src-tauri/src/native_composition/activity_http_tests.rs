use super::RemoteApi;
use codevalanche_ai_connections::{
    transport::NativeTransport, Cancellation, HttpRequest, HttpResponse, HttpStreamResponse,
    HttpTransport, TransportError,
};
use codevalanche_workspace_web::github_model::activity;
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

const STALLED_LIMIT: Duration = Duration::from_millis(1300);

// Exercise the real read model and transport. Replace only the synthetic
// repository's origin. Never forward a credential or open an external socket.
struct Loopback {
    native: NativeTransport,
    gone: Arc<AtomicBool>,
    scenario: &'static str,
    calls: Arc<Mutex<Vec<(String, u64)>>>,
}

// Tell the server when the client asks for more after receiving body data.
// Setting the flag at header time could let this case pass without reading the body.
struct NotifyOnNextRead<R> {
    body: R,
    next_read: Option<mpsc::Sender<()>>,
    received: bool,
}

impl<R: Read> Read for NotifyOnNextRead<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.received && !buf.is_empty() {
            if let Some(tx) = self.next_read.take() {
                let _ = tx.send(());
            }
        }
        let n = self.body.read(buf)?;
        self.received |= n > 0;
        Ok(n)
    }
}

fn accept_before(listener: TcpListener, deadline: Instant) -> Option<TcpStream> {
    listener.set_nonblocking(true).unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .enable_time()
        .build()
        .unwrap();
    runtime.block_on(async {
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        let (socket, _) = tokio::time::timeout_at(deadline.into(), listener.accept())
            .await
            .ok()?
            .unwrap();
        // Both readiness and expiry can be observed on the same poll.
        (Instant::now() < deadline).then(|| socket.into_std().unwrap())
    })
}

impl Loopback {
    fn route(&self, mut req: HttpRequest, next_read: Option<mpsc::Receiver<()>>) -> HttpRequest {
        assert_eq!(req.method, "GET");
        assert!(!req.headers.contains_key("authorization"));
        let path = req
            .url
            .strip_prefix("https://api.github.com/repos/demo/repo/")
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        req.url = format!("http://{addr}/{path}");
        req.purpose = "loopback_runtime";
        let calls = self.calls.clone();
        let timeout = req.timeout_ms;
        let gone = self.gone.clone();
        let scenario = self.scenario;
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(3);
            let Some(mut socket) = accept_before(listener, deadline) else {
                return;
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_millis(1500)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            for header in reader.lines() {
                if header.unwrap().is_empty() {
                    break;
                }
            }
            let n = {
                let mut log = calls.lock().unwrap();
                log.push((line.clone(), timeout));
                log.len()
            };
            if scenario == "silent" {
                // Receiving the complete request is the signal. Never send headers.
                gone.store(true, Ordering::Release);
                let _ = socket.read(&mut [0]);
                return;
            }
            if scenario == "stalled" {
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n[").unwrap();
                let Some(rx) = next_read else { return };
                if rx.recv_timeout(STALLED_LIMIT).is_err() {
                    return;
                }
                gone.store(true, Ordering::Release);
                // A trickle of bytes keeps the body incomplete but the connection active.
                for _ in 0..20 {
                    std::thread::sleep(Duration::from_millis(100));
                    if socket.write_all(b" ").is_err() {
                        break;
                    }
                }
                return;
            }
            let (status, body) = match scenario {
                "retry" if n == 1 => ("503 Busy\r\nRetry-After: 0", ""),
                "throttle" => ("429 Slow\r\nRetry-After: 60", ""),
                "waiting" => {
                    gone.store(true, Ordering::Release);
                    ("503 Busy\r\nRetry-After: 1", "")
                }
                _ if line.contains("/pulls?") => {
                    std::thread::sleep(Duration::from_millis(60));
                    ("200 OK", r#"[{"number":42}]"#)
                }
                _ if line.contains("/pulls/42 ") => {
                    ("200 OK", r#"{"head":{"sha":"abc","ref":"feature"}}"#)
                }
                _ if line.contains("/check-runs?") => ("200 OK", r#"{"check_runs":[]}"#),
                _ => ("200 OK", "[]"),
            };
            let _ = write!(
                socket,
                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
        });
        req
    }
}
impl HttpTransport for Loopback {
    fn execute(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.native.execute(self.route(req, None))
    }
    fn stream_cancellable(
        &self,
        req: HttpRequest,
        cancel: Cancellation,
    ) -> Result<HttpStreamResponse, TransportError> {
        let (tx, rx) = mpsc::channel();
        let mut response = self.native.stream_cancellable(self.route(req, Some(rx)), cancel)?;
        if self.scenario == "stalled" {
            response.reader = Box::new(NotifyOnNextRead {
                body: response.reader,
                next_read: Some(tx),
                received: false,
            });
        }
        Ok(response)
    }
}

fn probe(scenario: &'static str, available: bool, count: usize) -> Duration {
    let host = Arc::new(Loopback {
        native: NativeTransport::new().unwrap(),
        gone: Arc::new(AtomicBool::new(scenario == "closed")),
        scenario,
        calls: Default::default(),
    });
    let started = Instant::now();
    let mut api = RemoteApi::new(host.clone(), host.gone.clone());
    let model = activity::read(
        &mut api,
        &json!({"initialized":true,"currentBranch":"feature"}),
        "origin\thttps://github.com/demo/repo.git (fetch)",
        None,
    );
    let elapsed = started.elapsed();
    let calls = host.calls.lock().unwrap();
    let budgets = calls.iter().map(|(_, ms)| *ms).collect::<Vec<_>>();
    eprintln!(
        "{scenario}: {} GET, {} ms, available {}, budgets {budgets:?}",
        calls.len(),
        elapsed.as_millis(),
        model["available"]
    );
    if matches!(scenario, "stalled" | "silent" | "waiting") {
        assert!(host.gone.load(Ordering::Acquire), "missing cancellation: {scenario}");
    }
    assert_eq!(model["available"], available);
    assert_eq!(calls.len(), count);
    if available {
        assert_eq!(model["pullRequest"]["number"], 42);
        assert!(budgets[0] <= 8000);
        assert!(budgets[count - 1] <= budgets[0] - 50);
    }
    elapsed
}

#[test]
fn a_connection_queued_after_the_accept_deadline_is_refused() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let deadline = Instant::now();
    let _late = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    assert!(accept_before(listener, deadline).is_none());
}

#[test]
fn one_deadline_for_the_list_detail_checks_and_both_comment_reads() {
    probe("normal", true, 5);
}
#[test]
fn one_retry_for_a_temporary_failure_and_none_for_a_long_pause() {
    probe("throttle", false, 1);
    assert!(probe("retry", true, 6) >= Duration::from_millis(200));
}
#[test]
fn a_closed_view_cannot_dispatch() {
    probe("closed", false, 0);
}
#[test]
fn disconnect_interrupts_silent_headers() {
    assert!(probe("silent", false, 1) < Duration::from_millis(1500));
}
#[test]
fn disconnect_interrupts_a_stalled_body() {
    assert!(probe("stalled", false, 1) < STALLED_LIMIT);
}
#[test]
fn a_closed_view_cannot_retry() {
    probe("waiting", false, 1);
}
