use super::*;

fn fixture() -> Client {
    Client::new(
        Context {
            run_id: "run".into(),
            connection_id: "pi".into(),
        },
        true,
    )
    .unwrap()
}

#[test]
fn cli_pressure_pi_reads_fragmented_stdout_then_releases_storage() {
    let mut client = fixture();
    let mut bytes = vec![b' '; FRAME_LIMIT - 32];
    bytes.extend_from_slice("{\"type\":\"data🌙\"}\n".as_bytes());
    let start = Instant::now();
    for piece in bytes.chunks(2048) {
        client.accept(piece, Instant::now());
    }
    assert!(!client.is_closed());
    let held = client.buffer.capacity();
    eprintln!("pi fragmented={:?} retained={held}", start.elapsed());
    assert!(held <= 32768);
}

#[test]
fn cli_pressure_pi_rejects_an_oversized_unterminated_read_before_copying_it() {
    let mut client = fixture();
    client.accept(&vec![b'a'; FRAME_LIMIT * 4], Instant::now());
    assert_eq!(client.close_code(), Some("pi_frame_too_large"));
    assert!(client.buffer.capacity() <= FRAME_LIMIT);
}

#[test]
fn cli_pressure_pi_keeps_split_utf8_empty_lines_and_first_failure() {
    let bytes = "\r\n{\"type\":\"🌙\"}\r\n  \n{\"type\":\"data\"}\n".as_bytes();
    for at in 0..=bytes.len() {
        let mut client = fixture();
        client.accept(&bytes[..at], Instant::now());
        client.accept(&bytes[at..], Instant::now());
        assert!(!client.is_closed());
        client.accept(b"\xff\nnot-json\n", Instant::now());
        assert_eq!(client.close_code(), Some("pi_invalid_utf8"));
    }
}
