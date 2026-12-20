use super::*;
use std::{io::{Read,Write},net::TcpListener,sync::mpsc};
#[test]
fn governed_native_http_aborts_headers_and_idle_body_without_waiting_for_deadline(){
 for body in [false,true]{
  let listener=TcpListener::bind("127.0.0.1:0").unwrap();let address=listener.local_addr().unwrap();let(ready,ready_rx)=mpsc::channel();let(release,release_rx)=mpsc::channel();
  let server=std::thread::spawn(move||{let(mut socket,_)=listener.accept().unwrap();socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();let mut headers=vec![];let mut byte=[0];while !headers.ends_with(b"\r\n\r\n"){if socket.read(&mut byte).unwrap_or(0)==0{return;}headers.push(byte[0]);}if body{socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10000\r\nConnection: close\r\n\r\np").unwrap();socket.flush().unwrap();}ready.send(()).unwrap();let _=release_rx.recv_timeout(Duration::from_secs(3));if !body{let _=socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");}});
  let cancel=Cancellation::new();let signal=cancel.clone();let(done,done_rx)=mpsc::channel();let(reading,reading_rx)=mpsc::channel();
  let request=std::thread::spawn(move||{let transport=NativeTransport::new().unwrap();let response=transport.stream_cancellable(HttpRequest{method:"GET".into(),url:format!("http://{address}/client"),headers:BTreeMap::new(),body:vec![],timeout_ms:3000,max_bytes:10000,purpose:"loopback_identity"},signal.clone());let cancelled=match response{Err(TransportError::Cancelled)=>true,Err(_)=>false,Ok(mut response)=>{let _=reading.send(());let mut bytes=vec![];response.reader.read_to_end(&mut bytes).is_err()&&signal.is_cancelled()}};done.send(cancelled).unwrap();});
  ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();if body{reading_rx.recv_timeout(Duration::from_secs(3)).unwrap();}cancel.cancel();let result=done_rx.recv_timeout(Duration::from_millis(500));let _=release.send(());request.join().unwrap();server.join().unwrap();assert_eq!(result.unwrap_or(false),true,"cancelled I/O must settle while peer is still blocked");
 }
}
