//! Reading a remote conversation while it runs.
//!
//! - [`RunFollow`]: the run's events, page by page (`run-events`,
//!   `afterSeq` + `pageVersion=1`, long-poll `wait`), folded into the running
//!   answer (`tool.stdout` lines in `codevalanche.assistant_delta.v1`), the
//!   open approval or question, and how the run ended.
//! - The catalog with text deltas (`/companion/options?textDelta=1&base=`),
//!   applied by the phone bridge's own [`TextDeltaReader`]: offset in UTF-16,
//!   base check, a snapshot again on a mismatch, the full catalog after two.
//!
//! Everything stays in memory.
use std::time::Duration;

use codevalanche_phone_bridge::events::text_delta::{ReaderOutcome, TextDeltaReader};
use codevalanche_phone_bridge::policy::js::encode_component;
use serde_json::Value;

use crate::client::RemotePcs;
use crate::{PcPresence, PcReadFailure};

/// The longest long-poll this client asks for (under its 15 s read budget).
pub const MAX_WAIT: Duration = Duration::from_secs(10);
const PAGE_SIZE: u64 = 128;
/// The version of the engine's `assistant_delta` line this client reads.
const ASSISTANT_DELTA_VERSION: &str = "v1";

fn is_assistant_delta(format: Option<&Value>) -> bool {
    format.and_then(Value::as_str).and_then(|format| format.strip_prefix("codevalanche.assistant_delta.")) == Some(ASSISTANT_DELTA_VERSION)
}

/// How a followed run ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunEnd {
    Finished,
    Failed,
    Cancelled,
}

/// One run on another PC, followed from its events.
#[derive(Clone, Debug, Default)]
pub struct RunFollow {
    pub run_id: String,
    /// The last event seq read.
    pub after_seq: u64,
    /// The answer streamed so far.
    pub answer: String,
    /// The open approval request's payload (`approvalId`, `scope`, ...).
    pub approval: Option<Value>,
    /// The open question's payload (`requestId`, questions, ...).
    pub question: Option<Value>,
    pub ended: Option<RunEnd>,
    /// Events too large for a page that were stepped over (their detail is not read).
    pub skipped: u64,
    item: Option<String>,
}

impl RunFollow {
    pub fn new(run_id: &str) -> Self {
        Self { run_id: run_id.to_owned(), ..Self::default() }
    }

    /// Fold one event in.
    pub fn apply(&mut self, event: &Value) {
        let payload = event.get("payload").cloned().unwrap_or(Value::Null);
        match event.get("kind").and_then(Value::as_str).unwrap_or("") {
            "tool.stdout" => {
                let Some(line) = payload.get("chunk").and_then(Value::as_str) else { return };
                let Ok(delta) = serde_json::from_str::<Value>(line.trim()) else { return };
                if !is_assistant_delta(delta.get("format")) {
                    return;
                }
                let text = delta.get("text").and_then(Value::as_str).unwrap_or("");
                let item = delta.get("itemId").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_owned);
                if text.is_empty() {
                    return;
                }
                // A new item after text is a new paragraph; tokens of one item stay glued.
                if item.is_some() && self.item.is_some() && item != self.item && !self.answer.is_empty() {
                    self.answer.push_str("\n\n");
                }
                if item.is_some() {
                    self.item = item;
                }
                self.answer.push_str(text);
            }
            "approval.requested" => self.approval = Some(payload),
            "approval.granted" | "approval.rejected" | "approval.batched" => self.approval = None,
            "user_question.requested" => self.question = Some(payload),
            "user_question.answered" | "user_question.cancelled" | "user_question.timed_out" => self.question = None,
            "run.finished" => self.end(RunEnd::Finished),
            "run.failed" => self.end(RunEnd::Failed),
            "run.cancelled" => self.end(RunEnd::Cancelled),
            _ => {}
        }
    }

    fn end(&mut self, end: RunEnd) {
        self.ended = Some(end);
        self.approval = None;
        self.question = None;
    }
}

/// Per PC: what the catalog reader holds between reads.
#[derive(Default)]
pub(crate) struct ConversationReader {
    deltas: TextDeltaReader,
    /// `x-codevalanche-fingerprint` of the last answer (long-poll without deltas).
    fingerprint: Option<String>,
}

impl RemotePcs {
    /// Read the next page of `follow`'s run on `pc`, waiting up to `wait`
    /// (capped at [`MAX_WAIT`]) for something new. Returns the new events.
    pub async fn follow_run(&self, pc: &str, follow: &mut RunFollow, wait: Duration) -> Result<Vec<Value>, PcReadFailure> {
        if !codevalanche_phone_bridge::policy::contracts::run_id(&follow.run_id) {
            return Err(PcReadFailure::HostError);
        }
        let wait_ms = wait.min(MAX_WAIT).as_millis();
        let mut path = format!("/mirror/runs/{}/events?afterSeq={}&pageVersion=1&pageSize={PAGE_SIZE}", encode_component(&follow.run_id), follow.after_seq);
        if wait_ms > 0 {
            path.push_str(&format!("&wait={wait_ms}&since={}", follow.after_seq));
        }
        let page = self.connected_read(pc, &path).await?;
        let page = page.get("page").ok_or(PcReadFailure::HostError)?;
        let events: Vec<Value> = page.get("events").and_then(Value::as_array).cloned().unwrap_or_default();
        for event in &events {
            follow.apply(event);
        }
        let next = page.get("nextAfterSeq").and_then(Value::as_u64).ok_or(PcReadFailure::HostError)?;
        if page.get("gap").is_some() && next == follow.after_seq + events.len() as u64 + 1 {
            // An event too large for a page: step over it (its detail is not read here).
            follow.skipped += 1;
            follow.after_seq = next;
        } else {
            follow.after_seq = next.max(follow.after_seq);
        }
        Ok(events)
    }

