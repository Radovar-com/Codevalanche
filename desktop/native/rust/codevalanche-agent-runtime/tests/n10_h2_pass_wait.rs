//! n10 H2.6: while a large compaction pass runs, a person sends messages and
//! opens conversations. Measured here: how long the slowest of each waits.
//! The rewrite may take as long as it needs; nobody waits for it.
//!
//! Run in release for the times a person sees (target: under 500 ms).
#[path = "support/n10_h2_journal.rs"]
mod journal;
use journal::*;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// An unoptimized build hashes about ten times slower.
const LONGEST_WAIT: Duration = if cfg!(debug_assertions) { Duration::from_secs(5) } else { Duration::from_millis(500) };

/// Calls `act` every few milliseconds from the first signal until the signals
/// are dropped; answers how many calls, the slowest one, and when it began.
fn keep_doing(signals: &mut Vec<Sender<()>>, pass: Instant, mut act: impl FnMut(usize) + Send + 'static) -> std::thread::JoinHandle<(usize, Duration, Duration)> {
    let (signal, told) = channel();
    signals.push(signal);
    std::thread::spawn(move || {
        let (mut calls, mut slowest, mut at) = (0, Duration::ZERO, Duration::ZERO);
        // The first word starts it, the end of the channel stops it.
        let mut go = told.recv().is_ok();
        while go {
            let began = Instant::now();
            act(calls);
            if began.elapsed() > slowest {
                (slowest, at) = (began.elapsed(), began - pass);
            }
            calls += 1;
            go = told.recv_timeout(Duration::from_millis(5)) != Err(RecvTimeoutError::Disconnected);
        }
        (calls, slowest, at)
    })
}

/// Both passes over a fresh journal, with everything they must keep checked; the waits over the limit.
fn waits_over_the_limit(all_held: bool) -> Vec<String> {
    let mut slow = Vec::new();
    let copy = copy();
    let store = open(&copy.root);
    let runs = fixture().runs.clone();
    let old = runs.iter().filter(|r| r.contains("_old_")).cloned().collect::<Vec<_>>();
    let open_runs = runs.iter().filter(|r| r.contains("_open_")).cloned().collect::<Vec<_>>();
    if all_held {
        for run in &runs {
            store.read_run(run).unwrap();
        }
    }
    // The first messages after opening write the state cache once, which is not the pass's doing.
    for n in 0..300 {
        store.append(&open_runs[n % open_runs.len()], "run.checkpointed", &serde_json::json!({"text": "before"}), "2026-10-12T12:00:00.000Z").unwrap();
    }
    let before = open_runs.iter().map(|r| store.read_run(r).unwrap().len()).sum::<usize>();
    let mut sent = 0;
    // The rewrite itself, then the archive's own turn two months later.
    for (pass, later) in [("rewrite", 0), ("archive", 60 * 86_400_000)] {
        // A message in the pass's first instants makes it start over later;
        // these begin once it has chosen what to rewrite.
        let mut waiting = Vec::new();
        let began = Instant::now();
        let message = {
            let (store, runs) = (store.clone(), open_runs.clone());
            keep_doing(&mut waiting, began, move |n| {
                let payload = serde_json::json!({"text": format!("message {n} {}", "word ".repeat(100))});
                store.append(&runs[n % runs.len()], "run.checkpointed", &payload, "2026-10-12T12:00:00.000Z").unwrap();
            })
        };
        let opening = {
            let (store, old) = (store.clone(), old.clone());
            keep_doing(&mut waiting, began, move |n| {
                assert_eq!(store.read_run(&old[(n * 37) % old.len()]).unwrap().len(), EVENTS_PER_RUN);
            })
        };
        let list = {
            let store = store.clone();
            keep_doing(&mut waiting, began, move |_| {
                store.run_summary_scopes().unwrap();
            })
        };
        let signals = Arc::new(Mutex::new(waiting));
        let steps = Arc::new(Mutex::new(Vec::new()));
        let hook = {
            let (steps, signals) = (steps.clone(), signals.clone());
            Arc::new(move |step: &str| {
                let mut steps = steps.lock().unwrap();
                if step != "live-first-walk-reserved" && steps.len() == 1 {
                    for signal in signals.lock().unwrap().iter() {
                        signal.send(()).unwrap();
                    }
                }
                if steps.last().is_none_or(|(last, _)| last != step) {
                    steps.push((step.to_owned(), began.elapsed().as_millis()));
                }
                false
            })
        };
        let result = store
            .compact_journal(codevalanche_agent_runtime::journal_compaction::CompactionOptions { fault: Some(hook), now_ms: Some(now_ms() + later), ..options() });
        let took = began.elapsed();
        signals.lock().unwrap().clear();
        let waits = [("message", message), ("opening", opening), ("list", list)].map(|(name, thread)| (name, thread.join().unwrap()));
        println!("n10_h2_09: all_held={all_held}, {pass}: took {took:?}: {result:?}");
        for (step, ms) in steps.lock().unwrap().iter() {
            println!("n10_h2_09:   {step} at {ms} ms");
        }
        for (name, (calls, slowest, at)) in &waits {
            println!("n10_h2_09:   {name}: {calls} calls, slowest {slowest:?}, begun at {at:?}");
        }
        if pass == "rewrite" {
            let result = result.unwrap();
            assert_eq!((result.outcome, result.reason.as_str()), ("committed", "archived"));
            assert!(result.backup_removed && result.caught_up_events > 0);
        }
        sent += waits[0].1 .0;
        for (name, (_, slowest, _)) in waits {
            if slowest >= LONGEST_WAIT {
                slow.push(format!("all_held={all_held}, {pass}: {name} waited {slowest:?}"));
            }
        }
    }
    // Nothing sent during the passes is lost, now or after opening again.
    let count = |store: &codevalanche_agent_runtime::RuntimeStore| open_runs.iter().map(|r| store.read_run(r).unwrap().len()).sum::<usize>();
    assert_eq!(count(&store), before + sent);
    store.drain_for_shutdown().unwrap();
    drop(store);
    std::fs::remove_file(copy.root.join("events.state-snapshot.json")).ok();
    assert_eq!(count(&open(&copy.root)), before + sent);
    slow
}

/// A pass that holds people up does so every time it runs. A shared machine that stops for a
/// moment does not, so a wait over the limit counts when it comes back in each of three runs.
#[test]
fn n10_h2_09_nobody_waits_for_a_large_pass() {
    for all_held in [false, true] {
        let mut seen = Vec::new();
        for _ in 0..3 {
            let slow = waits_over_the_limit(all_held);
            if slow.is_empty() {
                seen.clear();
                break;
            }
            println!("n10_h2_09: over {LONGEST_WAIT:?}: {slow:?}");
            seen.push(slow);
        }
        assert!(seen.is_empty(), "over {LONGEST_WAIT:?} in every run: {seen:?}");
    }
}
