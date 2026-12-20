//! A loopback-only HTTP/1.1 client for the engine's chat-completions facade.
//! The composition this replaces names a loopback base URL by construction
//! ("zero egress"); any other host is refused before a socket is opened.
use codevalanche_loopback_http::proof;
use serde_json::Value;
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

#[derive(Debug, Clone)]
pub struct Endpoint {
    host_header: String,
    address: SocketAddr,
    path: String,
}

#[derive(Debug)]
pub enum HttpError {
    /// The base URL is not `http://` on a loopback address.
    NotLoopback,
    Cancelled,
    Transport(String),
    Status(u16, String),
}
impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HttpError::NotLoopback => write!(f, "the model endpoint is not a loopback address"),
            HttpError::Cancelled => write!(f, "cancelled"),
            HttpError::Transport(message) => write!(f, "model request failed: {message}"),
            HttpError::Status(status, body) => write!(f, "model request failed: HTTP {status}: {body}"),
        }
    }
}

fn loopback(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if bare.eq_ignore_ascii_case("localhost") {
        return true;
    }
    bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

impl Endpoint {
    /// `base` is the engine's OpenAI base (`http://127.0.0.1:<port>/v1`);
    /// `suffix` is appended to its path (`/chat/completions`).
    pub fn parse(base: &str, suffix: &str) -> Result<Self, HttpError> {
        let url = url::Url::parse(base.trim()).map_err(|_| HttpError::NotLoopback)?;
        if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
            return Err(HttpError::NotLoopback);
        }
        let host = url.host_str().ok_or(HttpError::NotLoopback)?.to_owned();
        if !loopback(&host) {
            return Err(HttpError::NotLoopback);
        }
        let port = url.port_or_known_default().ok_or(HttpError::NotLoopback)?;
        let lookup = host.trim_start_matches('[').trim_end_matches(']').to_owned();
        let address = (lookup.as_str(), port)
            .to_socket_addrs()
            .map_err(|e| HttpError::Transport(e.to_string()))?
            .find(|address| address.ip().is_loopback())
            .ok_or(HttpError::NotLoopback)?;
        let path = format!("{}{}", url.path().trim_end_matches('/'), suffix);
        Ok(Self {
            host_header: format!("{host}:{port}"),
            address,
            path,
        })
    }
}

/// One POST whose body is read incrementally; `cancel` is observed between
/// reads (a 200 ms socket timeout), and no overall deadline is imposed: a
/// local model may legitimately take minutes, and Stop ends the turn.
pub struct Response {
    pub status: u16,
    reader: BufReader<TcpStream>,
    chunked: bool,
    remaining: Option<usize>,
    chunk_left: usize,
    done: bool,
}

/// 256 unpredictable bits for an identity challenge (the standard library's
/// randomly keyed hasher, seeded by the operating system, and the clock).
fn challenge() -> String {
    use std::hash::{BuildHasher, Hasher};
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    (0u64..4)
        .map(|salt| {
            let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
            hasher.write_u64(salt);
            hasher.write_u128(nanos);
            format!("{:016x}", hasher.finish())
        })
        .collect()
}

/// The engine token goes only to the engine this app started: the port first
/// answers a fresh challenge with the per-launch key's proof (no credential is
/// sent for it). A port with no registered key, or an occupant that cannot
/// answer, gets nothing.
fn prove_engine(endpoint: &Endpoint) -> Result<(), HttpError> {
    proof::prove_registered(endpoint.address, &challenge(), Duration::from_millis(1_500))
        .map_err(|refusal| HttpError::Transport(format!("engine_identity_unproven:{refusal:?}")))
}

