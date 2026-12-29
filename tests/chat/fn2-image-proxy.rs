use codevalanche_ai_connections::{
    image_proxy::{normalize_url, sniff_type, ImageProxy},
    transport::is_public_address,
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

struct NoSecrets;
impl SecretCustody for NoSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}
struct Images {
    calls: AtomicUsize,
    kind: &'static str,
}
impl HttpTransport for Images {
    fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(request.purpose, "artifact_download");
        assert!(!request.headers.contains_key("authorization"));
        assert!(!request.headers.contains_key("cookie"));
        let (status, headers, body) = match self.kind {
            "redirect" if request.url.ends_with("/first") => (
                302,
                BTreeMap::from([("location".into(), "/final".into())]),
                vec![],
            ),
            "text" => (
                200,
                BTreeMap::from([("content-type".into(), "text/html".into())]),
                b"\x89PNG\r\n\x1a\n".to_vec(),
            ),
            "compressed" => (
                200,
                BTreeMap::from([("content-encoding".into(), "gzip".into())]),
                b"\x89PNG\r\n\x1a\n".to_vec(),
            ),
            "large" => return Err(TransportError::TooLarge),
            "timeout" => return Err(TransportError::Timeout),
            "forbidden" => return Err(TransportError::AddressForbidden),
            _ => (
                200,
                BTreeMap::from([("content-type".into(), "image/png".into())]),
                b"\x89PNG\r\n\x1a\n".to_vec(),
            ),
        };
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }
}
fn context(transport: Arc<dyn HttpTransport>) -> (tempfile::TempDir, Context) {
    let root = tempfile::tempdir().unwrap();
    let context = Context::new(
        root.path().to_path_buf(),
        BTreeMap::new(),
        1000,
        transport,
        Arc::new(NoSecrets),
    )
    .unwrap();
    (root, context)
}

#[test]
fn remote_url_normalization_and_raster_sniffing_preserve_the_old_contract() {
    assert_eq!(
        normalize_url(" http://EXAMPLE.com/a#fragment ").as_deref(),
        Some("https://example.com/a")
    );
    assert!(normalize_url("https://user:password@example.com/a").is_none());
    assert!(normalize_url("data:image/png;base64,AAAA").is_none());
    assert!(normalize_url(&format!("https://example.com/{}", "a".repeat(2048))).is_none());
    for (bytes, kind) in [
        (b"\x89PNG\r\n\x1a\n".as_slice(), "image/png"),
        (b"\xff\xd8\xff".as_slice(), "image/jpeg"),
        (b"GIF89a".as_slice(), "image/gif"),
        (b"RIFF0000WEBP".as_slice(), "image/webp"),
    ] {
        assert_eq!(sniff_type(bytes), Some(kind));
    }
    assert_eq!(sniff_type(b"<svg><script/></svg>"), None);
}

#[test]
fn every_node_forbidden_address_range_stays_forbidden() {
    for address in [
        "127.0.0.1",
        "0.1.2.3",
        "10.0.0.1",
        "100.64.0.1",
        "168.63.129.16",
        "169.254.1.1",
        "172.31.255.255",
        "192.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "192.168.0.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "255.255.255.255",
        "240.0.0.1",
        "::",
        "::1",
        "::ffff:8.8.8.8",
        "64:ff9b::808:808",
        "2001:db8::1",
        "2002::1",
        "3fff::1",
        "fc00::1",
        "fe80::1",
        "ff02::1",
    ] {
        assert!(!is_public_address(address.parse().unwrap()), "{address}");
    }
    for address in ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"] {
        assert!(is_public_address(address.parse().unwrap()));
    }
}

