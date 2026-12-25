use crate::proxy::{AuthenticatedProxy,ProxyConfig,cookies::{SessionAuthority,SessionCookieJar},state_notifications::{StateNotifications,WatchSpec,PATH}};
use std::{fs,io::{Read,Write},net::TcpStream,sync::Arc,time::{Duration,Instant}};
fn request(origin:&str, method:&str, credential:Option<&str>, origin_header:&str) -> TcpStream {
    let mut socket=TcpStream::connect(origin.trim_start_matches("http://")).unwrap();socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let credential=credential.map(|v|format!("x-codevalanche-proxy-host-capability: {v}\r\n")).unwrap_or_default();
    write!(socket,"{method} {PATH} HTTP/1.1\r\nHost: {}\r\n{credential}{origin_header}\r\n",origin.trim_start_matches("http://")).unwrap();socket
}
fn through(socket:&mut TcpStream, needle:&str)->String {
    let deadline=Instant::now()+Duration::from_secs(4);let mut result=String::new();
    while Instant::now()<deadline {let mut bytes=[0;4096];match socket.read(&mut bytes){Ok(0)=>break,Ok(n)=>{result.push_str(&String::from_utf8_lossy(&bytes[..n]));if result.contains(needle){return result}},Err(_)=>break}}
    assert!(result.contains(needle),"missing {needle}: {result}");result
}
#[test] fn admitted_native_stream_pushes_changes_with_node_absent_and_fences_account_changes() {
    let root=std::env::temp_dir().join(format!("astra132-http-{}",std::process::id()));fs::create_dir_all(&root).unwrap();
    let file=root.join("settings.json");let broker=StateNotifications::start(vec![WatchSpec::file(file.clone(),vec![0])]).unwrap();
    let jar=Arc::new(SessionCookieJar::new(SessionAuthority::local_owner("astra132-local-session-secret-at-least-32-bytes")));
    let proxy=AuthenticatedProxy::start(ProxyConfig::new("http://127.0.0.1:1","a".repeat(64)).with_state_notifications(Some(broker)),jar.clone()).unwrap();
    let capability=crate::proxy::host_capability_for_origin(proxy.origin()).unwrap();
    let mut denied=request(proxy.origin(),"GET",None,"");through(&mut denied,"403 Forbidden");
    let mut denied=request(proxy.origin(),"GET",Some(&capability),"Origin: https://untrusted.invalid\r\n");through(&mut denied,"403 Forbidden");
    let mut denied=request(proxy.origin(),"POST",Some(&capability),"");through(&mut denied,"405 Method Not Allowed");
    let mut stream=request(proxy.origin(),"GET",Some(&capability),"");
    let ready=through(&mut stream,"\"ready\"");assert!(ready.contains("200 OK"));assert!(ready.contains("text/event-stream"));assert!(ready.contains("no-store"));
    fs::write(&file,b"changed").unwrap();let change=through(&mut stream,"\"change\"");assert!(change.contains("settings"));assert!(!change.contains(&root.to_string_lossy().into_owned()));
    jar.adopt("different-private-session",None);
    // Session changes close the old stream; they never retarget its observation.
    // The stream looks at the session when it wakes: on a change, or at the
    // heartbeat (5 s since f4d2680996). A change after the switch must end it
    // at once, without delivering that change to the new session.
    fs::write(&file,b"changed after the switch").unwrap();
    let closed=through(&mut stream,"0\r\n\r\n");assert!(!closed.contains("\"change\""),"{closed}");
    drop(proxy);fs::remove_dir_all(root).unwrap();
}
#[test] fn flag_off_never_serves_a_native_notification_channel() {
    let proxy=AuthenticatedProxy::start(ProxyConfig::new("http://127.0.0.1:1","a".repeat(64)),Arc::new(SessionCookieJar::new(SessionAuthority::local_owner("astra132-local-session-secret-at-least-32-bytes")))).unwrap();
    let credential=crate::proxy::host_capability_for_origin(proxy.origin()).unwrap();let mut socket=request(proxy.origin(),"GET",Some(&credential),"");through(&mut socket,"404 Not Found");
}
