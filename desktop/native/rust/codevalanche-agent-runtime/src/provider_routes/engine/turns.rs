//! Check of 1.1.58 (12 Nov 2026): the engine answers one request at a time
//! (`--parallel 1`), and two conversations on the local engine used to send
//! at once: the second one's row said "Reading the prompt" while llama-server
//! had not started on it. Local turns now take the engine one at a time, in
//! the order they asked, inside this app. A turn's place is held exactly as
//! long as its engine round (released with it, on every exit), so turns of
//! different conversations alternate turn by turn. While a turn waits, its
//! row says whose turn it is waiting for: the same model ("waiting for its
//! turn") or another one ("then loading {model}").
use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Line {
    next_id: u64,
    /// Every turn holding or waiting for the engine, in arrival order; the
    /// front one holds it. Each entry is (ticket id, model tag).
    queue: VecDeque<(u64, String)>,
}

struct Gate {
    line: Mutex<Line>,
    moved: Condvar,
}

fn gate() -> &'static Gate {
    static GATE: OnceLock<Gate> = OnceLock::new();
    GATE.get_or_init(|| Gate { line: Mutex::new(Line::default()), moved: Condvar::new() })
}

/// What a waiting turn is waiting for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Waiting {
    /// Another turn on the same model has the engine.
    SameModel,
    /// A turn on another model has the engine; this one loads its model next.
    OtherModel,
}

/// This turn's place on the engine. Dropping it (or [`TurnTicket::leave`])
/// gives the engine to the next turn in line.
pub struct TurnTicket {
    id: u64,
    tag: String,
    left: std::sync::atomic::AtomicBool,
}

impl TurnTicket {
    /// The turn waits for a person (an approval): the model is not answering,
    /// so its place goes to the next turn in line until [`TurnTicket::rejoin`].
    pub fn yield_place(&self) {
        if self.left.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let gate = gate();
        let mut line = gate.line.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        line.queue.retain(|(id, _)| *id != self.id);
        drop(line);
        gate.moved.notify_all();
    }

    /// An answered turn still holds its round. Keep the order among turns
    /// already using this model, ahead of any switch that needs the round
    /// to be released. Stop can still take the ticket out of the line.
    pub fn rejoin(&self) {
        let gate = gate();
        let mut line = gate.line.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // Check under the same lock as insertion. Otherwise leave() can finish
        // between the check and the push, leaving a ticket nobody can remove.
        if self.left.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        if !line.queue.iter().any(|(id, _)| *id == self.id) {
            let position = line.queue.iter().position(|(_, tag)| tag != &self.tag)
                .unwrap_or(line.queue.len());
            line.queue.insert(position, (self.id, self.tag.clone()));
        }
        loop {
            if self.left.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            match line.queue.front() {
                None => return,
                Some((front, _)) if *front == self.id => return,
                Some(_) => {}
            }
            line = gate
                .moved
                .wait_timeout(line, Duration::from_millis(CHECK_MS))
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .0;
        }
    }

    pub fn leave(&self) {
        if self.left.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let gate = gate();
        let mut line = gate.line.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        line.queue.retain(|(id, _)| *id != self.id);
        drop(line);
        gate.moved.notify_all();
    }
}

impl Drop for TurnTicket {
    fn drop(&mut self) {
        self.leave();
    }
}

/// How often the waiting line may speak, and how often cancellation is checked.
pub const WAIT_BEAT_MS: u64 = 5_000;
const CHECK_MS: u64 = 200;

/// Takes this turn's place in line for `tag` and waits until it is first.
/// `on_wait` is told what the turn waits for (at once, then once per beat)
/// with the elapsed milliseconds; `None` when cancelled while waiting.
pub fn take_turn(tag: &str, cancelled: &dyn Fn() -> bool, on_wait: &mut dyn FnMut(Waiting, u64)) -> Option<TurnTicket> {
    let gate = gate();
    let mut line = gate.line.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    line.next_id += 1;
    let id = line.next_id;
    line.queue.push_back((id, tag.to_owned()));
    let ticket = TurnTicket { id, tag: tag.to_owned(), left: std::sync::atomic::AtomicBool::new(false) };
    let started = Instant::now();
    let mut spoke: Option<Instant> = None;
    loop {
        let Some((front, front_tag)) = line.queue.front().cloned() else { return Some(ticket) };
        if front == id {
            return Some(ticket);
        }
        if cancelled() {
            drop(line);
            ticket.leave();
            return None;
        }
        if spoke.is_none_or(|at| at.elapsed() >= Duration::from_millis(WAIT_BEAT_MS)) {
            spoke = Some(Instant::now());
            let waiting = if front_tag == tag { Waiting::SameModel } else { Waiting::OtherModel };
            let elapsed = started.elapsed().as_millis() as u64;
            drop(line);
            on_wait(waiting, elapsed);
            line = gate.line.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            continue;
        }
        line = gate.moved.wait_timeout(line, Duration::from_millis(CHECK_MS)).unwrap_or_else(|poisoned| poisoned.into_inner()).0;
    }
}

/// Turns holding or waiting for the engine in this app (for tests and traces).
pub fn in_line() -> usize {
    gate().line.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).queue.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    #[test]
    fn rejoin_waits_until_front_of_queue_before_returning() {
        let a = take_turn("qwen4:q4", &|| false, &mut |_, _| {}).expect("ticket a");
        a.yield_place();
        let b = take_turn("qwen4:q4", &|| false, &mut |_, _| {}).expect("ticket b");
        let rejoined = Arc::new(AtomicBool::new(false));
        let rejoined_thread = Arc::clone(&rejoined);
        let handle = std::thread::spawn(move || {
            a.rejoin();
            rejoined_thread.store(true, Ordering::SeqCst);
            a
        });
        std::thread::sleep(Duration::from_millis(80));
        assert!(
            !rejoined.load(Ordering::SeqCst),
            "rejoin() must wait until ticket B leaves the front of the queue"
        );
        drop(b);
        let a = handle.join().unwrap();
        assert!(rejoined.load(Ordering::SeqCst), "rejoin() must wake once front of queue");
        drop(a);
    }
}
