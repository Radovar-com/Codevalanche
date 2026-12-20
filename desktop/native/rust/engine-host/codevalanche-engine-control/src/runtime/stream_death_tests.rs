//! Audit 2026-11-07, local models: the managed-dialect `/api/chat` stream when
//! the engine stops mid-answer. The engine host already names that death in
//! its own terminal envelope (`stream_truncation_envelope`); this proxy used
//! to drop the envelope and close on a normal `done_reason:"stop"`, so a cut
//! answer read as a finished one. Kept out of `runtime_tests.rs` so these run
//! on their own.
use super::*;

/// One fake upstream answer: whatever the request, the SSE body below,
/// then the socket closes. The audit's "local server stopped mid-turn".
fn one_sse_answer(body: &'static str) -> u16 {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind fake upstream");
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().expect("accept");
        let mut request = Vec::new();
        let mut byte = [0u8; 1];
        while !request.ends_with(b"\r\n\r\n") && socket.read(&mut byte).unwrap_or(0) == 1 {
            request.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&request).to_ascii_lowercase();
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(0);
        let mut request_body = vec![0u8; length];
        let _ = socket.read_exact(&mut request_body);
        let answer = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = socket.write_all(answer.as_bytes());
    });
    port
}

fn api_chat_through(upstream_body: &'static str) -> (Result<(), UpstreamFailure>, String) {
    let port = one_sse_answer(upstream_body);
    let mut client: Vec<u8> = Vec::new();
    let result = proxy_chat_stream(
        &RuntimeSupervisor::new(),
        &mut client,
        port,
        "synthetic-test-token",
        "gemma:test",
        json!({"model":"gemma:test","messages":[{"role":"user","content":"hi"}]}),
    );
    (result, String::from_utf8_lossy(&client).into_owned())
}

#[test]
fn an_engine_that_dies_mid_answer_is_never_reported_as_a_normal_finish() {
    // The engine host's own truncation envelope: the answer was cut, the
    // engine was respawned, retry in 900 ms.
    let (result, wire) = api_chat_through(concat!(
        "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n",
        "data: {\"error\":\"backing_engine_stream_ended_without_done; backing_engine_respawned\",\"done\":true,\"retryable\":true,\"retryAfterMs\":900}\n\n",
    ));
    assert!(wire.contains("\"Hel\""), "the partial answer still reaches the client: {wire}");
    assert!(
        !wire.contains("\"done_reason\""),
        "a cut answer must not end on a normal done frame: {wire}"
    );
    assert!(result.is_ok(), "the failure is already on the wire as a terminal frame");
    assert!(wire.contains("backing_engine_stream_ended_without_done"), "{wire}");
    assert!(wire.contains("\"retryAfterMs\":900"), "the host's retry advice survives: {wire}");
    assert!(wire.ends_with("0\r\n\r\n"), "the chunked body still ends cleanly: {wire}");
}

#[test]
fn an_upstream_that_closes_without_its_goodbye_is_a_failure_not_a_stop() {
    let (result, wire) = api_chat_through("data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n");
    assert!(
        !wire.contains("\"done_reason\""),
        "no [DONE] means the answer was cut, not finished: {wire}"
    );
    let failure = result.expect_err("the caller must write the failure terminal");
    assert!(failure.detail.contains("stream_ended_without_done"), "{}", failure.detail);
}

#[test]
fn an_error_followed_by_a_goodbye_still_ends_on_the_error() {
    let (result, wire) = api_chat_through(concat!(
        "data: {\"error\":{\"code\":500,\"type\":\"server_error\",\"message\":\"decode failed\"}}\n\n",
        "data: [DONE]\n\n",
    ));
    assert!(result.is_ok());
    assert!(!wire.contains("\"done_reason\""), "{wire}");
    assert!(wire.contains("decode failed"), "{wire}");
}
