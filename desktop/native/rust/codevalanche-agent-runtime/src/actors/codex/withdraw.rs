//! Stop, and the messages Codex took but has not read yet.
//!
//! Codex accepts a message sent into a turn at once and reads it at its next
//! step; it then echoes it as a `userMessage` item. An interrupt before that
//! drops it: Codex neither starts it later nor keeps it in the thread. So a
//! message without an echo in the stopped turn is one nobody has read.
//!
//! The echo is also the proof that the agent read it. A turn that ends by itself
//! may still owe an answer: a message it recorded with nothing sampled after it,
//! or one it accepted and never took in. One more turn answers each, once.
use super::*;

/// The message is in the conversation already; its words are not sent again.
const REPLY_INPUT: &str = "Reply to the message I sent while you were finishing your previous answer. It is already in this conversation above; do not repeat work that is already done.";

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

/// The answers Codex has given by now, for the ordered durable queue: the next
/// message never waits behind old streamed output.
pub(super) fn answer_steers(session: &mut Session, steering: &mut BTreeMap<u64, PendingSteer>, unread: &mut UnreadSteers) -> Vec<Value> {
    let mut answers = Vec::new();
    for id in steering.keys().copied().collect::<Vec<_>>() {
        if let Some(response) = session.take_response(id) {
            answers.extend(steering.remove(&id).map(|pending| answer_steer(id, pending, response, unread)));
        } else if let Some(reply) = steering.get_mut(&id).filter(|p| Instant::now() >= p.deadline).and_then(|p| p.reply.take()) {
            let _ = reply.try_send(ControlReply::Indeterminate);
        }
    }
    answers
}

/// The turn is over: a message still being sent may have been accepted just
/// before. Waits for what Codex says of it, at most as long as its sender does.
pub(super) fn settle(session: &mut Session, steering: &BTreeMap<u64, PendingSteer>, given_up: impl Fn() -> bool) {
    while !given_up() && steering.iter().any(|(id, p)| !session.has_response(*id) && Instant::now() < p.deadline) {
        if session.wait(Duration::from_millis(10)).is_err_and(|error| error.code != "timeout") {
            return;
        }
    }
}

/// Codex ends an interrupted turn in a few milliseconds. The Stop is told at
/// the latest after this, also by an app-server that does not answer.
const END_WAIT: Duration = Duration::from_millis(3_000);

struct Steer {
    message_id: String,
    text: String,
    /// The turn it was written into, and the one that read it.
    turn: String,
    read_by: Option<String>,
    accepted: bool,
    pickup_told: bool,
    /// The model said something after reading it, or a turn was started for it.
    settled: bool,
}

