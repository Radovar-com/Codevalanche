//! Stop, and the messages Claude took but has not read yet.
//!
//! Claude keeps its own line: a message written while a turn runs waits there,
//! and an interrupt leaves it there, so Claude starts it by itself right after
//! the person pressed Stop. Every such message is therefore asked back, by the
//! uuid it was written with, before the interrupt is written. One Claude gives
//! back never runs and is nowhere in its context; one it already read belongs
//! to the turn that is being stopped and stays as sent.
use crate::actors::ControlReply;
use codevalanche_claude_adapter::Collector;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::mpsc,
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
    /// Who asked for one message while the turn goes on.
    askers: BTreeMap<String, mpsc::SyncSender<ControlReply>>,
    /// What each message was written with, for "Send now".
    contents: BTreeMap<String, Value>,
    /// Who pressed "Send now" on a message Claude is asked for.
    pushes: BTreeMap<String, mpsc::SyncSender<ControlReply>>,
    /// Out of Claude's line, to be written again at its head.
    urgent: Vec<(String, mpsc::SyncSender<ControlReply>)>,
}
/// The agent has the message already, or never had it.
pub(super) const NOT_WAITING: &str = "message_not_waiting";
fn request_id(uuid: &str) -> String {
    format!("codevalanche_withdraw_{uuid}")
}
impl Withdrawal {
    /// Asks for one unread message, without a Stop. The answer goes to `reply`
    /// only after the run owner has the message back in sight.
    pub(super) fn ask(
        &mut self,
        message_id: &str,
        reply: mpsc::SyncSender<ControlReply>,
        write: impl FnOnce(&Value) -> Result<(), String>,
    ) -> Result<(), String> {
        let Some(uuid) = self.uuids.get(message_id).cloned() else {
            let _ = reply.try_send(ControlReply::Refused(NOT_WAITING.into()));
            return Ok(());
        };
        self.askers.insert(message_id.to_owned(), reply);
        self.request(message_id, &uuid, write)
    }
    /// "Send now" while Claude writes. Its line has no way to move a message
    /// forward, so this one is taken out and, only once Claude says it is out,
    /// written again as urgent. One Claude has started on is never written twice.
    pub(super) fn push(
        &mut self,
        message_id: &str,
        reply: mpsc::SyncSender<ControlReply>,
        write: impl FnOnce(&Value) -> Result<(), String>,
    ) -> Result<(), String> {
        let uuid = self.uuids.get(message_id).filter(|_| self.contents.contains_key(message_id)).cloned();
        let Some(uuid) = uuid else {
            let _ = reply.try_send(ControlReply::Refused(NOT_WAITING.into()));
            return Ok(());
        };
        self.pushes.insert(message_id.to_owned(), reply);
        self.request(message_id, &uuid, write)
    }
    pub(super) fn keep_content(&mut self, message_id: &str, content: &Value) {
        self.contents.insert(message_id.to_owned(), content.clone());
    }
    /// Writes again every message taken out for "Send now". One that cannot be
    /// written goes back to the person, like any other message Claude gave back.
    pub(super) fn send_urgent(&mut self, open: bool, mut write: impl FnMut(&Value, &str) -> std::io::Result<()>) {
        for (message_id, reply) in std::mem::take(&mut self.urgent) {
            let content = self.contents.get(&message_id).cloned().filter(|_| open && self.until.is_none());
            // A new uuid: Claude drops a line whose uuid it has seen.
            let sent = content.is_some_and(|content| self.write(&message_id, |uuid| write(&content, uuid)).is_ok());
            let _ = reply.try_send(if sent {
                ControlReply::Accepted
            } else {
                self.given_back.push(message_id);
                ControlReply::Refused(NOT_WAITING.into())
            });
        }
    }
    /// The message whose line Claude names by `uuid`.
    fn message_of(&self, uuid: &str) -> Option<&str> {
        self.uuids.iter().find(|(_, known)| *known == uuid).map(|(message_id, _)| message_id.as_str())
    }
    /// Claude says which written line it starts on, and when it is done with it.
    pub(super) fn observe(&self, frame: &Value, collector: &mut Collector) {
        if frame["type"] != "command_lifecycle" {
            return;
        }
        let uuid = frame["command_uuid"].as_str().unwrap_or_default();
        match frame["state"].as_str() {
            Some("started") => {
                if let Some(message_id) = self.message_of(uuid) {
                    collector.note_steer_started(message_id, uuid);
                }
            }
            Some("completed" | "cancelled") => collector.note_steer_over(uuid),
            _ => {}
        }
    }
    /// A message already asked for keeps its one request.
    fn request(&mut self, message_id: &str, uuid: &str, write: impl FnOnce(&Value) -> Result<(), String>) -> Result<(), String> {
        let request = request_id(uuid);
        if self.asked.contains_key(&request) {
            return Ok(());
        }
        write(&json!({"type":"control_request","request_id":request,"request":{"subtype":"cancel_async_message","message_uuid":uuid}}))?;
        self.asked.insert(request, message_id.to_owned());
        Ok(())
    }
    pub(super) fn answer(&mut self, message_id: &str, answer: ControlReply) {
        if let Some(reply) = self.askers.remove(message_id) {
            let _ = reply.try_send(answer);
        }
    }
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
            let Some(uuid) = self.uuids.get(&message_id).cloned() else { continue };
            self.request(&message_id, &uuid, &mut write)?;
        }
        Ok(())
    }
    /// Whether a Stop has already asked for what was unread.
    fn began(&self) -> bool {
        self.until.is_some()
    }
    /// The kept CLI takes another turn: its Stop asks anew. An answer still owed to the last one counts.
    pub(super) fn next_turn(&mut self) {
        // Outstanding withdrawal replies are still correlated by request id.
        self.uuids.clear();
        self.contents.clear();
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
        let pushed = self.pushes.remove(&message_id);
        if response["subtype"] == "success" && response["response"]["cancelled"] == true {
            // A late reply must not revoke a new run's message with the same client id.
            if self.uuids.get(&message_id).is_some_and(|uuid| response["request_id"] == request_id(uuid)) {
                self.uuids.remove(&message_id);
            }
            // A Stop or the X pressed meanwhile has the last word.
            if let Some(reply) = pushed {
                if self.until.is_none() && !self.askers.contains_key(&message_id) {
                    self.urgent.push((message_id, reply));
                    return true;
                }
                let _ = reply.try_send(ControlReply::Refused(NOT_WAITING.into()));
            }
            self.given_back.push(message_id);
        } else {
            if let Some(reply) = pushed {
                let _ = reply.try_send(ControlReply::Refused(NOT_WAITING.into()));
            }
            self.answer(&message_id, ControlReply::Refused(NOT_WAITING.into()));
        }
        true
    }
    pub(super) fn take(&mut self) -> Vec<String> {
        std::mem::take(&mut self.given_back)
    }
    /// The messages asked for and never answered about, or out of Claude's line and not written again.
    fn unanswered(&mut self) -> Vec<String> {
        let urgent = std::mem::take(&mut self.urgent).into_iter().map(|(message_id, _)| message_id);
        std::mem::take(&mut self.asked).into_values().chain(urgent).collect()
    }
    /// Claude closed without answering about these, and its last output
    /// does not show them read: nobody else can bring them back.
    pub(super) fn left_at_exit(&mut self, parked: bool, collector: &Collector) -> Vec<String> {
        let unread = collector.unread_steers();
        let mut given_back = self.take();
        given_back.extend(self.unanswered().into_iter().filter(|id| unread.contains(id)));
        // Claude ended by itself in the middle of the turn: no Stop asked for the others.
        // One pressed after the last round of the loop asked for nothing either.
        if !parked && !self.began() {
            let lost = collector.steers_lost_at_exit().into_iter().filter(|id| !given_back.contains(id)).collect::<Vec<_>>();
            given_back.extend(lost);
        }
        given_back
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
    fn one_message_is_asked_for_once_and_answered_when_it_is_back() {
        let mut held = Withdrawal::default();
        held.name("one");
        held.name("two");
        let mut sent = vec![];
        let (one, first) = mpsc::sync_channel(1);
        let (two, second) = mpsc::sync_channel(1);
        let (none, unknown) = mpsc::sync_channel(1);
        held.ask("one", one, |f| { sent.push(f.clone()); Ok(()) }).unwrap();
        held.ask("two", two, |f| { sent.push(f.clone()); Ok(()) }).unwrap();
        held.ask("never-written", none, |_| panic!("nothing to ask")).unwrap();
        assert_eq!(unknown.try_recv().unwrap(), ControlReply::Refused(NOT_WAITING.into()));
        // Without a Stop nothing is held back, and a Stop does not ask again.
        assert!(!held.waits(Instant::now()));
        held.begin(vec!["one".into(), "two".into()], Instant::now(), |_| panic!("asked twice")).unwrap();
        held.accept(&answer(&sent[0], json!({"cancelled":true})));
        held.accept(&answer(&sent[1], json!({"cancelled":false})));
        assert_eq!(second.try_recv().unwrap(), ControlReply::Refused(NOT_WAITING.into()));
        assert!(first.try_recv().is_err(), "not before it is back in sight");
        assert_eq!(held.take(), ["one"]);
        held.answer("one", ControlReply::Accepted);
        assert_eq!(first.try_recv().unwrap(), ControlReply::Accepted);
    }
    #[test]
    fn send_now_writes_again_only_what_claude_gave_back() {
        let pushed = |held: &mut Withdrawal, id: &str| {
            held.write(id, |_| Ok(())).unwrap();
            held.keep_content(id, &json!(id));
            let (reply, answered) = mpsc::sync_channel(1);
            let mut request = Value::Null;
            held.push(id, reply, |f| { request = f.clone(); Ok(()) }).unwrap();
            (request, answered)
        };
        let refused = ControlReply::Refused(NOT_WAITING.into());
        let mut held = Withdrawal::default();
        let (request, answered) = pushed(&mut held, "one");
        held.send_urgent(true, |_, _| panic!("written while Claude may still have it"));
        held.accept(&answer(&request, json!({"cancelled":true})));
        assert!(held.take().is_empty() && answered.try_recv().is_err());
        let mut line = None;
        held.send_urgent(true, |content, uuid| { line = Some((content.clone(), uuid.to_owned())); Ok(()) });
        let (content, uuid) = line.unwrap();
        assert_eq!((content, answered.try_recv().unwrap()), (json!("one"), ControlReply::Accepted));
        assert_ne!(json!(uuid), request["request"]["message_uuid"], "Claude drops a line it has seen");
        assert_eq!(held.message_of(&uuid), Some("one"));
        held.send_urgent(true, |_, _| panic!("written twice"));

        // Claude had started on it.
        let (request, answered) = pushed(&mut held, "read");
        held.accept(&answer(&request, json!({"cancelled":false})));
        held.send_urgent(true, |_, _| panic!("written twice"));
        assert_eq!(answered.try_recv().unwrap(), refused);

        // It cannot be written, or the turn is over: back to the person.
        for open in [true, false] {
            let (request, answered) = pushed(&mut held, "broken");
            held.accept(&answer(&request, json!({"cancelled":true})));
            held.send_urgent(open, |_, _| Err(std::io::ErrorKind::BrokenPipe.into()));
            assert_eq!((answered.try_recv().unwrap(), held.take()), (refused.clone(), vec!["broken".to_owned()]));
        }
        // The X, then a Stop, pressed meanwhile.
        let (request, answered) = pushed(&mut held, "two");
        let (reply, _x) = mpsc::sync_channel(1);
        held.ask("two", reply, |_| panic!("asked twice")).unwrap();
        held.accept(&answer(&request, json!({"cancelled":true})));
        assert_eq!((answered.try_recv().unwrap(), held.take()), (refused.clone(), vec!["two".to_owned()]));
        let (request, answered) = pushed(&mut held, "three");
        held.begin(vec!["three".into()], Instant::now(), |_| panic!("asked twice")).unwrap();
        held.accept(&answer(&request, json!({"cancelled":true})));
        assert_eq!((answered.try_recv().unwrap(), held.take()), (refused, vec!["three".to_owned()]));
    }
    #[test]
    fn a_stop_with_nothing_unread_waits_for_nothing() {
        let mut held = Withdrawal::default();
        held.begin(vec![], Instant::now(), |_| panic!("nothing to ask")).unwrap();
        assert!(!held.waits(Instant::now()));
    }
}