#[test]
fn image_bytes_and_security_headers_are_returned_directly_and_successes_are_cached() {
    let transport = Arc::new(Images {
        calls: AtomicUsize::new(0),
        kind: "png",
    });
    let (_root, ctx) = context(transport.clone());
    let proxy = ImageProxy::new();
    let first = proxy.fetch(&ctx, "https://example.com/a");
    let second = proxy.fetch(&ctx, "https://example.com/a");
    assert_eq!(first.status, 200);
    assert_eq!(first.body, b"\x89PNG\r\n\x1a\n");
    assert_eq!(
        first.headers.get("content-type").map(String::as_str),
        Some("image/png")
    );
    assert_eq!(
        first
            .headers
            .get("content-security-policy")
            .map(String::as_str),
        Some("default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
    );
    assert_eq!(second.body, first.body);
    assert_eq!(transport.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn redirects_and_exact_refusals_preserve_limits() {
    for (kind, status, code) in [
        ("text", 415, "type_forbidden"),
        ("compressed", 502, "upstream_failed"),
        ("large", 413, "too_large"),
        ("timeout", 504, "timeout"),
        ("forbidden", 403, "address_forbidden"),
    ] {
        let (_root, ctx) = context(Arc::new(Images {
            calls: AtomicUsize::new(0),
            kind,
        }));
        let response = ImageProxy::new().fetch(&ctx, "https://example.com/a");
        assert_eq!(response.status, status);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&response.body).unwrap(),
            serde_json::json!({"ok":false,"code":code})
        );
    }
    let transport = Arc::new(Images {
        calls: AtomicUsize::new(0),
        kind: "redirect",
    });
    let (_root, ctx) = context(transport.clone());
    assert_eq!(
        ImageProxy::new()
            .fetch(&ctx, "https://example.com/first")
            .status,
        200
    );
    assert_eq!(transport.calls.load(Ordering::SeqCst), 2);
}

#[test]
fn the_real_native_transport_never_connects_to_an_image_on_loopback() {
    use std::net::TcpListener;
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let (_root, ctx) = context(Arc::new(
        codevalanche_ai_connections::transport::NativeTransport::new().unwrap(),
    ));
    let port = server.local_addr().unwrap().port();
    // By address, by its other spellings, and by a name that resolves to it.
    for host in [
        "127.0.0.1", "[::1]", "[::ffff:127.0.0.1]", "0x7f000001", "2130706433", "localhost", "169.254.169.254",
    ] {
        for scheme in ["http", "https"] {
            let response = ImageProxy::new().fetch(&ctx, &format!("{scheme}://{host}:{port}/private.png"));
            assert_eq!(response.status, 403, "{scheme} {host}");
        }
    }
    assert!(matches!(server.accept(),Err(error) if error.kind()==std::io::ErrorKind::WouldBlock));
}

#[test]
fn cache_expiry_and_entry_eviction_do_not_reuse_old_images() {
    let transport = Arc::new(Images {
        calls: AtomicUsize::new(0),
        kind: "png",
    });
    let (_root, mut ctx) = context(transport.clone());
    let proxy = ImageProxy::new();
    for image in 0..65 {
        assert_eq!(
            proxy
                .fetch(&ctx, &format!("https://example.com/{image}"))
                .status,
            200
        );
    }
    assert_eq!(proxy.read_cache_stats().0, 64);
    assert_eq!(proxy.fetch(&ctx, "https://example.com/0").status, 200);
    assert_eq!(transport.calls.load(Ordering::SeqCst), 66);
    ctx.now_ms += 15 * 60_000;
    assert_eq!(proxy.fetch(&ctx, "https://example.com/0").status, 200);
    assert_eq!(transport.calls.load(Ordering::SeqCst), 67);
}

#[test]
fn native_streaming_delivers_the_first_bytes_before_the_body_finishes() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        time::Duration,
    };
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = server.local_addr().unwrap();
    let (release, wait) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let (mut stream, _) = server.accept().unwrap();
        let mut request = [0u8; 4096];
        let _ = stream.read(&mut request);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\nfirst")
            .unwrap();
        stream.flush().unwrap();
        let _ = wait.recv_timeout(Duration::from_secs(2));
        let _ = stream.write_all(b"second");
    });
    let transport = codevalanche_ai_connections::transport::NativeTransport::new().unwrap();
    let result = transport.stream(HttpRequest {
        method: "GET".into(),
        url: format!("http://{address}/file"),
        headers: BTreeMap::new(),
        body: vec![],
        timeout_ms: 1000,
        max_bytes: 1024,
        purpose: "loopback_runtime",
    });
    let first = result.map(|mut response| {
        let mut first = [0u8; 5];
        response.reader.read_exact(&mut first).map(|_| first)
    });
    let _ = release.send(());
    worker.join().unwrap();
    assert_eq!(first.unwrap().unwrap(), *b"first");
}

#[test]
fn native_transport_keeps_sockets_bound_to_each_fresh_admission() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::Duration,
    };
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = server.local_addr().unwrap();
    let worker = std::thread::spawn(move || {
        let (mut served, mut connections) = (0, 0);
        while served < 2 {
            let (mut stream, _) = server.accept().unwrap();
            connections += 1;
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            while served < 2 {
                let mut headers = Vec::new();
                let mut byte = [0u8; 1];
                while !headers.ends_with(b"\r\n\r\n") {
                    match stream.read(&mut byte) {
                        Ok(1) => headers.push(byte[0]),
                        _ => break,
                    }
                }
                if !headers.ends_with(b"\r\n\r\n") {
                    break;
                }
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\npng")
                    .unwrap();
                stream.flush().unwrap();
                served += 1;
            }
        }
        connections
    });
    let transport = codevalanche_ai_connections::transport::NativeTransport::new().unwrap();
    for _ in 0..2 {
        let response = transport
            .execute(HttpRequest {
                method: "GET".into(),
                url: format!("http://{address}/file"),
                headers: BTreeMap::new(),
                body: vec![],
                timeout_ms: 3000,
                max_bytes: 1024,
                purpose: "loopback_runtime",
            })
            .unwrap();
        assert_eq!(response.body, b"png");
    }
    assert_eq!(worker.join().unwrap(), 2);
}
