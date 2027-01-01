//! How fast the CLI's output is taken, and what comes before a turn opens.
use super::*;

/// The incumbent `createClaudeCliStreamFlow` for one provider execution. The
/// collector consults it at each native result and reports proven pickups to
/// it; a stdin write alone never counts as the model having taken a steer.
/// `canParkChild` is false: this actor keeps a child with live background
/// work through the collector's immediate hold release and its own park step,
/// which ends the turn at the same native result.
pub(super) fn install_flow(collector: &mut Collector, started: Instant) -> Rc<RefCell<StreamFlow>> {
    let replay = collector.replays_user_messages();
    let flow = Rc::new(RefCell::new(StreamFlow::new(replay, false)));
    let policy = flow.clone();
    collector.set_turn_result_policy(move |state| -> TurnVerdict {
        policy
            .borrow_mut()
            .on_turn_result(state, started.elapsed().as_millis() as u64)
    });
    let pickups = flow.clone();
    collector.set_steer_pickup_handler(move |pickup| pickups.borrow_mut().on_steer_picked_up(&pickup));
    flow
}

/// Writes a steered message to Claude. The turn owes an answer to it only when the
/// write succeeded; otherwise nothing is left of it here and the words wait for a next turn.
pub(super) fn write_follow_up(
    flow: &RefCell<StreamFlow>,
    withdrawal: &mut Withdrawal,
    message_id: &str,
    content: &Value,
    write: impl FnOnce(&[u8]) -> std::io::Result<()>,
) -> std::io::Result<()> {
    flow.borrow_mut().note_follow_up_delivered();
    let written = withdrawal.write(message_id, |uuid| write(codevalanche_claude_adapter::steered_message_line(content, uuid).as_bytes()));
    if written.is_err() {
        flow.borrow_mut().rollback_follow_up_delivery();
    } else {
        withdrawal.keep_content(message_id, content);
    }
    written
}

/// Writes again, at the head of Claude's line, what "Send now" took out of it.
pub(super) fn write_urgent(open: bool, withdrawal: &mut Withdrawal, process: &mut AgentProcess, resources: &ActorResources) {
    withdrawal.send_urgent(open, |content, uuid| {
        let sending = resources.model.hold_prompt().map_err(|e| std::io::Error::other(e.code))?;
        let written = process.write(codevalanche_claude_adapter::urgent_message_line(content, uuid).as_bytes());
        drop(sending);
        written
    });
}

/// The bytes of a steered message landed: from here a failure is indeterminate,
/// never "not delivered". Delivery is not pickup; the collector now owes this
/// message a picked-up record from later frames.
pub(super) fn landed_follow_up(
    message_id: &str,
    content: &Value,
    reply: mpsc::SyncSender<ControlReply>,
    collector: &mut Collector,
    emitted: &mut usize,
    resources: &ActorResources,
) -> Result<(), String> {
    let turn = collector.active_turn_id();
    collector.flush_held();
    let delivered = commit_events(collector.events(), emitted, resources.sink.as_ref()).and_then(|()| {
        resources.sink.commit(json!({"kind":"steer_ack","source":"claude_cli","clientMessageId":message_id,"status":"accepted","accepted":true,"turnId":turn})).map_err(|e|e.code)
    });
    if let Err(error) = delivered {
        let _ = reply.try_send(ControlReply::Indeterminate);
        return Err(error);
    }
    collector.note_steer_delivered(message_id, codevalanche_claude_adapter::replayed_words(content).as_deref());
    let _ = reply.try_send(ControlReply::Accepted);
    Ok(())
}

/// The messages Claude gave back after a Stop: this turn no longer owes them,
/// and the run owner puts each one back in sight. True when the turn had
/// already ended and only waited for them.
pub(super) fn take_back(
    given_back: &[String],
    flow: &Rc<RefCell<StreamFlow>>,
    collector: &mut Collector,
    emitted: &mut usize,
    resources: &ActorResources,
) -> Result<bool, String> {
    let mut over = false;
    collector.flush_held();
    commit_events(collector.events(), emitted, resources.sink.as_ref())?;
    for message_id in given_back {
        // An answer that comes after the next turn began owes that turn nothing.
        if collector.unread_steers().contains(message_id) {
            collector.forget_steer(message_id);
            over |= flow.borrow_mut().withdraw_follow_up();
        }
        resources
            .sink
            .commit(json!({"kind":"steer_withdrawn","source":"claude_cli","clientMessageId":message_id}))
            .map_err(|e| e.code)?;
    }
    Ok(over)
}

