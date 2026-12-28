//! The emulator's gRPC control channel (`codevalancheAndroidGrpc.ts`): plain
//! HTTP/2 to 127.0.0.1, a bearer token, one length-prefixed protobuf message per
//! frame, the message layout read from the proto file the emulator ships.
use super::{
    contracts::{Failure, Frame, Result},
    deps::{Cancel, Grpc},
    proto::{self, Schema},
};
use base64::Engine as _;
use bytes::Bytes;
use serde_json::{Map, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{net::TcpStream, runtime::Runtime};

pub(crate) const MAX_FRAME_DIMENSION: u32 = 8192;
const MAX_MESSAGE: usize = 16 * 1024 * 1024;
const SERVICE: &str = "android.emulation.control.EmulatorController";
const PACKAGE: &str = "android.emulation.control";
const ALLOWED: [&str; 7] = ["getScreenshot", "streamScreenshot", "sendTouch", "sendKey", "setClipboard", "setPhysicalModel", "setVmState"];

fn transport() -> Failure {
    Failure::new("transport")
}

/// `frameFromMessage`.
fn frame_from(message: &Map<String, Value>) -> Result<Frame> {
    let format = message.get("format").and_then(Value::as_object);
    let pick = |name: &str| format.and_then(|f| f.get(name)).or_else(|| message.get(name)).and_then(Value::as_f64);
    let (Some(width), Some(height)) = (pick("width"), pick("height")) else { return Err(transport()) };
    let image = message.get("image").and_then(Value::as_str).and_then(|text| base64::engine::general_purpose::STANDARD.decode(text).ok());
    let Some(image) = image.filter(|image| !image.is_empty() && image.len() <= MAX_MESSAGE && image.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) else { return Err(transport()) };
    let valid = |v: f64| v.fract() == 0.0 && (1.0..=f64::from(MAX_FRAME_DIMENSION)).contains(&v);
    if !valid(width) || !valid(height) {
        return Err(transport());
    }
    Ok(Frame {
        width: width as u32,
        height: height as u32,
        data_base64: base64::engine::general_purpose::STANDARD.encode(&image),
        sequence: message.get("seq").and_then(Value::as_u64).unwrap_or(0),
    })
}

pub struct Wire {
    runtime: Runtime,
    schema: Schema,
    port: u32,
    token: String,
    session: Mutex<Option<h2::client::SendRequest<Bytes>>>,
    driver: Mutex<Option<tokio::task::JoinHandle<()>>>,
    closed: AtomicBool,
}

/// `createAndroidGrpc`: the checks Node makes before it connects.
pub fn connect(port: u32, token: &str, proto_path: &Path) -> Result<Arc<dyn Grpc>> {
    if token.is_empty() || token.contains(['\r', '\n']) {
        return Err(Failure::new("token"));
    }
    if !(1024..=65535).contains(&port) {
        return Err(Failure::new("ports"));
    }
    let text = std::fs::read_to_string(proto_path).map_err(|_| Failure::Other)?;
    let schema = Schema::parse(&text).map_err(|_| Failure::Other)?;
    if schema.method(PACKAGE, "getScreenshot").is_none() {
        return Err(Failure::Other);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().map_err(|_| Failure::Other)?;
    Ok(Arc::new(Wire { runtime, schema, port, token: token.to_owned(), session: Mutex::new(None), driver: Mutex::new(None), closed: AtomicBool::new(false) }))
}

impl Wire {
    /// Node's `http2.connect` is lazy and its errors are swallowed; the first request reports them.
    async fn sender(&self) -> Result<h2::client::SendRequest<Bytes>> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(transport());
        }
        let existing = self.session.lock().unwrap().clone();
        let sender = match existing {
            Some(sender) => sender,
            None => {
                let tcp = TcpStream::connect(("127.0.0.1", self.port as u16)).await.map_err(|_| transport())?;
                let (sender, connection) = h2::client::handshake(tcp).await.map_err(|_| transport())?;
                let task = tokio::spawn(async move {
                    let _ = connection.await;
                });
                *self.driver.lock().unwrap() = Some(task);
                *self.session.lock().unwrap() = Some(sender.clone());
                sender
            }
        };
        sender.ready().await.map_err(|_| {
            self.closed.store(true, Ordering::SeqCst);
            transport()
        })
    }

    /// `call`: `receive` is Node's streaming callback; without it the call is unary with a 10 s idle limit.
    fn rpc(&self, name: &str, request: &Value, cancel: Option<&Cancel>, mut receive: Option<&mut dyn FnMut(&Map<String, Value>) -> Result<()>>) -> Result<Map<String, Value>> {
        if cancel.is_some_and(Cancel::is_set) || self.closed.load(Ordering::SeqCst) {
            return Err(transport());
        }
        if !ALLOWED.contains(&name) {
            return Err(Failure::new("input"));
        }
        let Some((request_type, response_type)) = self.schema.method(PACKAGE, name) else { return Err(Failure::new("input")) };
        if !proto::verify(&self.schema, &request_type, request) {
            return Err(Failure::new("input"));
        }
        let payload = proto::encode(&self.schema, &request_type, request);
        let mut framed = vec![0u8; 5];
        framed[1..5].copy_from_slice(&(payload.len() as u32).to_be_bytes());
        framed.extend_from_slice(&payload);
        let unary = receive.is_none();
        let path = format!("/{SERVICE}/{name}");
        let authority = format!("127.0.0.1:{}", self.port);
        let built = {
            let mut builder = http::Request::builder().method("POST").uri(format!("http://{authority}{path}")).header("content-type", "application/grpc").header("te", "trailers").header("authorization", format!("Bearer {}", self.token));
            if unary {
                builder = builder.header("grpc-timeout", "10000m");
            }
            builder.body(()).map_err(|_| Failure::Other)?
        };
        self.runtime.block_on(async {
            let mut sender = match self.sender().await {
                Ok(sender) => sender,
                Err(failure) => return Err(failure),
            };
            let (response, mut upload) = match sender.send_request(built, false) {
                Ok(pair) => pair,
                Err(_) => return Err(transport()),
            };
            if upload.send_data(Bytes::from(framed), true).is_err() {
                return Err(transport());
            }
            let mut last = Map::new();
            let mut watch = tokio::time::interval(Duration::from_millis(10));
            let mut idle = tokio::time::Instant::now();
            let aborted = || cancel.is_some_and(Cancel::is_set);
            // Headers.
            let mut response = response;
            let parts = loop {
                tokio::select! {
                    result = &mut response => match result {
                        Ok(parts) => break parts,
                        Err(_) => return Err(transport()),
                    },
                    _ = watch.tick() => {
                        if aborted() || (unary && idle.elapsed() >= Duration::from_secs(10)) {
                            upload.send_reset(h2::Reason::CANCEL);
                            return Err(transport());
                        }
                    }
                }
            };
            idle = tokio::time::Instant::now();
            if parts.status() != 200 {
                return Err(transport());
            }
            let mut status: Option<String> = parts.headers().get("grpc-status").and_then(|v| v.to_str().ok()).map(str::to_owned);
            let mut body = parts.into_body();
            let mut pending: Vec<u8> = Vec::new();
            loop {
                tokio::select! {
                    chunk = body.data() => match chunk {
                        Some(Ok(chunk)) => {
                            idle = tokio::time::Instant::now();
                            let _ = body.flow_control().release_capacity(chunk.len());
                            pending.extend_from_slice(&chunk);
                            loop {
                                if pending.len() < 5 {
                                    break;
                                }
                                let size = u32::from_be_bytes(pending[1..5].try_into().unwrap()) as usize;
                                if pending[0] != 0 || size > MAX_MESSAGE {
                                    return Err(transport());
                                }
                                if pending.len() < size + 5 {
                                    break;
                                }
                                let Ok(message) = proto::decode(&self.schema, &response_type, &pending[5..size + 5]) else { return Err(transport()) };
                                pending.drain(..size + 5);
                                last = message;
                                if let Some(receive) = receive.as_deref_mut() {
                                    if let Err(failure) = receive(&last) {
                                        return Err(failure);
                                    }
                                }
                            }
                            if pending.len() > MAX_MESSAGE + 5 {
                                return Err(transport());
                            }
                        }
                        Some(Err(_)) => return Err(transport()),
                        None => break,
                    },
                    _ = watch.tick() => {
                        if aborted() || (unary && idle.elapsed() >= Duration::from_secs(10)) {
                            return Err(transport());
                        }
                    }
                }
            }
            match body.trailers().await {
                Ok(Some(trailers)) => {
                    status = Some(trailers.get("grpc-status").and_then(|v| v.to_str().ok()).unwrap_or("").to_owned());
                    if status.as_deref() != Some("0") {
                        return Err(if status.as_deref() == Some("16") { Failure::new("token") } else { transport() });
                    }
                }
                Ok(None) => {}
                Err(_) => return Err(transport()),
            }
            if status.as_deref() == Some("0") && pending.is_empty() {
                Ok(last)
            } else {
                Err(transport())
            }
        })
    }
}

impl Grpc for Wire {
    fn call(&self, method: &str, request: &Value, cancel: Option<&Cancel>) -> Result<()> {
        self.rpc(method, request, cancel, None).map(|_| ())
    }
    fn screenshot(&self, cancel: &Cancel) -> Result<Frame> {
        frame_from(&self.rpc("getScreenshot", &Value::Object(Map::new()), Some(cancel), None)?)
    }
    fn stream(&self, receive: &mut dyn FnMut(Frame), cancel: &Cancel) -> Result<()> {
        let mut each = |message: &Map<String, Value>| -> Result<()> {
            if message.get("image").and_then(Value::as_str).is_some_and(|image| !image.is_empty()) {
                receive(frame_from(message)?);
            }
            Ok(())
        };
        self.rpc("streamScreenshot", &Value::Object(Map::new()), Some(cancel), Some(&mut each)).map(|_| ())
    }
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        if let Some(task) = self.driver.lock().unwrap().take() {
            task.abort();
        }
        *self.session.lock().unwrap() = None;
    }
}
