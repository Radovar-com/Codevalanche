//! Stop, and the messages Claude took but has not read yet.
//!
//! Claude keeps its own line: a message written while a turn runs waits there,
//! and an interrupt leaves it there, so Claude starts it by itself right after
//! the person pressed Stop. Every such message is therefore asked back, by the
//! uuid it was written with, before the interrupt is written. One Claude gives
//! back never runs and is nowhere in its context; one it already read belongs
//! to the turn that is being stopped and stays as sent.
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

/// Claude answers at once, also in the middle of a command. A busy one never
/// holds the interrupt back longer than this; its late answer still counts.
const ANSWER_WAIT: Duration = Duration::from_millis(1_000);

#[derive(Default)]
pub struct Withdrawal {
    uuids: BTreeMap<String, String>,
    asked: BTreeMap<String, String>,
    until: Option<Instant>,
    given_back: Vec<String>,
}
impl Withdrawal {
    /// The uuid a steered message is written with.
    pub(super) fn name(&mut self, message_id: &str) -> String {
        self.uuids
            .entry(message_id.to_owned())
            .or_insert_with(|| crate::workspace::ledger::uuid())
            .clone()
    }
    /// Only a successful write can give a result to this run.
    pub(super) fn write(
        &mut self,
        message_id: &str,
        write: impl FnOnce(&str) -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        if let Some(uuid) = self.uuids.get(message_id) {
            return write(uuid);
        }
        let written = write(&self.name(message_id));
        if written.is_err() {
            self.uuids.remove(message_id);
        }
        written
    }
    pub(super) fn sent(&self) -> impl Iterator<Item = &str> {
        self.uuids.values().map(String::as_str)
    }
    /// Asks for every unread message, once per Stop.
    pub(super) fn begin(
        &mut self,
        unread: Vec<String>,
        now: Instant,
        mut write: impl FnMut(&Value) -> Result<(), String>,
    ) -> Result<(), String> {
        if self.until.is_some() {
            return Ok(());
        }
        self.until = Some(now + ANSWER_WAIT);
        for message_id in unread {
            let Some(uuid) = self.uuids.get(&message_id) else { continue };
            let request = format!("codevalanche_withdraw_{uuid}");
            write(&json!({"type":"control_request","request_id":request,"request":{"subtype":"cancel_async_message","message_uuid":uuid}}))?;
            self.asked.insert(request, message_id);
        }
        Ok(())
    }
    /// The kept CLI takes another turn: its Stop asks anew. An answer still owed to the last one counts.
    pub(super) fn next_turn(&mut self) {
        // Outstanding withdrawal replies are still correlated by request id.
        self.uuids.clear();
        self.until = None;
    }
    pub(super) fn waits(&self, now: Instant) -> bool {
        !self.asked.is_empty() && self.until.is_some_and(|until| now < until)
    }
    /// Whether `frame` answers one of these requests. An older Claude that does
    /// not know the request answers with an error: the message stays as sent.
    pub fn accept(&mut self, frame: &Value) -> bool {
        let response = &frame["response"];
        let Some(message_id) = response["request_id"].as_str().and_then(|id| self.asked.remove(id)) else {
            return false;
        };
        if response["subtype"] == "success" && response["response"]["cancelled"] == true {
            // A late reply must not revoke a new run's message with the same client id.
            if self.uuids.get(&message_id).is_some_and(|uuid| response["request_id"] == format!("codevalanche_withdraw_{uuid}")) {
                self.uuids.remove(&message_id);
            }
            self.given_back.push(message_id);
        }
        true
    }
    pub(super) fn take(&mut self) -> Vec<String> {
        std::mem::take(&mut self.given_back)
    }
    /// The messages asked for and never answered about.
    pub(super) fn unanswered(&mut self) -> Vec<String> {
        std::mem::take(&mut self.asked).into_values().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(request: &Value, response: Value) -> Value {
        json!({"type":"control_response","response":{"subtype":"success","request_id":request["request_id"],"response":response}})
    }

    #[test]
    fn only_what_claude_gives_back_is_taken_back() {
        let now = Instant::now();
        let mut held = Withdrawal::default();
        let uuid = held.name("one");
        assert_eq!(held.name("one"), uuid);
        held.name("two");
        held.name("three");
        let mut sent = vec![];
        let ids = ["one", "two", "three", "never-written"].map(str::to_owned).to_vec();
        held.begin(ids.clone(), now, |request| { sent.push(request.clone()); Ok(()) }).unwrap();
        // The same Stop asks once.
        held.begin(ids, now, |_| panic!("asked twice")).unwrap();
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0]["request"], json!({"subtype":"cancel_async_message","message_uuid":uuid}));
        assert!(held.waits(now));
        assert!(!held.waits(now + ANSWER_WAIT));
        assert!(held.accept(&answer(&sent[0], json!({"cancelled":true}))));
        assert!(held.accept(&answer(&sent[1], json!({"cancelled":false}))));
        assert!(held.accept(&json!({"type":"control_response","response":{"subtype":"error","request_id":sent[2]["request_id"],"error":"unknown"}})));
        assert!(!held.accept(&answer(&sent[0], json!({"cancelled":true}))));
        assert!(!held.waits(now));
        assert_eq!(held.take(), ["one"]);
        assert!(held.take().is_empty() && held.unanswered().is_empty());
    }
    #[test]
    fn only_sent_and_not_returned_messages_can_own_a_result() {
        let mut held = Withdrawal::default();
        let broken = |_: &str| Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe));
        assert!(held.write("follow-up", broken).is_err());
        assert_eq!(held.sent().count(), 0);
        let mut sent = String::new();
        held.write("follow-up", |uuid| { sent.push_str(uuid); Ok(()) }).unwrap();
        assert!(!sent.is_empty());
        assert!(held.write("follow-up", broken).is_err());
        assert_eq!(held.sent().collect::<Vec<_>>(), [sent.as_str()]);
        let mut request = Value::Null;
        held.begin(vec!["follow-up".into()], Instant::now(), |frame| {
            request = frame.clone();
            Ok(())
        }).unwrap();
        assert_eq!(request["request"]["message_uuid"], sent);
        assert!(held.accept(&answer(&request, json!({"cancelled":true}))));
        assert_eq!(held.take(), ["follow-up"]);
        assert_eq!(held.sent().count(), 0);
    }

    #[test]
    fn a_retained_process_keeps_withdrawal_replies_separate_across_runs() {
        let mut held = Withdrawal::default();
        let old = held.name("follow-up");
        let mut requests = Vec::new();
        let mut record = |frame: &Value| {
            requests.push(frame.clone());
            Ok(())
        };
        held.begin(vec!["follow-up".into()], Instant::now(), &mut record).unwrap();
        held.next_turn();
        let new = held.name("follow-up");
        held.begin(vec!["follow-up".into()], Instant::now(), &mut record).unwrap();
        assert_ne!(old, new);
        assert_eq!(requests[1]["request"]["message_uuid"], new);
        assert!(held.accept(&answer(&requests[0], json!({"cancelled":true}))));
        assert_eq!(held.name("follow-up"), new);
        assert!(held.accept(&answer(&requests[1], json!({"cancelled":false}))));
        assert_eq!(held.take(), ["follow-up"]);
        assert!(held.unanswered().is_empty());
    }
    #[test]
    fn a_stop_with_nothing_unread_waits_for_nothing() {
        let mut held = Withdrawal::default();
        held.begin(vec![], Instant::now(), |_| panic!("nothing to ask")).unwrap();
        assert!(!held.waits(Instant::now()));
    }
}
