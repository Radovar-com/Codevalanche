//! Stop goes first at a conversation's gate (28 Nov 2026).
//!
//! Probe P13 on 1.1.77.2, on a disk where one durable write takes 0.4 to 0.9 s: the Stop request
//! was answered after 7 to 92 seconds, and until then nothing told the agent to stop (its command
//! wrote for 86 more seconds). Stop takes the conversation's gate before it aborts the agent, and
//! the agent's own events take the same gate for every durable write, one after another. A
//! `std::sync::Mutex` is not fair: the thread that releases it and asks again at once usually
//! gets it again, so Stop waited behind the agent's whole backlog of events.
//!
//! A Stop that is about to wait says so here; whoever writes the agent's events lets it pass
//! before asking for the gate. Stop then waits for at most the one write already under way.
//! Nothing about the order of what is written changes: Stop still holds the gate when it records
//! its intent and aborts the agent.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// How long an event's write stands aside for a waiting Stop. A Stop gets the gate as soon as the
/// write under way ends; this is only the bound for a Stop that never arrives at the gate.
const STAND_ASIDE_LIMIT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(super) struct StopFirst(AtomicUsize);

/// Held by a Stop from the moment it wants the gate until it has it.
pub(super) struct StopWaiting<'a>(&'a AtomicUsize);

impl StopFirst {
    /// A Stop is about to ask for a conversation's gate.
    pub(super) fn waiting(&self) -> StopWaiting<'_> {
        self.0.fetch_add(1, Ordering::SeqCst);
        StopWaiting(&self.0)
    }

    /// Called before an agent's event asks for the gate: stands aside while a Stop waits.
    pub(super) fn let_stop_pass(&self) {
        if self.0.load(Ordering::SeqCst) == 0 {
            return;
        }
        let until = Instant::now() + STAND_ASIDE_LIMIT;
        while self.0.load(Ordering::SeqCst) > 0 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

impl Drop for StopWaiting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// The agent writes `events` events back to back, each holding the gate for `write`; a Stop
    /// arrives after the first one. Answers how many events were written from the moment Stop asked
    /// until it had the gate; what the agent wrote while Stop had not asked yet is not its wait.
    fn events_written_while_stop_waited(
        stand_aside: bool,
        events: usize,
        write: Duration,
    ) -> usize {
        let gate = Arc::new(Mutex::new(()));
        let first = Arc::new(StopFirst::default());
        let written = Arc::new(AtomicUsize::new(0));
        let agent = {
            let (gate, first, written) = (gate.clone(), first.clone(), written.clone());
            std::thread::spawn(move || {
                for _ in 0..events {
                    if stand_aside {
                        first.let_stop_pass();
                    }
                    let _held = gate.lock().unwrap();
                    std::thread::sleep(write);
                    written.fetch_add(1, Ordering::SeqCst);
                }
            })
        };
        while written.load(Ordering::SeqCst) < 1 {
            std::thread::sleep(Duration::from_millis(1));
        }
        let waiting = first.waiting();
        let asked = written.load(Ordering::SeqCst);
        let held = gate.lock().unwrap();
        drop(waiting);
        let had = written.load(Ordering::SeqCst);
        drop(held);
        agent.join().unwrap();
        had - asked
    }

    #[test]
    fn a_stop_waits_for_the_write_under_way_and_no_more() {
        // Five times: the gate sometimes goes to a Stop even when nothing stands aside for it.
        let meanwhile = (0..5)
            .map(|_| events_written_while_stop_waited(true, 12, Duration::from_millis(15)))
            .max()
            .unwrap();
        assert!(
            meanwhile <= 1,
            "{meanwhile} events were written while Stop waited for the gate"
        );
    }

    #[test]
    fn nothing_stands_aside_when_no_stop_waits() {
        let first = StopFirst::default();
        let began = Instant::now();
        first.let_stop_pass();
        assert!(began.elapsed() < Duration::from_millis(50));
        drop(first.waiting());
        first.let_stop_pass();
        assert!(
            began.elapsed() < Duration::from_millis(100),
            "a Stop that has the gate is no longer waited for"
        );
    }

    /// Not an assertion about `std`: it records what the gate did without this, on this machine.
    #[test]
    fn without_standing_aside_measured() {
        let meanwhile = events_written_while_stop_waited(false, 40, Duration::from_millis(15));
        eprintln!("without standing aside, {meanwhile} events were written while Stop waited");
    }
}
