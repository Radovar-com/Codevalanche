use super::*;
use std::net::TcpListener;

const TARGET: &str = "https://api.example.com/check";
const SYNTHETIC: &[u8] = b"Custody-Probe!94+T@=$%";

#[test]
fn the_card_and_the_request_use_the_same_canonical_https_url() {
    for input in [
        TARGET,
        "https://api.example.com/path/to/file?name=a%20b&n=2",
        "https://8.8.8.8/",
        "https://[2606:4700:4700::1111]/",
    ] {
        assert_eq!(destination(input).as_deref(), Some(input));
    }
    for bad in [
        "",
        "http://api.example.com/check",
        "https://api.example.com",
        " https://api.example.com/check",
        "https://API.example.com/check",
        "https://api.example.com:443/check",
        "https://api.example.com:444/check",
        "https://a:b@api.example.com/check",
        "https://user@api.example.com/",
        "https://api.example.com/check#fragment",
        "https://api.example.com/check#",
        "https://api.example.com/a/../check",
        "https://api.example.com/%2e%2e/check",
        "https://api.example.com\\check",
        "https://api.example.com/\r\nnext",
        "https://api.example.com/%0d%0a",
        "https://api.example.com/%ZZ",
        "https://api.example.com./",
        "https://bad_label.example.com/",
        "https://localhost/",
        "https://host.localhost/",
        "https://desktop.local/",
        "https://service.internal/",
        "https://desktop.home.arpa/",
        "https://router/",
        "https://10.2.3.4/",
        "https://127.0.0.1/",
        "https://127.1/",
        "https://2130706433/",
        "https://169.254.169.254/",
        "https://192.168.1.1/",
        "https://[::1]/",
        "https://[::ffff:7f00:1]/",
        "https://[fc00::3]/",
    ] {
        assert!(destination(bad).is_none(), "{bad:?}");
    }
    assert!(destination(&format!("{TARGET}{}", "a".repeat(2048))).is_none());
}

#[test]
fn every_dns_answer_must_be_public_and_on_the_approved_port() {
    let a: SocketAddr = "8.8.8.8:443".parse().unwrap();
    let b: SocketAddr = "[2606:4700:4700::1111]:443".parse().unwrap();
    assert_eq!(pinned(&[a, b]), Some(a));
    assert_eq!(pinned(&[]), None);
    for bad in [
        "127.0.0.1:443",
        "169.254.169.254:443",
        "10.1.2.3:443",
        "100.64.0.1:443",
        "192.168.1.1:443",
        "172.16.0.1:443",
        "0.0.0.0:443",
        "198.18.1.1:443",
        "8.8.8.8:80",
        "[::1]:443",
        "[fc00::1]:443",
        "[fe80::a]:443",
        "[::ffff:127.0.0.1]:443",
    ] {
        let local = bad.parse().unwrap();
        assert_eq!(pinned(&[a, local, b]), None);
        assert_eq!(pinned(&[local, a]), None);
    }
    assert!(remaining(Instant::now()).is_err());
}

#[test]
fn invalid_header_stop_and_changed_card_write_nothing() {
    assert!(valid_value(&(0x21_u8..=0x7e).collect::<Vec<_>>()));
    assert!(valid_value(&[b'!'; 4096]));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    for invalid in [
        b"".as_slice(),
        b"a b",
        b"one\r\nX-Other: two",
        b"end\n",
        b"a\tb",
        b"\x7f",
        b"\0",
        b"\xff",
        &[b'x'; 4097],
    ] {
        assert!(!send_test(TARGET, &mut invalid.to_vec(), &|| true, address));
    }
    assert!(!send_test(TARGET, &mut SYNTHETIC.to_vec(), &|| false, address));
    assert!(!send_test(
        "https://api.example.com/changed",
        &mut SYNTHETIC.to_vec(),
        &|| true,
        address
    ));
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );

    // Loss of authority after establishing a connection, at the final write gate.
    let mut socket = io::Cursor::new(Vec::<u8>::new());
    assert_eq!(
        exchange(&mut socket, &canonical(TARGET).unwrap(), &mut SYNTHETIC.to_vec(), &|| {
            false
        }),
        None
    );
    assert!(socket.get_ref().is_empty());
}

fn local_reply(redirect: bool) -> bool {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let accept = listener.try_clone().unwrap();
    let (observed, report) = mpsc::sync_channel(1);
    let server = std::thread::spawn(move || {
        let (mut client, _) = accept.accept().unwrap();
        client.set_read_timeout(Some(CONNECT)).unwrap();
        client.set_write_timeout(Some(CONNECT)).unwrap();
        let mut request = Vec::new();
        let mut buffer = [0; 1024];
        while request.len() < 8192 && !request.ends_with(b"\r\n\r\n") {
            let n = client.read(&mut buffer).unwrap();
            if n == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..n]);
        }
        let expected = [
            b"GET /check HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\nCache-Control: no-store\r\nAuthorization: Bearer ".as_slice(),
            SYNTHETIC, b"\r\n\r\n",
        ].concat();
        let exact = request == expected;
        let mut response = if redirect {
            b"HTTP/1.1 302 Found\r\nLocation: https://api.example.com/check\r\nContent-Length: 0\r\n\r\n".to_vec()
        } else {
            // Echo the actual received request in the body, including its Authorization line.
            let mut response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                request.len()
            )
            .into_bytes();
            response.extend_from_slice(&request);
            response
        };
        client.write_all(&response).unwrap();
        response.clear();
        observed.send(exact).unwrap();
    });
    let mut source = SYNTHETIC.to_vec();
    let outcome = send_test(TARGET, &mut source, &|| true, address);
    assert!(source.iter().all(|&b| b == 0));
    assert!(report.recv_timeout(CONNECT).unwrap());
    server.join().unwrap();
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    outcome
}

#[test]
fn one_get_keeps_password_bytes_exact_and_returns_only_success_on_echo() {
    assert!(local_reply(false));
}

#[test]
fn redirect_stops_after_the_only_request() {
    assert!(!local_reply(true));
}

#[test]
fn status_line_is_bounded_and_headers_and_echo_are_not_read() {
    for status in [
        "HTTP/1.0 200 OK",
        "HTTP/1.1 204 No Content",
        "HTTP/1.1 299 Accepted",
    ] {
        let bytes = format!("{status}\r\nX-Echo: synthetic\r\n\r\nsynthetic");
        let mut cursor = io::Cursor::new(bytes.as_bytes());
        assert!(accepted(&mut cursor));
        assert_eq!(cursor.position() as usize, status.len() + 2);
    }
    for status in [
        "HTTP/1.1 100 Continue",
        "HTTP/1.1 300 Multiple",
        "HTTP/1.1 401 Denied",
        "HTTP/1.1 500 Error",
        "HTTP/1.1 2000 Bad",
        "HTTP/1.1 20x Bad",
        "HTTP/2 200 OK",
        "HTTP/1.1 200 Bad\rHeader",
    ] {
        assert!(!accepted(&mut format!("{status}\r\n").as_bytes()));
    }
    assert!(!accepted(&mut b"HTTP/1.1 200 OK".as_slice()));
    assert!(!accepted(
        &mut format!("HTTP/1.1 200 {}\r\n", "a".repeat(512)).as_bytes()
    ));
}
