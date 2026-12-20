//! The `android-device` route's answers (Node:
//! `.../workspaces/[workspaceId]/android-device/route.ts`).
use super::{
    contracts::{Failure, Frame},
    deps::Cancel,
    service::{Acceptance, Scope, Service},
};
use crate::{js, ordered::Json};
use regex::Regex;
use serde_json::Value;
use std::{
    sync::{
        mpsc::{self, RecvTimeoutError, SyncSender},
        Arc,
    },
    time::{Duration, Instant},
};

pub struct Answer {
    pub status: u16,
    pub body: String,
}

fn answer(status: u16, body: Json) -> Answer {
    Answer { status, body: body.render() }
}

/// `failure(error)`.
fn failure(error: &Failure) -> Answer {
    let code = error.code().unwrap_or("unavailable");
    let status = if matches!(code, "permission" | "consent" | "licence") { 403 } else { 409 };
    answer(status, Json::object().with("ok", false).with("code", code))
}

enum Command {
    Plan,
    SelectSdk(String),
    Install(Acceptance),
    Start { image_id: Option<String> },
    Stop,
    Input(Value),
}

fn uuid(text: &str) -> bool {
    use std::sync::OnceLock;
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$").unwrap()
    })
    .is_match(text)
}

/// The route's `z.discriminatedUnion`, every variant strict.
fn parse(body: &Value) -> Option<Command> {
    let object = body.as_object()?;
    let exact = |keys: &[&str]| object.keys().all(|key| keys.contains(&key.as_str()));
    fn code_points(value: &Value, min: usize, max: usize) -> Option<&str> {
        value.as_str().filter(|text| (min..=max).contains(&text.chars().count()))
    }
    match object.get("action")?.as_str()? {
        "plan" => exact(&["action"]).then_some(Command::Plan),
        "selectSdk" => {
            let root = code_points(object.get("root")?, 1, 4096)?;
            exact(&["action", "root"]).then(|| Command::SelectSdk(root.to_owned()))
        }
        "install" => {
            let plan_id = object.get("planId")?.as_str().filter(|id| uuid(id))?;
            (object.get("accepted")? == &Value::Bool(true)).then_some(())?;
            let licences = object.get("licences")?.as_array().filter(|list| (1..=20).contains(&list.len()))?;
            let hash = Regex::new(r"^[0-9a-f]{64}$").unwrap();
            let licences: Vec<String> = licences.iter().map(|item| item.as_str().filter(|text| hash.is_match(text)).map(str::to_owned)).collect::<Option<_>>()?;
            exact(&["action", "planId", "accepted", "licences"]).then(|| Command::Install(Acceptance { plan_id: plan_id.to_owned(), accepted: true, licences }))
        }
        "start" => {
            (object.get("accepted")? == &Value::Bool(true)).then_some(())?;
            let image_id = match object.get("imageId") {
                None => None,
                Some(value) => Some(code_points(value, 0, 256)?.to_owned()),
            };
            exact(&["action", "accepted", "imageId"]).then_some(Command::Start { image_id })
        }
        "stop" => exact(&["action"]).then_some(Command::Stop),
        "input" => {
            let input = object.get("input")?;
            input.is_object().then_some(())?;
            exact(&["action", "input"]).then(|| Command::Input(input.clone()))
        }
        _ => None,
    }
}

pub struct Request<'a> {
    pub workspace_id: &'a str,
    pub query: Option<&'a str>,
    pub tenant_id: &'a str,
    pub user_id: &'a str,
    pub body: &'a [u8],
    /// The client went away.
    pub signal: &'a Cancel,
}

fn query_value(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes()).find(|(key, _)| key == name).map(|(_, value)| value.into_owned())
}

/// `scopeFor`.
fn scope_for(service: &Arc<Service>, request: &Request<'_>) -> Result<Scope, Failure> {
    let expected = js::trim(&query_value(request.query, "expectedWorkspaceId").unwrap_or_default()).to_owned();
    if !expected.is_empty() && expected != js::trim(request.workspace_id) {
        return Err(Failure::new("permission"));
    }
    service.scope(request.tenant_id, request.user_id, request.workspace_id, &query_value(request.query, "conversationId").unwrap_or_default())
}

/// Whether a `GET` asks for the event stream.
pub fn wants_stream(query: Option<&str>) -> bool {
    query_value(query, "stream").as_deref() == Some("1")
}

/// `GET` without a stream.
pub fn get(service: &Arc<Service>, request: &Request<'_>) -> Answer {
    match scope_for(service, request) {
        Ok(scope) => answer(200, Json::object().with("ok", true).with("status", scope.status())),
        Err(error) => failure(&error),
    }
}

