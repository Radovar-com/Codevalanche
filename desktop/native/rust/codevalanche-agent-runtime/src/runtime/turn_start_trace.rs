//! n10 H3.1: where the time goes between a turn's admission and the moment
//! its CLI process starts (or, for a CLI the app keeps alive, receives the
//! turn). The audit saw 3-11 s, sometimes 10-24 s, and nobody could say which
//! step held it. Every step of a start leaves its timestamp here; once the
//! process started, one `turn_start.timing` line in the run trace names each
//! step's cost and the slowest one, so the fix aims at the longest step.
//!
//! A start is opened on the admitting thread before its run id exists
//! ([`open`], [`step`]), bound to the run id once `run.started` is written
//! ([`bind`]), and continued from any thread by run id ([`run_step`]). It
//! ends at [`process_started`] or, for a run that ended before any process,
//! at [`abandon`]. Best effort and bounded: nothing here is on a run's
//! critical path, and a start nobody finishes is dropped after
//! [`FORGET_AFTER`].
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The step every finished start ends with.
pub const PROCESS_STARTED: &str = "process_started";
/// A start still open after this is dropped without a line.
pub const FORGET_AFTER: Duration = Duration::from_secs(10 * 60);
/// Open starts kept at once; past it the oldest are dropped.
const OPEN_MAX: usize = 256;
/// Finished timings kept for [`recent`] (the PC's 20-start measurement).
const RECENT_MAX: usize = 64;

#[derive(Debug, Clone)]
struct Timing {
    began: Instant,
    steps: Vec<(String, Instant)>,
    incident: Option<(String, String)>,
}

impl Timing {
    fn new() -> Self {
        Self { began: Instant::now(), steps: Vec::new(), incident: None }
    }
    fn mark(&mut self, step: &str) {
        self.steps.push((step.to_owned(), Instant::now()));
    }
    /// `{steps:[{step, ms, atMs}], totalMs, slowest, slowestMs, outcome}`:
    /// `ms` is the time since the previous step (the step's own cost),
    /// `atMs` the time since the start was opened.
    fn summary(&self, outcome: &str) -> Value {
        let mut previous = self.began;
        let mut rows = Vec::with_capacity(self.steps.len());
        let mut slowest: Option<(&str, u64)> = None;
        for (step, at) in &self.steps {
            let ms = at.saturating_duration_since(previous).as_millis() as u64;
            if slowest.is_none_or(|(_, longest)| ms > longest) {
                slowest = Some((step.as_str(), ms));
            }
            rows.push(json!({"step": step, "ms": ms, "atMs": at.saturating_duration_since(self.began).as_millis() as u64}));
            previous = *at;
        }
        let total = self.steps.last().map(|(_, at)| at.saturating_duration_since(self.began)).unwrap_or_default();
        let mut summary = json!({
            "steps": rows,
            "totalMs": total.as_millis() as u64,
            "slowest": slowest.map(|(step, _)| step),
            "slowestMs": slowest.map(|(_, ms)| ms),
            "outcome": outcome,
        });
        if let Some((incident_id, request_id)) = &self.incident {
            summary["incidentId"] = json!(incident_id);
            summary["requestId"] = json!(request_id);
        }
        summary
    }
}

#[derive(Default)]
struct Registry {
    open: HashMap<String, Timing>,
    recent: VecDeque<(String, Value)>,
}

fn registry() -> std::sync::MutexGuard<'static, Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner())
}

thread_local! {
    /// The start being admitted on this thread, before its run id exists.
    static PENDING: RefCell<Option<Timing>> = const { RefCell::new(None) };
}

/// Opens a new start on this thread (a route, when its request arrives).
/// The guard drops whatever is still open on this thread when the route
/// returns, so an early refusal never lends its clock to a later start.
#[must_use = "the start closes when the guard drops"]
pub fn open() -> Opened {
    PENDING.with(|pending| *pending.borrow_mut() = Some(Timing::new()));
    Opened(())
}

/// See [`open`].
pub struct Opened(());
impl Drop for Opened {
    fn drop(&mut self) {
        let pending = PENDING.with(|pending| pending.borrow_mut().take());
        if let Some(timing) = pending.filter(|timing| timing.incident.is_some()) {
            super::run_trace::trace("", "turn_start.timing", timing.summary("ended_before_admission"));
        }
    }
}

/// The admission's own opening: keeps the clock of a start the route opened
/// on this thread, else opens one. The guard closes it on every exit that
/// did not [`bind`] it (a refusal, an error), whichever caller admitted, so
/// a refused start never lends its clock to the next one on this thread
/// (RV5 C1). After [`bind`] there is nothing left to close.
#[must_use = "the start closes when the guard drops, unless it was bound"]
pub fn open_if_none() -> Opened {
    PENDING.with(|pending| {
        let mut pending = pending.borrow_mut();
        if pending.is_none() {
            *pending = Some(Timing::new());
        }
    });
    Opened(())
}

