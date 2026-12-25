//! Stop, and the messages Codex took but has not read yet.
//!
//! Codex accepts a message sent into a turn at once and reads it at its next
//! step; it then echoes it as a `userMessage` item. An interrupt before that
//! drops it: Codex neither starts it later nor keeps it in the thread. So a
//! message without an echo in the stopped turn is one nobody has read.
use super::*;

/// Tells the sender what Codex answered; returns the record of it.
pub(super) fn answer_steer(id: u64, mut pending: PendingSteer, response: Result<Value, codevalanche_codex_adapter::AdapterError>, unread: &mut UnreadSteers) -> Value {
    let verdict = match response {
        Ok(result) if result["turnId"] == pending.turn => ControlReply::Accepted,
        Err(error) if error.code == "request_failed" => ControlReply::Refused("turn_rejected".into()),
        _ => ControlReply::Indeterminate,
    };
    unread.answered(&pending.client_message_id, &verdict);
    if let Some(reply) = pending.reply.take() {
        let _ = reply.try_send(verdict.clone());
    }
    let status = match &verdict {
        ControlReply::Accepted => "accepted",
        ControlReply::Refused(_) => "refused",
        _ => "indeterminate",
    };
    json!({"kind":"steer_ack","requestId":id,"clientMessageId":pending.client_message_id,"status":status,"accepted":verdict==ControlReply::Accepted,"turnId":pending.turn})
}

/// Codex ends an interrupted turn in a few milliseconds. The Stop is told at
/// the latest after this, also by an app-server that does not answer.
const END_WAIT: Duration = Duration::from_millis(3_000);

struct Unread {
    message_id: String,
    text: String,
    accepted: bool,
}

/// The messages written into the turn and not echoed yet, in their order.
#[derive(Default)]
pub(super) struct UnreadSteers(Vec<Unread>);
impl UnreadSteers {
    pub(super) fn sent(&mut self, message_id: &str, text: &str) {
        self.0.push(Unread { message_id: message_id.into(), text: text.into(), accepted: false });
    }
    pub(super) fn answered(&mut self, message_id: &str, verdict: &ControlReply) {
        match verdict {
            ControlReply::Accepted => {
                for steer in self.0.iter_mut().filter(|s| s.message_id == message_id) {
                    steer.accepted = true;
                }
            }
            // Refused: whoever sent it still has it.
            ControlReply::Refused(_) => self.0.retain(|s| s.message_id != message_id),
            _ => {}
        }
    }
    /// A `userMessage` names the message by its id; one from an older Codex,
    /// without the id, by its words.
    pub(super) fn observe(&mut self, method: &str, params: &Value) {
        let item = &params["item"];
        if !method.starts_with("item/") || item["type"] != "userMessage" {
            return;
        }
        let read = match item["clientId"].as_str() {
            Some(id) => self.0.iter().position(|s| s.message_id == id),
            None => {
                let words = item["content"].as_array().map(|parts| {
                    parts.iter().filter_map(|p| p["text"].as_str()).collect::<String>()
                });
                // `item/completed` repeats what `item/started` said: with the
                // same words sent twice, only the first of the two events counts.
                words
                    .filter(|_| method == "item/started")
                    .and_then(|words| self.0.iter().position(|s| s.text == words))
            }
        };
        if let Some(read) = read {
            self.0.remove(read);
        }
    }
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    /// What Codex took and never read. One it did not answer about stays an
    /// unconfirmed delivery, as before.
    pub(super) fn take(&mut self) -> Vec<String> {
        std::mem::take(&mut self.0).into_iter().filter(|s| s.accepted).map(|s| s.message_id).collect()
    }
}

/// After the interrupt: reads on until the turn has ended and every message
/// sent into it is answered, so that a late echo still counts. What it reads
/// goes to `early`, for the ordinary end of the run.
pub(super) fn read_to_the_end(session: &mut Session, turn: &str, steering: &BTreeMap<u64, PendingSteer>, early: &mut Vec<Value>, given_up: impl Fn() -> bool) {
    let deadline = Instant::now() + END_WAIT;
    let mut over = early.iter().any(|event| ends(event, turn));
    while !(over && steering.keys().all(|id| session.has_response(*id))) && Instant::now() < deadline && !given_up() {
        match session.next_event(Some(Duration::from_millis(10))) {
            Ok(event) => {
                over |= ends(&event, turn);
                early.push(event);
            }
            Err(error) if error.code == "timeout" => {}
            Err(_) => return,
        }
    }
}
fn ends(event: &Value, turn: &str) -> bool {
    event["method"] == "turn/completed" && event["params"]["turn"]["id"] == turn
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held(ids: &[(&str, &str)]) -> UnreadSteers {
        let mut held = UnreadSteers::default();
        for (id, text) in ids {
            held.sent(id, text);
            held.answered(id, &ControlReply::Accepted);
        }
        held
    }

    #[test]
    fn a_message_codex_echoed_was_read() {
        let mut steers = held(&[("a", "same"), ("b", "same")]);
        let echo = json!({"item":{"type":"userMessage","clientId":"b","content":[{"type":"text","text":"same"}]}});
        steers.observe("item/started", &echo);
        steers.observe("item/completed", &echo);
        assert_eq!(steers.take(), ["a"]);
    }

    #[test]
    fn an_echo_without_an_id_is_matched_by_its_words_and_once() {
        let mut steers = held(&[("a", "same"), ("b", "same")]);
        let echo = json!({"item":{"type":"userMessage","content":[{"type":"text","text":"same"}]}});
        steers.observe("item/started", &echo);
        steers.observe("item/completed", &echo);
        assert_eq!(steers.take(), ["b"]);
    }

    #[test]
    fn a_refused_or_unanswered_message_is_not_given_back() {
        let mut steers = UnreadSteers::default();
        steers.sent("refused", "x");
        steers.sent("silent", "y");
        steers.answered("refused", &ControlReply::Refused("turn_rejected".into()));
        assert!(steers.take().is_empty());
    }
}
