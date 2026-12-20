//! The native terminal gateway against the case table Node's
//! `terminalGateway.ts` passes (tests/settings/fn7-terminal-gateway-parity.test.mts).
use astra129_demand::{
    native_route_extensions::{self, terminal::TerminalGateway},
    proxy::http_ingress::extensions::{Admission, ExtensionHandler, PreSessionRequest},
};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Uri};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

#[derive(Debug, Clone, PartialEq)]
struct Seen {
    method: String,
    target: String,
    body: String,
    content_type: Option<String>,
    token: Option<String>,
}

struct Door {
    origin: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    thread: Option<thread::JoinHandle<()>>,
}

fn read_request(stream: &mut std::net::TcpStream) -> Option<Seen> {
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let mut raw = Vec::new();
    let mut byte = [0];
    while !raw.ends_with(b"\r\n\r\n") {
        stream.read_exact(&mut byte).ok()?;
        raw.push(byte[0]);
    }
    let head = String::from_utf8(raw).ok()?;
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let (method, target) = (first.next()?.to_owned(), first.next()?.to_owned());
    let headers: HashMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0; length];
    stream.read_exact(&mut body).ok()?;
    Some(Seen {
        method,
        target,
        body: String::from_utf8(body).ok()?,
        content_type: headers.get("content-type").cloned(),
        token: headers.get("x-codevalanche-desktop-launch-token").cloned(),
    })
}

impl Door {
    fn start(spec: &Value) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        if spec == "closed" {
            drop(listener);
            return Self {
                origin,
                seen,
                thread: None,
            };
        }
        let status = spec["status"].as_u64().unwrap();
        let body = match spec["bodyBytes"].as_u64() {
            Some(bytes) => vec![b'a'; bytes as usize],
            None => spec["body"].as_str().unwrap_or("").as_bytes().to_vec(),
        };
        let extra: String = spec["headers"]
            .as_object()
            .map(|headers| {
                headers
                    .iter()
                    .map(|(k, v)| format!("{k}: {}\r\n", v.as_str().unwrap()))
                    .collect()
            })
            .unwrap_or_default();
        let record = seen.clone();
        let thread = thread::spawn(move || {
            listener.set_nonblocking(false).unwrap();
            // One exchange per case; the gateway never retries.
            if let Ok((mut stream, _)) = listener.accept() {
                if let Some(request) = read_request(&mut stream) {
                    record.lock().unwrap().push(request);
                }
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} Fixture\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(&body);
            }
        });
        Self {
            origin,
            seen,
            thread: Some(thread),
        }
    }
    /// Unblocks an accept nobody made, then joins.
    fn finish(mut self) -> Vec<Seen> {
        if let Some(thread) = self.thread.take() {
            if !thread.is_finished() {
                let _ = std::net::TcpStream::connect(self.origin.trim_start_matches("http://"));
            }
            thread.join().unwrap();
        }
        let seen = self.seen.lock().unwrap().clone();
        seen.into_iter()
            .filter(|seen| !seen.method.is_empty())
            .collect()
    }
}

#[test]
fn the_gateway_owns_exactly_nodes_two_route_shapes() {
    let gateway = TerminalGateway::new("t", None);
    for path in [
        "/api/codevalanche-desktop/terminal",
        "/api/codevalanche-desktop/terminal/open",
        "/api/codevalanche-desktop/terminal/api/codevalanche/workspaces",
    ] {
        assert!(gateway.matches(path), "{path}");
    }
    // Spellings Next would route elsewhere stay with Node.
    for path in [
        "/api/codevalanche-desktop/terminal/",
        "/api/codevalanche-desktop/terminal/a/",
        "/api/codevalanche-desktop/terminal/../settings",
        "/api/codevalanche-desktop/terminal/a//b",
        "/api/codevalanche-desktop/terminal/a\\b",
        "/api/codevalanche-desktop/terminal-command",
        "/api/codevalanche-desktop/terminals",
    ] {
        assert!(!gateway.matches(path), "{path}");
    }
    assert_eq!(
        gateway.methods(),
        &[("GET", "terminal.gateway"), ("POST", "terminal.gateway")]
    );
    assert_eq!(gateway.max_body(&Method::GET, "terminal.gateway"), 0);
    assert!(gateway.max_body(&Method::POST, "terminal.gateway") > 410_000);
}

#[test]
fn the_terminal_row_is_registered_default_off_under_its_own_flag() {
    let rows = native_route_extensions::REGISTERED;
    let row = rows.iter().find(|row| row.name == "fn7_terminal").unwrap();
    assert_eq!(row.flag, "CODEVALANCHE_DESKTOP_FN7_TERMINAL_NATIVE");
    let env: HashMap<&str, &str> = HashMap::from([(row.flag, "1")]);
    let table =
        astra129_demand::proxy::http_ingress::extensions::ExtensionTable::from_values(rows, &env);
    assert_eq!(
        table
            .route_for("/api/codevalanche-desktop/terminal/open")
            .map(|route| route.name),
        Some("fn7_terminal")
    );
    assert!(
        astra129_demand::proxy::http_ingress::extensions::ExtensionTable::from_values(
            rows,
            &HashMap::new()
        )
        .route_for("/api/codevalanche-desktop/terminal/open")
        .is_none()
    );
}
