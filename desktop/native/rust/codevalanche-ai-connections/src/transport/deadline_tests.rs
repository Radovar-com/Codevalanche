//! The deadlines of an answer, over a real socket: before the headers, between two
//! pieces of the body, and over the whole call.
use super::*;
use std::{io::Write, net::TcpListener};

/// Serves one request: the headers when `headers`, then a piece every `pace` up to `pieces`, then
/// silence until the test lets go.
fn serve(headers: bool, pieces: usize, pace: Duration) -> (String, mpsc::Sender<()>, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/answer", listener.local_addr().unwrap());
    let (release, released) = mpsc::channel::<()>();
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let (mut request, mut byte) = (Vec::new(), [0]);
        while !request.ends_with(b"\r\n\r\n") {
            if socket.read(&mut byte).unwrap_or(0) == 0 {
                return;
            }
            request.push(byte[0]);
        }
        if headers {
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n").unwrap();
        }
        for _ in 0..pieces {
            let _ = released.recv_timeout(pace);
            if socket.write_all(b"x").and_then(|()| socket.flush()).is_err() {
                return;
            }
        }
        let _ = released.recv_timeout(Duration::from_secs(60));
    });
    (url, release, server)
}
fn open(url: String, total_ms: u64, idle_ms: u64) -> Result<HttpStreamResponse, TransportError> {
    let request = HttpRequest { method: "GET".into(), url, headers: BTreeMap::new(), body: Vec::new(), timeout_ms: total_ms, max_bytes: 10_000, purpose: "loopback_runtime" };
    cancellable::open_within(&native_tls::TlsConnector::new().unwrap(), request, Cancellation::new(), (total_ms, idle_ms, 1024, 10_000))
}
fn read(response: HttpStreamResponse) -> (usize, std::io::ErrorKind) {
    let (mut reader, mut text) = (response.reader, Vec::new());
    let error = reader.read_to_end(&mut text).unwrap_err();
    (text.len(), error.kind())
}

#[test]
fn each_piece_of_an_answer_starts_the_silence_limit_again() {
    // Seven pieces take longer than the silence limit; only the silence after them ends the answer.
    let (url, release, server) = serve(true, 7, Duration::from_millis(300));
    let started = Instant::now();
    let answer = read(open(url, 50_000, 1_500).unwrap());
    assert_eq!(answer, (7, std::io::ErrorKind::TimedOut));
    assert!(started.elapsed() < Duration::from_secs(40), "ended by the silence, not by the total");
    drop(release);
    server.join().unwrap();
}

#[test]
fn the_total_limit_ends_an_answer_that_still_runs() {
    let (url, release, server) = serve(true, 1_000, Duration::from_millis(100));
    let (length, kind) = read(open(url, 1_500, 50_000).unwrap());
    assert_eq!(kind, std::io::ErrorKind::TimedOut);
    assert!(length < 1_000, "{length}");
    drop(release);
    server.join().unwrap();
}

#[test]
fn an_answer_whose_headers_never_come_is_a_timeout() {
    let (url, release, server) = serve(false, 0, Duration::ZERO);
    assert_eq!(open(url, 500, 50_000).err(), Some(TransportError::Timeout));
    drop(release);
    server.join().unwrap();
}
