//! Watch-only sampling. Nothing is measured while nobody watches: the
//! sampling thread exists only while at least one watcher lease is alive,
//! and the probe (with its open disk counters) lives inside that thread.
//!
//! A watcher is a lease with an expiry: the Studio renews its own every few
//! seconds, the phone bridge's lasts a little past each request. A page that
//! goes away without saying so cannot keep the computer measured.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::attribution::RunRoot;
use crate::model::{Model, RawSample};
use crate::registry::RunRegistry;
use crate::snapshot::HostLoadSnapshot;

/// What reads the machine; one per watched period.
pub trait Probe: Send {
    /// `used_paths`: the folders Codevalanche works in (refreshed now and then).
    fn sample(&mut self, roots: &[RunRoot], used_paths: &[PathBuf]) -> RawSample;
}

pub type ProbeFactory = Arc<dyn Fn() -> Box<dyn Probe> + Send + Sync>;
pub type UsedPaths = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;
pub type Listener = Arc<dyn Fn(&HostLoadSnapshot) + Send + Sync>;

#[derive(Clone, Debug)]
pub struct Timing {
    /// Between the baseline and the first snapshot.
    pub warmup: Duration,
    pub interval: Duration,
    /// The used folders are asked again every this many samples.
    pub used_paths_every: u32,
}

impl Default for Timing {
    fn default() -> Self {
        Self { warmup: Duration::from_millis(1_000), interval: Duration::from_millis(2_000), used_paths_every: 30 }
    }
}

#[derive(Default)]
struct State {
    leases: HashMap<String, Instant>,
    running: bool,
    latest: Option<HostLoadSnapshot>,
    samples: u64,
    listeners: Vec<(u64, Listener)>,
    next_listener: u64,
}

struct Inner {
    state: Mutex<State>,
    /// Wakes the sampler (a lease ended) and snapshot waiters (one arrived).
    changed: Condvar,
    probe: ProbeFactory,
    used_paths: UsedPaths,
    registry: Arc<RunRegistry>,
    host_name: String,
    app_pid: u32,
    timing: Timing,
}

