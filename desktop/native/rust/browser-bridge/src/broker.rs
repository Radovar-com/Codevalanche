use crate::{ipc, wire};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    io,
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{oneshot, Notify},
    time::timeout,
};
use uuid::Uuid;
#[cfg(test)]
mod tests;

type Response = Result<Value, String>;
type Event = dyn Fn(&str, Value) + Send + Sync;
type Profiles = Arc<Mutex<BTreeMap<String, Arc<Profile>>>>;
const DISCONNECTED: &str = "browser_disconnected";
const STOPPED: &str = "stopped";
const INVALID: &str = "invalid_envelope";

struct Profile {
    browser: String,
    queue: Mutex<Queue>,
    notify: Notify,
}
struct Pending {
    id: String,
    reply: mpsc::SyncSender<Response>,
}
#[derive(Default)]
struct Queue {
    closed: bool,
    active: HashMap<String, String>,
    stopped: HashSet<String>,
    pending: HashMap<String, Pending>,
    outbound: VecDeque<(String, Vec<u8>)>,
}

fn identity(value: &Value) -> Result<(&str, &str, &str), String> {
    let field = |key: &str| {
        value[key]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 512)
            .ok_or_else(|| INVALID.to_owned())
    };
    if value["v"] != 1 {
        return Err(INVALID.into());
    }
    Ok((field("session")?, field("token")?, field("id")?))
}

impl Queue {
    fn push(&mut self, env: &Value, reply: mpsc::SyncSender<Response>) -> Result<(), String> {
        if self.closed {
            return Err(DISCONNECTED.into());
        }
        let (session, token, id) = identity(env)?;
        if env["type"] != "command" || !env["action"].is_string() {
            return Err(INVALID.into());
        }
        if self.stopped.contains(token) {
            return Err(STOPPED.into());
        }
        if self.pending.contains_key(session) {
            return Err("busy".into());
        }
        if self.outbound.len() >= 16 || self.pending.len() >= 16 {
            return Err("browser_busy".into());
        }
        let bytes = wire::encode(env).map_err(|_| "message_too_large")?;
        if env["action"] == "start" {
            if self.active.contains_key(session) || self.active.values().any(|t| t == token) {
                return Err("session_already_active".into());
            }
            self.active.insert(session.to_owned(), token.to_owned());
        } else if self.active.get(session).map(String::as_str) != Some(token) {
            return Err("session_not_started".into());
        }
        self.pending.insert(
            session.to_owned(),
            Pending {
                id: id.to_owned(),
                reply,
            },
        );
        self.outbound.push_back((session.to_owned(), bytes));
        Ok(())
    }

    fn stop(&mut self, env: &Value, outgoing: bool) -> Result<(), String> {
        let (session, token, id) = identity(env)?;
        if env["type"] != "stop" {
            return Err(INVALID.into());
        }
        if self.stopped.contains(token) {
            return Ok(());
        }
        if self.active.get(session).is_some_and(|t| t != token)
            || (!outgoing && !self.active.contains_key(session))
        {
            return Err(INVALID.into());
        }
        // Forget unsent work before prioritising the stop. A late reply or a
        // raced caller cannot reopen a cancelled session with the same token.
        self.stopped.insert(token.into());
        self.active.remove(session);
        self.outbound.retain(|(owner, _)| owner != session);
        if let Some(p) = self.pending.remove(session) {
            let _ = p.reply.try_send(Err(STOPPED.into()));
        }
        if outgoing {
            let stop = json!({"v":1,"type":"stop","session":session,"id":id,"token":token});
            self.outbound
                .push_front((session.into(), wire::encode(&stop).map_err(|_| INVALID)?));
        }
        Ok(())
    }

    fn answer(&mut self, env: Value) -> Option<Value> {
        let (session, token, id) = identity(&env).ok()?;
        if self.active.get(session)?.as_str() != token {
            return None;
        }
        if env["type"] == "stop" {
            self.stop(&env, false).ok()?;
            return Some(env);
        }
        if self.pending.get(session)?.id != id {
            return None;
        }
        if env["type"] == "pending" {
            return Some(env);
        }
        if env["type"] == "result" && env["ok"].is_boolean() {
            let waiting = self.pending.remove(session)?;
            let _ = waiting.reply.try_send(Ok(env));
        }
        None
    }
}

struct Lifetime {
    shutdown: Option<oneshot::Sender<()>>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Drop for Lifetime {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        if let Some(worker) = self.worker.take() {
            if worker.thread().id() != std::thread::current().id() {
                let _ = worker.join();
            }
        }
    }
}

