//! L5c item 3: `acquireCodevalancheLocalEngineModel` — one observation per
//! engine and model tag, joined by every run that waits while it runs; a run
//! that is stopped leaves alone, and only the last one to leave stops the
//! observation (never the engine's load).
use codevalanche_agent_runtime::provider_routes::engine::{self, acquire, Ready, ReadyDeps, ReadyInput, RuntimeState, StartOutcome, StatusRead};
use serde_json::json;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Barrier, Condvar, Mutex,
    },
    time::{Duration, Instant},
};

const TAG: &str = "deepseek-r1:14b";
const LABEL: &str = "DeepSeek R1 Distill Qwen 14B";

/// The engine as the observation sees it: stopped, then loading once started,
/// then ready once `loaded` is set.
#[derive(Clone, Default)]
struct Script {
    loaded: Arc<AtomicBool>,
    opened: Arc<AtomicUsize>,
    starts: Arc<AtomicUsize>,
    abandoned_seen: Arc<AtomicBool>,
}
struct Scripted {
    script: Script,
    abandoned: Arc<AtomicBool>,
    started: Instant,
}
/// Stopped until the Start, then loading until `loaded`.
fn state(ready: bool, started: bool) -> RuntimeState {
    let runtime = if !ready && !started {
        json!({"status": "stopped", "modelReady": false, "generation": 3})
    } else if ready {
        json!({"status": "ready", "tag": TAG, "modelReady": true, "generation": 3, "modelGeneration": 7, "planVersion": "a".repeat(64), "contextWindowTokens": 8192, "planInputsCurrent": true})
    } else {
        json!({"status": "starting", "tag": TAG, "modelReady": false, "generation": 3})
    };
    engine::normalize(Some(&runtime), true, StatusRead::Answered)
}
impl ReadyDeps for Scripted {
    fn read(&self) -> RuntimeState {
        state(self.script.loaded.load(Ordering::SeqCst), self.script.starts.load(Ordering::SeqCst) > 0)
    }
    fn start(&self, _: &str, _: bool) -> StartOutcome {
        self.script.starts.fetch_add(1, Ordering::SeqCst);
        StartOutcome { ok: true, error: None, message: None, runtime: state(false, true) }
    }
    fn sleep(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
    fn cancelled(&self) -> bool {
        let abandoned = self.abandoned.load(Ordering::SeqCst);
        if abandoned {
            self.script.abandoned_seen.store(true, Ordering::SeqCst);
        }
        abandoned
    }
}
fn input(replan: bool) -> ReadyInput<'static> {
    ReadyInput { model_id: "codevalanche-local:deepseek-r1-14b", model_tag: TAG, model_label: LABEL, replan_if_stale: replan, timeout_ms: 10_000, poll_ms: 10 }
}
fn request(surface: &str, script: &Script, replan: bool, cancelled: &dyn Fn() -> bool) -> Ready {
    let script = script.clone();
    acquire::acquire(
        surface,
        &input(replan),
        move |abandoned| {
            script.opened.fetch_add(1, Ordering::SeqCst);
            Box::new(Scripted { script, abandoned, started: Instant::now() })
        },
        cancelled,
    )
}
fn aborted() -> Ready {
    Ready::Failed { code: "local_engine_model_wait_aborted".into(), message: format!("The run was cancelled while {LABEL} was loading.") }
}
fn wait_for(what: &str, done: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(5);
    while !done() {
        assert!(Instant::now() < until, "{what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn concurrent_runs_share_one_observation_and_its_outcome() {
    let script = Script::default();
    let surface = "http://127.0.0.1:1::/shared";
    let gate = Arc::new(Barrier::new(4));
    let runs: Vec<_> = (0..3)
        .map(|_| {
            let (script, gate) = (script.clone(), gate.clone());
            std::thread::spawn(move || {
                gate.wait();
                request(surface, &script, true, &|| false)
            })
        })
        .collect();
    gate.wait();
    wait_for("the observation opens", || script.starts.load(Ordering::SeqCst) == 1);
    std::thread::sleep(Duration::from_millis(50));
    script.loaded.store(true, Ordering::SeqCst);
    let outcomes: Vec<Ready> = runs.into_iter().map(|run| run.join().unwrap()).collect();
    assert_eq!(script.opened.load(Ordering::SeqCst), 1, "one observation for all three runs");
    assert_eq!(script.starts.load(Ordering::SeqCst), 1, "one Start sent to the engine");
    assert!(matches!(outcomes[0], Ready::Ok { context_window_tokens: Some(8192), binding: Some(_) }), "{:?}", outcomes[0]);
    assert!(outcomes.iter().all(|outcome| *outcome == outcomes[0]));

    // Settled: the next run observes afresh (and finds the model ready).
    assert!(matches!(request(surface, &script, true, &|| false), Ready::Ok { .. }));
    assert_eq!(script.opened.load(Ordering::SeqCst), 2);
}

#[test]
fn a_new_run_preparing_a_replan_never_joins_a_plain_wait() {
    let script = Script::default();
    let surface = "http://127.0.0.1:1::/replan";
    let plain = {
        let script = script.clone();
        std::thread::spawn(move || request(surface, &script, false, &|| false))
    };
    wait_for("the plain observation opens", || script.opened.load(Ordering::SeqCst) == 1);
    let replan = {
        let script = script.clone();
        std::thread::spawn(move || request(surface, &script, true, &|| false))
    };
    wait_for("the replan observation opens", || script.opened.load(Ordering::SeqCst) == 2);
    script.loaded.store(true, Ordering::SeqCst);
    assert!(matches!(plain.join().unwrap(), Ready::Ok { .. }));
    assert!(matches!(replan.join().unwrap(), Ready::Ok { .. }));
    // Another engine (or engine root) is another surface.
    let other = Script { loaded: Arc::new(AtomicBool::new(true)), ..Script::default() };
    assert!(matches!(request("http://127.0.0.1:2::/replan", &other, true, &|| false), Ready::Ok { .. }));
    assert_eq!(other.opened.load(Ordering::SeqCst), 1);
}

#[test]
fn a_stopped_run_leaves_alone_and_the_last_to_leave_ends_the_observation() {
    let script = Script::default();
    let surface = "http://127.0.0.1:1::/cancel";
    let stop_a = Arc::new(AtomicBool::new(false));
    let stop_b = Arc::new(AtomicBool::new(false));
    let run = |stop: &Arc<AtomicBool>| {
        let (script, stop) = (script.clone(), stop.clone());
        std::thread::spawn(move || {
            let left = Instant::now();
            let outcome = request(surface, &script, true, &|| stop.load(Ordering::SeqCst));
            (outcome, left)
        })
    };
    let a = run(&stop_a);
    wait_for("the observation opens", || script.opened.load(Ordering::SeqCst) == 1);
    let b = run(&stop_b);
    std::thread::sleep(Duration::from_millis(100));

    // A leaves promptly with the run's own words; B keeps waiting and the
    // observation keeps going.
    stop_a.store(true, Ordering::SeqCst);
    let (outcome, _) = a.join().unwrap();
    assert_eq!(outcome, aborted());
    std::thread::sleep(Duration::from_millis(100));
    assert!(!script.abandoned_seen.load(Ordering::SeqCst), "one requester leaving does not end the observation");
    assert!(!b.is_finished());

    // B, the last, leaves: the observation is stopped; nothing more is sent.
    let stopped = Instant::now();
    stop_b.store(true, Ordering::SeqCst);
    let (outcome, _) = b.join().unwrap();
    assert_eq!(outcome, aborted());
    assert!(stopped.elapsed() < Duration::from_secs(1), "the stop is observed within a poll");
    wait_for("the observation sees its abandonment", || script.abandoned_seen.load(Ordering::SeqCst));
    assert_eq!(script.starts.load(Ordering::SeqCst), 1);

    // A later run observes afresh rather than joining the abandoned one.
    script.loaded.store(true, Ordering::SeqCst);
    assert!(matches!(request(surface, &script, true, &|| false), Ready::Ok { .. }));
    assert_eq!(script.opened.load(Ordering::SeqCst), 2);
}

#[test]
fn a_run_already_stopped_opens_nothing() {
    let script = Script::default();
    assert_eq!(request("http://127.0.0.1:1::/stopped", &script, true, &|| true), aborted());
    assert_eq!(script.opened.load(Ordering::SeqCst), 0);
}

/// The engine's late answer: whoever asked blocks until it is given.
#[derive(Default)]
struct Answer {
    given: Mutex<bool>,
    signal: Condvar,
}
impl Answer {
    fn wait(&self) {
        drop(self.signal.wait_while(self.given.lock().unwrap(), |given| !*given).unwrap());
    }
    fn give(&self) {
        *self.given.lock().unwrap() = true;
        self.signal.notify_all();
    }
    fn given(&self) -> bool {
        *self.given.lock().unwrap()
    }
}

/// An engine whose answer hangs until `answer` is given. Its clock moves only by the waits asked of it.
struct Hung {
    on_start: bool,
    entered: Arc<AtomicUsize>,
    answer: Arc<Answer>,
    abandoned: Arc<AtomicBool>,
    clock_ms: AtomicU64,
}
impl Hung {
    fn hang(&self) {
        self.entered.fetch_add(1, Ordering::SeqCst);
        self.answer.wait();
    }
}
impl ReadyDeps for Hung {
    fn read(&self) -> RuntimeState {
        if !self.on_start {
            self.hang();
        }
        state(false, false)
    }
    fn start(&self, _: &str, _: bool) -> StartOutcome {
        self.hang();
        StartOutcome { ok: true, error: None, message: None, runtime: state(false, true) }
    }
    fn sleep(&self, ms: u64) {
        self.clock_ms.fetch_add(ms, Ordering::SeqCst);
    }
    fn now_ms(&self) -> u64 {
        self.clock_ms.load(Ordering::SeqCst)
    }
    fn cancelled(&self) -> bool {
        self.abandoned.load(Ordering::SeqCst)
    }
}

/// Stop does not wait for a status read or a Start the engine has not answered.
#[test]
fn a_stop_leaves_while_the_engine_still_owes_an_answer() {
    for on_start in [false, true] {
        let surface = format!("http://127.0.0.1:1::/hung-{on_start}");
        let (entered, answer) = (Arc::new(AtomicUsize::new(0)), Arc::new(Answer::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let run = {
            let (surface, entered, answer, stop) = (surface.clone(), entered.clone(), answer.clone(), stop.clone());
            std::thread::spawn(move || {
                acquire::acquire(&surface, &input(false), move |abandoned| Box::new(Hung { on_start, entered, answer, abandoned, clock_ms: AtomicU64::new(0) }), &|| stop.load(Ordering::SeqCst))
            })
        };
        wait_for("the engine is asked", || entered.load(Ordering::SeqCst) == 1);
        stop.store(true, Ordering::SeqCst);
        wait_for("the stopped run leaves", || run.is_finished());
        assert!(!answer.given());
        assert_eq!(run.join().unwrap(), aborted());
        // The next run is not held by the answer that never came.
        let next = Script { loaded: Arc::new(AtomicBool::new(true)), ..Script::default() };
        assert!(matches!(request(&surface, &next, false, &|| false), Ready::Ok { .. }));
        answer.give();
        assert_eq!(entered.load(Ordering::SeqCst), 1, "the abandoned wait asks for nothing more");
    }
}

/// Every run waiting on one load sees it move, a late one from where it is.
#[test]
fn each_waiting_run_is_told_what_the_engine_answers() {
    let script = Script::default();
    let surface = "http://127.0.0.1:1::/progress";
    let run = || {
        let script = script.clone();
        let told = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = told.clone();
        let thread = std::thread::spawn(move || {
            let open = script.clone();
            acquire::acquire_observed(
                surface,
                &input(false),
                move |abandoned| {
                    open.opened.fetch_add(1, Ordering::SeqCst);
                    Box::new(Scripted { script: open, abandoned, started: Instant::now() })
                },
                &|| false,
                &mut |progress| seen.lock().unwrap().push((progress.status.clone(), progress.tag.clone())),
            )
        });
        (thread, told)
    };
    let loading = ("starting".to_owned(), Some(TAG.to_owned()));
    let (first, first_told) = run();
    wait_for("the first run sees the load", || first_told.lock().unwrap().contains(&loading));
    let (second, second_told) = run();
    wait_for("the second run sees the load", || second_told.lock().unwrap().contains(&loading));
    script.loaded.store(true, Ordering::SeqCst);
    for (thread, told) in [(first, first_told), (second, second_told)] {
        assert!(matches!(thread.join().unwrap(), Ready::Ok { .. }));
        assert_eq!(told.lock().unwrap().last(), Some(&("ready".to_owned(), Some(TAG.to_owned()))));
    }
    assert_eq!((script.opened.load(Ordering::SeqCst), script.starts.load(Ordering::SeqCst)), (1, 1));
}
