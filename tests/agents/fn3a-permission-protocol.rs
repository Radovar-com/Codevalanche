use serde_json::json;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::net::TcpListener;
use std::sync::mpsc;
use std::time::Duration;

fn request_body(stream: &std::net::TcpStream) {
    use std::io::Read;
    let mut reader = BufReader::new(stream);
    let mut length = 0;
    loop {
        let mut line = String::new();
        assert!(reader.read_line(&mut line).unwrap() > 0);
        if line == "\r\n" { break; }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            length = value.trim().parse::<usize>().unwrap();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
}

fn held_response(response: Vec<u8>) -> (bool, Result<serde_json::Value, String>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}/permission", listener.local_addr().unwrap());
    let (release, held) = mpsc::channel();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        request_body(&stream);
        stream.write_all(&response).unwrap();
        // The response is complete; retain the socket until the client has had
        // a chance to return. Always release it so the old implementation joins.
        let _ = held.recv_timeout(Duration::from_secs(5));
    });
    let (send, receive) = mpsc::channel();
    let client = std::thread::spawn(move || {
        let result = codevalanche_claude_permission_bridge::post(&url, "test-only", &json!({}));
        send.send(result).unwrap();
    });
    let early = receive.recv_timeout(Duration::from_secs(1));
    let completed_before_eof = early.is_ok();
    let _ = release.send(());
    server.join().unwrap();
    client.join().unwrap();
    (completed_before_eof, early.unwrap_or_else(|_| receive.recv().unwrap()))
}

#[test]
fn content_length_response_returns_before_server_closes_socket() {
    let body = br#"{"ok":true,"content":[{"type":"text","text":"TEST_ONLY"}]}"#;
    let mut response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n", body.len()).into_bytes();
    response.extend_from_slice(body);
    let (before_eof, result) = held_response(response);
    assert!(before_eof, "complete Content-Length response must not wait for EOF");
    assert_eq!(result.unwrap(), serde_json::from_slice::<serde_json::Value>(body).unwrap());
}

#[test]
fn chunked_response_returns_after_terminal_chunk_without_eof() {
    let (before_eof, result) = held_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"ok\r\n7\r\n\":true}\r\n0\r\n\r\n".to_vec());
    assert!(before_eof, "terminal chunk must complete the response without EOF");
    assert_eq!(result.unwrap(), json!({"ok":true}));
}

fn closed_response(response: Vec<u8>) -> Result<serde_json::Value, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}/permission", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        request_body(&stream);
        let _ = stream.write_all(&response);
    });
    let result = codevalanche_claude_permission_bridge::post(&url, "test-only", &json!({}));
    server.join().unwrap();
    result
}

#[test]
fn response_framing_refuses_ambiguity_truncation_and_unsupported_encoding() {
    for headers in [
        "Content-Length: 2\r\nContent-Length: 2",
        "Content-Length: 2\r\nTransfer-Encoding: chunked",
        "Content-Length: +2",
        "Content-Length: 8388609",
        "Transfer-Encoding: gzip",
        "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked",
    ] {
        assert!(closed_response(format!("HTTP/1.1 200 OK\r\n{headers}\r\n\r\n{{}}").into_bytes()).is_err());
    }
    assert!(closed_response(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n{}".to_vec()).is_err());
    assert!(closed_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}xx0\r\n\r\n".to_vec()).is_err());
    assert!(closed_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n".to_vec()).is_err());
}

#[test]
fn response_header_limit_and_close_delimited_compatibility_are_preserved() {
    let too_large = format!("HTTP/1.1 200 OK\r\nX-Test: {}\r\nContent-Length: 2\r\n\r\n{{}}", "a".repeat(16 * 1024));
    assert!(closed_response(too_large.into_bytes()).is_err());
    assert_eq!(closed_response(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n{\"ok\":false}".to_vec()).unwrap(), json!({"ok":false}));
}

#[test]
fn initialize_answers_the_existing_mcp_protocol() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-claude-permission-bridge"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":"initialize"})
    )
    .unwrap();
    drop(input);
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert!(!line.is_empty(), "missing MCP initialize response");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&line).unwrap(),
        json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"codevalanche-permission","version":"1.0.0"}}})
    );
    assert!(child.wait().unwrap().success());
}

#[test]
fn page_publish_stdio_lists_the_closed_schema_only_for_an_enabled_run() {
    for enabled in ["0", "1"] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-claude-permission-bridge"))
            .env("CODEVALANCHE_PAGE_TOOLS_ENABLED", enabled)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        writeln!(child.stdin.take().unwrap(), "{}", json!({"jsonrpc":"2.0","id":1,"method":"tools/list"})).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        let reply: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let tools = reply["result"]["tools"].as_array().unwrap();
        let is_page = |name:&str| name.starts_with("codevalanche_page_") || name.starts_with("codevalanche_board_");
        let names: Vec<_> = tools.iter().filter_map(|t| t["name"].as_str()).filter(|name| is_page(name)).collect();
        let tool = tools.iter()
            .find(|tool| tool["name"] == "codevalanche_page_publish");
        if enabled == "0" {
            assert!(names.is_empty());
            assert!(tool.is_none());
            continue;
        }
        assert_eq!(names, ["codevalanche_page_publish", "codevalanche_page_guide", "codevalanche_page_check", "codevalanche_page_list", "codevalanche_page_read", "codevalanche_page_comments", "codevalanche_page_reply", "codevalanche_board_publish", "codevalanche_board_read"]);
        assert!(tools.iter().filter(|t| t["name"].as_str().is_some_and(is_page))
            .all(|t| t["inputSchema"]["additionalProperties"] == false));
        let schema = &tool.expect("enabled page publisher")["inputSchema"];
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["required"], json!(["title", "path"]));
        assert_eq!(schema["additionalProperties"], false);
        let properties = schema["properties"].as_object().unwrap();
        assert_eq!(properties.len(), 5);
        assert_eq!(properties["base_version"]["type"], "integer");
        assert_eq!(properties["base_version"]["minimum"], 1);
        assert_eq!(properties["base_version"]["maximum"], u32::MAX);
        for field in ["title", "path", "page_id", "summary"] {
            assert_eq!(properties[field]["type"], "string");
        }
        assert_eq!(properties["title"]["maxLength"], 60);
        assert_eq!(properties["summary"]["maxLength"], 200);
    }
}

/// #56: permissions are asked on stdio by Claude itself. With no app tool in
/// the run the server lists nothing, and `approval_prompt` is unknown to it.
#[test]
fn a_run_without_app_tools_lists_none_and_has_no_permission_prompt() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-claude-permission-bridge"))
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    writeln!(input, "{}", json!({"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}})).unwrap();
    writeln!(input, "{}", json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"approval_prompt","arguments":{"tool_name":"Write","input":{}}}})).unwrap();
    drop(input);
    let output = child.wait_with_output().unwrap();
    let replies: Vec<serde_json::Value> = output.stdout.split(|b| *b == b'\n').filter(|l| !l.is_empty())
        .map(|l| serde_json::from_slice(l).unwrap()).collect();
    let of = |id: i64| replies.iter().find(|r| r["id"] == id).unwrap();
    assert_eq!(of(1)["result"]["tools"], json!([]));
    assert_eq!(of(2)["error"], json!({"code":-32602,"message":"Unknown Codevalanche MCP tool"}));
}