/// A step of the start open on this thread; nothing when none is open.
pub fn step(name: &str) {
    PENDING.with(|pending| {
        if let Some(timing) = pending.borrow_mut().as_mut() {
            timing.mark(name);
        }
    });
}

/// Drops the start open on this thread (its admission was refused, or it
/// was a replay of a run that already started).
pub fn close() {
    PENDING.with(|pending| pending.borrow_mut().take());
}

/// The start open on this thread now belongs to `run_id`: later steps come
/// by run id, from any thread.
pub fn bind(run_id: &str) {
    let Some(timing) = PENDING.with(|pending| pending.borrow_mut().take()) else { return };
    let mut registry = registry();
    let now = Instant::now();
    registry.open.retain(|_, t| now.saturating_duration_since(t.began) < FORGET_AFTER);
    if registry.open.len() >= OPEN_MAX {
        if let Some(oldest) = registry.open.iter().min_by_key(|(_, t)| t.began).map(|(id, _)| id.clone()) {
            registry.open.remove(&oldest);
        }
    }
    registry.open.insert(run_id.to_owned(), timing);
}

pub(super) fn correlate_start(incident_id: &str, request_id: &str) {
    PENDING.with(|pending| {
        if let Some(timing) = pending.borrow_mut().as_mut() {
            timing.incident = Some((incident_id.to_owned(), request_id.to_owned()));
        }
    });
}

pub(crate) fn incident_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        (1..=128).contains(&id.len())
            && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

pub(super) fn input_written(run_id: &str, incident_id: &str, request_id: &str) {
    super::run_trace::trace(run_id, "turn_start.input_written", json!({
        "incidentId": incident_id,
        "requestId": request_id,
    }));
}

/// A step of `run_id`'s start; nothing when its start is not open (a run
/// admitted before this build, or one whose process already started).
pub fn run_step(run_id: &str, name: &str) {
    if let Some(timing) = registry().open.get_mut(run_id) {
        timing.mark(name);
    }
}

