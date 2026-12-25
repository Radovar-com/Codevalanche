//! Correlates Claude control replies and expires pending requests.
use super::controls::{ActorInbox, ControlReply};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::mpsc,
    time::{Duration, Instant},
};

/// It answers an interrupt at once, also in the middle of a command; after this long without an
/// answer it is stuck, and is closed. The next message goes on in a new one, on the same session.
const INTERRUPT_IGNORED: Duration = Duration::from_secs(30);

struct LivePending {
    deadline: Instant,
    reply: mpsc::SyncSender<ControlReply>,
    requires_response: bool,
    keeps_settings: bool,
}
#[derive(Default)]
pub struct LiveControls {
    pub(super) command_output: super::claude_command_output::CommandOutput,
    pub(super) withdrawal: super::claude::Withdrawal,
    next: u64,
    pending: BTreeMap<String, LivePending>,
    own: BTreeSet<String>,
    interrupts: super::stop_id::Interrupts,
    /// N10: the last interrupt written, when, and when the CLI said it took it.
    interrupt: Option<(String, Instant, Option<Instant>)>,
    /// The last `get_settings` answer, until it is taken.
    settings: Option<Value>,
    /// The `set_model` request the CLI still owes an answer to.
    naming: Option<String>,
}
impl LiveControls {
    pub(super) fn idle(&self) -> bool { self.pending.is_empty() }
    pub(super) fn deadline() -> Instant {
        Instant::now() + Duration::from_secs(5)
    }
    pub fn begin(
        &mut self,
        subtype: &str,
        request: Value,
        reply: mpsc::SyncSender<ControlReply>,
    ) -> Value {
        self.begin_until(subtype, request, reply, Self::deadline())
    }
    pub(super) fn begin_until(
        &mut self,
        subtype: &str,
        request: Value,
        reply: mpsc::SyncSender<ControlReply>,
        deadline: Instant,
    ) -> Value {
        self.begin_with_request_id(subtype, request, reply, None, deadline)
    }
    pub(super) fn interrupt(&mut self, inbox: &ActorInbox, write: impl FnOnce(&Value) -> Result<(), String>) -> Result<(), String> {
        let trace = inbox.stop_trace();
        let (reply, _) = mpsc::sync_channel(1);
        let request = self.begin_with_request_id(
            "interrupt",
            json!({}),
            reply,
            trace.as_ref().map(|t| t.press.to_string()),
            Self::deadline(),
        );
        self.interrupt = request["request_id"].as_str().map(|id| (id.to_owned(), Instant::now(), None));
        let sent = write(&request);
        if let Some(trace) = trace {
            trace.written("claude", "interrupt", sent.is_ok());
            if let (Ok(()), Some(id)) = (&sent, request["request_id"].as_str()) {
                self.interrupts.sent(id, trace);
            }
        }
        sent
    }
    /// N10: a CLI that did not end the turn by now, whether it answered the interrupt or not, is closed.
    pub(super) fn interrupt_ignored(&self, now: Instant) -> bool {
        matches!(self.interrupt, Some((_, sent, _)) if now.duration_since(sent) >= INTERRUPT_IGNORED)
    }
    fn begin_with_request_id(
        &mut self,
        subtype: &str,
        mut request: Value,
        reply: mpsc::SyncSender<ControlReply>,
        request_id: Option<String>,
        deadline: Instant,
    ) -> Value {
        self.next += 1;
        let id = request_id
            .filter(|id| !self.own.contains(id))
            .unwrap_or_else(|| format!("codevalanche_{subtype}_fn3_{}", self.next));
        request["subtype"] = json!(subtype);
        self.pending.insert(
            id.clone(),
            LivePending {
                deadline,
                reply,
                requires_response: matches!(subtype, "initialize" | "get_settings"),
                keeps_settings: subtype == "get_settings",
            },
        );
        self.own.insert(id.clone());
        if subtype == "set_model" {
            self.naming = Some(id.clone());
        }
        json!({"type":"control_request","request_id":id,"request":request})
    }
    pub(super) fn take_settings(&mut self) -> Option<Value> { self.settings.take() }
    /// The line `set_model` writes about itself ("Set model to …"), ahead of
    /// its answer: part of no turn.
    pub(super) fn is_naming_notice(&self, frame: &Value) -> bool {
        self.naming.is_some()
            && frame["type"] == "user"
            && frame["message"]["content"].as_str().is_some_and(|text| text.starts_with("<local-command-stdout>"))
    }
    pub fn accept(&mut self, frame: &Value) -> bool {
        if frame["type"] != "control_response" {
            return false;
        }
        if self.withdrawal.accept(frame) {
            return true;
        }
        let Some(id) = frame["response"]["request_id"].as_str() else {
            return false;
        };
        if let Some((sent, _, taken)) = &mut self.interrupt {
            if sent == id && frame["response"]["subtype"] == "success" {
                *taken = Some(Instant::now());
            }
        }
        if self.naming.as_deref() == Some(id) {
            self.naming = None;
        }
        if let Some(p) = self.pending.remove(id) {
            let reply = if Instant::now() >= p.deadline {
                ControlReply::Indeterminate
            } else if frame["response"]["subtype"] == "success"
                && (!p.requires_response || frame["response"]["response"].is_object())
            {
                if p.keeps_settings {
                    self.settings = Some(frame["response"]["response"].clone());
                }
                ControlReply::Accepted
            } else {
                ControlReply::Refused("native_control_refused".into())
            };
            let expired = matches!(reply, ControlReply::Indeterminate);
            let _ = p.reply.try_send(reply);
            if expired {
                self.interrupts.expired(id);
            }
        }
        self.interrupts.received(id, frame["response"]["subtype"] == "success");
        self.own.contains(id)
    }
    pub fn expire(&mut self, now: Instant) {
        let expired: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, p)| now >= p.deadline)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            if let Some(p) = self.pending.remove(&id) {
                let _ = p.reply.try_send(ControlReply::Indeterminate);
                self.interrupts.expired(&id);
            }
        }
    }
    pub(super) fn close(&mut self) {
        for (_, p) in std::mem::take(&mut self.pending) {
            let _ = p.reply.try_send(ControlReply::Indeterminate);
        }
    }
}