/// Applies the flow's side effects. A pickup record follows the answer text
/// written before it, exactly like the incumbent `emitStdout` hook.
pub(super) fn apply_flow_actions(
    flow: &Rc<RefCell<StreamFlow>>,
    collector: &mut Collector,
    emitted: &mut usize,
    resources: &ActorResources,
    process: Option<&mut AgentProcess>,
    live_input_open: &mut bool,
) -> Result<(), String> {
    let actions = flow.borrow_mut().take_actions();
    let mut process = process;
    for action in actions {
        match action {
            StreamAction::CloseInput(turn_finished) => {
                *live_input_open = false;
                // EOF stops intake, not native generation; a finished turn keeps
                // stdin for a child this actor may still park.
                if !turn_finished {
                    if let Some(process) = process.as_deref_mut() {
                        let _ = process.close_stdin();
                    }
                }
            }
            StreamAction::ReplayAckMissing => collector.note_input_drained_after_missing_replay(),
            StreamAction::PickedUp(pickup) => {
                collector.flush_held();
                commit_events(collector.events(), emitted, resources.sink.as_ref())?;
                resources
                    .sink
                    .commit(json!({"kind":"steer_picked_up","pickup":pickup}))
                    .map_err(|e| e.code)?;
            }
        }
    }
    Ok(())
}

/// What Claude Code still says before the turn this run waits for is open.
#[derive(Default)]
pub(super) struct TurnOpening {
    /// The turn was stopped before its init was read. That init, if it still
    /// comes, is the stopped turn's: it opens no turn and no run of its own.
    pub(super) stopped_init: bool,
    /// The last error that came while this run waited for its turn to open. If
    /// the CLI ends with nothing else said, it is why.
    pub(super) error: Option<String>,
}
impl TurnOpening {
    /// A `result` read while no turn is open.
    pub(super) fn result(&mut self, why_it_ends: bool, text: &str) {
        if why_it_ends {
            self.error = Some(text.to_owned());
        }
        self.stopped_init = false;
    }
    /// The CLI ended: without an answer, its last error is this turn's end.
    pub(super) fn explain_end(self, unanswered: bool, collector: &mut Collector) {
        if let Some(error) = self.error.filter(|_| unanswered && !collector.has_terminal_outcome()) {
            collector.ingest_stdout(&error);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_that_could_not_be_written_leaves_nothing_for_the_turn_to_wait_for() {
        let flow = RefCell::new(StreamFlow::new(true, false));
        let mut withdrawal = Withdrawal::default();
        let broken = |_: &[u8]| Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe));
        assert!(write_follow_up(&flow, &mut withdrawal, "one", &json!("hello"), broken).is_err());
        assert_eq!(flow.borrow().pending_follow_ups(), 0);
        assert_eq!(withdrawal.sent().count(), 0);
        // Stop has nothing to ask back for it.
        withdrawal.begin(vec!["one".into()], Instant::now(), |_| panic!("asked for an unwritten message")).unwrap();

        // The same words, written on a second try, are owed once and go out whole.
        let mut line = Vec::new();
        write_follow_up(&flow, &mut withdrawal, "one", &json!("hello"), |bytes| {
            line.extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        assert_eq!(flow.borrow().pending_follow_ups(), 1);
        assert_eq!(line.last(), Some(&b'\n'));
        let frame: Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(withdrawal.sent().collect::<Vec<_>>(), [frame["uuid"].as_str().unwrap()]);
        assert!(frame["message"].to_string().contains("hello"), "{frame}");

        // A later message that fails takes back only itself.
        assert!(write_follow_up(&flow, &mut withdrawal, "two", &json!("again"), broken).is_err());
        assert_eq!(flow.borrow().pending_follow_ups(), 1);
        assert_eq!(withdrawal.sent().count(), 1);
    }
}