/// The messages written into the turn, in their order.
#[derive(Default)]
pub(super) struct UnreadSteers {
    steers: Vec<Steer>,
    /// This Codex names the message it echoes.
    names_echoes: bool,
}
impl UnreadSteers {
    pub(super) fn sent(&mut self, message_id: &str, text: &str, turn: &str) {
        self.steers.push(Steer { message_id: message_id.into(), text: text.into(), turn: turn.into(),
            read_by: None, accepted: false, pickup_told: false, settled: false });
    }
    pub(super) fn answered(&mut self, message_id: &str, verdict: &ControlReply) {
        match verdict {
            ControlReply::Accepted => {
                for steer in self.steers.iter_mut().filter(|s| s.message_id == message_id) {
                    steer.accepted = true;
                }
            }
            // Refused: whoever sent it still has it.
            ControlReply::Refused(_) => self.steers.retain(|s| s.message_id != message_id),
            _ => {}
        }
    }
    /// A `userMessage` names the message by its id; one from an older Codex,
    /// without the id, by its words. What an agent of the conversation says is
    /// not about them.
    pub(super) fn observe(&mut self, method: &str, params: &Value, thread: &str) {
        let item = &params["item"];
        if !matches!(method, "item/started" | "item/completed") || params["threadId"].as_str().is_some_and(|id| id != thread) {
            return;
        }
        if item["type"] != "userMessage" {
            if method == "item/started" {
                self.steers.iter_mut().filter(|s| s.read_by.is_some()).for_each(|s| s.settled = true);
            }
            return;
        }
        self.names_echoes |= item.get("clientId").is_some();
        let mut unread = self.steers.iter_mut().filter(|s| s.read_by.is_none());
        let read = match item["clientId"].as_str() {
            Some(id) => unread.find(|s| s.message_id == id),
            None => {
                let words = item["content"].as_array().map(|parts| {
                    parts.iter().filter_map(|p| p["text"].as_str()).collect::<String>()
                });
                // `item/completed` repeats what `item/started` said: with the
                // same words sent twice, only the first of the two events counts.
                words
                    .filter(|_| method == "item/started")
                    .and_then(|words| unread.find(|s| s.text == words))
            }
        };
        if let Some(read) = read {
            read.read_by = Some(params["turnId"].as_str().unwrap_or(&read.turn).to_owned());
            // Only what comes after the echo was said with the message in sight.
            read.settled = false;
        }
    }
    pub(super) fn is_empty(&self) -> bool {
        self.steers.iter().all(|s| s.read_by.is_some())
    }
    /// "Read by the agent", once for each message and never before its delivery.
    pub(super) fn pickups(&mut self) -> Vec<Value> {
        let read = self.steers.iter_mut().filter(|s| s.accepted && !s.pickup_told);
        read.filter_map(|s| {
            let turn = s.read_by.as_ref()?;
            s.pickup_told = true;
            Some(json!({"kind":"steer_picked_up","pickup":{"source":"codex_cli","messageId":s.message_id,
                "deliveredTurnId":s.turn,"turnId":turn,"sameTurn":*turn == s.turn,"evidenceKind":"native_user_message_replay"}}))
        }).collect()
    }
    /// The turn ended by itself: what the next one is asked, when it left a
    /// message without an answer.
    pub(super) fn reply_turn(&mut self, turn: &Value) -> Option<Value> {
        let names_echoes = self.names_echoes;
        let mut recorded = false;
        let mut never_read = None;
        for steer in self.steers.iter_mut().filter(|s| !s.settled) {
            if steer.read_by.is_some() {
                steer.settled = true;
                recorded = true;
            } else if steer.accepted && names_echoes && never_read.is_none() {
                never_read = Some(steer);
            }
        }
        if !recorded && never_read.is_none() {
            return None;
        }
        let mut turn = turn.clone();
        let words = if recorded {
            REPLY_INPUT.to_owned()
        } else {
            // Codex never recorded it: its own words go, under its own name.
            let steer = never_read?;
            steer.settled = true;
            turn["clientUserMessageId"] = json!(steer.message_id);
            steer.text.clone()
        };
        turn["input"] = json!([{"type":"text","text":words,"text_elements":[]}]);
        Some(turn)
    }
    /// What Codex took and never read. One it did not answer about stays an
    /// unconfirmed delivery, as before.
    pub(super) fn take(&mut self) -> Vec<String> {
        std::mem::take(&mut self.steers).into_iter().filter(|s| s.accepted && s.read_by.is_none()).map(|s| s.message_id).collect()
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
            held.sent(id, text, "t");
            held.answered(id, &ControlReply::Accepted);
        }
        held
    }

    #[test]
    fn a_message_codex_echoed_was_read() {
        let mut steers = held(&[("a", "same"), ("b", "same")]);
        let echo = json!({"item":{"type":"userMessage","clientId":"b","content":[{"type":"text","text":"same"}]}});
        steers.observe("item/started", &echo, "root");
        steers.observe("item/completed", &echo, "root");
        assert_eq!(steers.take(), ["a"]);
    }

    #[test]
    fn an_echo_without_an_id_is_matched_by_its_words_and_once() {
        let mut steers = held(&[("a", "same"), ("b", "same")]);
        let echo = json!({"item":{"type":"userMessage","content":[{"type":"text","text":"same"}]}});
        steers.observe("item/started", &echo, "root");
        steers.observe("item/completed", &echo, "root");
        assert_eq!(steers.take(), ["b"]);
    }

    #[test]
    fn a_refused_or_unanswered_message_is_not_given_back() {
        let mut steers = UnreadSteers::default();
        steers.sent("refused", "x", "t");
        steers.sent("silent", "y", "t");
        steers.answered("refused", &ControlReply::Refused("turn_rejected".into()));
        assert!(steers.take().is_empty());
    }

    fn echo(id: &str, turn: &str) -> Value {
        json!({"threadId":"root","turnId":turn,"item":{"type":"userMessage","clientId":id,"content":[{"type":"text","text":"words"}]}})
    }

    #[test]
    fn a_read_message_is_told_once_and_only_after_its_delivery() {
        let mut steers = UnreadSteers::default();
        steers.sent("a", "words", "t");
        steers.observe("item/started", &echo("a", "t"), "root");
        assert!(steers.pickups().is_empty(), "Codex has not said that it took it");
        steers.answered("a", &ControlReply::Accepted);
        let told = steers.pickups();
        assert_eq!((told.len(), &told[0]["pickup"]["messageId"], &told[0]["pickup"]["sameTurn"]), (1, &json!("a"), &json!(true)));
        steers.observe("item/completed", &echo("a", "t"), "root");
        assert!(steers.pickups().is_empty());
        assert!(steers.is_empty() && steers.take().is_empty(), "a Stop does not give back what was read");
    }

    #[test]
    fn a_message_left_without_an_answer_gets_one_turn() {
        let base = json!({"threadId":"root","input":[{"type":"text","text":"first"}],"model":"m"});
        let said = |thread: &str| json!({"threadId":thread,"turnId":"t","item":{"type":"agentMessage"}});
        // Answered in its own turn.
        let mut steers = held(&[("a", "words")]);
        steers.observe("item/started", &echo("a", "t"), "root");
        steers.observe("item/started", &said("root"), "root");
        assert_eq!(steers.reply_turn(&base), None);
        // Recorded, and only another agent spoke after it.
        let mut steers = held(&[("a", "words")]);
        steers.observe("item/started", &echo("a", "t"), "root");
        steers.observe("item/started", &said("helper"), "root");
        let turn = steers.reply_turn(&base).unwrap();
        assert_eq!((&turn["input"][0]["text"], &turn["model"]), (&json!(REPLY_INPUT), &json!("m")));
        assert_eq!(steers.reply_turn(&base), None, "once");
        // Accepted and never recorded: the words themselves, one message a turn.
        let mut steers = held(&[("a", "one"), ("b", "two")]);
        steers.observe("item/started", &json!({"threadId":"root","item":{"type":"userMessage","clientId":null}}), "root");
        for (id, words) in [("a", "one"), ("b", "two")] {
            let turn = steers.reply_turn(&base).unwrap();
            assert_eq!((&turn["clientUserMessageId"], &turn["input"][0]["text"]), (&json!(id), &json!(words)));
        }
        assert_eq!(steers.reply_turn(&base), None);
        // A Codex that names no echo leaves nothing to tell the two apart.
        assert_eq!(held(&[("a", "words")]).reply_turn(&base), None);
    }
}
