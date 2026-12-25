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

/// The messages Claude gave back after a Stop: this turn no longer owes them,
/// and the run owner puts each one back in sight. True when the turn had
/// already ended and only waited for them.
pub(super) fn take_back(
    given_back: Vec<String>,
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
        if collector.unread_steers().contains(&message_id) {
            collector.forget_steer(&message_id);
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
