//! Replays tests/fixtures/fn7-l7d/android-wire-node.json (the retired android-wire oracle):
//! Node's control channel spoke gRPC to a scripted emulator; the native one must send the same
//! requests and make the same of every answer. The emulator here is an HTTP/2 server on this machine.
use bytes::Bytes;
use codevalanche_device_preview::android::{
    contracts::Frame,
    deps::{Cancel, Grpc},
    wire,
};
use serde_json::{json, Map, Value};
use std::sync::{mpsc, Arc, Mutex};

const FIXTURE: &str = include_str!("../../../../../tests/fixtures/fn7-l7d/android-wire-node.json");

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
}

fn shown(frame: &Frame) -> Value {
    json!({"width": frame.width, "height": frame.height, "dataBase64": frame.data_base64, "sequence": frame.sequence})
}

/// The emulator: what it answers next, what it was asked, and a word for each request it has read.
struct Emulator {
    port: u32,
    script: Arc<Mutex<Value>>,
    asked: Arc<Mutex<Vec<Value>>>,
    read: Mutex<mpsc::Receiver<()>>,
    _runtime: tokio::runtime::Runtime,
}
impl Emulator {
    fn new() -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let listener = runtime.block_on(tokio::net::TcpListener::bind("127.0.0.1:0")).unwrap();
        let port = u32::from(listener.local_addr().unwrap().port());
        let (script, asked): (Arc<Mutex<Value>>, Arc<Mutex<Vec<Value>>>) = Default::default();
        let (told, read) = mpsc::channel();
        let (answers, log) = (script.clone(), asked.clone());
        runtime.spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let (answers, log, told) = (answers.clone(), log.clone(), told.clone());
                tokio::spawn(async move {
                    let Ok(mut connection) = h2::server::handshake(socket).await else { return };
                    while let Some(Ok((request, reply))) = connection.accept().await {
                        tokio::spawn(answer(request, reply, answers.clone(), log.clone(), told.clone()));
                    }
                });
            }
        });
        Self { port, script, asked, read: Mutex::new(read), _runtime: runtime }
    }
}
async fn answer(request: http::Request<h2::RecvStream>, mut reply: h2::server::SendResponse<Bytes>, script: Arc<Mutex<Value>>, asked: Arc<Mutex<Vec<Value>>>, told: mpsc::Sender<()>) {
    let mut headers = Map::from_iter([
        (":method".to_owned(), json!(request.method().as_str())),
        (":path".to_owned(), json!(request.uri().path())),
        (":scheme".to_owned(), json!(request.uri().scheme_str())),
    ]);
    for (name, value) in request.headers() {
        headers.insert(name.to_string(), json!(value.to_str().unwrap()));
    }
    let mut stream = request.into_body();
    let mut body = Vec::new();
    while let Some(Ok(chunk)) = stream.data().await {
        let _ = stream.flow_control().release_capacity(chunk.len());
        body.extend_from_slice(&chunk);
    }
    asked.lock().unwrap().push(json!({"headers": headers, "body": hex(&body)}));
    let script = script.lock().unwrap().clone();
    let trailers: http::HeaderMap = script["trailers"].as_object().into_iter().flatten().map(|(k, v)| (k.parse::<http::HeaderName>().unwrap(), v.as_str().unwrap().parse().unwrap())).collect();
    let mut head = http::Response::builder().status(script["status"].as_u64().unwrap_or(200) as u16).header("content-type", "application/grpc");
    let alone = script["trailersOnly"] == true;
    if alone {
        head.headers_mut().unwrap().extend(trailers.clone());
    }
    let sent = reply.send_response(head.body(()).unwrap(), alone);
    let _ = told.send(());
    let Ok(mut out) = sent else { return };
    if alone {
        return;
    }
    let mut frames = Vec::new();
    for message in script["messages"].as_array().into_iter().flatten() {
        let message = unhex(message.as_str().unwrap());
        frames.push(0);
        frames.extend((message.len() as u32).to_be_bytes());
        frames.extend(message);
    }
    frames.extend(unhex(script["raw"].as_str().unwrap_or("")));
    let bare = script["noTrailers"] == true;
    let _ = out.send_data(Bytes::from(frames), bare);
    if script["hang"] == true {
        // The client goes first; until then the call stays open.
        let _ = std::future::poll_fn(|context| out.poll_reset(context)).await;
    } else if !bare {
        let _ = out.send_trailers(trailers);
    }
}

#[test]
fn every_frozen_call_sends_and_reads_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let layout: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn7-l7d/android-proto-node.json")).unwrap();
    let folder = tempfile::tempdir().unwrap();
    let proto = folder.path().join("emulator_controller.proto");
    std::fs::write(&proto, layout["proto"].as_str().unwrap()).unwrap();
    let mut wrong = Vec::new();
    for case in fixture["cases"].as_array().unwrap() {
        let emulator = Emulator::new();
        for row in case["connects"].as_array().unwrap() {
            // A port here is a whole number already: Node's 1.5 has no native spelling.
            let port = match &row["port"] {
                Value::Number(port) => match port.as_u64() { Some(port) => port as u32, None => continue },
                _ => emulator.port,
            };
            let error = wire::connect(port, row["token"].as_str().unwrap(), &proto).err().and_then(|failure| failure.code());
            assert_eq!(json!(error), row["error"], "{row}");
        }
        let silent = case["name"] == "nothing is listening";
        let port = if silent { std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port().into() } else { emulator.port };
        let grpc: Arc<dyn Grpc> = wire::connect(port, "secret-token", &proto).unwrap();
        for step in case["steps"].as_array().unwrap() {
            *emulator.script.lock().unwrap() = step["server"].clone();
            while emulator.read.lock().unwrap().try_recv().is_ok() {}
            let cancel = Cancel::new();
            if step["preAbort"] == true {
                cancel.abort();
            }
            let aborts = step["abortAfterMs"].is_number();
            let mut seen = Vec::new();
            let result = std::thread::scope(|scope| {
                if aborts && step["op"] == "call" {
                    // Node aborted after a while; here it is once the emulator has the request.
                    scope.spawn(|| {
                        emulator.read.lock().unwrap().recv_timeout(std::time::Duration::from_secs(10)).unwrap();
                        cancel.abort();
                    });
                }
                match step["op"].as_str().unwrap() {
                    "call" => grpc.call(step["method"].as_str().unwrap(), &step["request"], Some(&cancel)).map(|()| json!("ok")),
                    "screenshot" => grpc.screenshot(&cancel).map(|frame| shown(&frame)),
                    _ => grpc
                        .stream(
                            &mut |frame| {
                                seen.push(shown(&frame));
                                if aborts {
                                    cancel.abort();
                                }
                            },
                            &cancel,
                        )
                        .map(|()| json!("ok")),
                }
            });
            let mut native = json!({"requests": std::mem::take(&mut *emulator.asked.lock().unwrap())});
            match result {
                Ok(value) => native["ok"] = value,
                Err(failure) => native["error"] = json!(failure.code()),
            }
            if step.get("seen").is_some() {
                native["seen"] = json!(seen);
            }
            let frozen: Map<String, Value> = ["requests", "ok", "error", "seen"].into_iter().filter_map(|name| Some((name.to_owned(), step.get(name)?.clone()))).collect();
            if native != Value::Object(frozen.clone()) {
                wrong.push(format!("{}\n  frozen {}\n  native {native}", case["name"], Value::Object(frozen)));
            }
        }
        grpc.close();
    }
    assert!(wrong.is_empty(), "{} steps differ:\n{}", wrong.len(), wrong.join("\n"));
}
