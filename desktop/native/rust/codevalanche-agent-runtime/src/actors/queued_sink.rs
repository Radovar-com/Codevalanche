//! Round 3 e: the Codex read loop never waits on the journal for streamed
//! output. Projected text and item events are queued and committed in order
//! on one writer thread. Native steer ACK evidence joins that ordered queue;
//! request cards, decisions and the final result wait for it before committing.
//! A queued commit that fails surfaces on the next call.
//! Ș1 (28 nov): the queue has a ceiling, and a journal that stops moving
//! ends the wait with `codex_journal_stalled` instead of holding the
//! reader, flush or Stop forever. A slow journal that keeps moving is never
//! cut: the deadline counts only time without progress.
use super::{ActorEventSink, ActorResult};
use crate::{AgentError, AgentResult};
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// Events waiting for the journal. Past this the reader waits for room.
const QUEUE_CEILING: usize = 4096;
/// Time without a single committed event after which the journal is stuck.
const STALL_DEADLINE: Duration = Duration::from_secs(30);
const STALLED: &str = "codex_journal_stalled";
const CLOSED: &str = "codex_journal_closed";
/// Group commit (1.1.85.3 J): most queued events handed to the journal at once.
/// A slow disk makes the queue fill; everything waiting is committed together.
const GROUP: usize = 64;

