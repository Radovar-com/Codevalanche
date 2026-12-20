use super::*;
use std::io::{Read,Write};

fn configured_control() -> (Arc<BackendLifecycleControl>, String, std::net::TcpListener) {
    let listener=std::net::TcpListener::bind("127.0.0.1:0").unwrap();let origin=format!("http://127.0.0.1:{}",listener.local_addr().unwrap().port());let c=Arc::new(control());
    c.configure_prompt_queue_wake(origin.clone(),"synthetic-launch-token".into(),"synthetic-admission-secret".into(),Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts)));
    (c,origin,listener)
}

#[test]
fn r2_native_control_refuses_stopped_or_replaced_private_get_context() {
    for stop in [true,false] {
        let (c,origin,listener)=configured_control();let weak=Arc::downgrade(&c);
        let server=std::thread::spawn(move||{let (mut socket,_)=listener.accept().unwrap();let mut bytes=[0u8;4096];assert!(socket.read(&mut bytes).unwrap()>0,"client must send request bytes before the fixture replies");let c=weak.upgrade().unwrap();if stop {c.stop();}else{c.configure_prompt_queue_wake(origin,"synthetic-launch-token".into(),"synthetic-admission-secret".into(),Arc::new(crate::proxy::cookies::SessionCookieJar::new(crate::proxy::cookies::SessionAuthority::Accounts)));}let body=r#"{"schema":"codevalanche.update-idle@1","status":"idle","liveWorkers":0,"unknownWorkers":0,"runnableQueues":0,"pausedQueues":0,"unknownSources":0}"#;write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",body.len(),body).unwrap();});
        assert_eq!(c.observe_update_idle(),Err("update_activity_unavailable"));server.join().unwrap();
    }
}

#[test]
fn r2_native_control_reads_actual_authenticated_private_get_without_account_cookie() {
    let (c,_,listener)=configured_control();let server=std::thread::spawn(move||{let (mut socket,_)=listener.accept().unwrap();let mut bytes=[0u8;4096];let n=socket.read(&mut bytes).unwrap();let request=String::from_utf8_lossy(&bytes[..n]);assert!(request.starts_with("GET /api/codevalanche-desktop/update/idle HTTP/1.1"));assert!(!request.to_ascii_lowercase().contains("cookie:"));write!(socket,"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{{\"ok\":true}}").unwrap();});
    assert_eq!(c.observe_update_idle().unwrap(),json!({"ok":true}));server.join().unwrap();
}
