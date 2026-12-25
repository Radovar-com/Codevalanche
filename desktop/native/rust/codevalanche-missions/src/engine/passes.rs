//! 22 Dec 2026: projects side by side. The engine had one lock, and the poll
//! went over the projects one after another: a slow start or merge in one
//! project held Stop, messages and the Coordinator of every other one. Each
//! project now has its own lock, and the poll does not wait for a slow project.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Condvar;
use std::time::{Duration, Instant};

use super::*;

thread_local! {
    /// The projects whose lock this thread holds.
    static HELD: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    /// This thread runs a project's pass (`in_pass`).
    static IN_PASS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// One lock per project. A held project is in the set; nothing is kept for the others.
#[derive(Default)]
pub(super) struct ProjectLocks {
    held: Mutex<HashSet<String>>,
    freed: Condvar,
}

/// A project's lock, held by this thread (it stays on it: not `Send`).
pub(crate) struct SerialGuard<'a> {
    locks: &'a ProjectLocks,
    workspace_id: String,
    _here: std::marker::PhantomData<*const ()>,
}

impl ProjectLocks {
    pub(super) fn lock(&self, workspace_id: &str) -> SerialGuard<'_> {
        let held = self.held.lock().unwrap_or_else(|p| p.into_inner());
        let mut held = self.freed.wait_while(held, |held| held.contains(workspace_id)).unwrap_or_else(|p| p.into_inner());
        held.insert(workspace_id.to_owned());
        drop(held);
        HELD.with(|here| here.borrow_mut().push(workspace_id.to_owned()));
        SerialGuard { locks: self, workspace_id: workspace_id.to_owned(), _here: std::marker::PhantomData }
    }
}

impl Drop for SerialGuard<'_> {
    fn drop(&mut self) {
        HELD.with(|here| {
            let mut here = here.borrow_mut();
            if let Some(at) = here.iter().rposition(|ws| *ws == self.workspace_id) {
                here.remove(at);
            }
        });
        self.locks.held.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.workspace_id);
        self.locks.freed.notify_all();
    }
}

/// 1.1.70.2 hang (18 Nov 2026): whether this thread already holds the
/// project's lock. A host port the engine calls under it (`start_run`, whose
/// run asks the host for the agent's folder on the same thread) must not
/// take it again: the lock is not reentrant, so it would wait forever.
pub(crate) fn serial_held_here(workspace_id: &str) -> bool {
    HELD.with(|here| here.borrow().iter().any(|ws| ws == workspace_id))
}

/// Whether this thread runs a pass of the poll: its own writes ask for no other one.
pub(crate) fn in_pass() -> bool {
    IN_PASS.with(std::cell::Cell::get)
}

/// Projects polled at the same time.
const PASSES_AT_ONCE: usize = 4;
/// How long a round waits for the passes it asked for; a slower one goes on by itself.
const ROUND_WAIT: Duration = Duration::from_secs(1);
/// A pass this long is most likely making a copy or merging, outside the
/// project's lock: a second one follows the project's other agents meanwhile.
const SECOND_PASS_AFTER: Duration = Duration::from_secs(4);

/// One pass asked for.
#[derive(Clone, Copy, PartialEq)]
struct Asked {
    at: Instant,
    /// It runs beside the project's whole pass (`tick_beside`).
    beside: bool,
}

#[derive(Default)]
struct Round {
    /// Each project's passes, asked for or running: at most a whole one and one beside it.
    going: HashMap<String, Vec<Asked>>,
    queue: VecDeque<(String, Asked)>,
    /// Projects a round left out because their pass was still going: it may
    /// have gone past what changed, so another whole one follows it.
    again: HashSet<String>,
    workers: usize,
    failures: Vec<(String, MissionsError)>,
    /// A test's round gives a going pass its second one at once.
    #[cfg(test)]
    impatient: bool,
}

#[derive(Default)]
pub(super) struct Passes {
    round: Mutex<Round>,
    ended: Condvar,
    /// The last poll left only a slow pass behind, with nothing else to do (`poll`).
    late: std::sync::atomic::AtomicBool,
}

/// What a poll found: the failures of the passes that ended, and whether the
/// next one comes soon.
pub struct Polled {
    pub failures: Vec<(String, MissionsError)>,
    pub live: bool,
}

impl Passes {
    fn round(&self) -> MutexGuard<'_, Round> {
        self.round.lock().unwrap_or_else(|p| p.into_inner())
    }
}