struct Lane {
    items: VecDeque<Value>,
    /// Events handed to the queue so far, and events the writer finished.
    pushed: u64,
    done: u64,
    closed: bool,
}
impl Lane {
    fn assert_open(&self) -> AgentResult<()> {
        if self.closed { Err(AgentError::new(503, CLOSED, CLOSED)) } else { Ok(()) }
    }
}
struct Shared {
    lane: Mutex<Lane>,
    changed: Condvar,
    failed: Mutex<Option<AgentError>>,
    stalled: std::sync::atomic::AtomicBool,
}
impl Shared {
    fn lane(&self) -> MutexGuard<'_, Lane> {
        self.lane.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn fail(&self, error: AgentError) {
        let mut failed = self.failed.lock().unwrap_or_else(|e| e.into_inner());
        if failed.is_none() {
            *failed = Some(error);
        }
    }
}
pub(super) struct QueuedSink {
    inner: Arc<dyn ActorEventSink>,
    shared: Arc<Shared>,
    ceiling: usize,
    stall: Duration,
    write_inline: bool,
    writer: Mutex<Option<std::thread::JoinHandle<()>>>,
}
impl QueuedSink {
    pub(super) fn new(inner: Arc<dyn ActorEventSink>) -> Arc<Self> {
        Self::with_limits(inner, QUEUE_CEILING, STALL_DEADLINE)
    }
    pub(super) fn with_limits(inner: Arc<dyn ActorEventSink>, ceiling: usize, stall: Duration) -> Arc<Self> {
        let shared = Arc::new(Shared {
            lane: Mutex::new(Lane { items: VecDeque::new(), pushed: 0, done: 0, closed: false }),
            changed: Condvar::new(),
            failed: Mutex::new(None),
            stalled: std::sync::atomic::AtomicBool::new(false),
        });
        let (sink, state) = (inner.clone(), shared.clone());
        let writer = std::thread::Builder::new()
            .name("codex-journal".into())
            .spawn(move || loop {
                let group: Vec<Value> = {
                    let mut lane = state.lane();
                    loop {
                        if !lane.items.is_empty() {
                            let take = lane.items.len().min(GROUP);
                            break lane.items.drain(..take).collect();
                        }
                        if lane.closed {
                            break Vec::new();
                        }
                        lane = state.changed.wait(lane).unwrap_or_else(|e| e.into_inner());
                    }
                };
                if group.is_empty() {
                    return;
                }
                let count = group.len() as u64;
                // Never hold the reader's lock across a durable commit. Slow
                // storage must not stop the native event/control loop.
                let healthy = state.failed.lock().unwrap_or_else(|e| e.into_inner()).is_none();
                let mut reported = 0;
                if healthy {
                    // Progress per durable step: a slow journal that keeps
                    // moving is never taken for a stuck one.
                    let mut durable = |n: usize| {
                        reported += n as u64;
                        state.lane().done += n as u64;
                        state.changed.notify_all();
                    };
                    if let Err(error) = sink.commit_batch(group, &mut durable) {
                        state.fail(error);
                    }
                }
                state.lane().done += count.saturating_sub(reported);
                state.changed.notify_all();
            })
            .ok();
        let write_inline = writer.is_none();
        Arc::new(Self { inner, shared, ceiling: ceiling.max(1), stall, write_inline, writer: Mutex::new(writer) })
    }
    #[cfg(test)]
    pub(super) fn queued_now(&self) -> usize {
        self.shared.lane().items.len()
    }
    fn failure(&self) -> AgentResult<()> {
        match self.shared.failed.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            Some(error) => Err(error.clone()),
            None => Ok(()),
        }
    }
    fn stalled(&self) -> AgentError {
        self.shared.stalled.store(true, std::sync::atomic::Ordering::Release);
        let error = AgentError::new(503, STALLED, STALLED);
        self.shared.fail(error.clone());
        error
    }
    /// Waits on `ready` while the writer keeps moving; gives up only after
    /// `stall` without a single finished event.
    fn wait<'a>(&self, mut lane: MutexGuard<'a, Lane>, ready: impl Fn(&Lane) -> bool) -> AgentResult<MutexGuard<'a, Lane>> {
        let (mut seen, mut since) = (lane.done, Instant::now());
        while !ready(&lane) {
            if lane.done != seen {
                (seen, since) = (lane.done, Instant::now());
            }
            let left = self.stall.saturating_sub(since.elapsed());
            if left.is_zero() {
                drop(lane);
                return Err(self.stalled());
            }
            lane = self.shared.changed.wait_timeout(lane, left).unwrap_or_else(|e| e.into_inner()).0;
        }
        Ok(lane)
    }
    /// Streamed output: committed in order without holding the caller,
    /// unless the queue is at its ceiling.
    pub(super) fn queue(&self, event: Value) -> AgentResult<()> {
        self.failure()?;
        let lane = self.shared.lane();
        let ceiling = self.ceiling;
        let mut lane = self.wait(lane, |lane| lane.closed || lane.items.len() < ceiling)?;
        lane.assert_open()?;
        self.failure()?;
        if self.write_inline {
            drop(lane);
            return self.inner.commit(event);
        }
        lane.items.push_back(event);
        lane.pushed += 1;
        drop(lane);
        self.shared.changed.notify_all();
        Ok(())
    }
    /// Waits until everything queued so far is committed.
    pub(super) fn flush(&self) -> AgentResult<()> {
        self.failure()?;
        let lane = self.shared.lane();
        lane.assert_open()?;
        let target = lane.pushed;
        drop(self.wait(lane, |lane| lane.done >= target)?);
        self.failure()
    }
    /// A completed turn's sink stays with its retained material/leases, but
    /// its writer must finish before the next run installs another sink.
    pub(super) fn finish_turn(&self) -> AgentResult<()> {
        let mut lane = self.shared.lane();
        lane.closed = true;
        self.shared.changed.notify_all();
        let drained = if self.shared.stalled.load(std::sync::atomic::Ordering::Acquire) {
            drop(lane);
            Err(self.stalled())
        } else {
            self.wait(lane, |lane| lane.done >= lane.pushed).map(drop)
        };
        let writer = self.writer.lock().unwrap_or_else(|e| e.into_inner()).take();
        // A writer still inside a stalled commit must finish on its own.
        if let Some(writer) = writer.filter(|_| drained.is_ok()) {
            let _ = writer.join();
        }
        drained?;
        self.failure()
    }
}
impl Drop for QueuedSink {
    fn drop(&mut self) {
        let _ = self.finish_turn();
    }
}
impl ActorEventSink for QueuedSink {
    fn retain_idle_process(&self) -> bool {
        self.inner.retain_idle_process()
    }
    fn turn_start_step(&self, step: &str) {
        self.inner.turn_start_step(step)
    }
    fn process_started(&self) {
        self.inner.process_started()
    }
    fn turn_input_written(&self) {
        self.inner.turn_input_written()
    }
    fn send_message_uuid(&self) -> Option<&str> { self.inner.send_message_uuid() }
    fn turn_input_accepted(&self, native_identity: &[&str]) -> AgentResult<()> {
        self.shared.lane().assert_open()?;
        self.inner.turn_input_accepted(native_identity)
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.flush()?;
        self.inner.commit(event)
    }
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.flush()?;
        self.inner.result(result)
    }
    fn fork_point(&self, refused: Option<&str>) -> AgentResult<()> {
        self.flush()?;
        self.inner.fork_point(refused)
    }
    fn quota_observation(
        &self,
        observation: crate::runtime::quota_cli::ClaudeQuotaObservation,
    ) -> AgentResult<()> {
        self.flush()?;
        self.inner.quota_observation(observation)
    }
    fn codex_quota_observation(
        &self,
        observation: crate::runtime::quota_cli::CodexQuotaObservation,
    ) -> AgentResult<()> {
        self.flush()?;
        self.inner.codex_quota_observation(observation)
    }
    fn claude_child_report(
        &self,
        report: crate::runtime::claude_failure::ChildReport,
    ) -> AgentResult<()> {
        self.flush()?;
        self.inner.claude_child_report(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    struct Slow(Mutex<Vec<String>>, Duration);
    impl ActorEventSink for Slow {
        fn commit(&self, event: Value) -> AgentResult<()> {
            std::thread::sleep(self.1);
            if event == "broken" {
                return Err(AgentError::new(503, "journal_down", "journal_down"));
            }
            self.0
                .lock()
                .unwrap()
                .push(event.as_str().unwrap_or("").into());
            Ok(())
        }
        fn result(&self, _: ActorResult) -> AgentResult<()> {
            Ok(())
        }
    }
    #[test]
    fn streamed_output_does_not_wait_and_a_control_commit_keeps_the_order() {
        let slow = Arc::new(Slow(Mutex::new(Vec::new()), Duration::from_millis(50)));
        let sink = QueuedSink::new(slow.clone());
        let started = Instant::now();
        for text in ["a", "b", "c"] {
            sink.queue(Value::from(text)).unwrap();
        }
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "the reader is not held"
        );
        sink.commit(Value::from("card")).unwrap();
        assert_eq!(*slow.0.lock().unwrap(), ["a", "b", "c", "card"]);
    }
    /// Group commit (1.1.85.3 J): what waits in the queue while the journal is
    /// slow reaches the sink as one batch, in order; a control commit still
    /// lands after every queued event.
    #[test]
    fn events_queued_behind_a_slow_commit_reach_the_sink_together_in_order() {
        struct Batches(Mutex<Vec<Vec<Value>>>, mpsc::SyncSender<()>, Mutex<mpsc::Receiver<()>>);
        impl ActorEventSink for Batches {
            fn commit(&self, event: Value) -> AgentResult<()> {
                self.0.lock().unwrap().push(vec![event]);
                Ok(())
            }
            fn commit_batch(&self, events: Vec<Value>, durable: &mut dyn FnMut(usize)) -> AgentResult<()> {
                durable(0);
                if events[0] == "first" {
                    self.1.send(()).unwrap();
                    self.2.lock().unwrap().recv().unwrap();
                }
                self.0.lock().unwrap().push(events);
                Ok(())
            }
            fn result(&self, _: ActorResult) -> AgentResult<()> { Ok(()) }
        }
        let (entered, writing) = mpsc::sync_channel(1);
        let (release, released) = mpsc::sync_channel(1);
        let sink_inner = Arc::new(Batches(Mutex::new(Vec::new()), entered, Mutex::new(released)));
        let sink = QueuedSink::new(sink_inner.clone());
        sink.queue(Value::from("first")).unwrap();
        writing.recv_timeout(Duration::from_secs(2)).unwrap();
        for n in 0..100 {
            sink.queue(Value::from(n)).unwrap();
        }
        release.send(()).unwrap();
        sink.commit(Value::from("card")).unwrap();
        let batches = sink_inner.0.lock().unwrap().clone();
        let sizes: Vec<_> = batches.iter().map(Vec::len).collect();
        assert_eq!(sizes, [1, 64, 36, 1], "one slow commit, then everything waiting in groups of at most 64, then the card");
        let flat: Vec<Value> = batches.into_iter().flatten().collect();
        let mut expected = vec![Value::from("first")];
        expected.extend((0..100).map(Value::from));
        expected.push(Value::from("card"));
        assert_eq!(flat, expected);
    }
    #[test]
    fn a_failed_queued_commit_stops_the_next_call() {
        let slow = Arc::new(Slow(Mutex::new(Vec::new()), Duration::ZERO));
        let sink = QueuedSink::new(slow);
        sink.queue(Value::from("broken")).unwrap();
        assert_eq!(sink.flush().unwrap_err().code, "journal_down");
        assert!(sink.queue(Value::from("later")).is_err());
    }

    /// Ș1 P15: the journal queue has a ceiling. A reader that outruns a
    /// slow journal waits for room instead of growing memory without end.
    #[test]
    fn s1_the_journal_queue_has_a_ceiling_and_the_reader_waits_for_room() {
        let slow = Arc::new(Slow(Mutex::new(Vec::new()), Duration::from_millis(20)));
        let sink = QueuedSink::with_limits(slow.clone(), 4, Duration::from_secs(5));
        for text in ["a", "b", "c", "d", "e", "f", "g", "h"] {
            sink.queue(Value::from(text)).unwrap();
            assert!(sink.queued_now() <= 4, "the queue grew past its ceiling: {}", sink.queued_now());
        }
        sink.flush().unwrap();
        assert_eq!(*slow.0.lock().unwrap(), ["a", "b", "c", "d", "e", "f", "g", "h"]);
    }

    /// Ș1 P18: a journal that stops moving ends the wait with a named error
    /// instead of holding flush (and with it Stop) forever.
    #[test]
    fn s1_a_stuck_journal_ends_flush_with_a_named_error_inside_the_deadline() {
        struct Stuck(Mutex<mpsc::Receiver<()>>);
        impl ActorEventSink for Stuck {
            fn commit(&self, _: Value) -> AgentResult<()> {
                let _ = self.0.lock().unwrap().recv();
                Ok(())
            }
            fn result(&self, _: ActorResult) -> AgentResult<()> { Ok(()) }
        }
        let (release, held) = mpsc::sync_channel(1);
        let sink = QueuedSink::with_limits(Arc::new(Stuck(Mutex::new(held))), 2, Duration::from_millis(300));
        sink.queue(Value::from("first")).unwrap();
        let started = Instant::now();
        let error = sink.flush().unwrap_err();
        assert_eq!(error.code, "codex_journal_stalled");
        assert!(started.elapsed() < Duration::from_secs(3), "flush waited {:?}", started.elapsed());
        assert!(sink.queue(Value::from("later")).is_err(), "a stalled journal stops the next call");
        let finished = Instant::now();
        assert!(sink.finish_turn().is_err());
        drop(sink);
        assert!(finished.elapsed() < Duration::from_secs(3), "finishing a stalled turn must not wait on the stuck writer");
        let _ = release.send(());
    }

    /// Ș1 P18: a slow journal that keeps moving is never cut by the deadline.
    #[test]
    fn s1_a_slow_journal_that_keeps_moving_is_not_cut_by_the_deadline() {
        let slow = Arc::new(Slow(Mutex::new(Vec::new()), Duration::from_millis(60)));
        let sink = QueuedSink::with_limits(slow.clone(), 16, Duration::from_millis(200));
        for text in ["a", "b", "c", "d", "e", "f", "g", "h"] {
            sink.queue(Value::from(text)).unwrap();
        }
        sink.finish_turn().unwrap();
        assert_eq!(slow.0.lock().unwrap().len(), 8);
        assert_eq!(sink.queue(Value::from("after close")).unwrap_err().code, CLOSED);
        assert_eq!(sink.commit(Value::from("after close")).unwrap_err().code, CLOSED);
        sink.finish_turn().unwrap();
    }

    /// Ș1 P18: a full queue in front of a stuck journal frees the reader
    /// with the same named error.
    #[test]
    fn s1_a_full_queue_in_front_of_a_stuck_journal_frees_the_reader() {
        struct Stuck(Mutex<mpsc::Receiver<()>>);
        impl ActorEventSink for Stuck {
            fn commit(&self, _: Value) -> AgentResult<()> {
                let _ = self.0.lock().unwrap().recv();
                Ok(())
            }
            fn result(&self, _: ActorResult) -> AgentResult<()> { Ok(()) }
        }
        let (release, held) = mpsc::sync_channel(1);
        let sink = QueuedSink::with_limits(Arc::new(Stuck(Mutex::new(held))), 2, Duration::from_millis(300));
        let started = Instant::now();
        let mut refused = None;
        for n in 0..10 {
            if let Err(error) = sink.queue(Value::from(n)) { refused = Some(error); break; }
        }
        assert_eq!(refused.expect("a full queue must refuse").code, "codex_journal_stalled");
        assert!(started.elapsed() < Duration::from_secs(3));
        drop(sink);
        let _ = release.send(());
    }

    struct Gated {
        entered: mpsc::SyncSender<()>,
        release: Mutex<mpsc::Receiver<()>>,
        committed: Mutex<Vec<Value>>,
    }
    impl ActorEventSink for Gated {
        fn commit(&self, event: Value) -> AgentResult<()> {
            if event == "first" {
                self.entered.send(()).unwrap();
                self.release.lock().unwrap().recv().unwrap();
            }
            self.committed.lock().unwrap().push(event);
            Ok(())
        }
        fn result(&self, _: ActorResult) -> AgentResult<()> { Ok(()) }
    }

    #[test]
    fn direct_drop_bounds_an_in_flight_commit_even_below_the_queue_ceiling() {
        let (entered, writing) = mpsc::sync_channel(1);
        let (release, released) = mpsc::sync_channel(1);
        let writer = Arc::new(Gated { entered, release: Mutex::new(released), committed: Mutex::new(Vec::new()) });
        let sink = QueuedSink::with_limits(writer.clone(), 4, Duration::from_millis(100));
        let shared = sink.shared.clone();
        sink.queue(Value::from("first")).unwrap();
        writing.recv_timeout(Duration::from_secs(2)).unwrap();
        sink.queue(Value::from("second")).unwrap();
        assert_eq!(sink.queued_now(), 1);

        let (finished, dropping) = mpsc::sync_channel(1);
        let thread = std::thread::spawn(move || {
            drop(sink);
            finished.send(()).unwrap();
        });
        let while_writing = dropping.recv_timeout(Duration::from_secs(2));
        // Release the fake writer and join the dropper even when the assertion fails.
        release.send(()).unwrap();
        thread.join().unwrap();
        assert!(while_writing.is_ok(), "a direct drop must return while the commit is still blocked");
        let (lane, _) = shared.changed.wait_timeout_while(shared.lane(), Duration::from_secs(2), |lane| lane.done < lane.pushed).unwrap();
        assert_eq!(lane.done, lane.pushed);
        assert_eq!(shared.failed.lock().unwrap().as_ref().unwrap().code, STALLED);
        assert_eq!(*writer.committed.lock().unwrap(), [Value::from("first")]);
    }

    #[test]
    fn a_durable_commit_in_progress_does_not_hold_the_native_reader_failure_check() {
        let (entered, writing) = mpsc::sync_channel(1);
        let (release, released) = mpsc::sync_channel(1);
        let sink = QueuedSink::new(Arc::new(Gated { entered, release: Mutex::new(released), committed: Mutex::new(Vec::new()) }));
        sink.queue(Value::from("first")).unwrap();
        writing.recv_timeout(Duration::from_secs(2)).unwrap();
        let (finished, reader) = mpsc::sync_channel(1);
        let next = sink.clone();
        let thread = std::thread::spawn(move || { finished.send(next.queue(Value::from("second"))).unwrap(); });
        let while_writing = reader.recv_timeout(Duration::from_millis(100));
        release.send(()).unwrap();
        thread.join().unwrap();
        sink.flush().unwrap();
        assert!(while_writing.is_ok(), "stream reading/control must stay responsive while the journal owns a slow commit");
    }
}