pub fn post_json(
    endpoint: &Endpoint,
    token: &str,
    body: &Value,
    cancel: &AtomicBool,
) -> Result<Response, HttpError> {
    if !token.is_empty() {
        prove_engine(endpoint)?;
    }
    let payload = serde_json::to_vec(body).map_err(|e| HttpError::Transport(e.to_string()))?;
    let mut stream = TcpStream::connect_timeout(&endpoint.address, Duration::from_secs(10))
        .map_err(|e| HttpError::Transport(e.to_string()))?;
    stream
        .set_read_timeout(Some(Duration::from_millis(200)))
        .map_err(|e| HttpError::Transport(e.to_string()))?;
    let _ = stream.set_nodelay(true);
    let mut head = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nAccept: text/event-stream, application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        endpoint.path,
        endpoint.host_header,
        payload.len()
    );
    if !token.is_empty() {
        head.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .and_then(|_| stream.write_all(&payload))
        .map_err(|e| HttpError::Transport(e.to_string()))?;
    let mut reader = BufReader::new(stream);
    let status_line = read_line(&mut reader, cancel)?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| HttpError::Transport("malformed status line".into()))?;
    let mut chunked = false;
    let mut remaining = None;
    let mut header_bytes = status_line.len() + 2;
    loop {
        let line = read_line(&mut reader, cancel)?;
        header_bytes += line.len() + 2;
        if header_bytes > 64 * 1024 {
            return Err(HttpError::Transport("header line too long".into()));
        }
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            let value = value.trim();
            if name.eq_ignore_ascii_case("transfer-encoding") && value.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            } else if name.eq_ignore_ascii_case("content-length") {
                remaining = value.parse::<usize>().ok();
            }
        }
    }
    Ok(Response {
        status,
        reader,
        chunked,
        remaining,
        chunk_left: 0,
        done: false,
    })
}

fn retry(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted)
}

fn read_line(reader: &mut BufReader<TcpStream>, cancel: &AtomicBool) -> Result<String, HttpError> {
    let mut bytes = Vec::new();
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(HttpError::Cancelled);
        }
        let available = 64 * 1024 - bytes.len();
        if available == 0 {
            return Err(HttpError::Transport("header line too long".into()));
        }
        match reader.take(available as u64).read_until(b'\n', &mut bytes) {
            Ok(0) => return Err(HttpError::Transport("connection closed".into())),
            Ok(_) if bytes.ends_with(b"\n") => break,
            Ok(_) => {}
            Err(error) if retry(&error) => {}
            Err(error) => return Err(HttpError::Transport(error.to_string())),
        }
    }
    while bytes.last().is_some_and(|b| *b == b'\n' || *b == b'\r') {
        bytes.pop();
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

impl Response {
    /// The next piece of the body, or `None` at its end.
    pub fn next_bytes(&mut self, cancel: &AtomicBool) -> Result<Option<Vec<u8>>, HttpError> {
        if self.done {
            return Ok(None);
        }
        if self.chunked && self.chunk_left == 0 {
            let size_line = read_line(&mut self.reader, cancel)?;
            let size = usize::from_str_radix(size_line.split(';').next().unwrap_or("").trim(), 16)
                .map_err(|_| HttpError::Transport("malformed chunk".into()))?;
            if size == 0 {
                self.done = true;
                return Ok(None);
            }
            self.chunk_left = size;
        }
        let want = if self.chunked {
            self.chunk_left
        } else {
            self.remaining.unwrap_or(16 * 1024)
        }
        .min(16 * 1024);
        if want == 0 {
            self.done = true;
            return Ok(None);
        }
        let mut buffer = vec![0u8; want];
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(HttpError::Cancelled);
            }
            match self.reader.read(&mut buffer) {
                Ok(0) => {
                    self.done = true;
                    if self.chunked || self.remaining.is_some_and(|left| left > 0) {
                        return Err(HttpError::Transport("connection closed mid-body".into()));
                    }
                    return Ok(None);
                }
                Ok(read) => {
                    buffer.truncate(read);
                    if self.chunked {
                        self.chunk_left -= read;
                        if self.chunk_left == 0 {
                            read_line(&mut self.reader, cancel)?;
                        }
                    } else if let Some(left) = self.remaining.as_mut() {
                        *left -= read;
                        if *left == 0 {
                            self.done = true;
                        }
                    }
                    return Ok(Some(buffer));
                }
                Err(error) if retry(&error) => {}
                Err(error) => return Err(HttpError::Transport(error.to_string())),
            }
        }
    }
    /// The whole remaining body, bounded.
    pub fn text(mut self, cancel: &AtomicBool, limit: usize) -> Result<String, HttpError> {
        let mut body = Vec::new();
        while let Some(bytes) = self.next_bytes(cancel)? {
            body.extend(bytes);
            if body.len() > limit {
                body.truncate(limit);
                break;
            }
        }
        Ok(String::from_utf8_lossy(&body).into_owned())
    }
}

