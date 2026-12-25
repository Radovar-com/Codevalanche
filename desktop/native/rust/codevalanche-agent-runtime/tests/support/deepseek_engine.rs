//! A loopback chat-completions server that answers each request with one
//! scripted SSE body (the in-process DeepSeek Harness's model route).
use std::io::{BufRead, BufReader, Read, Write};
/// The per-launch identity key this fake engine holds (registered for its port).
const KEY: &str = "deepseek-fixture-identity-key-0123456789abcdef";
pub fn serve(answers: Vec<String>) -> String {
    serve_with_gate(answers, None)
}
pub fn serve_with_gate(answers: Vec<String>, mut gate: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>) -> String {
    let (listener, base) = listen();
    std::thread::spawn(move || {
        for body in answers {
            let Some(mut stream) = next_request(&listener) else { return };
            if let Some((started, release)) = gate.take() {
                let _ = started.send(());
                let _ = release.recv_timeout(std::time::Duration::from_secs(15));
            }
            let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
        }
    });
    base
}
/// The engine's port, its identity key registered, and its base address.
pub fn listen() -> (std::net::TcpListener, String) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    codevalanche_loopback_http::proof::register_key(address.port(), KEY);
    (listener, format!("http://{address}/v1"))
}
/// The next request of the harness for an answer, read to its end. An identity
/// challenge is answered with the proof on the way: it asks for no answer.
pub fn next_request(listener: &std::net::TcpListener) -> Option<std::net::TcpStream> {
    loop {
        let (mut stream, _) = listener.accept().ok()?;
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut length = 0usize;
        let mut challenge = None;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                break;
            }
            let lower = line.to_ascii_lowercase();
            if let Some(value) = lower.strip_prefix("content-length:") {
                length = value.trim().parse().unwrap_or(0);
            }
            if let Some(value) = lower.strip_prefix(&format!("{}:", codevalanche_loopback_http::proof::CHALLENGE_HEADER)) {
                challenge = Some(value.trim().to_owned());
            }
        }
        let Some(challenge) = challenge else {
            let mut payload = vec![0; length];
            let _ = reader.read_exact(&mut payload);
            return Some(stream);
        };
        let proof = codevalanche_loopback_http::proof::proof(KEY, &challenge);
        let _ = stream.write_all(format!("HTTP/1.1 401 Unauthorized\r\n{}: {proof}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", codevalanche_loopback_http::proof::PROOF_HEADER).as_bytes());
    }
}
/// One streamed answer whose text is `text` (empty: a turn with no text).
pub fn answer(text: &str) -> String {
    let mut out = String::new();
    if !text.is_empty() {
        out.push_str(&format!("data: {}\n\n", serde_json::json!({"choices":[{"index":0,"delta":{"content":text}}]})));
    }
    out.push_str("data: [DONE]\n\n");
    out
}
