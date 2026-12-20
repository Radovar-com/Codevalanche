//! P13 (execuție 36, worker E; Maintainer on 1.1.78.2: a dev server the agent
//! started in the background died minutes later while the conversation went
//! on, once after a run that ended without an answer). Whatever ends a turn
//! badly (a failed check of the parked CLI or of a CLI mid-turn, a run that
//! failed, a connection lost for a minute) ends the CLI only: the long
//! command the agent started (a child and its detached grandchild) keeps
//! running until Stop on the run, closing the agent, or app exit.
//!
//! Needs `FN3_TEST_ROOT` and the helper built next to the test
//! (`cargo build -p codevalanche-agent-process --bin codevalanche-agent-process-host`).
#![cfg(windows)]
#![allow(dead_code)]

#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}

#[path = "support/n10_s4_harness.rs"]
mod s4;

use s4::{Mode, Scenario, ACCOUNT_CURRENT};
use std::{
    sync::{atomic::Ordering, Mutex, MutexGuard},
    time::{Duration, Instant},
};

/// `ACCOUNT_CURRENT` is one flag for every scenario of this binary.
static SERIAL: Mutex<()> = Mutex::new(());
fn serial() -> MutexGuard<'static, ()> {
    SERIAL.lock().unwrap_or_else(|p| p.into_inner())
}

/// The account is no longer current while this lives (reset on panic too).
struct Rotated;
impl Rotated {
    fn now() -> Self {
        ACCOUNT_CURRENT.store(false, Ordering::SeqCst);
        Rotated
    }
}
impl Drop for Rotated {
    fn drop(&mut self) {
        ACCOUNT_CURRENT.store(true, Ordering::SeqCst);
    }
}

fn until(limit: Duration, done: impl Fn() -> bool) -> u128 {
    let began = Instant::now();
    while !done() && began.elapsed() < limit {
        std::thread::park_timeout(Duration::from_millis(50));
    }
    began.elapsed().as_millis()
}

/// After the CLI ended, the agent's long command still runs; then `close`
/// (Stop or closing the agent) ends everything.
fn background_outlives_the_cli(s: &Scenario, what: &str, close: impl FnOnce(&Scenario) -> String) {
    let ended = until(Duration::from_secs(90), || !s.is_alive("cli") && !s.running());
    std::thread::park_timeout(Duration::from_secs(2));
    let alive = s.alive();
    eprintln!("p13 {what}: cli ended after {ended} ms, run {}, alive {alive:?}", s.status());
    assert!(!s.is_alive("cli"), "{what}: the CLI kept running: alive {alive:?}");
    assert!(!s.running(), "{what}: the run did not end");
    assert!(s.is_alive("child") && s.is_alive("grandchild"), "{what}: the agent's background work was ended: alive {alive:?}");
    let answer = close(s);
    let gone = until(Duration::from_secs(10), || s.alive().is_empty());
    eprintln!("p13 {what}: close answered {answer}, everything ended after {gone} ms");
    assert_eq!(s.alive(), Vec::<String>::new(), "{what}: closing left the background work running");
}

fn revoke(s: &Scenario) -> String {
    s.runtime.revoke(&s.run).map(|_| "ok".to_owned()).unwrap_or_else(|e| e.code)
}

#[test]
fn p13_a_failed_check_of_the_parked_cli_keeps_the_background_until_the_agent_closes() {
    let _serial = serial();
    let s = Scenario::start(Mode::End, false);
    s.capture(&["cli", "child", "grandchild"]);
    s.wait_turn_end();
    let _rotated = Rotated::now();
    background_outlives_the_cli(&s, "parked check", revoke);
}

#[test]
fn p13_a_failed_check_mid_turn_keeps_the_background_until_stop() {
    let _serial = serial();
    let s = Scenario::start(Mode::Open, false);
    s.capture(&["cli", "child", "grandchild"]);
    assert!(s.running(), "preparation: the turn is still open");
    let _rotated = Rotated::now();
    background_outlives_the_cli(&s, "check mid-turn", |s| s.owner_stop());
}

#[test]
fn p13_a_run_whose_cli_exits_without_an_answer_keeps_the_background_until_stop() {
    let _serial = serial();
    let s = Scenario::start(Mode::Crash, false);
    s.capture(&["cli", "child", "grandchild"]);
    background_outlives_the_cli(&s, "CLI exited mid-turn", |s| s.owner_stop());
}

#[test]
fn p13_a_lost_connection_keeps_the_background_until_the_agent_closes() {
    let _serial = serial();
    let s = Scenario::start(Mode::Lost, false);
    s.capture(&["cli", "child", "grandchild"]);
    background_outlives_the_cli(&s, "connection lost", revoke);
}