#[derive(Clone)]
pub struct ExtensionBroker {
    profiles: Profiles,
    _lifetime: Arc<Lifetime>,
}
impl ExtensionBroker {
    /// Start the OS listener. Event callbacks run on its I/O thread with no
    /// queue lock held. They may call send(), but must not block on request().
    pub fn start(on_event: impl Fn(&str, Value) + Send + Sync + 'static) -> Result<Self, String> {
        let shared = Profiles::default();
        let profiles = shared.clone();
        let event: Arc<Event> = Arc::new(on_event);
        let (ready, rx) = mpsc::sync_channel(1);
        let (shutdown, mut closed) = oneshot::channel();
        let worker = std::thread::Builder::new()
            .name("browser-broker".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                rt.block_on(async move{
                let Ok(mut listener)=ipc::PeerListener::bind() else{return};
                if ready.send(()).is_err(){return}
                let permits=Arc::new(tokio::sync::Semaphore::new(32));
                loop {
                    tokio::select!{
                        _=&mut closed=>break,
                        incoming=listener.accept()=>match incoming{
                            Ok(stream)=>{
                                let Ok(permit)=permits.clone().try_acquire_owned() else{continue};
                                let state=shared.clone();
                                let cb=event.clone();
                                tokio::spawn(async move{
                                    let _permit=permit;
                                    let _=serve(stream,state,cb).await;
                                });
                            }
                            Err(_)=>tokio::time::sleep(Duration::from_millis(100)).await,
                        }
                    }
                }
            });
            })
            .map_err(|_| "broker_unavailable")?;
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|_| "broker_unavailable")?;
        Ok(Self {
            profiles,
            _lifetime: Arc::new(Lifetime {
                shutdown: Some(shutdown),
                worker: Some(worker),
            }),
        })
    }
    pub fn profiles(&self) -> Vec<Value> {
        self.profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(key, p)| json!({"browser":p.browser,"profile":key}))
            .collect()
    }
    pub fn disconnect_browser(&self, browser: &str) {
        let all = self.profiles.lock().unwrap_or_else(|e| e.into_inner());
        for profile in all.values().filter(|p| p.browser == browser) {
            let mut queue = profile.queue.lock().unwrap_or_else(|e| e.into_inner());
            queue.closed = true;
            queue.outbound.clear();
            queue.pending.clear();
            profile.notify.notify_one();
        }
    }
    fn profile(&self, id: &str) -> Result<Arc<Profile>, String> {
        self.profiles
            .lock()
            .map_err(|_| DISCONNECTED)?
            .get(id)
            .cloned()
            .ok_or_else(|| DISCONNECTED.into())
    }
    /// Stop is deliberately independent of any blocked command.
    pub fn send(&self, profile: &str, envelope: Value) -> Result<(), String> {
        let p = self.profile(profile)?;
        p.queue
            .lock()
            .map_err(|_| DISCONNECTED)?
            .stop(&envelope, true)?;
        p.notify.notify_one();
        Ok(())
    }
    pub fn request(
        &self,
        profile: &str,
        envelope: Value,
        limit: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Response {
        let p = self.profile(profile)?;
        if cancelled() || limit.is_zero() {
            return Err(STOPPED.into());
        }
        let (tx, rx) = mpsc::sync_channel(1);
        let started = Instant::now();
        p.queue
            .lock()
            .map_err(|_| DISCONNECTED)?
            .push(&envelope, tx)?;
        p.notify.notify_one();
        loop {
            let remaining = limit.saturating_sub(started.elapsed());
            if cancelled() || remaining.is_zero() {
                let mut stop = envelope;
                stop["type"] = json!("stop");
                p.queue
                    .lock()
                    .map_err(|_| DISCONNECTED)?
                    .stop(&stop, true)?;
                p.notify.notify_one();
                return Err(if remaining.is_zero() {
                    "browser_timeout"
                } else {
                    STOPPED
                }
                .into());
            }
            match rx.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(answer) => return answer,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(DISCONNECTED.into()),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
}

fn handshake(hello: &Value, profiles: &Profiles) -> Result<(String, Arc<Profile>), &'static str> {
    if hello["v"] != 1 {
        return Err("protocol_mismatch");
    }
    let Some(browser @ ("chrome" | "brave" | "edge")) = hello["browser"].as_str() else {
        return Err("invalid_hello");
    };
    let id = hello["profile"].as_str().ok_or("invalid_hello")?;
    if hello["type"] != "hello" || Uuid::parse_str(id).is_err() || id.len() != 36 {
        return Err("invalid_hello");
    }
    let mut peers = profiles.lock().map_err(|_| "broker_unavailable")?;
    if peers.contains_key(id) {
        return Err("profile_connected");
    }
    let profile = Arc::new(Profile {
        browser: browser.to_owned(),
        queue: Mutex::default(),
        notify: Notify::new(),
    });
    peers.insert(id.to_owned(), profile.clone());
    Ok((id.to_owned(), profile))
}

async fn serve(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    profiles: Profiles,
    event: Arc<Event>,
) -> io::Result<()> {
    let hello = timeout(Duration::from_secs(10), wire::receive(&mut stream)).await??;
    let (id, profile) = match handshake(&hello, &profiles) {
        Ok(connected) => connected,
        Err(reason) => {
            let raw = wire::encode(&json!({"v":1,"type":"hello","ok":false,"error":reason}))?;
            return wire::send(&mut stream, &raw).await;
        }
    };
    let (mut input, mut output) = tokio::io::split(stream);
    let read = async {
        loop {
            let env = wire::receive(&mut input).await?;
            if env["v"] != 1 {
                return Err(io::Error::other("protocol_mismatch"));
            }
            let notice = profile
                .queue
                .lock()
                .map_err(|_| io::Error::other(DISCONNECTED))?
                .answer(env);
            if let Some(notice) = notice {
                event(&id, notice)
            }
        }
    };
    let write = async {
        wire::send(&mut output, br#"{"v":1,"type":"hello","ok":true}"#).await?;
        loop {
            let next = {
                let mut queue = profile
                    .queue
                    .lock()
                    .map_err(|_| io::Error::other(DISCONNECTED))?;
                if queue.closed {
                    return Ok(());
                }
                queue.outbound.pop_front()
            };
            if let Some((_, bytes)) = next {
                timeout(Duration::from_secs(10), wire::send(&mut output, &bytes)).await??;
            } else {
                profile.notify.notified().await
            }
        }
    };
    let outcome = tokio::select! {r=read=>r,r=write=>r};
    profiles
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    {
        let mut queue = profile.queue.lock().unwrap_or_else(|e| e.into_inner());
        queue.closed = true;
        queue.pending.clear();
    }
    event(&id, json!({"v":1,"type":"disconnect"}));
    outcome
}
