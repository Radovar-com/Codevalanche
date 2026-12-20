use codevalanche_downloader::http::{get, HttpError};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::thread;
use std::time::{Duration, Instant};

fn capture_request() -> (String, thread::JoinHandle<Option<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("local origin");
    let authority = listener.local_addr().expect("origin address").to_string();
    listener.set_nonblocking(true).expect("nonblocking listener");
    let captured = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(1);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        return None;
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("accept request: {error}"),
            }
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(1)))
            .expect("bounded request read");
        let mut reader = BufReader::new(stream.try_clone().expect("request reader"));
        let mut request = String::new();
        loop {
            let mut line = String::new();
            let bytes = reader.read_line(&mut line).expect("request line");
            if bytes == 0 || line == "\r\n" {
                break;
            }
            request.push_str(&line);
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .expect("origin response");
        Some(request)
    });
    (authority, captured)
}

#[test]
fn a_url_cannot_inject_http_request_headers() {
    let (authority, captured) = capture_request();
    let url = format!("http://{authority}/artifact HTTP/1.1\r\nX-Injected: yes\r\nX-Path: /");

    let result = get(&url, None, None);
    let observed = captured.join().expect("origin exits");

    assert!(
        matches!(result, Err(HttpError::MalformedUrl(_))),
        "a URL containing request delimiters must refuse before a socket is opened; request: {observed:?}"
    );
    assert!(observed.is_none(), "malformed URL reached the origin");
}

#[test]
fn host_header_preserves_the_urls_explicit_port() {
    let (authority, captured) = capture_request();
    let response = get(&format!("http://{authority}/artifact"), None, None);
    let observed = captured.join().expect("origin exits").expect("request");

    assert!(response.is_ok(), "ordinary HTTP request should succeed");
    assert!(
        observed.lines().any(|line| line == format!("Host: {authority}")),
        "Host must identify the requested authority including its port: {observed:?}"
    );
}
