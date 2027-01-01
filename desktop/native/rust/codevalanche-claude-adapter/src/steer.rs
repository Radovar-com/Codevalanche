//! Live steer delivery versus consumption, ported from the incumbent
//! `claudeCliStreamCollector.ts` (F-12 pickup tracking) and
//! `claudeCliStreamFlow.ts` (turn/steer lifetime). A successful stdin write is
//! delivery only; a pickup is reported solely from later native frames.
use super::*;

#[derive(Clone, Debug)]
pub struct TurnResultState {
    pub pending_background_task_count: usize,
    pub queued_turn_count: u64,
    pub origin_kind: Option<String>,
    /// Claude started on a message that this result does not answer.
    pub message_unanswered: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnVerdict {
    Continue,
    Finish,
}

const PICKUP_EVIDENCE_REPLAY: &str = "native_user_message_replay";

/// `createCodevalancheSteerPickupTracker`: steers still owed a picked-up record.
#[derive(Default)]
pub(crate) struct PickupTracker {
    // Insertion ordered: two steers of one turn are reported in send order.
    pending: Vec<PendingPickup>,
}
struct PendingPickup {
    message_id: String,
    delivered_turn_id: Option<String>,
    outputs_after_delivery: u64,
    still_in_delivered_turn: bool,
}
impl PickupTracker {
    fn note_delivered(&mut self, message_id: &str, turn_id: Option<String>) {
        let message_id = message_id.trim();
        // A repeat of a tracked id is the same message, never a second pickup.
        if message_id.is_empty() || self.pending.iter().any(|p| p.message_id == message_id) {
            return;
        }
        self.pending.push(PendingPickup {
            message_id: message_id.into(),
            delivered_turn_id: turn_id,
            outputs_after_delivery: 0,
            still_in_delivered_turn: true,
        });
    }
    fn note_model_output(&mut self, turn_id: Option<String>) -> Vec<Value> {
        std::mem::take(&mut self.pending)
            .into_iter()
            .map(|mut entry| {
                entry.outputs_after_delivery += 1;
                // Both halves are required: a null id never makes two unknown turns equal.
                let same = entry.still_in_delivered_turn
                    && entry.delivered_turn_id.is_some()
                    && entry.delivered_turn_id == turn_id;
                json!({"messageId":entry.message_id,"deliveredTurnId":entry.delivered_turn_id,"turnId":turn_id,"sameTurn":same,"outputsAfterDelivery":entry.outputs_after_delivery})
            })
            .collect()
    }
    fn note_turn_ended(&mut self) {
        for entry in &mut self.pending {
            entry.still_in_delivered_turn = false;
        }
    }
}
struct PendingReplay {
    message_id: String,
    text: String,
    delivered_turn_id: Option<String>,
    turn_count: u64,
}
struct StartedMessage {
    uuid: String,
    /// Until the replay that repeats them, which proves nothing more.
    words: Option<String>,
}
/// Collector-side steer state; owned by [`Collector`].
#[derive(Default)]
pub(crate) struct CollectorSteer {
    in_flight_message_at_last_steer: Option<String>,
    initial_user_replay_observed: bool,
    input_drained_after_missing_replay: bool,
    pending_user_replays: Vec<PendingReplay>,
    pickups: PickupTracker,
    /// The messages Claude said it started on, until a result answers them.
    started: Vec<StartedMessage>,
    /// The steps the main agent asked for that have not ended yet.
    running_tools: std::collections::BTreeSet<String>,
    handler: Option<Box<dyn FnMut(Value)>>,
}
impl CollectorSteer {
    pub(crate) fn drained_after_missing_replay(&self) -> bool {
        self.input_drained_after_missing_replay
    }
    pub(crate) fn background_release_waits_for_pickup(&self) -> bool {
        !self.input_drained_after_missing_replay
            && (!self.started.is_empty() || !self.pending_user_replays.is_empty() || !self.pickups.pending.is_empty())
    }
}

impl Collector {
    /// Whether the launch asked Claude to replay user messages (`--replay-user-messages`).
    pub fn replays_user_messages(&self) -> bool {
        self.options["replayUserMessages"] == true
    }
    fn format_turn_id(&self, ordinal: u64) -> String {
        match (&self.session, self.session_conflict) {
            (Some(session), false) => format!("{session}#{ordinal}"),
            _ => format!("#{ordinal}"),
        }
    }
    /// F-12: the identity of the turn currently in flight. Claude Code has no
    /// turn id of its own; the `result` closing this turn increments the same
    /// counter to the same value.
    pub fn active_turn_id(&self) -> String {
        self.format_turn_id(self.turns + 1)
    }
    /// Called with every steer proven CONSUMED (never on mere delivery).
    pub fn set_steer_pickup_handler(&mut self, handler: impl FnMut(Value) + 'static) {
        self.steer.handler = Some(Box::new(handler))
    }
    /// F3 follow-up: a turn the CLI started by itself replays no user message;
    /// the next replay is a steer's.
    pub fn note_harness_turn(&mut self) {
        self.steer.initial_user_replay_observed = true
    }
    /// The stream flow drained input after a missing native replay ACK.
    pub fn note_input_drained_after_missing_replay(&mut self) {
        self.steer.input_drained_after_missing_replay = true
    }
    /// F-12: a steer just reached this session's stdin. This records delivery
    /// against the in-flight turn; it is not evidence that the model saw it.
    pub fn note_steer_delivered(&mut self, message_id: &str, text: Option<&str>) {
        self.steer.in_flight_message_at_last_steer = Some(self.message_id.clone());
        // #76: a message the harness took is work again.
        self.background_hold_pending = false;
        let turn = self.active_turn_id();
        if self.replays_user_messages() {
            if let Some(text) = text {
                if !self
                    .steer
                    .pending_user_replays
                    .iter()
                    .any(|p| p.message_id == message_id)
                {
                    self.steer.pending_user_replays.push(PendingReplay {
                        message_id: message_id.into(),
                        text: text.into(),
                        delivered_turn_id: Some(turn),
                        turn_count: self.turns,
                    });
                }
            }
        } else {
            self.steer.pickups.note_delivered(message_id, Some(turn));
        }
    }
    /// The steers this session took and has not read yet, in send order.
    pub fn unread_steers(&self) -> Vec<String> {
        let replays = self.steer.pending_user_replays.iter().map(|p| &p.message_id);
        replays.chain(self.steer.pickups.pending.iter().map(|p| &p.message_id)).cloned().collect()
    }
    /// The steers Claude never read, now that its output has ended. One without a replay
    /// may have answered them unsaid, so nothing is claimed there.
    pub fn steers_lost_at_exit(&self) -> Vec<String> {
        if self.steer.input_drained_after_missing_replay { Vec::new() } else { self.unread_steers() }
    }
    /// The session gave this steer back unread: it is owed no pickup.
    pub fn forget_steer(&mut self, message_id: &str) {
        self.steer.pending_user_replays.retain(|p| p.message_id != message_id);
        self.steer.pickups.pending.retain(|p| p.message_id != message_id);
    }
    /// Top-level assistant frame (nested frames never reach this point).
    pub(crate) fn steer_observe_assistant(&mut self, e: &Value) {
        if self.steer.handler.is_none() || self.replays_user_messages() {
            return;
        }
        let same_message = e["message"]["id"]
            .as_str()
            .is_some_and(|id| Some(id) == self.steer.in_flight_message_at_last_steer.as_deref());
        if same_message {
            return;
        }
        let turn = Some(self.active_turn_id());
        for pickup in self.steer.pickups.note_model_output(turn) {
            if let Some(handler) = self.steer.handler.as_mut() {
                handler(pickup)
            }
        }
    }
    /// Top-level user frame: an exact ordered native replay proves consumption.
    pub(crate) fn steer_observe_user(&mut self, e: &Value) {
        if !self.replays_user_messages() || e["isReplay"] != true {
            return;
        }
        let text = replayed_words(&e["message"]["content"]);
        if !self.steer.initial_user_replay_observed {
            self.steer.initial_user_replay_observed = true;
            return;
        }
        let Some(text) = text else { return };
        if let Some(started) = self.steer.started.iter_mut().find(|s| s.words.as_ref() == Some(&text)) {
            started.words = None;
            return;
        }
        // Not always the oldest: "Send now" lets a message pass the ones before it.
        if let Some(at) = self.steer.pending_user_replays.iter().position(|p| p.text == text) {
            self.steer_read(at);
        }
    }
    /// Claude says it started on this message. That comes at once, while the
    /// replay waits for the model's first word, and is one frame per message
    /// where a single replay may repeat several of them.
    pub fn note_steer_started(&mut self, message_id: &str, uuid: &str) {
        if let Some(at) = self.steer.pending_user_replays.iter().position(|p| p.message_id == message_id) {
            let words = Some(self.steer.pending_user_replays[at].text.clone());
            self.steer.started.push(StartedMessage { uuid: uuid.into(), words });
            // Its turn is about to open: nothing is over yet.
            self.background_hold_pending = false;
            self.steer_read(at);
        }
    }
    /// Claude is done with this message: no result is owed to it any more.
    pub fn note_steer_over(&mut self, uuid: &str) {
        self.steer.started.retain(|s| s.uuid != uuid);
    }
    /// A result names the messages it answers. True when Claude has started on one it
    /// does not name: the answer that was cut there ends, the turn does not.
    /// An older Claude names nothing, and its result settles all.
    pub(crate) fn steer_result_leaves_a_message(&mut self, e: &Value) -> bool {
        let answered = e["user_message_uuids"].as_array().filter(|uuids| !uuids.is_empty());
        self.steer.started.retain(|s| answered.is_some_and(|uuids| uuids.iter().all(|uuid| *uuid != json!(s.uuid))));
        !self.steer.started.is_empty()
    }
    fn steer_read(&mut self, at: usize) {
        let pending = self.steer.pending_user_replays.remove(at);
        let turn = self.active_turn_id();
        let same = pending.turn_count == self.turns
            && pending.delivered_turn_id.as_deref() == Some(turn.as_str());
        let pickup = json!({"messageId":pending.message_id,"deliveredTurnId":pending.delivered_turn_id,"turnId":turn,"sameTurn":same,"outputsAfterDelivery":0,"evidenceKind":PICKUP_EVIDENCE_REPLAY});
        if let Some(handler) = self.steer.handler.as_mut() {
            handler(pickup)
        }
    }
    /// A user turn ended (a zero-turn housekeeping result under replay does not).
    pub(crate) fn steer_turn_ended(&mut self) {
        self.steer.pickups.note_turn_ended();
        self.steer.in_flight_message_at_last_steer = None;
        self.steer.running_tools.clear();
    }
    /// Whether the main agent is inside a step (a command, an edit, a question to the person).
    pub fn runs_a_step(&self) -> bool {
        !self.steer.running_tools.is_empty()
    }
    /// Top-level assistant and user frames only: a helper's steps are its own.
    pub(crate) fn steer_observe_steps(&mut self, e: &Value) {
        for block in e["message"]["content"].as_array().into_iter().flatten() {
            if block["type"] == "tool_use" {
                self.steer.running_tools.extend(block["id"].as_str().map(str::to_owned));
            } else if block["type"] == "tool_result" {
                self.steer.running_tools.remove(block["tool_use_id"].as_str().unwrap_or_default());
            }
        }
    }
}
/// `String(value)` for the non-string scalars a text block could carry.
fn js_string(value: &Value) -> String {
    match value {
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Array(_) | Value::Object(_) => {
            if value.is_array() {
                value
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| if v.is_null() { String::new() } else { js_string(v) })
                    .collect::<Vec<_>>()
                    .join(",")
            } else {
                "[object Object]".into()
            }
        }
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
    }
}

