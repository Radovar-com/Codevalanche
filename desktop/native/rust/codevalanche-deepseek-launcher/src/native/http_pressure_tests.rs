use super::*;

#[test]
fn tool_pressure_rejects_an_oversized_terminated_header() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let mut writer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (reader, _) = listener.accept().unwrap();
    let server = std::thread::spawn(move || {
        let _ = writer.write_all(format!("X: {}\r\n", "x".repeat(1024 * 1024)).as_bytes());
    });
    let result = read_line(&mut BufReader::new(reader), &AtomicBool::new(false));
    server.join().unwrap();
    assert!(result.is_err());
}
