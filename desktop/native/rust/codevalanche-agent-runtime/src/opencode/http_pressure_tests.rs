use super::*;
use std::io::Read;

#[test]
fn http_pressure_counts_body_bytes_before_slots_and_wakes_on_abort() {
    let (tx, rx) = reply_channel();
    let sockets = Sockets::default();
    let request = sockets.begin(4, tx);
    let response = || {
        Msg::Reply(
            4,
            Reply::Response {
                status: 200,
                body: Body::Bytes(vec![3; MAX_BODY]),
            },
        )
    };
    request.send(response()).unwrap();
    let next = response();
    // The signal is sent with the flow lock held. Abort needs that same
    // lock, so it can only proceed once the sender has entered the wait.
    let (waiting, entered) = mpsc::channel();
    rx.flow.state.lock().unwrap().on_wait = Some(waiting);
    let (done, completion) = mpsc::channel();
    let blocked = std::thread::spawn(move || {
        let _ = done.send(request.send(next));
    });
    let timeout = Duration::from_secs(3);
    entered.recv_timeout(timeout).expect("second response never waited for room");
    let finished = blocked.is_finished();
    let started = Instant::now();
    sockets.abort(4);
    let result = completion.recv_timeout(timeout).expect("abort did not wake the sender");
    blocked.join().unwrap();
    eprintln!("second admitted={finished}, abort={:?}", started.elapsed());
    assert!(!finished);
    assert_eq!(result, Err(()));
    assert!(
        matches!(rx.try_recv(), Ok(Msg::Reply(4, Reply::Response { body: Body::Bytes(data), .. })) if data.len() == MAX_BODY)
    );
}

#[test]
fn http_pressure_caps_chunk_extensions_and_trailers() {
    for chunk in [
        format!("1;{}\r\nx\r\n0\r\n\r\n", "a".repeat(65536)),
        format!("0\r\nX: {}\r\n\r\n", "a".repeat(65536)),
    ] {
        let response = format!("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n{chunk}");
        let mut reader = BodyReader::new(socket(&response), true, None);
        let mut bytes = vec![];
        assert!(reader.read_to_end(&mut bytes).is_err());
    }
}

fn socket(response: &str) -> BufReader<TcpStream> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut server = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (client, _) = listener.accept().unwrap();
    let response = response.to_owned();
    std::thread::spawn(move || {
        let _ = server.write_all(response.as_bytes());
    });
    let mut reader = BufReader::new(client);
    read_head(&mut reader).unwrap();
    reader
}

#[test]
fn http_pressure_limits_interim_responses() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut server = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (client, _) = listener.accept().unwrap();
    let response = "HTTP/1.1 100 Continue\r\n\r\n".repeat(64) + "HTTP/1.1 200 OK\r\n\r\n";
    server.write_all(response.as_bytes()).unwrap();
    drop(server);
    assert!(read_head(&mut BufReader::new(client)).is_err());
}
