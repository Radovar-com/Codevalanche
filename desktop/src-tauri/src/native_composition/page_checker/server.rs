//! Serve only the fixed checking host, token styles and frame; authored bytes travel over its private channel.
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

const GLOBAL: &str = include_str!("../../../../../app/globals.css");
const TOKENS: &str = include_str!("../../../../../app/design-tokens.css");
const UI: &str = include_str!("../../../../../app/styles/ui-tokens.css");
const PALETTE: &str = include_str!("../../../../../app/studio-palette.css");
pub(super) const TOKEN_MAP: &str =
    include_str!("../../../../../lib/desktop/codevalanchePageTokens.json");

pub(crate) const PAGE_DEFAULTS: &str =
    include_str!("../../../../../lib/desktop/codevalanchePageDefaults.json");

pub(super) struct Server {
    pub origin: String,
    stop: Arc<AtomicBool>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}
fn frame_document(frame: &serde_json::Value) -> std::io::Result<(String, String)> {
    let invalid = std::io::ErrorKind::InvalidData;
    let body = frame["body"].as_str().ok_or(invalid)?;
    let (before, after) = body.split_once("<body><script>").ok_or(invalid)?;
    let mut headers = String::new();
    for (name, value) in frame["headers"].as_object().ok_or(invalid)? {
        let value = value.as_str().ok_or(invalid)?;
        if name.contains(['\r', '\n', ':']) || value.contains(['\r', '\n']) {
            return Err(invalid.into());
        }
        headers.push_str(&format!("{name}: {value}\r\n"));
    }
    let script = include_str!("measure.js");
    Ok((format!("{before}<body><script>{script}</script><script>{after}"), headers))
}

impl Server {
    pub fn start() -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let addr = listener.local_addr()?;
        let origin = format!("http://{addr}");
        let stop = Arc::new(AtomicBool::new(false));
        let halted = stop.clone();
        // Keep computed application tokens. The four imports in globals.css are already provided here.
        let global = GLOBAL
            .lines()
            .filter(|line| !line.trim_start().starts_with("@import"))
            .collect::<Vec<_>>()
            .join("\n");
        let host = format!("<!doctype html><html><head><meta charset=utf-8><style>{TOKENS}\n{UI}\n{PALETTE}\n{global}</style></head><body><code hidden></code><script>{}</script></body></html>", include_str!("host.js"));
        let frame = codevalanche_desktop_route_domains::page_frame();
        let (frame_body, frame_headers) = frame_document(&frame)?;
        thread::spawn(move || {
            while !halted.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = respond(stream, &host, &frame_body, &frame_headers);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(3))
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self { origin, stop })
    }
}
fn respond(mut stream: TcpStream, host: &str, frame: &str, headers: &str) -> std::io::Result<()> {
    // Windows accepted sockets can inherit the listener's nonblocking mode.
    // A Chromium preconnect is not a complete HTTP request.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_millis(300)))?;
    stream.set_write_timeout(Some(Duration::from_millis(400)))?;
    let mut line = String::new();
    let mut reader = BufReader::new((&stream).take(4096));
    reader.read_line(&mut line)?;
    // Consume complete headers before closing the socket so Windows does not reset
    // a connection with unread request data while Chromium is receiving the response.
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header)? == 0 || header.trim().is_empty() {
            break;
        }
    }
    let (status, h, body) = match line.trim_end() {
        "GET / HTTP/1.1" => ("200 OK","Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'\r\n",host),
        "GET /api/codevalanche-desktop/page-frame HTTP/1.1" => ("200 OK",headers,frame),
        _ => ("404 Not Found","", ""),
    };
    write!(
        stream,
        "HTTP/1.1 {status}\r\n{h}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(body.as_bytes())
}

#[cfg(test)]
#[test]
fn page_frame_headers_require_a_valid_document_and_string_values() {
    let frame = codevalanche_desktop_route_domains::page_frame();
    let (body, headers) = frame_document(&frame).unwrap();
    assert!(body.contains(include_str!("measure.js")));
    assert!(headers.contains("Content-Security-Policy: "));
    for bad in [
        serde_json::json!({"body":false}),
        serde_json::json!({"body":"<body><script>","headers":[]}),
        serde_json::json!({"body":"<body><script>","headers":{"Test":42}}),
        serde_json::json!({"body":"<body><script>","headers":{"Test":"abc\r\nOther: x"}}),
    ] {
        assert_eq!(frame_document(&bad).unwrap_err().kind(), std::io::ErrorKind::InvalidData);
    }
}
