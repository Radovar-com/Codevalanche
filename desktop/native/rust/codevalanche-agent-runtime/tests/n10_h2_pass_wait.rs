//! n10 H2.6: while a large compaction pass runs, a person sends messages and
//! opens conversations. Measured here: how long the slowest of each waits.
//! The rewrite may take as long as it needs; nobody waits for it.
//!
//! Run in release for the times a person sees (target: under 500 ms).
#[path = "support/n10_h2_journal.rs"]
mod journal;
use journal::*;
use std::io::Write as _;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// An unoptimized build hashes about ten times slower.
const LONGEST_WAIT: Duration = if cfg!(debug_assertions) { Duration::from_secs(5) } else { Duration::from_millis(500) };

const OFTEN: Duration = Duration::from_millis(5);

/// Calls `act`, `gap` apart, from the first signal until the signals
/// are dropped; answers how many calls, the slowest one, and when it began.
fn keep_doing(signals: &mut Vec<Sender<()>>, pass: Instant, gap: Duration, mut act: impl FnMut(usize) + Send + 'static) -> std::thread::JoinHandle<(usize, Duration, Duration)> {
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
            go = told.recv_timeout(gap) != Err(RecvTimeoutError::Disconnected);
        }
        (calls, slowest, at)
    })
}

/// Where the pass was during a wait: the step it was in, and those that came meanwhile.
fn during(steps: &[(String, u128)], at: Duration, waited: Duration) -> String {
    let (from, to) = (at.as_millis(), (at + waited).as_millis());
    let first = steps.iter().rposition(|(_, ms)| *ms <= from).unwrap_or(0);
    let seen: Vec<String> = steps[first..].iter().take_while(|(_, ms)| *ms <= to).map(|(step, ms)| format!("{step} at {ms} ms")).collect();
    format!("from {from} ms of the pass: {}", seen.join(", "))
}

#[test]
fn a_wait_names_the_steps_it_fell_in() {
    let steps = [("walk".to_owned(), 0), ("copy".to_owned(), 100), ("swap".to_owned(), 300), ("clean".to_owned(), 900)];
    let told = |at, waited| during(&steps, Duration::from_millis(at), Duration::from_millis(waited));
    assert_eq!(told(150, 400), "from 150 ms of the pass: copy at 100 ms, swap at 300 ms");
    assert_eq!(told(950, 600), "from 950 ms of the pass: clean at 900 ms");
}

#[test]
fn n10_h2_09_nobody_waits_for_a_large_pass() {
    for all_held in [false, true] {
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
                keep_doing(&mut waiting, began, OFTEN, move |n| {
                    let payload = serde_json::json!({"text": format!("message {n} {}", "word ".repeat(100))});
                    store.append(&runs[n % runs.len()], "run.checkpointed", &payload, "2026-10-12T12:00:00.000Z").unwrap();
                })
            };
            let opening = {
                let (store, old) = (store.clone(), old.clone());
                keep_doing(&mut waiting, began, OFTEN, move |n| {
                    assert_eq!(store.read_run(&old[(n * 37) % old.len()]).unwrap().len(), EVENTS_PER_RUN);
                })
            };
            let list = {
                let store = store.clone();
                keep_doing(&mut waiting, began, OFTEN, move |_| {
                    store.run_summary_scopes().unwrap();
                })
            };
            // Not a limit: a small file of its own, beside the journal and without the store. A fast
            // disk beside a slow wait points at the store; a slow one says only that the disk was busy.
            let disk = {
                let mut file = std::fs::File::create(copy.root.with_extension("disk-probe")).unwrap();
                keep_doing(&mut waiting, began, Duration::from_millis(50), move |_| {
                    file.write_all(b"probe\n").and_then(|_| file.sync_all()).unwrap();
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
            let disk = disk.join().unwrap();
            let told = |(name, (calls, slowest, at)): (&str, (usize, Duration, Duration))| format!("{name}: {calls} calls, slowest {slowest:?}, begun at {at:?}");
            let all = waits.into_iter().chain([("disk alone", disk)]).map(told).collect::<Vec<_>>().join("; ");
            println!("n10_h2_09:   {all}");
            if pass == "rewrite" {
                let result = result.unwrap();
                assert_eq!((result.outcome, result.reason.as_str()), ("committed", "archived"));
                assert!(result.backup_removed && result.caught_up_events > 0);
            }
            sent += waits[0].1 .0;
            let steps = steps.lock().unwrap();
            for (name, (_, slowest, at)) in waits {
                assert!(slowest < LONGEST_WAIT, "all_held={all_held}, {pass}: {name} waited {slowest:?} {} ({all})", during(&steps, at, slowest));
            }
        }
        // Nothing sent during the passes is lost, now or after opening again.
        let count = |store: &codevalanche_agent_runtime::RuntimeStore| open_runs.iter().map(|r| store.read_run(r).unwrap().len()).sum::<usize>();
        assert_eq!(count(&store), before + sent);
        store.drain_for_shutdown().unwrap();
        drop(store);
        std::fs::remove_file(copy.root.join("events.state-snapshot.json")).ok();
        assert_eq!(count(&open(&copy.root)), before + sent);
    }
}
