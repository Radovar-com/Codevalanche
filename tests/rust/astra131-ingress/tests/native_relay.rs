use codevalanche_desktop_shell::{
    host_capability,
    proxy::{
        cookies::{SessionAuthority, SessionCookieJar},
        http_ingress::HttpIngress,
        AuthenticatedProxy, ProxyConfig,
    },
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{mpsc, Arc},
    thread,
    time::Duration,
};
fn proxy(origin: &str) -> AuthenticatedProxy {
    let env = BTreeMap::from([
        (
            "CODEVALANCHE_IDENTITY_ADAPTER".into(),
            "desktop-cookie".into(),
        ),
        ("NODE_ENV".into(), "production".into()),
    ]);
    AuthenticatedProxy::start(
        ProxyConfig::new(origin, "a".repeat(64))
            .with_http_ingress(HttpIngress::from_values(Some("1"), &env)),
        Arc::new(SessionCookieJar::new(SessionAuthority::local_owner(
            "isolated-native-relay-test-secret-32-chars",
        ))),
    )
    .unwrap()
}
fn connect(proxy: &AuthenticatedProxy, method: &str, path: &str, extra: &str) -> TcpStream {
    let mut stream = TcpStream::connect(proxy.origin().trim_start_matches("http://")).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream,"{method} {path} HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {}\r\nSec-Fetch-Site: same-origin\r\n{extra}\r\n",proxy.origin().trim_start_matches("http://"),host_capability(proxy.origin()).unwrap()).unwrap();
    stream
}
fn head(reader: &mut BufReader<TcpStream>) -> (String, BTreeMap<String, String>) {
    let mut first = String::new();
    reader.read_line(&mut first).unwrap();
    let mut headers = BTreeMap::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" {
            break;
        }
        assert!(!line.is_empty());
        let (key, value) = line.split_once(':').unwrap();
        headers.insert(key.to_lowercase(), value.trim().to_owned());
    }
    (first, headers)
}
fn payload(
    reader: &mut BufReader<TcpStream>,
    headers: &BTreeMap<String, String>,
) -> (usize, String) {
    let mut digest = Sha256::new();
    let mut count = 0usize;
    let mut buffer = [0u8; 64 * 1024];
    let mut take = |reader: &mut BufReader<TcpStream>, mut remaining: usize| {
        while remaining > 0 {
            let n = reader
                .read(&mut buffer[..remaining.min(64 * 1024)])
                .unwrap();
            assert!(n > 0, "upload was truncated");
            digest.update(&buffer[..n]);
            remaining -= n;
            count += n;
        }
    };
    if let Some(length) = headers.get("content-length") {
        take(reader, length.parse().unwrap());
    } else {
        assert!(headers
            .get("transfer-encoding")
            .unwrap()
            .contains("chunked"));
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let length = usize::from_str_radix(line.trim().split(';').next().unwrap(), 16).unwrap();
            if length == 0 {
                loop {
                    let mut trailer = String::new();
                    reader.read_line(&mut trailer).unwrap();
                    if trailer == "\r\n" {
                        break;
                    }
                }
                break;
            }
            take(reader, length);
            let mut ending = [0; 2];
            reader.read_exact(&mut ending).unwrap();
            assert_eq!(&ending, b"\r\n");
        }
    }
    (count, format!("{:x}", digest.finalize()))
}
fn listener() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    (listener, origin)
}
#[test]
fn large_fixed_and_chunked_uploads_reach_fallback_once_with_identical_bytes() {
    let (listener, origin) = listener();
    let (tx, rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        for _ in 0..2 {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(stream);
            let (first, headers) = head(&mut reader);
            let (count, digest) = payload(&mut reader, &headers);
            tx.send((first, count, digest)).unwrap();
            reader
                .get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .unwrap();
        }
    });
    let proxy = proxy(&origin);
    let body = vec![b'x'; 32 * 1024 * 1024 + 37];
    let expected = format!("{:x}", Sha256::digest(&body));
    for chunked in [false, true] {
        let framing = if chunked {
            "Transfer-Encoding: chunked\r\n".to_owned()
        } else {
            format!("Content-Length: {}\r\n", body.len())
        };
        let mut client = connect(
            &proxy,
            "POST",
            "/api/codevalanche-desktop/stream-upload",
            &format!("{framing}Connection: close\r\n"),
        );
        if chunked {
            for chunk in body.chunks(32749) {
                write!(client, "{:x}\r\n", chunk.len()).unwrap();
                client.write_all(chunk).unwrap();
                client.write_all(b"\r\n").unwrap();
            }
            client.write_all(b"0\r\n\r\n").unwrap();
        } else {
            client.write_all(&body).unwrap();
        }
        let mut answer = String::new();
        client.read_to_string(&mut answer).unwrap();
        assert!(answer.starts_with("HTTP/1.1 200 OK"), "{answer}");
        assert!(answer.ends_with("ok"));
        let (first, count, digest) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(first.starts_with("POST /api/codevalanche-desktop/stream-upload HTTP/1.1"));
        assert_eq!(count, body.len());
        assert_eq!(digest, expected);
    }
    worker.join().unwrap();
    assert!(rx.try_recv().is_err());
}
#[test]
fn sse_flush_is_visible_before_the_upstream_produces_its_final_frame() {
    let (listener, origin) = listener();
    let (release_tx, release_rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream);
        head(&mut reader);
        let stream = reader.get_mut();
        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: first\n\n").unwrap();
        stream.flush().unwrap();
        release_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("proxy buffered the first event");
        stream.write_all(b"data: final\n\n").unwrap();
    });
    let proxy = proxy(&origin);
    let mut client = connect(
        &proxy,
        "GET",
        "/api/codevalanche-desktop/events",
        "Connection: close\r\n",
    );
    let mut first = Vec::new();
    let mut byte = [0; 1];
    while !String::from_utf8_lossy(&first).contains("data: first\n\n") {
        client.read_exact(&mut byte).unwrap();
        first.push(byte[0]);
    }
    release_tx.send(()).unwrap();
    let mut rest = String::new();
    client.read_to_string(&mut rest).unwrap();
    assert!(rest.contains("data: final\n\n"));
    worker.join().unwrap();
}
#[test]
fn response_loss_after_a_committed_upload_never_replays_the_request() {
    let (listener, origin) = listener();
    let (tx, rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream);
        let (_, headers) = head(&mut reader);
        let (bytes, _) = payload(&mut reader, &headers);
        tx.send(bytes).unwrap();
        reader
            .get_mut()
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 200\r\nConnection: close\r\n\r\ncommitted",
            )
            .unwrap();
        drop(reader);
        listener.set_nonblocking(true).unwrap();
        listener
    });
    let proxy = proxy(&origin);
    let mut client = connect(
        &proxy,
        "POST",
        "/api/codevalanche-desktop/commit",
        "Content-Length: 7\r\nConnection: close\r\n",
    );
    client.write_all(b"mutated").unwrap();
    let mut answer = Vec::new();
    let _ = client.read_to_end(&mut answer);
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), 7);
    let listener = worker.join().unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock,
        "a possibly committed request was replayed"
    );
    assert!(rx.try_recv().is_err());
}
#[test]
fn concurrent_fallback_requests_are_neither_lost_nor_duplicated() {
    const COUNT: usize = 24;
    let (listener, origin) = listener();
    let (tx, rx) = mpsc::channel();
    let worker = thread::spawn(move || {
        let mut workers = Vec::new();
        for _ in 0..COUNT {
            let (stream, _) = listener.accept().unwrap();
            let tx = tx.clone();
            workers.push(thread::spawn(move || {
                let mut reader = BufReader::new(stream);
                let (first, _) = head(&mut reader);
                tx.send(first).unwrap();
                reader
                    .get_mut()
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .unwrap();
            }));
        }
        for worker in workers {
            worker.join().unwrap();
        }
    });
    let proxy = Arc::new(proxy(&origin));
    let mut clients = Vec::new();
    for id in 0..COUNT {
        let proxy = proxy.clone();
        clients.push(thread::spawn(move || {
            let mut client = connect(
                &proxy,
                "GET",
                &format!("/api/codevalanche-desktop/fallback?id={id}"),
                "Connection: close\r\n",
            );
            let mut answer = String::new();
            client.read_to_string(&mut answer).unwrap();
            assert!(answer.ends_with("ok"));
        }));
    }
    for client in clients {
        client.join().unwrap();
    }
    worker.join().unwrap();
    let actual: std::collections::BTreeSet<_> = rx.try_iter().collect();
    let expected = (0..COUNT)
        .map(|id| format!("GET /api/codevalanche-desktop/fallback?id={id} HTTP/1.1\r\n"))
        .collect();
    assert_eq!(actual, expected);
}