thread_local! {
    /// The run whose model this thread is reserving ([`on_run`]).
    static CURRENT: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Drum zi 28 Nov 2026: on Maintainer's PC `model_reserved` took 3.6-5 s in most
/// of 108 starts, and nobody could say which part of the reservation held it.
/// Code called by `f` on this thread names its parts with [`current_step`].
pub fn on_run<R>(run_id: &str, f: impl FnOnce() -> R) -> R {
    let previous = CURRENT.with(|current| current.replace(Some(run_id.to_owned())));
    struct Restore(Option<String>);
    impl Drop for Restore {
        fn drop(&mut self) {
            let previous = self.0.take();
            CURRENT.with(|current| *current.borrow_mut() = previous);
        }
    }
    let _restore = Restore(previous);
    f()
}

/// A step of the run [`on_run`] named on this thread; nothing outside one.
pub fn current_step(name: &str) {
    if let Some(run_id) = CURRENT.with(|current| current.borrow().clone()) {
        run_step(&run_id, name);
    }
}

/// The process of `run_id` started (or a kept-alive CLI received the turn):
/// the start ends and its `turn_start.timing` line is written.
pub fn process_started(run_id: &str) {
    finish(run_id, PROCESS_STARTED, "started");
}

/// A CLI the app kept alive was handed the turn: no process starts.
pub fn handed_to_kept_process(run_id: &str) {
    finish(run_id, "handed_to_kept_cli", "kept_cli");
}

/// The run ended before any process started (refused, cancelled, failed):
/// its line says so, so a slow refusal is named too.
pub fn abandon(run_id: &str, step: &str) {
    finish(run_id, step, "ended_before_process");
}

fn finish(run_id: &str, last: &str, outcome: &str) {
    let summary = {
        let mut registry = registry();
        let Some(mut timing) = registry.open.remove(run_id) else { return };
        timing.mark(last);
        let summary = timing.summary(outcome);
        if registry.recent.len() >= RECENT_MAX {
            registry.recent.pop_front();
        }
        registry.recent.push_back((run_id.to_owned(), summary.clone()));
        summary
    };
    super::run_trace::trace(run_id, "turn_start.timing", summary);
}

/// The finished timing of `run_id`, if it is among the last ones.
pub fn timing(run_id: &str) -> Option<Value> {
    registry().recent.iter().rev().find(|(id, _)| id == run_id).map(|(_, summary)| summary.clone())
}

/// The last finished timings, oldest first: `[{runId, ...summary}]`.
pub fn recent() -> Vec<Value> {
    registry()
        .recent
        .iter()
        .map(|(id, summary)| {
            let mut row = summary.clone();
            row["runId"] = json!(id);
            row
        })
        .collect()
}

/// The median of each step and of the total over `timings` (as [`recent`]
/// returns them): the table the H3.1 report carries.
pub fn medians(timings: &[Value]) -> Value {
    fn median(mut values: Vec<u64>) -> Option<u64> {
        if values.is_empty() {
            return None;
        }
        values.sort_unstable();
        let mid = values.len() / 2;
        Some(if values.len() % 2 == 1 { values[mid] } else { (values[mid - 1] + values[mid]) / 2 })
    }
    let mut order: Vec<String> = Vec::new();
    let mut by_step: HashMap<String, Vec<u64>> = HashMap::new();
    for timing in timings {
        for row in timing["steps"].as_array().into_iter().flatten() {
            let step = row["step"].as_str().unwrap_or_default().to_owned();
            if !by_step.contains_key(&step) {
                order.push(step.clone());
            }
            by_step.entry(step).or_default().push(row["ms"].as_u64().unwrap_or(0));
        }
    }
    let steps: Vec<Value> = order
        .iter()
        .map(|step| json!({"step": step, "medianMs": median(by_step[step].clone()), "count": by_step[step].len()}))
        .collect();
    let totals: Vec<u64> = timings.iter().filter_map(|t| t["totalMs"].as_u64()).collect();
    json!({"starts": timings.len(), "medianTotalMs": median(totals), "steps": steps})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_opened_before_its_run_id_names_every_step_and_the_slowest() {
        let _opened = open();
        step("scope");
        std::thread::sleep(Duration::from_millis(30));
        step("reserve");
        bind("run_h3_unit_a");
        let other = std::thread::spawn(|| {
            run_step("run_h3_unit_a", "execute");
            process_started("run_h3_unit_a");
        });
        other.join().unwrap();
        let timing = timing("run_h3_unit_a").expect("finished");
        let steps: Vec<&str> = timing["steps"].as_array().unwrap().iter().map(|s| s["step"].as_str().unwrap()).collect();
        assert_eq!(steps, ["scope", "reserve", "execute", PROCESS_STARTED]);
        assert_eq!(timing["slowest"], "reserve", "{timing}");
        assert!(timing["slowestMs"].as_u64().unwrap() >= 30, "{timing}");
        assert_eq!(timing["outcome"], "started");
        // Finished once: a second end of the same run writes nothing new.
        process_started("run_h3_unit_a");
        assert_eq!(recent().iter().filter(|t| t["runId"] == "run_h3_unit_a").count(), 1);
    }

    #[test]
    fn the_parts_of_a_model_reservation_are_named_on_its_run() {
        let _opened = open();
        bind("run_h3_unit_reserve");
        current_step("outside");
        on_run("run_h3_unit_reserve", || {
            current_step("acquire.models_read");
            std::thread::sleep(Duration::from_millis(30));
            current_step("acquire.launch_prepared");
        });
        current_step("after");
        run_step("run_h3_unit_reserve", "model_reserved");
        process_started("run_h3_unit_reserve");
        let timing = timing("run_h3_unit_reserve").expect("finished");
        let steps: Vec<&str> = timing["steps"].as_array().unwrap().iter().map(|s| s["step"].as_str().unwrap()).collect();
        assert_eq!(steps, ["acquire.models_read", "acquire.launch_prepared", "model_reserved", PROCESS_STARTED]);
        assert_eq!(timing["slowest"], "acquire.launch_prepared", "{timing}");
    }

    #[test]
    fn a_closed_or_unbound_start_leaves_nothing() {
        {
            let _opened = open();
            step("scope");
        }
        bind("run_h3_unit_closed");
        run_step("run_h3_unit_closed", "execute");
        process_started("run_h3_unit_closed");
        assert!(timing("run_h3_unit_closed").is_none());
    }

    #[test]
    fn an_admission_that_returns_without_binding_closes_its_start() {
        {
            let _admitting = open_if_none();
            step("conversation_resolved");
        }
        assert!(PENDING.with(|pending| pending.borrow().is_none()), "a refused admission's clock stays open");
        {
            let _admitting = open_if_none();
            step("reserved");
            bind("run_h3_unit_bound");
        }
        process_started("run_h3_unit_bound");
        let steps = timing("run_h3_unit_bound").expect("a bound start outlives the admission's guard");
        assert_eq!(steps["steps"][0]["step"], "reserved");
    }

    #[test]
    fn medians_are_per_step_and_total() {
        let t = |a: u64, b: u64| json!({"totalMs": a + b, "steps": [{"step": "x", "ms": a}, {"step": "y", "ms": b}]});
        let table = medians(&[t(1, 10), t(3, 30), t(2, 20)]);
        assert_eq!(table["starts"], 3);
        assert_eq!(table["medianTotalMs"], 22);
        assert_eq!(table["steps"][0], json!({"step": "x", "medianMs": 2, "count": 3}));
        assert_eq!(table["steps"][1], json!({"step": "y", "medianMs": 20, "count": 3}));
    }
}