impl Missions {
    pub(crate) fn serial(&self, workspace_id: &str) -> SerialGuard<'_> {
        self.locks.lock(workspace_id)
    }

    /// Whether a project's pass is still going on from an earlier round, or
    /// ended with a failure no round has returned yet.
    pub(super) fn pass_going(&self) -> bool {
        let round = self.passes.round();
        !round.going.is_empty() || !round.failures.is_empty()
    }

    /// One turn of the poll thread; `signalled`: something was written since
    /// the last one. 23 Dec 2026: on a slow PC a round over idle projects ended
    /// after the poll had stopped waiting for it, read as live work and brought
    /// another round, without end. A pass left behind is now only waited for:
    /// the next round comes from a signal or from work found once it ended.
    pub fn poll(self: &Arc<Self>, signalled: bool) -> Polled {
        use std::sync::atomic::Ordering::AcqRel;
        let late = self.passes.late.swap(false, AcqRel);
        let failures = if late && !signalled && !self.work_waits() {
            std::mem::take(&mut self.passes.round().failures)
        } else {
            self.poll_round()
        };
        // Asked in this order: what a pass wrote before it ended is seen.
        let going = self.pass_going();
        let waits = self.work_waits();
        self.passes.late.store(going && !waits, std::sync::atomic::Ordering::Release);
        Polled { failures, live: going || waits }
    }

    /// The poll's round: a pass over every project, side by side, none waiting
    /// for a slow one. Returns the failures of the passes that ended since the
    /// last round.
    pub fn poll_round(self: &Arc<Self>) -> Vec<(String, MissionsError)> {
        let projects = self.store.projects().unwrap_or_default();
        let asked = Instant::now();
        let mut round = self.passes.round();
        let second_after = SECOND_PASS_AFTER;
        #[cfg(test)]
        let second_after = if round.impatient { Duration::ZERO } else { second_after };
        for project in projects.into_iter().filter(|p| p.lifecycle != Lifecycle::Archived) {
            let round = &mut *round;
            let going = round.going.entry(project.workspace_id.clone()).or_default();
            let whole = going.iter().find(|a| !a.beside).copied();
            let beside = match whole {
                None => false,
                Some(first) => {
                    round.again.insert(project.workspace_id.clone());
                    if going.len() > 1 || asked.duration_since(first.at) < second_after {
                        continue;
                    }
                    true
                }
            };
            let pass = Asked { at: asked, beside };
            going.push(pass);
            round.queue.push_back((project.workspace_id, pass));
        }
        // At least one new worker for new work, even when every other is held.
        let hands = round.queue.len().min(PASSES_AT_ONCE.saturating_sub(round.workers).max(1));
        round.workers += hands;
        drop(round);
        for _ in 0..hands {
            let engine = self.clone();
            if std::thread::Builder::new().name("missions-pass".into()).spawn(move || engine.run_passes()).is_err() {
                self.run_passes();
            }
        }
        let left = ROUND_WAIT.saturating_sub(asked.elapsed());
        let (mut round, _) = self
            .passes
            .ended
            .wait_timeout_while(self.passes.round(), left, |round| round.going.values().flatten().any(|pass| pass.at == asked))
            .unwrap_or_else(|p| p.into_inner());
        std::mem::take(&mut round.failures)
    }

    /// Waits for the end of the pass that makes `done` true.
    #[cfg(test)]
    pub(crate) fn pass_that(&self, what: &str, mut done: impl FnMut() -> bool) {
        let round = self.passes.round();
        let (_round, late) = self.passes.ended.wait_timeout_while(round, Duration::from_secs(20), |_| !done()).unwrap();
        assert!(!late.timed_out(), "{what}");
    }

    #[cfg(test)]
    pub(crate) fn second_passes_at_once(&self) {
        self.passes.round().impatient = true;
    }

    fn run_passes(&self) {
        let before = IN_PASS.with(|here| here.replace(true));
        loop {
            let next = {
                let mut round = self.passes.round();
                let next = round.queue.pop_front();
                if next.is_none() {
                    round.workers -= 1;
                }
                next
            };
            let Some((workspace_id, asked)) = next else { break };
            let work = || if asked.beside { self.tick_beside(&workspace_id) } else { self.pass(&workspace_id) };
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
                .unwrap_or_else(|payload| Err(MissionsError::new(500, "missions_pass_panicked", panic_detail(payload.as_ref()))));
            let mut round = self.passes.round();
            let round = &mut *round;
            let going = round.going.entry(workspace_id.clone()).or_default();
            if let Some(at) = going.iter().position(|pass| *pass == asked) {
                going.remove(at);
            }
            if !asked.beside && round.again.remove(&workspace_id) {
                let pass = Asked { at: Instant::now(), beside: false };
                going.push(pass);
                round.queue.push_back((workspace_id.clone(), pass));
            }
            if going.is_empty() {
                round.going.remove(&workspace_id);
            }
            if let Err(error) = result {
                round.failures.push((workspace_id, error));
            }
            self.passes.ended.notify_all();
        }
        IN_PASS.with(|here| here.set(before));
    }

    fn pass(&self, workspace_id: &str) -> MissionsResult<()> {
        let Some(project) = self.store.project(workspace_id)? else { return Ok(()) };
        match project.lifecycle {
            Lifecycle::Active => self.tick(workspace_id),
            Lifecycle::Stopped => self.settle_inactive_stops(&project),
            Lifecycle::Archived => Ok(()),
        }
    }

    /// The same pass over every project, one after another on this thread.
    pub fn tick_all(&self) -> Vec<(String, MissionsError)> {
        let projects = self.store.projects().unwrap_or_default();
        projects.into_iter().filter_map(|p| self.pass(&p.workspace_id).err().map(|error| (p.workspace_id, error))).collect()
    }
}

/// What the panic itself said, kept for diagnostics; the interface words the failure from its code.
fn panic_detail(payload: &(dyn std::any::Any + Send)) -> String {
    payload.downcast_ref::<&str>().map(|text| (*text).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_default()
}
