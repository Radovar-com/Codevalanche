//! S4 test 04 (MANDAT-FINAL, nota 10): a turn that ends normally stops nothing,
//! and the processes it leaves behind are counted (for the task's facts).
//! Level 2, real Windows processes; see `tests/n10_s4_stop.rs`.
#![cfg(windows)]
#![allow(dead_code)]

#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
#[path = "support/n10_s4_harness.rs"]
mod s4;

use s4::{Mode, Scenario};
use std::time::Duration;

/// S4.4: the turn leaves a long command (child and detached grandchild) and
/// ends normally; nothing is stopped, and the two are counted as left.
#[test]
fn n10_s4_04_normal_end_kills_nothing() {
    let s = Scenario::start(Mode::End, false);
    let before = s.capture(&["cli", "child", "grandchild"]);
    s.wait_turn_end();
    std::thread::sleep(Duration::from_secs(3));
    let alive = s.alive();
    let counted = s.runtime.turn_processes_left(&s.run);
    eprintln!("n10_s4_04: before {before:?}; run {}; 3 s after the turn ended alive {alive:?}; counted {counted:?}", s.status());
    for label in ["helper", "cli", "child", "grandchild"] {
        assert!(s.is_alive(label), "the normal end of the turn ended {label}: alive {alive:?}");
    }
    // The count is of every process the turn left in the actor's Job: the
    // child, the grandchild and, for a console program started with a window
    // of its own (the grandchild's hidden window), the console host Windows
    // starts for it. So at least the two the test knows by pid.
    assert!(counted.is_some_and(|n| n >= 2), "the turn left a child and a grandchild running, counted {counted:?}");
}
