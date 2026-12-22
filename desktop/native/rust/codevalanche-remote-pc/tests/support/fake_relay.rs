//! A fake companion relay worker on ws://127.0.0.1 that FORWARDS between the
//! real desktop transport (the composed bridge) and the phone role (this
//! crate), with the worker's rules from `cloudflare/companion/worker.mjs`:
//! route-token authentication for both roles, device registration and
//! revocation by the desktop, opaque frames only, per-direction sequence
//! tombstones, a replaced or revoked phone socket closed with 4001, and any
//! refused message closing the sender with 1008. It holds no keys and sees
//! no plaintext.
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use codevalanche_phone_bridge::relay::crypto;
use codevalanche_phone_bridge::relay::ws;
use serde_json::{json, Value};
use tokio::sync::mpsc;

enum Out {
    Text(String),
    Close(u16, &'static str),
}

struct Device {
    epoch: u64,
    key_kind: String,
    token_hash: String,
    active: bool,
    expires: Option<u64>,
    up: u64,
    down: u64,
}

#[derive(Default)]
struct Room {
    room_id: Option<String>,
    desktop: Option<(usize, mpsc::UnboundedSender<Out>)>,
    phones: HashMap<String, (usize, mpsc::UnboundedSender<Out>)>,
    devices: HashMap<String, Device>,
}

#[derive(Default)]
pub struct FakeRelay {
    room: Mutex<Room>,
    next_socket: AtomicUsize,
    /// Opaque frames forwarded phone → desktop.
    pub phone_frames: AtomicUsize,
    /// Phone sockets that authenticated, by key kind.
    pub phone_logins: Mutex<Vec<String>>,
}

fn now_ms() -> u64 {
    codevalanche_phone_bridge::audit::now_ms()
}

enum Role {
    Pending,
    Desktop,
    Phone(String),
}

impl FakeRelay {
    /// Listen on 127.0.0.1; returns the relay and its `ws://127.0.0.1:port` origin.
    pub async fn start() -> (Arc<FakeRelay>, String) {
        let relay = Arc::new(FakeRelay::default());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("ws://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let me = Arc::clone(&relay);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let me = Arc::clone(&me);
                tokio::spawn(async move { me.serve(stream).await });
            }
        });
        (relay, origin)
    }

    /// Is a key of this kind registered and active (the desktop enrolled it)?
    pub fn has_active(&self, key_kind: &str) -> bool {
        self.room.lock().unwrap().devices.values().any(|device| device.active && device.key_kind == key_kind)
    }

    pub fn desktop_connected(&self) -> bool {
        self.room.lock().unwrap().desktop.is_some()
    }

    async fn serve(self: Arc<Self>, stream: tokio::net::TcpStream) {
        let Ok((path, _, (mut reader, mut writer))) = ws::accept(stream).await else { return };
        let Some(room_id) = path.strip_prefix("/v1/companion-relay/").map(str::to_owned) else { return };
        {
            let mut room = self.room.lock().unwrap();
            if room.room_id.get_or_insert_with(|| room_id.clone()) != &room_id {
                return;
            }
        }
        let socket = self.next_socket.fetch_add(1, Ordering::SeqCst);
        let (tx, mut rx) = mpsc::unbounded_channel::<Out>();
        let writer_task = tokio::spawn(async move {
            while let Some(out) = rx.recv().await {
                match out {
                    Out::Text(text) => {
                        if writer.send_text(&text).await.is_err() {
                            break;
                        }
                    }
                    Out::Close(code, reason) => {
                        let _ = writer.close_with(code, reason).await;
                        break;
                    }
                }
            }
        });
        let mut role = Role::Pending;
        while let Ok(Some(message)) = reader.next().await {
            let ws::WsMessage::Text(text) = message else { continue };
            if text == "ping" {
                let _ = tx.send(Out::Text("pong".into()));
                continue;
            }
            if self.handle(&room_id, socket, &tx, &mut role, &text).is_err() {
                let _ = tx.send(Out::Close(1008, "relay_message_refused"));
                break;
            }
        }
        let mut room = self.room.lock().unwrap();
        match role {
            Role::Desktop if room.desktop.as_ref().is_some_and(|(id, _)| *id == socket) => room.desktop = None,
            Role::Phone(device) if room.phones.get(&device).is_some_and(|(id, _)| *id == socket) => {
                room.phones.remove(&device);
            }
            _ => {}
        }
        drop(room);
        writer_task.abort();
    }

    fn handle(&self, room_id: &str, socket: usize, tx: &mpsc::UnboundedSender<Out>, role: &mut Role, text: &str) -> Result<(), ()> {
        let message: Value = serde_json::from_str(text).map_err(|_| ())?;
        let mut room = self.room.lock().unwrap();
        match (message["type"].as_str().ok_or(())?, &*role) {
            ("authenticate", Role::Pending) => {
                let token = message["routeToken"].as_str().ok_or(())?;
                match message["role"].as_str() {
                    Some("desktop") => {
                        if let Some((_, old)) = room.desktop.replace((socket, tx.clone())) {
                            let _ = old.send(Out::Close(4001, "replaced_or_revoked"));
                        }
                        *role = Role::Desktop;
                        let devices: Vec<Value> = room
                            .devices
                            .iter()
                            .map(|(id, d)| json!({ "deviceId": id, "epoch": d.epoch, "keyKind": d.key_kind, "nextSendSequence": d.down + 1 }))
                            .collect();
                        let _ = tx.send(Out::Text(json!({ "type": "ready", "role": "desktop", "roomId": room_id, "devices": devices }).to_string()));
                    }
                    Some("phone") => {
                        let device_id = message["deviceId"].as_str().ok_or(())?.to_owned();
                        let device = room.devices.get(&device_id).ok_or(())?;
                        if !device.active || device.token_hash != crypto::token_hash(token) || device.expires.is_some_and(|at| at <= now_ms()) {
                            return Err(());
                        }
                        let ready = json!({
                            "type": "ready", "role": "phone", "roomId": room_id, "deviceId": device_id,
                            "epoch": device.epoch, "keyKind": device.key_kind, "nextSendSequence": device.up + 1,
                        });
                        self.phone_logins.lock().unwrap().push(device.key_kind.clone());
                        if let Some((_, old)) = room.phones.insert(device_id.clone(), (socket, tx.clone())) {
                            let _ = old.send(Out::Close(4001, "replaced_or_revoked"));
                        }
                        *role = Role::Phone(device_id);
                        let _ = tx.send(Out::Text(ready.to_string()));
                    }
                    _ => return Err(()),
                }
            }
            ("device.register", Role::Desktop) => {
                let device_id = message["deviceId"].as_str().ok_or(())?.to_owned();
                let epoch = message["epoch"].as_u64().ok_or(())?;
                let key_kind = message["keyKind"].as_str().ok_or(())?.to_owned();
                let token_hash = message["routeTokenHash"].as_str().ok_or(())?.to_owned();
                let expires = message.get("expiresAtMs").and_then(Value::as_u64);
                if key_kind == "pair" && !expires.is_some_and(|at| at > now_ms() && at <= now_ms() + 300_000) {
                    return Err(());
                }
                let fresh = room.devices.get(&device_id).is_none_or(|old| epoch > old.epoch);
                if fresh {
                    room.devices.insert(device_id.clone(), Device { epoch, key_kind, token_hash, active: true, expires, up: 0, down: 0 });
                    if let Some((_, phone)) = room.phones.remove(&device_id) {
                        let _ = phone.send(Out::Close(4001, "replaced_or_revoked"));
                    }
                }
                let device = &room.devices[&device_id];
                let reply = json!({ "type": "registered", "controlId": message["controlId"], "device": {
                    "deviceId": device_id, "epoch": device.epoch, "keyKind": device.key_kind, "nextSendSequence": device.down + 1,
                } });
                let _ = tx.send(Out::Text(reply.to_string()));
            }
            ("device.revoke", Role::Desktop) => {
                let device_id = message["deviceId"].as_str().ok_or(())?.to_owned();
                if let Some(device) = room.devices.get_mut(&device_id) {
                    device.active = false;
                }
                if let Some((_, phone)) = room.phones.remove(&device_id) {
                    let _ = phone.send(Out::Close(4001, "replaced_or_revoked"));
                }
                let reply = json!({ "type": "revoked", "controlId": message["controlId"], "deviceId": device_id, "epoch": message["epoch"] });
                let _ = tx.send(Out::Text(reply.to_string()));
            }
            ("opaque", Role::Desktop | Role::Phone(_)) => {
                let from_phone = matches!(role, Role::Phone(_));
                let direction = if from_phone { "phone_to_desktop" } else { "desktop_to_phone" };
                let device_id = message["deviceId"].as_str().ok_or(())?.to_owned();
                let frame_id = message["frameId"].as_str().ok_or(())?;
                let uuid_v4 = frame_id.len() == 36 && frame_id.as_bytes()[14] == b'4' && matches!(frame_id.as_bytes()[19], b'8' | b'9' | b'a' | b'b');
                if message["direction"] != direction
                    || message["roomId"] != room_id
                    || !uuid_v4
                    || message["nonce"].as_str().is_none_or(|nonce| nonce.len() != 16)
                    || matches!(role, Role::Phone(own) if *own != device_id)
                {
                    return Err(());
                }
                let sequence = message["sequence"].as_u64().ok_or(())?;
                let device = room.devices.get(&device_id).ok_or(())?;
                let column = if from_phone { device.up } else { device.down };
                if !device.active || Some(device.epoch) != message["epoch"].as_u64() || sequence <= column {
                    return Err(());
                }
                let target = if from_phone { room.desktop.as_ref().map(|(_, tx)| tx.clone()) } else { room.phones.get(&device_id).map(|(_, tx)| tx.clone()) };
                let target = target.ok_or(())?;
                let device = room.devices.get_mut(&device_id).unwrap();
                if from_phone {
                    device.up = sequence;
                    self.phone_frames.fetch_add(1, Ordering::SeqCst);
                } else {
                    device.down = sequence;
                }
                let _ = target.send(Out::Text(text.to_owned()));
            }
            _ => return Err(()),
        }
        Ok(())
    }
}
