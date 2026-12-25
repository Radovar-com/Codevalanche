//! Check of 1.1.58 (11-12 Nov 2026): a run on another local model while a turn
//! still answers on the loaded one failed after three minutes ("did not finish
//! loading within 180s"). It now waits for that turn, never interrupting it,
//! then loads its own model; the loading clock starts when the engine is free,
//! and the wait says so on the run's line.
use codevalanche_agent_runtime::provider_routes::{
    engine::{self, acquire::Progress, Ready, ReadyDeps, ReadyInput, RuntimeState, StartOutcome, StatusRead},
    harness_telemetry::{queued_envelope, LoadingNotice},
};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};

const GEMMA: &str = "gemma4:26b";
const LFM: &str = "lfm2.5:24b-a2b";

fn runtime(tag: &str, status: &str, rounds: u64) -> RuntimeState {
    engine::normalize(
        Some(&json!({"status": status, "tag": tag, "modelReady": status == "ready", "activeRounds": rounds})),
        true,
        StatusRead::Answered,
    )
}

/// The engine as the wait sees it: LFM answers `busy_reads` more reads with a
/// held round, then frees; a start loads Gemma.
struct Engine {
    busy_reads: Cell<u32>,
    started: RefCell<Vec<String>>,
    clock: Cell<u64>,
    cancel_after: Option<u64>,
}
impl ReadyDeps for Engine {
    fn read(&self) -> RuntimeState {
        if !self.started.borrow().is_empty() {
            return runtime(GEMMA, "ready", 0);
        }
        let left = self.busy_reads.get();
        if left > 0 {
            self.busy_reads.set(left - 1);
            return runtime(LFM, "ready", 1);
        }
        runtime(LFM, "ready", 0)
    }
    fn start(&self, model_id: &str, _: bool) -> StartOutcome {
        self.started.borrow_mut().push(model_id.to_owned());
        StartOutcome { ok: true, error: None, message: None, runtime: runtime(GEMMA, "starting", 0) }
    }
    fn sleep(&self, ms: u64) {
        self.clock.set(self.clock.get() + ms);
    }
    fn now_ms(&self) -> u64 {
        self.clock.get()
    }
    fn cancelled(&self) -> bool {
        self.cancel_after.is_some_and(|at| self.clock.get() >= at)
    }
}

fn input() -> ReadyInput<'static> {
    ReadyInput { model_id: "creator-local:gemma4:26b", model_tag: GEMMA, model_label: "Gemma 4 26B", replan_if_stale: true, timeout_ms: 180_000, poll_ms: 1_000 }
}

#[test]
fn a_run_on_another_model_waits_for_the_answering_turn_then_loads_its_own() {
    // Busy for ten minutes: far past the old 180 s, and still no failure.
    let engine = Engine { busy_reads: Cell::new(600), started: RefCell::new(vec![]), clock: Cell::new(0), cancel_after: None };
    let ready = engine::wait_model_ready(&input(), &engine);
    assert!(matches!(ready, Ready::Ok { .. }), "{ready:?}");
    assert_eq!(*engine.started.borrow(), vec!["creator-local:gemma4:26b".to_owned()], "loads once the other turn is done");
    eprintln!("waited {} s for the LFM2.5 turn, then loaded Gemma", engine.clock.get() / 1000);
}

#[test]
fn the_other_model_is_never_switched_out_while_its_turn_answers() {
    // Cancelled (Stop) while waiting: the other turn kept its model; nothing was started.
    let engine = Engine { busy_reads: Cell::new(u32::MAX), started: RefCell::new(vec![]), clock: Cell::new(0), cancel_after: Some(30_000) };
    let ready = engine::wait_model_ready(&input(), &engine);
    match ready {
        Ready::Failed { code, .. } => assert_eq!(code, "local_engine_model_wait_aborted"),
        other => panic!("{other:?}"),
    }
    assert!(engine.started.borrow().is_empty(), "no switch while the other turn answers");
}

#[test]
fn a_free_engine_switches_at_once() {
    let engine = Engine { busy_reads: Cell::new(0), started: RefCell::new(vec![]), clock: Cell::new(0), cancel_after: None };
    assert!(matches!(engine::wait_model_ready(&input(), &engine), Ready::Ok { .. }));
    assert_eq!(engine.started.borrow().len(), 1);
    assert!(engine.clock.get() <= 1_000, "no wait when nothing holds the engine (one poll while it loads)");
}

