//! Correlates Claude control replies and expires pending requests.
use super::controls::{ActorInbox, ControlReply};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::mpsc,
    time::{Duration, Instant},
};

struct LivePending {
    deadline: Instant,
    reply: mpsc::SyncSender<ControlReply>,
    requires_response: bool,
}
#[derive(Default)]
pub struct LiveControls {
    pub(super) command_output: super::claude_command_output::CommandOutput,
    next: u64,
    pending: BTreeMap<String, LivePending>,
    own: BTreeSet<String>,
    interrupts: super::stop_id::Interrupts,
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
        let sent = write(&request);
        if let Some(trace) = trace {
            trace.written("claude", "interrupt", sent.is_ok());
            if let (Ok(()), Some(id)) = (&sent, request["request_id"].as_str()) {
                self.interrupts.sent(id, trace);
            }
        }
        sent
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
                requires_response: subtype == "initialize",
            },
        );
        self.own.insert(id.clone());
        json!({"type":"control_request","request_id":id,"request":request})
    }
    pub fn accept(&mut self, frame: &Value) -> bool {
        if frame["type"] != "control_response" {
            return false;
        }
        let Some(id) = frame["response"]["request_id"].as_str() else {
            return false;
        };
        if let Some(p) = self.pending.remove(id) {
            let reply = if Instant::now() >= p.deadline {
                ControlReply::Indeterminate
            } else if frame["response"]["subtype"] == "success"
                && (!p.requires_response || frame["response"]["response"].is_object())
            {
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