#[cfg(test)]
mod identity_tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    const KEY: &str = "launcher-test-identity-key-0123456789abcdef";

    /// A server that records every byte it receives. `key` is what it can
    /// prove with; it answers a challenge with that proof, anything else with 200.
    fn server(key: Option<&'static str>) -> (u16, Arc<Mutex<Vec<u8>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&seen);
        std::thread::spawn(move || {
            listener.set_nonblocking(true).unwrap();
            let until = std::time::Instant::now() + Duration::from_secs(3);
            while std::time::Instant::now() < until {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
                let mut buffer = vec![0u8; 8192];
                let count = stream.read(&mut buffer).unwrap_or(0);
                recorded.lock().unwrap().extend_from_slice(&buffer[..count]);
                let text = String::from_utf8_lossy(&buffer[..count]).to_ascii_lowercase();
                let challenge = text.lines().find_map(|line| line.strip_prefix(&format!("{}:", proof::CHALLENGE_HEADER)).map(|v| v.trim().to_owned()));
                let proof_line = match (challenge, key) {
                    (Some(challenge), Some(key)) => format!("{}: {}\r\n", proof::PROOF_HEADER, proof::proof(key, &challenge)),
                    _ => String::new(),
                };
                let body = "data: [DONE]\n\n";
                let status = if proof_line.is_empty() && !text.contains("post ") { "401 Unauthorized" } else { "200 OK" };
                let _ = stream.write_all(format!("HTTP/1.1 {status}\r\n{proof_line}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
            }
        });
        (port, seen)
    }

    fn endpoint(port: u16) -> Endpoint {
        Endpoint::parse(&format!("http://127.0.0.1:{port}/v1"), "/chat/completions").unwrap()
    }

    #[test]
    fn the_token_goes_only_to_the_engine_that_proves_itself() {
        let (port, seen) = server(Some(KEY));
        proof::register_key(port, KEY);
        let cancel = AtomicBool::new(false);
        let response = post_json(&endpoint(port), "ENGINE-TOKEN-SYNTHETIC", &serde_json::json!({}), &cancel).expect("a proven engine is sent the request");
        assert_eq!(response.status, 200);
        let seen = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
        assert!(seen.contains("ENGINE-TOKEN-SYNTHETIC"));
    }

    #[test]
    fn an_impostor_on_the_port_gets_no_token_and_no_request() {
        for (label, impostor_key, registered) in [("wrong key", Some("an-impostor-guess-0123456789abcdef0123456789"), true), ("silent", None, true), ("no key registered", Some(KEY), false)] {
            let (port, seen) = server(impostor_key);
            if registered {
                proof::register_key(port, KEY);
            }
            let cancel = AtomicBool::new(false);
            let refused = post_json(&endpoint(port), "ENGINE-TOKEN-SYNTHETIC", &serde_json::json!({"messages":["private"]}), &cancel);
            assert!(matches!(refused, Err(HttpError::Transport(ref message)) if message.starts_with("engine_identity_unproven")), "{label}");
            let seen = String::from_utf8_lossy(&seen.lock().unwrap()).into_owned();
            assert!(!seen.contains("ENGINE-TOKEN-SYNTHETIC"), "{label}: the token reached the impostor");
            assert!(!seen.contains("private") && !seen.to_ascii_lowercase().contains("post "), "{label}: the request reached the impostor");
        }
    }
}

#[cfg(test)]
#[path = "http_pressure_tests.rs"]
mod pressure_tests;