#[test]
fn the_wait_speaks_on_the_runs_line_as_queued_not_as_an_error() {
    let mut notice = LoadingNotice::new(GEMMA);
    let progress = |tag: &str, status: &str, rounds: u64, at: u64| Progress { status_read: StatusRead::Answered, status: status.into(), tag: Some(tag.into()), active_rounds: rounds, elapsed_ms: at };
    assert_eq!(notice.observe_queued(0, &progress(LFM, "ready", 1, 0)), Some(0));
    assert_eq!(notice.observe_queued(1_000, &progress(LFM, "ready", 1, 1_000)), None, "one line per beat");
    assert_eq!(notice.observe_queued(6_000, &progress(LFM, "ready", 1, 6_000)), Some(6_000));
    assert_eq!(notice.observe_queued(12_000, &progress(LFM, "ready", 0, 12_000)), None, "the engine is free: no longer waiting");
    assert_eq!(notice.observe_queued(18_000, &progress(GEMMA, "ready", 1, 18_000)), None, "same model: no switch to wait for");
    let line: Value = serde_json::from_str(&queued_envelope("codex_cli", Some("Gemma 4 26B"), 6_000)).unwrap();
    assert_eq!(line, json!({"format":"codevalanche.harness_waiting.v1","source":"codex_cli","phase":"queued","modelLabel":"Gemma 4 26B","elapsedMs":6000}));
}

/// The engine's preparation refused the model (not enough free GPU memory, an
/// incomplete file): after the start it answers "stopped" and loads nothing.
struct RefusingEngine {
    started: Cell<bool>,
    clock: Cell<u64>,
}
impl ReadyDeps for RefusingEngine {
    fn read(&self) -> RuntimeState {
        if self.started.get() {
            engine::normalize(Some(&json!({"status": "installed_stopped"})), true, StatusRead::Answered)
        } else {
            runtime(LFM, "ready", 0)
        }
    }
    fn start(&self, _: &str, _: bool) -> StartOutcome {
        self.started.set(true);
        StartOutcome { ok: true, error: Some("codevalanche_local_engine_start_pending".into()), message: None, runtime: runtime(GEMMA, "starting", 0) }
    }
    fn sleep(&self, ms: u64) {
        self.clock.set(self.clock.get() + ms);
    }
    fn now_ms(&self) -> u64 {
        self.clock.get()
    }
    fn cancelled(&self) -> bool {
        false
    }
}

#[test]
fn a_load_the_engine_gave_up_on_says_so_in_seconds_not_after_three_minutes() {
    let engine = RefusingEngine { started: Cell::new(false), clock: Cell::new(0) };
    match engine::wait_model_ready(&input(), &engine) {
        Ready::Failed { code, message } => {
            assert_eq!(code, "local_engine_model_load_failed");
            assert!(message.contains("Gemma 4 26B") && message.contains("graphics card"), "{message}");
        }
        other => panic!("{other:?}"),
    }
    assert!(engine.clock.get() <= 10_000, "said within seconds: {} ms", engine.clock.get());
}

#[test]
fn approved_round_precedes_a_waiting_model_switch() {
    use codevalanche_agent_runtime::provider_routes::engine::turns::{in_line, take_turn};
    use std::{sync::mpsc, time::Duration};

    let held = take_turn(LFM, &|| false, &mut |_, _| {}).unwrap();
    held.yield_place();
    let switching = take_turn(GEMMA, &|| false, &mut |_, _| {}).unwrap();
    let engine = Engine {
        busy_reads: Cell::new(u32::MAX),
        started: RefCell::new(Vec::new()),
        clock: Cell::new(0),
        cancel_after: None,
    };
    assert!(engine::other_model_answering(&engine.read(), GEMMA));

    // The engine cannot switch until the approved conversation finishes.
    let (send, receive) = mpsc::channel();
    let approval = std::thread::spawn(move || {
        held.rejoin();
        let _ = send.send(held);
    });
    let resumed = match receive.recv_timeout(Duration::from_secs(5)) {
        Ok(ticket) => ticket,
        Err(error) => {
            drop(switching);
            approval.join().unwrap();
            panic!("the held round could not resume before the model switch: {error}");
        }
    };
    approval.join().unwrap();
    assert_eq!(in_line(), 2);
    assert!(engine.started.borrow().is_empty());
    engine.busy_reads.set(0);
    drop(resumed);
    assert!(matches!(engine::wait_model_ready(&input(), &engine), Ready::Ok { .. }));
    assert_eq!(*engine.started.borrow(), vec![input().model_id.to_owned()]);
    drop(switching);
    assert_eq!(in_line(), 0);
}
