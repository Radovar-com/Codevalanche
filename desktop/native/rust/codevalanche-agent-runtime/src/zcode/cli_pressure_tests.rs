use super::*;

#[test]
fn cli_pressure_zcode_reads_fragmented_stdout_then_releases_storage() {
    let mut client = Client::new();
    let mut bytes = vec![b' '; 1024 * 1024];
    bytes.extend_from_slice("{\"method\":\"x\",\"params\":\"🌙\"}\n".as_bytes());
    let start = Instant::now();
    let mut out = Vec::new();
    for piece in bytes.chunks(2048) {
        out.extend(client.feed(piece).unwrap());
    }
    let held = client.buffer.capacity();
    eprintln!("zcode fragmented={:?} retained={held}", start.elapsed());
    assert_eq!(
        out,
        vec![Inbound::Notification {
            method: "x".into(),
            params: json!("🌙")
        }]
    );
    assert!(held <= 32768);
}

#[test]
fn cli_pressure_zcode_split_utf8_and_coalesced_replies_preserve_order() {
    let bytes =
        "\r\n{\"method\":\"🌙\"}\r\n{\"id\":1,\"method\":\"x\",\"params\":\"y\"}\n".as_bytes();
    for at in 0..=bytes.len() {
        let mut client = Client::new();
        let mut out = client.feed(&bytes[..at]).unwrap();
        out.extend(client.feed(&bytes[at..]).unwrap());
        assert_eq!(
            out,
            vec![
                Inbound::Notification {
                    method: "🌙".into(),
                    params: Value::Null
                },
                Inbound::ServerRequest {
                    id: json!(1),
                    method: "x".into(),
                    params: json!("y")
                },
            ]
        );
    }
}

#[test]
fn cli_pressure_zcode_rejects_an_overflow_before_growing_the_buffer() {
    let mut client = Client::new();
    client.feed(b" ").unwrap();
    assert_eq!(
        client.feed(&vec![0; MAX_BUFFER_BYTES]).unwrap_err(),
        "zcode_protocol_output_too_large"
    );
    assert!(client.buffer.capacity() <= 32768);
}
