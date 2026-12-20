use super::read_before_deadline;
use std::{
    io::Write,
    net::{TcpListener, TcpStream},
    time::{Duration, Instant},
};

#[test]
fn trickled_bytes_do_not_extend_the_absolute_request_intake_deadline() {
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let sender = std::thread::spawn(move || {
        let mut s = TcpStream::connect(address).unwrap();
        for _ in 0..4 {
            let _ = s.write_all(b"x");
            std::thread::sleep(Duration::from_millis(40));
        }
    });
    let (mut stream, _) = listener.accept().unwrap();
    let deadline = Instant::now() + Duration::from_millis(60);
    let mut buffer = [0u8; 1];
    let mut count = 0;
    loop {
        match read_before_deadline(&mut stream, &mut buffer, deadline) {
            Ok(0) => break,
            Ok(_) => count += 1,
            Err(e) => {
                assert!(matches!(
                    e.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ));
                break;
            }
        }
    }
    assert!(
        count < 4,
        "every trickled byte was allowed to restart the receive budget"
    );
    drop(stream);
    sender.join().unwrap();
}