    /// The other PC's conversations, kept current with text deltas. With
    /// `wait`, a long-poll that answers when something changed.
    pub async fn read_conversations(&self, pc: &str, wait: Duration) -> Result<Value, PcReadFailure> {
        for _ in 0..3 {
            let (mut path, fingerprint) = {
                let readers = crate::client::lock(&self.conversations);
                let reader = readers.get(pc);
                (reader.map_or_else(|| "/companion/options?textDelta=1".to_owned(), |r| r.deltas.path("/companion/options")), reader.and_then(|r| r.fingerprint.clone()))
            };
            let wait_ms = wait.min(MAX_WAIT).as_millis();
            if wait_ms > 0 {
                path.push(if path.contains('?') { '&' } else { '?' });
                path.push_str(&format!("wait={wait_ms}"));
                if let Some(fingerprint) = fingerprint.filter(|_| !path.contains("base=")) {
                    path.push_str(&format!("&fingerprint={fingerprint}"));
                }
            }
            let (reply, _) = self.signed_get(pc, &path).await?;
            let connected = matches!(self.get(pc).map(|view| view.state), Some(PcPresence::Connected { .. }));
            let reply = reply.filter(|_| connected).ok_or(PcReadFailure::NotConnected)?;
            if reply.status != 200 {
                return Err(PcReadFailure::HostError);
            }
            let mut readers = crate::client::lock(&self.conversations);
            let reader = readers.entry(pc.to_owned()).or_default();
            reader.fingerprint = reply.header("x-codevalanche-fingerprint").map(str::to_owned);
            match reader.deltas.read(reply.json()) {
                ReaderOutcome::Catalog(catalog) => return Ok(catalog),
                ReaderOutcome::Resnapshot => continue,
            }
        }
        Err(PcReadFailure::HostError)
    }

    /// One signed read that must find the PC connected and answer 200 JSON.
    async fn connected_read(&self, pc: &str, path: &str) -> Result<Value, PcReadFailure> {
        let (reply, _) = self.signed_get(pc, path).await?;
        let connected = matches!(self.get(pc).map(|view| view.state), Some(PcPresence::Connected { .. }));
        let reply = reply.filter(|_| connected).ok_or(PcReadFailure::NotConnected)?;
        if reply.status != 200 {
            return Err(PcReadFailure::HostError);
        }
        Ok(reply.json())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stdout(seq: u64, delta: Value) -> Value {
        json!({ "seq": seq, "kind": "tool.stdout", "payload": { "chunk": format!("{delta}\n") } })
    }

    #[test]
    fn the_running_answer_glues_tokens_of_one_item_and_breaks_between_items() {
        let mut follow = RunFollow::new("run_1");
        follow.apply(&stdout(1, json!({ "format": format!("codevalanche.assistant_delta.{ASSISTANT_DELTA_VERSION}"), "text": "Hel", "itemId": "a" })));
        follow.apply(&stdout(2, json!({ "format": format!("codevalanche.assistant_delta.{ASSISTANT_DELTA_VERSION}"), "text": "lo", "itemId": "a" })));
        follow.apply(&stdout(3, json!({ "format": "something.else", "text": "noise" })));
        follow.apply(&json!({ "seq": 4, "kind": "tool.stdout", "payload": { "chunk": "plain line" } }));
        follow.apply(&stdout(5, json!({ "format": format!("codevalanche.assistant_delta.{ASSISTANT_DELTA_VERSION}"), "text": "World", "itemId": "b" })));
        assert_eq!(follow.answer, "Hello\n\nWorld");
    }

    #[test]
    fn an_approval_stays_open_until_answered_and_an_end_closes_everything() {
        let mut follow = RunFollow::new("run_1");
        follow.apply(&json!({ "kind": "approval.requested", "payload": { "approvalId": "ap_1", "scope": "terminal.exec" } }));
        assert_eq!(follow.approval.as_ref().unwrap()["approvalId"], "ap_1");
        follow.apply(&json!({ "kind": "approval.granted", "payload": {} }));
        assert!(follow.approval.is_none());
        follow.apply(&json!({ "kind": "user_question.requested", "payload": { "requestId": "q_1" } }));
        follow.apply(&json!({ "kind": "run.cancelled", "payload": {} }));
        assert_eq!((follow.question.clone(), follow.ended), (None, Some(RunEnd::Cancelled)));
    }
}
