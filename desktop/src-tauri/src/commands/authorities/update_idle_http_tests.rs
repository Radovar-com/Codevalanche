use super::*;

#[test]
fn r2_private_get_whole_deadline_cannot_be_extended_by_dripping_headers() {
    let listener=TcpListener::bind("127.0.0.1:0").unwrap();let origin=format!("http://127.0.0.1:{}",listener.local_addr().unwrap().port());
    let server=std::thread::spawn(move||{let (mut socket,_)=listener.accept().unwrap();let mut buffer=[0;4096];assert!(socket.read(&mut buffer).unwrap()>0,"client must send request bytes before the fixture replies");for byte in b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}" {if socket.write_all(&[*byte]).is_err(){break;}std::thread::sleep(Duration::from_millis(10));}});
    let started=std::time::Instant::now();let answer=request_private_get_json(&origin,"/api/codevalanche-desktop/update/idle","synthetic-launch-token","synthetic-admission-secret",Some(Duration::from_millis(100)));
    assert!(answer.is_err(),"late census was accepted");assert!(started.elapsed()<Duration::from_millis(300),"whole census deadline was extended");server.join().unwrap();
}

#[test]
fn r2_private_get_uses_both_native_factors_and_no_browser_credentials() {
    let (origin, server)=serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{\"ok\":true}");
    let response=request_private_get_json(&origin,"/api/codevalanche-desktop/update/idle","synthetic-launch-token","synthetic-admission-secret",Some(Duration::from_secs(1))).unwrap();
    assert_eq!(response.status,200);
    let request=server.join().unwrap().to_ascii_lowercase();
    assert!(request.starts_with("get /api/codevalanche-desktop/update/idle http/1.1\r\n"));
    assert!(request.contains("x-codevalanche-desktop-launch-token: synthetic-launch-token\r\n"));
    assert!(request.contains(&format!("{}: synthetic-admission-secret\r\n",crate::proxy::policy::ADMISSION_HEADER)));
    for forbidden in ["cookie:","authorization:","origin:","referer:","content-type:"] {assert!(!request.contains(forbidden),"{forbidden}");}
    assert!(request.ends_with("\r\n\r\n"));
}

#[test]
fn r2_private_get_rejects_missing_factors_and_header_forgery_before_connect() {
    let listener=TcpListener::bind("127.0.0.1:0").unwrap();listener.set_nonblocking(true).unwrap();let origin=format!("http://127.0.0.1:{}",listener.local_addr().unwrap().port());
    for (launch,admission) in [("","synthetic-admission-secret"),("synthetic-launch-token",""),("synthetic-launch-token\r\nCookie: stolen","synthetic-admission-secret"),("synthetic-launch-token","synthetic-admission-secret\r\nOrigin: browser")] {
        assert!(request_private_get_json(&origin,"/api/codevalanche-desktop/update/idle",launch,admission,Some(Duration::from_millis(50))).is_err());
        assert_eq!(listener.accept().unwrap_err().kind(),std::io::ErrorKind::WouldBlock);
    }
}