/// `POST`.
pub fn post(service: &Arc<Service>, request: &Request<'_>) -> Answer {
    let body = match js::parse_body(request.body) {
        Ok(body) => body,
        Err(_) => {
            let issue = Json::object().with("code", "invalid_json").with("path", Json::Array(Vec::new())).with("message", "Request body is not valid JSON.");
            return answer(400, Json::object().with("ok", false).with("error", "android.input").with("issues", Json::Array(vec![issue])));
        }
    };
    let Some(command) = parse(&body) else { return failure(&Failure::new("input")) };
    let scope = match scope_for(service, request) {
        Ok(scope) => scope,
        Err(error) => return failure(&error),
    };
    let outcome = (|| -> Result<Option<Json>, Failure> {
        match command {
            Command::Plan => return Ok(Some(Json::object().with("ok", true).with("plan", scope.plan(Some(request.signal))?))),
            Command::SelectSdk(root) => scope.select_sdk(&root)?,
            Command::Install(acceptance) => scope.install(acceptance)?,
            Command::Start { image_id } => scope.start(true, image_id.as_deref())?,
            Command::Stop => scope.stop(),
            Command::Input(input) => {
                let authorize = || request.signal.check();
                let result = scope.action(&input, &authorize, Some(request.signal), false)?;
                return Ok(Some(Json::object().with("ok", true).with("result", result)));
            }
        }
        Ok(None)
    })();
    match outcome {
        Ok(Some(done)) => answer(200, done),
        Ok(None) => answer(200, Json::object().with("ok", true).with("status", scope.status())),
        Err(error) => failure(&error),
    }
}

pub const STREAM_HEADERS: [(&str, &str); 3] = [("content-type", "text/event-stream"), ("cache-control", "no-store"), ("x-accel-buffering", "no")];

fn status_event(scope: &Scope) -> String {
    format!("event: status\ndata: {}\n\n", scope.peek_status().render())
}

/// What the event stream sends: a status at the start, one every second, a
/// `data:` line per frame, and a last status when the device stream failed.
pub struct EventStream {
    receiver: mpsc::Receiver<Vec<u8>>,
    scope: Scope,
    next_heartbeat: Instant,
    pending: Option<Vec<u8>>,
    cancel: Cancel,
    done: bool,
    started: bool,
}

pub enum Read {
    Data(Vec<u8>),
    Pending,
    End,
}

impl EventStream {
    pub fn start(service: &Arc<Service>, request: &Request<'_>) -> Result<EventStream, Answer> {
        let scope = scope_for(service, request).map_err(|error| failure(&error))?;
        let (sender, receiver) = mpsc::sync_channel::<Vec<u8>>(8);
        let cancel = Cancel::any(&[request.signal]);
        let worker = Scope::clone_handle(&scope);
        let signal = cancel.clone();
        let tail: SyncSender<Vec<u8>> = sender.clone();
        std::thread::spawn(move || {
            let mut emit = |frame: Frame| {
                // A consumer that is not reading loses frames, never the stream.
                let _ = sender.try_send(format!("data: {}\n\n", frame.json().render()).into_bytes());
            };
            if worker.stream(&mut emit, Some(&signal)).is_err() && !signal.is_set() {
                let _ = tail.send(status_event(&worker).into_bytes());
            }
        });
        Ok(EventStream { receiver, scope, next_heartbeat: Instant::now() + Duration::from_secs(1), pending: None, cancel, done: false, started: false })
    }

    pub fn read(&mut self, wait: Duration) -> Read {
        if !self.started {
            self.started = true;
            return Read::Data(status_event(&self.scope).into_bytes());
        }
        if self.done {
            return Read::End;
        }
        if let Some(chunk) = self.pending.take() {
            return Read::Data(chunk);
        }
        let until = Instant::now() + wait;
        loop {
            let now = Instant::now();
            if now >= self.next_heartbeat {
                self.next_heartbeat = now + Duration::from_secs(1);
                return Read::Data(status_event(&self.scope).into_bytes());
            }
            let limit = until.min(self.next_heartbeat).saturating_duration_since(now);
            match self.receiver.recv_timeout(limit) {
                Ok(chunk) => return Read::Data(chunk),
                Err(RecvTimeoutError::Timeout) if Instant::now() >= until => return Read::Pending,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    self.done = true;
                    return Read::End;
                }
            }
        }
    }

    /// The consumer went away.
    pub fn cancel(&self) {
        self.cancel.abort();
    }
}

impl Drop for EventStream {
    fn drop(&mut self) {
        self.cancel.abort();
    }
}
