use crate::{
    image_proxy::ImageProxy, Context, HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport,
    SecretCustody, TransportError,
};
use std::{
    collections::BTreeMap,
    io::{Cursor, Read},
    sync::Arc,
};
struct NeverRead;
impl Read for NeverRead {
    fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
        panic!("rejected or redirect body must never be read")
    }
}
struct HeaderOnly {
    kind: &'static str,
}
impl HttpTransport for HeaderOnly {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("image admission must inspect streaming headers")
    }
    fn stream(&self, request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
        if request.url.ends_with("/final") {
            return Ok(HttpStreamResponse {
                status: 200,
                headers: BTreeMap::from([
                    ("content-type".into(), "image/png".into()),
                    ("content-length".into(), "8".into()),
                ]),
                reader: Box::new(Cursor::new(b"\x89PNG\r\n\x1a\n".to_vec())),
            });
        }
        let (status, headers) = match self.kind {
            "redirect" => (
                302,
                BTreeMap::from([
                    ("location".into(), "/final".into()),
                    ("content-length".into(), "999999999".into()),
                    ("content-encoding".into(), "gzip".into()),
                ]),
            ),
            "empty-location" => (302, BTreeMap::from([("location".into(), "".into())])),
            "status" => (404, BTreeMap::new()),
            "large-status" => (
                404,
                BTreeMap::from([("content-length".into(), "999999999".into())]),
            ),
            "large-mime" => (
                200,
                BTreeMap::from([
                    ("content-type".into(), "text/html".into()),
                    ("content-length".into(), "999999999".into()),
                ]),
            ),
            _ => (
                200,
                BTreeMap::from([("content-type".into(), "text/html".into())]),
            ),
        };
        Ok(HttpStreamResponse {
            status,
            headers,
            reader: Box::new(NeverRead),
        })
    }
}
impl SecretCustody for HeaderOnly {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("absent".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("absent".into())
    }
}
#[test]
fn redirect_status_and_mime_are_decided_before_any_unbounded_body_read() {
    let root = tempfile::tempdir().unwrap();
    for (kind, expected) in [
        ("redirect", 200),
        ("empty-location", 502),
        ("status", 502),
        ("mime", 415),
        ("large-status", 413),
        ("large-mime", 413),
    ] {
        let authority = Arc::new(HeaderOnly { kind });
        let ctx = Context::new(
            root.path().to_owned(),
            BTreeMap::new(),
            0,
            authority.clone(),
            authority,
        )
        .unwrap();
        let response = ImageProxy::new().fetch(&ctx, "https://example.com/start");
        assert_eq!(response.status, expected, "{kind}");
        if kind == "empty-location" {
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&response.body).unwrap()["code"],
                "upstream_failed"
            );
        }
    }
}
#[test]
fn real_socket_redirect_and_rejected_mime_close_without_draining_idle_bodies() {
    use std::{
        io::Write,
        net::TcpListener,
        time::{Duration, Instant},
    };
    struct Loopback {
        native: crate::transport::NativeTransport,
        port: u16,
    }
    impl HttpTransport for Loopback {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream required")
        }
        fn stream(&self, mut request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            let parsed = url::Url::parse(&request.url).unwrap();
            request.url = format!("http://127.0.0.1:{}{}", self.port, parsed.path());
            request.purpose = "loopback_runtime";
            self.native.stream(request)
        }
    }
    for (kind, expected) in [("redirect", 200), ("mime", 415), ("status", 502)] {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        let peer = std::thread::spawn(move || {
            for index in 0..if kind == "redirect" { 2 } else { 1 } {
                let (mut socket, _) = server.accept().unwrap();
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut request = Vec::new();
                let mut byte = [0];
                while !request.ends_with(b"\r\n\r\n") {
                    assert_eq!(socket.read(&mut byte).unwrap(), 1);
                    request.push(byte[0]);
                }
                let headers = if index == 1 {
                    "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 8\r\nConnection: close\r\n\r\n"
                } else {
                    match kind{"redirect"=>"HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Encoding: gzip\r\nContent-Length: 999999999\r\nConnection: close\r\n\r\n","mime"=>"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n",_=>"HTTP/1.1 404 Missing\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n"}
                };
                socket.write_all(headers.as_bytes()).unwrap();
                if index == 1 {
                    socket.write_all(b"\x89PNG\r\n\x1a\n").unwrap();
                } else {
                    assert_eq!(
                        socket.read(&mut byte).unwrap(),
                        0,
                        "{kind}: rejected body socket stayed open"
                    );
                }
            }
        });
        let root = tempfile::tempdir().unwrap();
        let transport = Arc::new(Loopback {
            native: crate::transport::NativeTransport::new().unwrap(),
            port,
        });
        let custody = Arc::new(HeaderOnly { kind });
        let ctx = Context::new(
            root.path().to_owned(),
            BTreeMap::new(),
            0,
            transport,
            custody,
        )
        .unwrap();
        let start = Instant::now();
        let response = ImageProxy::new().fetch(&ctx, "https://example.com/start");
        assert_eq!(response.status, expected, "{kind}");
        assert!(
            start.elapsed() < Duration::from_secs(1),
            "{kind}: idle body was drained"
        );
        peer.join().unwrap();
    }
}