/// The PC-resources service. Cheap to clone.
#[derive(Clone)]
pub struct HostLoad {
    inner: Arc<Inner>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl HostLoad {
    pub fn new(host_name: String, probe: ProbeFactory, used_paths: UsedPaths, registry: Arc<RunRegistry>, timing: Timing) -> Self {
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(State::default()),
                changed: Condvar::new(),
                probe,
                used_paths,
                registry,
                host_name,
                app_pid: std::process::id(),
                timing,
            }),
        }
    }

    /// The registry this service names heavy runs from.
    pub fn registry(&self) -> &Arc<RunRegistry> {
        &self.inner.registry
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Start or renew the watcher `key` for `ttl`. Sampling runs while any
    /// watcher's lease is alive.
    pub fn watch(&self, key: &str, ttl: Duration) {
        let mut state = self.lock();
        state.leases.insert(key.to_owned(), Instant::now() + ttl);
        if !state.running {
            state.running = true;
            let service = self.clone();
            let spawned = std::thread::Builder::new().name("host-load".into()).spawn(move || service.run());
            if spawned.is_err() {
                state.running = false;
            }
        }
    }

    /// End the watcher `key` now.
    pub fn unwatch(&self, key: &str) {
        let mut state = self.lock();
        state.leases.remove(key);
        self.inner.changed.notify_all();
    }

    /// Live watchers.
    pub fn watchers(&self) -> usize {
        let now = Instant::now();
        self.lock().leases.values().filter(|end| **end > now).count()
    }

    /// Whether the sampling thread is alive.
    pub fn sampling(&self) -> bool {
        self.lock().running
    }

    /// Samples taken since this service was made.
    pub fn samples_taken(&self) -> u64 {
        self.lock().samples
    }

    /// The last snapshot, if any was taken (it may be old when nobody watches).
    pub fn latest(&self) -> Option<HostLoadSnapshot> {
        self.lock().latest.clone()
    }

    /// The last snapshot, waiting up to `timeout` for the first one.
    pub fn latest_within(&self, timeout: Duration) -> Option<HostLoadSnapshot> {
        let deadline = Instant::now() + timeout;
        let mut state = self.lock();
        while state.latest.is_none() {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            state = self.inner.changed.wait_timeout(state, left).map(|(s, _)| s).unwrap_or_else(|e| e.into_inner().0);
        }
        state.latest.clone()
    }

    /// Call `listener` with every new snapshot; returns its handle for [`Self::forget`].
    pub fn listen(&self, listener: Listener) -> u64 {
        let mut state = self.lock();
        state.next_listener += 1;
        let id = state.next_listener;
        state.listeners.push((id, listener));
        id
    }

    pub fn forget(&self, id: u64) {
        self.lock().listeners.retain(|(each, _)| *each != id);
    }

    /// Waits until `wait` passed or every lease ended. `false`: stop sampling.
    fn rest(&self, wait: Duration) -> bool {
        let deadline = Instant::now() + wait;
        let mut state = self.lock();
        loop {
            let now = Instant::now();
            state.leases.retain(|_, end| *end > now);
            if state.leases.is_empty() {
                state.running = false;
                return false;
            }
            if now >= deadline {
                return true;
            }
            let soonest_end = state.leases.values().min().copied().unwrap_or(deadline);
            let until = deadline.min(soonest_end).saturating_duration_since(now) + Duration::from_millis(1);
            state = self.inner.changed.wait_timeout(state, until).map(|(s, _)| s).unwrap_or_else(|e| e.into_inner().0);
        }
    }

    fn run(self) {
        let mut probe = (self.inner.probe)();
        let mut model = Model::new(self.inner.host_name.clone(), self.inner.app_pid);
        let mut used_paths = Vec::new();
        let mut count: u32 = 0;
        loop {
            if count.is_multiple_of(self.inner.timing.used_paths_every.max(1)) {
                used_paths = (self.inner.used_paths)();
            }
            let roots = self.inner.registry.roots();
            let mut used = used_paths.clone();
            used.extend(self.inner.registry.folders());
            let raw = probe.sample(&roots, &used);
            let snapshot = model.ingest(now_ms(), raw, &roots);
            let listeners = {
                let mut state = self.lock();
                state.samples += 1;
                if let Some(snapshot) = &snapshot {
                    state.latest = Some(snapshot.clone());
                }
                self.inner.changed.notify_all();
                state.listeners.iter().map(|(_, l)| l.clone()).collect::<Vec<_>>()
            };
            if let Some(snapshot) = &snapshot {
                for listener in listeners {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(snapshot)));
                }
            }
            let wait = if count == 0 { self.inner.timing.warmup } else { self.inner.timing.interval };
            count = count.wrapping_add(1);
            if !self.rest(wait) {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Counting(Arc<AtomicU64>);
    impl Probe for Counting {
        fn sample(&mut self, _: &[RunRoot], _: &[PathBuf]) -> RawSample {
            let n = self.0.fetch_add(1, Ordering::SeqCst) + 1;
            RawSample { cpu_idle: n * 50, cpu_total: n * 100, ..RawSample::default() }
        }
    }

    fn service(samples: &Arc<AtomicU64>) -> HostLoad {
        let counter = samples.clone();
        HostLoad::new(
            "pc".into(),
            Arc::new(move || Box::new(Counting(counter.clone())) as Box<dyn Probe>),
            Arc::new(Vec::new),
            Arc::new(RunRegistry::default()),
            Timing { warmup: Duration::from_millis(10), interval: Duration::from_millis(20), used_paths_every: 5 },
        )
    }

    fn eventually(what: impl Fn() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            if what() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        false
    }

    #[test]
    fn nothing_is_measured_while_nobody_watches() {
        let samples = Arc::new(AtomicU64::new(0));
        let load = service(&samples);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(samples.load(Ordering::SeqCst), 0);
        assert!(!load.sampling());
        assert!(load.latest().is_none());
    }

    #[test]
    fn watching_samples_and_the_last_unwatch_stops_it() {
        let samples = Arc::new(AtomicU64::new(0));
        let load = service(&samples);
        let seen = Arc::new(AtomicU64::new(0));
        let counter = seen.clone();
        load.listen(Arc::new(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
        }));
        load.watch("studio", Duration::from_secs(30));
        load.watch("phone", Duration::from_secs(30));
        assert_eq!(load.watchers(), 2);
        assert!(load.latest_within(Duration::from_secs(5)).is_some());
        assert!(eventually(|| seen.load(Ordering::SeqCst) >= 3));
        load.unwatch("studio");
        assert!(load.sampling(), "one watcher is left");
        load.unwatch("phone");
        assert!(eventually(|| !load.sampling()));
        let stopped_at = samples.load(Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(samples.load(Ordering::SeqCst), stopped_at, "no sample after the last unwatch");
        // The last snapshot stays readable; watching again starts a new thread.
        assert!(load.latest().is_some());
        load.watch("studio", Duration::from_secs(30));
        assert!(eventually(|| samples.load(Ordering::SeqCst) > stopped_at));
        load.unwatch("studio");
        assert!(eventually(|| !load.sampling()));
    }

    #[test]
    fn a_lease_nobody_renews_ends_by_itself() {
        let samples = Arc::new(AtomicU64::new(0));
        let load = service(&samples);
        load.watch("bridge", Duration::from_millis(100));
        assert!(eventually(|| samples.load(Ordering::SeqCst) > 0));
        assert!(eventually(|| !load.sampling()));
        assert_eq!(load.watchers(), 0);
    }

    #[test]
    fn a_renewed_lease_keeps_sampling() {
        // Renewals are paced by the samples themselves, never by a fixed
        // pause: a lease short enough to lapse under a slow scheduler would
        // test the machine, not the renewal. Each probe made is one start of
        // the sampling thread, so a lapse between renewals would show as two.
        let samples = Arc::new(AtomicU64::new(0));
        let starts = Arc::new(AtomicU64::new(0));
        let (counter, started) = (samples.clone(), starts.clone());
        let load = HostLoad::new(
            "pc".into(),
            Arc::new(move || {
                started.fetch_add(1, Ordering::SeqCst);
                Box::new(Counting(counter.clone())) as Box<dyn Probe>
            }),
            Arc::new(Vec::new),
            Arc::new(RunRegistry::default()),
            Timing { warmup: Duration::from_millis(10), interval: Duration::from_millis(20), used_paths_every: 5 },
        );
        for _ in 0..6 {
            let seen = samples.load(Ordering::SeqCst);
            load.watch("bridge", Duration::from_secs(30));
            assert!(eventually(|| samples.load(Ordering::SeqCst) > seen), "sampling goes on after a renewal");
        }
        assert!(load.sampling());
        assert_eq!(load.watchers(), 1, "a renewal replaces the lease, it does not add one");
        assert_eq!(starts.load(Ordering::SeqCst), 1, "renewals never restart the sampling thread");
        load.unwatch("bridge");
        assert!(eventually(|| !load.sampling()));
    }
}
