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
use std::collections::VecDeque;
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
    /// The oldest open question's payload (`requestId`, questions, ...).
    pub question: Option<Value>,
    /// Asked while `question` was open, oldest first.
    queued_questions: Vec<Value>,
    pub ended: Option<RunEnd>,
    /// Events too large for a page that were stepped over (their detail is not read).
    pub skipped: u64,
    /// Approvals asked while another is open, oldest first.
    later_approvals: VecDeque<Value>,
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
            "approval.requested" => {
                self.close_approval(&payload);
                self.later_approvals.push_back(payload);
                self.open_next_approval();
            }
            "approval.granted" | "approval.rejected" | "approval.batched" => {
                self.close_approval(&payload);
                self.open_next_approval();
            }
            "user_question.requested" if self.question.is_some() => self.queued_questions.push(payload),
            "user_question.requested" => self.question = Some(payload),
            "user_question.answered" | "user_question.cancelled" | "user_question.timed_out" => self.settle_question(&payload["requestId"]),
            "run.finished" => self.end(RunEnd::Finished),
            "run.failed" => self.end(RunEnd::Failed),
            "run.cancelled" => self.end(RunEnd::Cancelled),
            _ => {}
        }
    }

    /// The question `request_id` no longer waits: the next one asked takes its place.
    pub fn settle_question(&mut self, request_id: &Value) {
        self.queued_questions.retain(|q| &q["requestId"] != request_id);
        if self.question.as_ref().is_some_and(|q| &q["requestId"] == request_id) {
            self.question = (!self.queued_questions.is_empty()).then(|| self.queued_questions.remove(0));
        }
    }

    /// The approval `approval_id` no longer waits: the next one asked takes its place.
    pub fn settle_approval(&mut self, approval_id: &Value) {
        self.close_approval(&serde_json::json!({ "approvalId": approval_id }));
        self.open_next_approval();
    }

    /// Drop the approval this event names (the open one when it names none).
    fn close_approval(&mut self, event: &Value) {
        let id = event.get("approvalId");
        let named = |approval: &Value| id.is_none() || approval.get("approvalId") == id;
        if self.approval.as_ref().is_some_and(named) {
            self.approval = None;
        }
        if id.is_some() {
            self.later_approvals.retain(|approval| !named(approval));
        }
    }

    fn open_next_approval(&mut self) {
        if self.approval.is_none() {
            self.approval = self.later_approvals.pop_front();
        }
    }

    fn end(&mut self, end: RunEnd) {
        self.ended = Some(end);
        self.approval = None;
        self.later_approvals.clear();
        self.question = None;
        self.queued_questions.clear();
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
        if follow.ended.is_some() {
            self.settle_stops(pc, &follow.run_id);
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

    #[test]
    fn two_questions_asked_at_once_show_one_after_the_other() {
        let mut follow = RunFollow::new("run_1");
        let event = |kind: &str, id: &str| json!({ "kind": format!("user_question.{kind}"), "payload": { "requestId": id } });
        for id in ["q_1", "q_2", "q_3"] {
            follow.apply(&event("requested", id));
        }
        assert_eq!(follow.question.as_ref().unwrap()["requestId"], "q_1");
        follow.apply(&event("cancelled", "q_2"));
        assert_eq!(follow.question.as_ref().unwrap()["requestId"], "q_1", "another one's end leaves it open");
        follow.settle_question(&json!("q_1"));
        follow.apply(&event("answered", "q_1"));
        assert_eq!(follow.question.as_ref().unwrap()["requestId"], "q_3");
        follow.apply(&event("answered", "q_3"));
        assert!(follow.question.is_none());
    }

    /// An agent may ask for several permissions at once.
    #[test]
    fn approvals_asked_together_are_all_shown_one_after_the_other() {
        let asked = |id: &str| json!({ "kind": "approval.requested", "payload": { "approvalId": id, "scope": "terminal.exec" } });
        let answered = |kind: &str, id: &str| json!({ "kind": kind, "payload": { "approvalId": id } });
        let open = |follow: &RunFollow| follow.approval.as_ref().map(|approval| approval["approvalId"].as_str().unwrap().to_owned());
        let mut follow = RunFollow::new("run_1");
        follow.apply(&asked("ap_1"));
        follow.apply(&asked("ap_2"));
        follow.apply(&asked("ap_3"));
        assert_eq!(open(&follow).as_deref(), Some("ap_1"), "the open card is not swapped for a newer one");
        // Answered on the other PC itself, out of order.
        follow.apply(&answered("approval.rejected", "ap_2"));
        assert_eq!(open(&follow).as_deref(), Some("ap_1"));
        follow.apply(&answered("approval.granted", "ap_1"));
        assert_eq!(open(&follow).as_deref(), Some("ap_3"), "the one still waiting is shown");
        // The shell settles the card once its answer is taken, before or after the event is read.
        follow.settle_approval(&json!("ap_1"));
        assert_eq!(open(&follow).as_deref(), Some("ap_3"), "the settled one does not take the next card with it");
        follow.settle_approval(&json!("ap_3"));
        follow.apply(&answered("approval.batched", "ap_3"));
        assert!(follow.approval.is_none());
    }
}
