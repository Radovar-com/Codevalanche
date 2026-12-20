use codevalanche_agent_runtime::actors::mcp::McpOwner;
use codevalanche_claude_permission_bridge::host::RunOptions;
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::TcpStream,
    sync::Arc,
    time::Duration,
};
#[test]
fn retained_native_mcp_token_routes_to_new_callback_after_handoff() {
    let root = std::path::PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"),
    );
    let temp = tempfile::tempdir_in(root).unwrap();
    let executable = std::env::current_exe().unwrap();
    let first = McpOwner::prepare(
        RunOptions::new(temp.path(), executable.clone(), "first")
            .enable("CODEVALANCHE_COMPUTER_USE_ENABLED"),
        Arc::new(|_, _| Ok(json!({"owner":"first"}))),
    )
    .unwrap();
    let config: Value =
        serde_json::from_slice(&std::fs::read(first.config_path()).unwrap()).unwrap();
    let env = &config["mcpServers"]["codevalanche_permission"]["env"];
    let url = env["CODEVALANCHE_PERMISSION_URL"]
        .as_str()
        .unwrap()
        .to_owned();
    let token = env["CODEVALANCHE_PERMISSION_TOKEN"]
        .as_str()
        .unwrap()
        .to_owned();
    first.hold();
    let request = std::thread::spawn(move || {
        let address = url
            .strip_prefix("http://")
            .unwrap()
            .split('/')
            .next()
            .unwrap();
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let body =
            json!({"kind":"computer_use","tool":"computer_list_apps","arguments":{}}).to_string();
        write!(stream,"POST / HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        response
    });
    let second = McpOwner::prepare(
        RunOptions::new(temp.path(), executable, "second")
            .enable("CODEVALANCHE_COMPUTER_USE_ENABLED"),
        Arc::new(|_, _| Ok(json!({"owner":"second"}))),
    )
    .unwrap();
    first.route_to(Some(&second));
    let response = request.join().unwrap();
    assert!(response.contains("200 OK"), "{response}");
    assert!(response.contains("\"owner\":\"second\""), "{response}");
    assert!(first.config_path().exists());
}