/// Side effects the incumbent flow performed through callbacks.
#[derive(Clone, Debug, PartialEq)]
pub enum StreamAction {
    /// `closeLiveInput(turnFinished)`: stop accepting steers; when the turn
    /// did not finish normally the caller also ends stdin so the harness drains.
    CloseInput(bool),
    /// `onReplayAckMissing`: no native replay arrived after a completed result.
    ReplayAckMissing,
    /// A consumed steer; the caller publishes [`steer_picked_up_envelope`].
    PickedUp(Value),
}
/// Owns only the stream-json turn/steer lifetime, never the child process.
/// Time is supplied by the caller in monotonic milliseconds.
pub struct StreamFlow {
    native_replay: bool,
    can_park_child: bool,
    pending_follow_ups: i64,
    awaiting_initial_user_result: bool,
    ack_deadline_ms: Option<u64>,
    draining_after_missing_ack: bool,
    actions: Vec<StreamAction>,
}
/// Bounds only acknowledgment after a completed native result; it never
/// interrupts a model or declares generation complete.
pub const NATIVE_REPLAY_ACK_WAIT_MS: u64 = 2_000;
impl StreamFlow {
    pub fn new(native_replay: bool, can_park_child: bool) -> Self {
        Self {
            native_replay,
            can_park_child,
            pending_follow_ups: 0,
            awaiting_initial_user_result: true,
            ack_deadline_ms: None,
            draining_after_missing_ack: false,
            actions: Vec::new(),
        }
    }
    pub fn note_follow_up_delivered(&mut self) -> i64 {
        self.pending_follow_ups += 1;
        self.pending_follow_ups
    }
    pub fn rollback_follow_up_delivery(&mut self) {
        self.pending_follow_ups -= 1;
    }
    /// A delivered follow-up came back unread. True when the turn's result was
    /// already in and only its acknowledgment was awaited.
    pub fn withdraw_follow_up(&mut self) -> bool {
        self.pending_follow_ups = (self.pending_follow_ups - 1).max(0);
        self.pending_follow_ups == 0 && self.ack_deadline_ms.take().is_some()
    }
    /// The run took a turn the CLI started by itself.
    pub fn note_harness_turn(&mut self) {
        self.awaiting_initial_user_result = false;
    }
    pub fn pending_follow_ups(&self) -> i64 {
        self.pending_follow_ups
    }
    pub fn ack_pending(&self) -> bool {
        self.ack_deadline_ms.is_some()
    }
    pub fn take_actions(&mut self) -> Vec<StreamAction> {
        std::mem::take(&mut self.actions)
    }
    /// Fires the armed acknowledgment wait once it is due.
    pub fn poll(&mut self, now_ms: u64) {
        if self.ack_deadline_ms.is_some_and(|deadline| now_ms >= deadline) {
            self.drain_unconfirmed_input();
        }
    }
    pub fn dispose(&mut self) {
        self.ack_deadline_ms = None;
    }
    fn drain_unconfirmed_input(&mut self) {
        self.ack_deadline_ms = None;
        if self.draining_after_missing_ack {
            return;
        }
        self.draining_after_missing_ack = true;
        self.pending_follow_ups = 0;
        self.actions.push(StreamAction::ReplayAckMissing);
        // EOF stops intake, not native generation.
        self.actions.push(StreamAction::CloseInput(false));
    }
    pub fn on_turn_result(&mut self, state: &TurnResultState, now_ms: u64) -> TurnVerdict {
        if self.draining_after_missing_ack {
            return TurnVerdict::Continue;
        }
        let housekeeping = state.origin_kind.as_deref() == Some("task-notification");
        // Resume can replay a zero-turn task-notification result before the
        // newly written user message runs. It cannot consume that message.
        if self.awaiting_initial_user_result && housekeeping {
            return TurnVerdict::Continue;
        }
        if !housekeeping {
            self.awaiting_initial_user_result = false;
        }
        // Its own result is still to come, however long the model takes.
        if state.message_unanswered {
            return TurnVerdict::Continue;
        }
        if self.pending_follow_ups > 0 {
            if self.native_replay {
                if self.ack_deadline_ms.is_some() {
                    self.drain_unconfirmed_input()
                } else {
                    self.ack_deadline_ms = Some(now_ms.saturating_add(NATIVE_REPLAY_ACK_WAIT_MS));
                }
            } else {
                self.pending_follow_ups -= 1;
            }
            return TurnVerdict::Continue;
        }
        if state.pending_background_task_count > 0
            && state.queued_turn_count == 0
            && self.can_park_child
        {
            self.actions.push(StreamAction::CloseInput(true));
            self.ack_deadline_ms = None;
            return TurnVerdict::Finish;
        }
        if state.pending_background_task_count > 0 || state.queued_turn_count > 0 {
            return TurnVerdict::Continue;
        }
        self.actions.push(StreamAction::CloseInput(true));
        self.ack_deadline_ms = None;
        TurnVerdict::Finish
    }
    pub fn on_steer_picked_up(&mut self, pickup: &Value) {
        // Native replay accounts for consumption directly, in any user turn.
        // The older-CLI fallback still consumes only an in-flight pickup here.
        if (pickup["sameTurn"] == true || self.native_replay) && self.pending_follow_ups > 0 {
            self.pending_follow_ups -= 1;
        }
        // Claude is on its next turn: that turn's result waits for the messages still behind.
        self.ack_deadline_ms = None;
        self.actions.push(StreamAction::PickedUp(pickup.clone()));
    }
}
fn trimmed_or_null(value: &Value) -> Value {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or(Value::Null, |s| json!(s))
}
pub const STEER_PICKED_UP_FORMAT: &str = "codevalanche.harness_steer_picked_up.v1";
/// `buildCodevalancheHarnessSteerPickedUpEnvelope` for a Claude pickup.
pub fn steer_picked_up_envelope(run_id: &str, pickup: &Value, picked_up_at: &str) -> Value {
    let evidence = if pickup["evidenceKind"] == PICKUP_EVIDENCE_REPLAY {
        json!({"kind":PICKUP_EVIDENCE_REPLAY})
    } else {
        json!({"kind":"model_output_after_delivery","outputsAfterDelivery":pickup["outputsAfterDelivery"]})
    };
    json!({"format":STEER_PICKED_UP_FORMAT,"source":"claude_cli","runId":run_id,"messageId":pickup["messageId"],"deliveredTurnId":trimmed_or_null(&pickup["deliveredTurnId"]),"turnId":trimmed_or_null(&pickup["turnId"]),"sameTurn":pickup["sameTurn"]==true,"evidence":evidence,"pickedUpAt":picked_up_at})
}
/// `buildCodevalancheHarnessSteerDeliveredEnvelope` for a Claude delivery.
pub fn steer_delivered_envelope(
    run_id: &str,
    message_id: &str,
    turn_id: Option<&str>,
    delivered_at: &str,
) -> Value {
    json!({"format":"codevalanche.harness_steer_delivered.v1","source":"claude_cli","runId":run_id,"messageId":message_id,"turnId":trimmed_or_null(&json!(turn_id)),"deliveredAt":delivered_at})
}
/// The record's name, read back by the handoff history.
pub const STEER_WITHDRAWN_FORMAT: &str = "codevalanche.harness_steer_withdrawn.v1";
/// A steer the harness took and gave back unread when the person pressed Stop.
pub fn steer_withdrawn_envelope(run_id: &str, message_id: &str, withdrawn_at: &str) -> Value {
    json!({"format":STEER_WITHDRAWN_FORMAT,"source":"claude_cli","runId":run_id,"messageId":message_id,"withdrawnAt":withdrawn_at})
}
/// The words of a user message: itself, or its text blocks without the files beside them.
pub fn replayed_words(content: &Value) -> Option<String> {
    if let Some(s) = content.as_str() {
        return Some(s.to_owned());
    }
    content.as_array().map(|blocks| {
        blocks
            .iter()
            .filter(|b| b.is_object() && b["type"] == "text")
            .map(|b| match &b["text"] {
                Value::Null => String::new(),
                Value::String(s) => s.clone(),
                other => js_string(other),
            })
            .collect::<String>()
    })
}
/// A message for the running turn, named so that a Stop can ask for it back.
pub fn steered_message_line(content: &Value, uuid: &str) -> String {
    format!(
        "{}\n",
        json!({"type":"user","uuid":uuid,"message":{"role":"user","content":content}})
    )
}
/// The same, read at once: Claude ends what it is writing there, keeps it, and answers this
/// next. A command it runs is let to finish, and work in the background goes on.
pub fn urgent_message_line(content: &Value, uuid: &str) -> String {
    format!(
        "{}\n",
        json!({"type":"user","uuid":uuid,"priority":"now","message":{"role":"user","content":content}})
    )
}
/// `formatClaudeCliUserMessageLine`.
pub fn user_message_line(message: &str) -> String {
    format!(
        "{}\n",
        json!({"type":"user","message":{"role":"user","content":message}})
    )
}
