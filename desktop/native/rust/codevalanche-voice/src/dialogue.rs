//! Spoken dialogue policy and transactions. The host supplies authoritative
//! actor/workspace/run projections, session storage and deferred control I/O.
//! No Projects, profile lookup, filesystem or agent process authority lives here.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::AtomicBool;
mod admission;
mod complete;
mod context;
mod policy;
mod prepare;
mod session;
mod speech;
mod updates;
mod util;
pub use admission::{terminal_decision, worker_excerpt, worker_excerpt_json};
pub use context::execution_context;
pub use policy::{authorize_action, is_explicit_work_stop, parse_decision, plan_response};
pub use speech::prepare_speech_text;
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Error {
    pub message: String,
    pub status: u16,
}
impl Error {
    pub fn new(message: &str, status: u16) -> Self {
        Self {
            message: message.into(),
            status,
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(f)
    }
}
impl std::error::Error for Error {}
pub type Outcome<T> = std::result::Result<T, Error>;
#[derive(Clone, Debug)]
pub struct Actor {
    pub tenant_id: String,
    pub user_id: String,
}
/// Implementations must serialize each session's transaction, publish the
/// returned document only after `update` succeeds, and bound raw stored input
/// to 128,000 bytes. `preload_control` creates a deferred ticket; only
/// `dispatch_control`, called inside the admission transaction, may act.
pub trait Host: Sized {
    type ControlTicket;
    fn actor(&self) -> Actor;
    fn now_ms(&self) -> i64;
    fn new_uuid(&mut self) -> String;
    fn workspace(&mut self, id: &str) -> Outcome<Value>;
    fn conversation(&mut self, workspace: &str, id: &str) -> Outcome<Option<Value>>;
    fn read_session(&mut self, id: &str) -> Outcome<Option<Value>>;
    fn transact<T>(
        &mut self,
        id: &str,
        update: impl FnOnce(&mut Self, Option<Value>) -> Outcome<(Value, T)>,
    ) -> Outcome<T>;
    fn create_child(&mut self, input: &Value) -> Outcome<()>;
    fn run(&mut self, id: &str) -> Outcome<(Value, Vec<Value>)>;
    fn preload_control(
        &mut self,
        action: &str,
        target: &str,
        text: &str,
        utterance: &str,
        cancelled: &AtomicBool,
    ) -> Outcome<Self::ControlTicket>;
    fn dispatch_control(&mut self, ticket: Self::ControlTicket) -> Outcome<bool>;
}

pub fn handle<H: Host>(host: &mut H, input: &Value, cancelled: &AtomicBool) -> Outcome<Value> {
    match util::text(input, "action") {
        "prepare" => prepare::prepare(host, input),
        "complete" => complete::complete(host, input, cancelled),
        "heard" => updates::heard(host, input),
        "worker-update" => updates::worker_update(host, input),
        "close" => updates::close(host, input),
        _ => Err(Error::new("voice_dialogue_action_invalid", 400)),
    }
}
