use super::*;
use std::io::{Read, Write};
use std::net::TcpListener as StdListener;
use serde_json::{json, Value};
use crate::commands::authorities::update::{UpdateAuthorityImpl, UpdateConfig};

fn socket_request(proxy: &AuthenticatedProxy, body: &[u8], signature: Option<&str>, extra: &str) -> (u16,Value) {
    socket_request_to(proxy.origin(),body,signature,extra)
}
fn socket_request_to(origin: &str, body: &[u8], signature: Option<&str>, extra: &str) -> (u16,Value) {
    let origin=url::Url::parse(origin).unwrap();let mut stream=std::net::TcpStream::connect((origin.host_str().unwrap(),origin.port().unwrap())).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let signature=signature.map(|s|format!("x-codevalanche-backend-signature: {s}\r\n")).unwrap_or_default();
    let header=format!("POST {CALLBACK_PATH} HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{signature}{extra}\r\n",origin.host_str().unwrap(),origin.port().unwrap(),body.len());
    stream.write_all(header.as_bytes()).unwrap();stream.write_all(body).unwrap();let mut answer=String::new();stream.read_to_string(&mut answer).unwrap();
    let (head,body)=answer.split_once("\r\n\r\n").unwrap();let status=head.split_whitespace().nth(1).unwrap().parse().unwrap();(status,serde_json::from_str(body).unwrap())
}
fn sign(bootstrap:&Value,body:&[u8])->String {
    let key=bootstrap["capability"].as_str().unwrap();let key=(0..64).step_by(2).map(|i|u8::from_str_radix(&key[i..i+2],16).unwrap()).collect::<Vec<_>>();
    let mut mac=Hmac::<Sha256>::new_from_slice(&key).unwrap();mac.update(b"codevalanche-backend-lifecycle-v1\0");mac.update(body);mac.finalize().into_bytes().iter().map(|b|format!("{b:02x}")).collect()
}
fn request(bootstrap:&Value)->Vec<u8> {serde_json::to_vec(&json!({"action":"operation","request":{"protocolVersion":1,"generation":bootstrap["sidecarGeneration"],"operationId":"socket-op","sequence":0,"command":{"method":"reserve","scope":{"tenantId":"synthetic","userId":"synthetic","workspaceId":"synthetic","conversationId":"default","origin":"queue","admissionRequestId":"socket-request","requestSha256":"a".repeat(64)}}}})).unwrap()}
fn fixture()->(StdListener,AuthenticatedProxy,Arc<BackendLifecycleControl>,Value) {
    let upstream=StdListener::bind("127.0.0.1:0").unwrap();upstream.set_nonblocking(true).unwrap();
    let proxy=AuthenticatedProxy::start(ProxyConfig::new(format!("http://{}",upstream.local_addr().unwrap()),"synthetic-launch"),Arc::new(SessionCookieJar::new(cookies::SessionAuthority::Accounts))).unwrap();
    let control=Arc::new(BackendLifecycleControl::new(Arc::new(UpdateAuthorityImpl::new(UpdateConfig {proxy_origin:proxy.origin().into(),user_data_path:Default::default(),current_version:"fixture".into(),handoff:None}))));
    register_backend_lifecycle(proxy.origin(),&control).unwrap();let bootstrap=control.rotate_generation(proxy.origin()).unwrap();(upstream,proxy,control,bootstrap)
}
#[test]
fn u05_real_proxy_private_callback_never_forwards_and_replays_exactly() {
    let (upstream,proxy,_control,bootstrap)=fixture();let body=request(&bootstrap);let signature=sign(&bootstrap,&body);
    let accepted=socket_request(&proxy,&body,Some(&signature),"");assert_eq!(accepted.0,200);assert_eq!(accepted.1["ok"],true);
    assert_eq!(socket_request(&proxy,&body,Some(&signature),""),accepted);
    assert!(matches!(upstream.accept(),Err(error) if error.kind()==std::io::ErrorKind::WouldBlock));
}
#[test]
fn u05_real_proxy_rejects_host_cookie_browser_and_old_generation_credentials() {
    let (_upstream,proxy,control,bootstrap)=fixture();let body=request(&bootstrap);let signature=sign(&bootstrap,&body);
    for extra in ["Origin: http://127.0.0.1\r\n","Cookie: fixture=value\r\n","x-codevalanche-proxy-host-capability: fixture\r\n","x-codevalanche-desktop-launch-token: synthetic-launch\r\n"] {
        assert_eq!(socket_request(&proxy,&body,Some(&signature),extra).0,403);
    }
    assert_eq!(socket_request(&proxy,&body,None,"").0,403);control.rotate_generation(proxy.origin()).unwrap();
    assert_eq!(socket_request(&proxy,&body,Some(&signature),"").0,403);
}
#[test]
fn u05_real_proxy_refuses_callback_before_native_registration() {
    let upstream=StdListener::bind("127.0.0.1:0").unwrap();upstream.set_nonblocking(true).unwrap();
    let proxy=AuthenticatedProxy::start(ProxyConfig::new(format!("http://{}",upstream.local_addr().unwrap()),"synthetic-launch"),Arc::new(SessionCookieJar::new(cookies::SessionAuthority::Accounts))).unwrap();
    assert_eq!(socket_request(&proxy,b"{}",None,"").0,503);
    assert!(matches!(upstream.accept(),Err(error) if error.kind()==std::io::ErrorKind::WouldBlock));
}
/// The output lane through the real private callback: while the shell holds an
/// output poll waiting, the same run's write and another callback are served
/// at once (their own lane, a free permit), and the waiting poll wakes on the echo.
#[cfg(windows)]
#[test]
fn u05_real_proxy_waiting_output_poll_never_holds_back_a_write_or_another_callback() {
    use std::time::Instant;
    let (_upstream,proxy,_control,bootstrap)=fixture();let origin=proxy.origin().to_owned();
    let send=|body:&Value|{let bytes=serde_json::to_vec(body).unwrap();let signature=sign(&bootstrap,&bytes);let started=Instant::now();let answer=socket_request_to(&origin,&bytes,Some(&signature),"");(answer,started.elapsed())};
    let generation=bootstrap["sidecarGeneration"].as_str().unwrap().to_owned();
    let reserved=send(&serde_json::from_slice(&request(&bootstrap)).unwrap()).0;assert_eq!(reserved.0,200,"{}",reserved.1);
    let permit=reserved.1["permitNonce"].as_str().unwrap().to_owned();
    let operation=|sequence:u64,command:Value|json!({"action":"operation","request":{"protocolVersion":1,"generation":generation,"operationId":"socket-op","sequence":sequence,"command":command}});
    assert_eq!(send(&operation(1,json!({"method":"bindDurableRun","permitNonce":permit,"runId":"run","journalLogId":"journal"}))).0.0,200);
    assert_eq!(send(&operation(2,json!({"method":"phase","permitNonce":permit,"phase":"executing"}))).0.0,200);
    let node=std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|p|p.join("node.exe")).find(|p|p.is_file()).unwrap();
    let spawned=send(&json!({"action":"spawnProcess","request":{"generation":generation,"operationId":"socket-op","permitNonce":permit,"runId":"run","requestSha256":"a".repeat(64),
        "attemptId":uuid::Uuid::new_v4(),"executable":node,"args":["-e","process.stdin.on('data',b=>process.stdout.write(b))"],"cwd":std::env::temp_dir(),
        "env":{"SystemRoot":std::env::var("SystemRoot").unwrap()}}})).0;
    assert_eq!(spawned.0,200,"{}",spawned.1);
    assert_eq!(spawned.1["outputWaitMaxMs"],crate::commands::authorities::backend_owned_process::OUTPUT_WAIT_MAX_MS,"the shell advertises the output lane");
    let identity=spawned.1["processIdentity"].clone();
    let io=|sequence:u64,command:Value,output:bool|{let mut request=json!({"generation":generation,"operationId":"socket-op","permitNonce":permit,"processIdentity":identity,"sequence":sequence,"command":command});
        if output {request["lane"]=json!("output");}json!({"action":"processIo","request":request})};
    let echoed=|answer:&Value|answer["chunks"].as_array().unwrap().iter().filter_map(|chunk|chunk["data"].as_str())
        .map(|data|String::from_utf8(base64::Engine::decode(&base64::engine::general_purpose::STANDARD,data).unwrap()).unwrap()).collect::<String>();
    let write=|sequence:u64,text:&str|io(sequence,json!({"kind":"write","dataBase64":base64::Engine::encode(&base64::engine::general_purpose::STANDARD,text)}),false);
    assert_eq!(send(&write(0,"warm\n")).0.1["ok"],true);
    let (mut output,mut seen,deadline)=(0u64,String::new(),Instant::now()+Duration::from_secs(10));
    while !seen.contains("warm\n") {assert!(Instant::now()<deadline,"the echo child never answered");seen+=&echoed(&send(&io(output,json!({"kind":"poll","waitMs":250}),true)).0.1);output+=1;}
    let waiting=io(output,json!({"kind":"poll","waitMs":250}),true);let waiting_signature=sign(&bootstrap,&serde_json::to_vec(&waiting).unwrap());
    let waiter={let origin=origin.clone();let bytes=serde_json::to_vec(&waiting).unwrap();std::thread::spawn(move||{
        let started=Instant::now();let answer=socket_request_to(&origin,&bytes,Some(&waiting_signature),"");(answer,started.elapsed())})};
    std::thread::sleep(Duration::from_millis(60));
    let ((wrote,_),write_took)=send(&write(1,"ping\n"));
    let ((renewed,_),renew_took)=send(&operation(3,json!({"method":"renew","permitNonce":permit})));
    let ((answered,reply),poll_took)=waiter.join().unwrap();
    eprintln!("through the proxy while a poll waited: write {write_took:?}, another callback {renew_took:?}; the poll woke after {poll_took:?}");
    assert_eq!(wrote,200);assert!(write_took<Duration::from_millis(100),"the write was not held behind the waiting poll: {write_took:?}");
    assert_ne!(renewed,503,"another callback found a free permit");assert!(renew_took<Duration::from_millis(100),"{renew_took:?}");
    assert_eq!(answered,200,"{reply}");assert_eq!(echoed(&reply),"ping\n");assert_eq!(reply["waitExpired"],false);
    assert!(poll_took<Duration::from_millis(250),"woken by the echo, not by the deadline: {poll_took:?}");
    let stopped=send(&json!({"action":"cancelProcess","request":{"generation":generation,"targetGeneration":generation,"operationId":"socket-op","permitNonce":permit,"processIdentity":identity,"cancelOperation":true}})).0;
    assert_eq!(stopped.1["contained"],true,"{}",stopped.1);
}
