use sha2::{Digest,Sha256};
use serde_json::json;
use std::{fs, io::{Read,Write}, net::TcpStream, process::{Command,Stdio}, thread, time::{Duration,Instant}};
#[test]
fn browser_host_serves_static_without_node_then_wakes_real_node_for_api() {
    let root=std::env::temp_dir().join(format!("astra129-browser-host-{}",std::process::id()));fs::create_dir_all(&root).unwrap();
    let html=b"<html>static fixture</html>";fs::create_dir_all(root.join("static")).unwrap();fs::write(root.join("static/studio.html"),html).unwrap();
    fs::write(root.join("static/studio-static-manifest.json"),json!({"schemaVersion":1,"entrypoint":"/studio.html","documents":{"/studio":{"file":"studio.html","sha256":format!("{:x}",Sha256::digest(html)),"scriptSrc":["'self'"],"contentSecurityPolicy":include_str!("../../../../desktop/src-tauri/src/proxy/studio_static_policy.txt").trim().replace("@SCRIPT_SOURCES@","'self' 'wasm-unsafe-eval'")}},"assets":{}}).to_string()).unwrap();
    fs::write(root.join("package.json"),r#"{"type":"commonjs"}"#).unwrap();
    fs::write(root.join("server.js"),"require('node:http').createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({ok:true,pid:process.pid}))}).listen(Number(process.env.PORT),'127.0.0.1')").unwrap();
    let control=root.join("control.json");
    let node_name=if cfg!(windows){"node.exe"}else{"node"};
    let node=std::env::var_os("PATH").and_then(|value|std::env::split_paths(&value).map(|directory|directory.join(node_name)).find(|candidate|candidate.is_file())).expect("the configured Node runtime must be available on PATH");
    let mut host=Command::new(env!("CARGO_BIN_EXE_astra129-browser-host")).args(["--node",node.to_str().unwrap(),"--server-root",root.to_str().unwrap(),"--static-root",root.join("static").to_str().unwrap(),"--state-file",root.join("state.json").to_str().unwrap(),"--control-file",control.to_str().unwrap()]).env("CODEVALANCHE_SESSION_SECRET","test-fixture-session-secret-at-least-32-chars").env("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN","a".repeat(64)).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().unwrap();
    let until=Instant::now()+Duration::from_secs(15);
    while !control.exists() {if let Some(exit)=host.try_wait().unwrap(){panic!("host exited {exit}");}assert!(Instant::now()<until);thread::sleep(Duration::from_millis(20));}
    let value:serde_json::Value=serde_json::from_slice(&fs::read(&control).unwrap()).unwrap();
    assert_eq!(value["nodePid"],0);
    let origin=value["origin"].as_str().unwrap();let capability=value["hostCapability"].as_str().unwrap();
    let mut document=TcpStream::connect(origin.trim_start_matches("http://")).unwrap();document.set_read_timeout(Some(Duration::from_secs(5))).unwrap();write!(document,"GET /studio HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {capability}\r\nConnection: close\r\n\r\n",origin.trim_start_matches("http://")).unwrap();let mut html_response=String::new();document.read_to_string(&mut html_response).unwrap();assert!(html_response.contains("static fixture"));thread::sleep(Duration::from_millis(50));let state:serde_json::Value=serde_json::from_slice(&fs::read(root.join("state.json")).unwrap()).unwrap();assert_eq!(state["nodePid"],0);
    let mut socket=TcpStream::connect(origin.trim_start_matches("http://")).unwrap();socket.set_read_timeout(Some(Duration::from_secs(15))).unwrap();write!(socket,"GET /api/data HTTP/1.1\r\nHost: {}\r\nx-codevalanche-proxy-host-capability: {capability}\r\nConnection: close\r\n\r\n",origin.trim_start_matches("http://")).unwrap();let mut response=String::new();socket.read_to_string(&mut response).unwrap();assert!(response.contains("200 OK"),"{response}");assert!(response.contains("\"ok\":true"));
    host.stdin.take().unwrap().write_all(b"stop\n").unwrap();let status=host.wait().unwrap();assert!(status.success());let _=fs::remove_dir_all(root);
}

#[test]
fn private_control_file_is_removed_on_host_runtime_error() {
    let root=std::env::temp_dir().join(format!("astra129-host-error-{}",std::process::id()));fs::create_dir_all(&root).unwrap();fs::write(root.join("server.js"),"").unwrap();let control=root.join("private-control.json");
    let mut child=Command::new(env!("CARGO_BIN_EXE_astra129-browser-host")).args(["--server-root",root.to_str().unwrap(),"--control-file",control.to_str().unwrap(),"--state-file",root.join("missing/state.json").to_str().unwrap()]).env("CODEVALANCHE_SESSION_SECRET","test-fixture-session-secret-at-least-32-chars").env("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN","a".repeat(64)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
    let input=child.stdin.take();let result=child.wait_with_output().unwrap();drop(input);
    assert!(!result.status.success());assert!(!control.exists(),"private bootstrap capability file survived host failure");let _=fs::remove_dir_all(root);
}
