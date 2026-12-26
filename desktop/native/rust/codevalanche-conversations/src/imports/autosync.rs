//! Rust-owned watcher lifecycle. No request or Node process is needed at boot.
use super::sources::SourceRoots;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};
const DEBOUNCE: Duration = Duration::from_secs(3);
const REARM: Duration = Duration::from_secs(5 * 60);
type Run = Arc<dyn Fn(&str) + Send + Sync>;
type EpochRun = Arc<dyn Fn(&str, &BootEpoch) + Send + Sync>;
#[derive(Clone)]
pub struct Autosync {
    inner: Arc<Inner>,
}
/// Admission for one runtime's boot generation. A stopped generation cannot
/// start again, even when its callback was already waiting on the state store.
#[derive(Clone)]
pub struct BootEpoch {
    runtime: Weak<Inner>,
    epoch: u64,
}
struct Inner {
    roots: SourceRoots,
    run: EpochRun,
    state: Mutex<State>,
}
struct Watch {
    _handle: RecommendedWatcher,
    generation: u64,
}
#[derive(Default)]
struct State {
    epoch: u64,
    boot_scheduled: bool,
    running: bool,
    watchers: HashMap<PathBuf, Watch>,
    failed: HashSet<PathBuf>,
    pending_failures: Vec<(PathBuf, u64)>,
    retry_budget: HashSet<PathBuf>,
    retry_at: Option<Instant>,
    rearm_at: Option<Instant>,
    timers: HashMap<String, Instant>,
    syncing: HashSet<String>,
    trailing: HashSet<String>,
    generation: u64,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub running: bool,
    pub healthy: bool,
    pub watched_path_count: usize,
    pub failed_path_count: usize,
    pub retry_scheduled: bool,
}
impl Autosync {
    pub fn new(roots: SourceRoots, run: Run) -> Self {
        Self::with_epoch(roots, Arc::new(move |source, _| run(source)))
    }
    pub(super) fn with_epoch(roots: SourceRoots, run: EpochRun) -> Self {
        Self {
            inner: Arc::new(Inner {
                roots,
                run,
                state: Mutex::new(State::default()),
            }),
        }
    }
    pub fn health(&self) -> Health {
        let s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        Health {
            running: s.running,
            healthy: s.running && s.failed.is_empty(),
            watched_path_count: s.watchers.len(),
            failed_path_count: s.failed.len(),
            retry_scheduled: s.retry_at.is_some(),
        }
    }
    pub fn watched_paths(&self) -> Vec<PathBuf> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .watchers
            .keys()
            .cloned()
            .collect()
    }
    pub fn start(&self, catch_up: bool) -> bool {
        self.start_when_live(catch_up, None)
    }
    pub fn start_when_live(&self, catch_up: bool, stop_flag: Option<&AtomicBool>) -> bool {
        self.start_with_epoch(catch_up, None, stop_flag)
    }
    pub fn start_if_current(&self, catch_up: bool, epoch: &BootEpoch) -> bool {
        self.start_if_current_when_live(catch_up, epoch, None)
    }
    pub(crate) fn start_if_current_when_live(
        &self,
        catch_up: bool,
        epoch: &BootEpoch,
        stop_flag: Option<&AtomicBool>,
    ) -> bool {
        self.start_with_epoch(catch_up, Some(epoch), stop_flag)
    }
    fn start_with_epoch(
        &self,
        catch_up: bool,
        expected: Option<&BootEpoch>,
        stop_flag: Option<&AtomicBool>,
    ) -> bool {
        let epoch = {
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            // Host shutdown publishes the flag before stop takes this mutex.
            // A late start after state I/O must consume that flag here.
            if s.running
                || stop_flag.is_some_and(|flag| flag.load(Ordering::Acquire))
                || expected.is_some_and(|epoch| !self.matches_epoch(&s, epoch))
            {
                return false;
            }
            s.running = true;
            s.epoch += 1;
            s.rearm_at = Some(Instant::now() + REARM);
            s.epoch
        };
        self.arm(false, true);
        if catch_up {
            for (id, path) in self.inner.roots.watch_paths() {
                if (id == "cursor" && self.inner.roots.cursor_db().is_file())
                    || (id != "cursor" && path.is_dir())
                {
                    self.launch(id);
                }
            }
        }
        let this = self.clone();
        thread::spawn(move || loop {
            {
                let state = this.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if !state.running || state.epoch != epoch {
                    break;
                }
            }
            this.tick();
            thread::sleep(Duration::from_millis(100));
        });
        true
    }
    /// Stopping retires watches/timers; any admitted import completes normally.
    pub fn stop(&self) {
        let watchers = {
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            s.epoch += 1;
            s.boot_scheduled = false;
            s.running = false;
            s.rearm_at = None;
            s.retry_at = None;
            s.failed.clear();
            s.pending_failures.clear();
            s.retry_budget.clear();
            s.timers.clear();
            s.trailing.clear();
            std::mem::take(&mut s.watchers)
        };
        drop(watchers);
    }
    pub fn retry(&self) {
        self.rearm();
        let ids = {
            let s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            self.inner
                .roots
                .watch_paths()
                .into_iter()
                .filter(|(_, p)| s.failed.contains(p))
                .map(|(id, _)| id)
                .collect::<Vec<_>>()
        };
        for id in ids {
            self.schedule(id);
        }
    }
    pub fn rearm(&self) {
        {
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if !s.running {
                return;
            }
            s.retry_budget.clear();
            s.rearm_at = Some(Instant::now() + REARM);
        }
        self.arm(true, true);
    }
    pub fn schedule(&self, id: &str) {
        let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.running {
            s.timers.insert(id.into(), Instant::now() + DEBOUNCE);
        }
    }
    fn fail(&self, path: &PathBuf, generation: u64) {
        let removed = {
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if !s.running
                || s.watchers
                    .get(path)
                    .is_none_or(|w| w.generation != generation)
            {
                return;
            }
            let w = s.watchers.remove(path);
            s.failed.insert(path.clone());
            if s.retry_budget.insert(path.clone()) && s.retry_at.is_none() {
                s.retry_at = Some(Instant::now() + DEBOUNCE);
            }
            w
        };
        drop(removed);
    }
    fn arm(&self, import: bool, retry: bool) {
        for (id, path) in self.inner.roots.watch_paths() {
            let generation = {
                let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
                if !s.running || s.watchers.contains_key(&path) {
                    continue;
                }
                if !path.exists() {
                    s.failed.remove(&path);
                    continue;
                }
                s.generation += 1;
                s.generation
            };
            let this = self.clone();
            let watched = path.clone();
            let source = id.to_string();
            let result = notify::recommended_watcher(
                move |event: notify::Result<notify::Event>| match event {
                    Ok(_) => this.schedule(&source),
                    Err(_) => {
                        this.inner
                            .state
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .pending_failures
                            .push((watched.clone(), generation));
                    }
                },
            )
            .and_then(|mut watcher| {
                watcher.watch(&path, RecursiveMode::Recursive)?;
                Ok(watcher)
            });
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if !s.running {
                drop(s);
                drop(result);
                continue;
            }
            match result {
                Ok(watcher) => {
                    s.watchers.insert(
                        path.clone(),
                        Watch {
                            _handle: watcher,
                            generation,
                        },
                    );
                    s.failed.remove(&path);
                    if import {
                        s.timers.insert(id.into(), Instant::now() + DEBOUNCE);
                    }
                }
                Err(_) => {
                    s.failed.insert(path.clone());
                    if retry && s.retry_budget.insert(path.clone()) && s.retry_at.is_none() {
                        s.retry_at = Some(Instant::now() + DEBOUNCE);
                    }
                }
            }
        }
    }
    fn tick(&self) {
        let now = Instant::now();
        let (retry, rearm, ids, missing) = {
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if !s.running {
                return;
            }
            let retry = s.retry_at.is_some_and(|t| t <= now);
            if retry {
                s.retry_at = None;
            }
            let rearm = s.rearm_at.is_some_and(|t| t <= now);
            let ids = s
                .timers
                .iter()
                .filter(|(_, t)| **t <= now)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            for id in &ids {
                s.timers.remove(id);
            }
            let mut missing = std::mem::take(&mut s.pending_failures);
            missing.extend(
                s.watchers
                    .iter()
                    .filter(|(p, _)| !p.exists())
                    .map(|(p, w)| (p.clone(), w.generation)),
            );
            (retry, rearm, ids, missing)
        };
        for (p, g) in missing {
            self.fail(&p, g);
        }
        if rearm {
            self.rearm();
        } else if retry {
            self.arm(true, false);
        }
        for id in ids {
            self.launch(&id);
        }
    }
    fn launch(&self, id: &str) {
        let mut epoch;
        {
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if !s.running {
                return;
            }
            epoch = BootEpoch {
                runtime: Arc::downgrade(&self.inner),
                epoch: s.epoch,
            };
            if !s.syncing.insert(id.into()) {
                s.trailing.insert(id.into());
                return;
            }
        }
        let this = self.clone();
        let id = id.to_string();
        thread::spawn(move || loop {
            let _ =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (this.inner.run)(&id, &epoch)));
            let mut s = this.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if s.running && s.trailing.remove(&id) {
                // A restart may have scheduled fresh work behind a retired callback.
                epoch.epoch = s.epoch;
                drop(s);
                continue;
            }
            s.syncing.remove(&id);
            break;
        });
    }
    pub fn schedule_at_boot(
        &self,
        interactive: Arc<AtomicBool>,
        ensure: Arc<dyn Fn(BootEpoch) + Send + Sync>,
    ) -> bool {
        self.schedule_at_boot_with_timing(
            interactive,
            ensure,
            Duration::from_secs(20),
            Duration::from_secs(90),
        )
    }
    fn schedule_at_boot_with_timing(
        &self,
        interactive: Arc<AtomicBool>,
        ensure: Arc<dyn Fn(BootEpoch) + Send + Sync>,
        floor: Duration,
        ceiling: Duration,
    ) -> bool {
        let epoch = {
            let mut s = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
            if s.boot_scheduled {
                return false;
            }
            s.boot_scheduled = true;
            BootEpoch {
                runtime: Arc::downgrade(&self.inner),
                epoch: s.epoch,
            }
        };
        let this = self.clone();
        thread::spawn(move || {
            let start = Instant::now();
            while start.elapsed() < floor {
                if !this.epoch_is_current(&epoch) {
                    return;
                }
                thread::sleep(
                    Duration::from_millis(100).min(floor.saturating_sub(start.elapsed())),
                );
            }
            while start.elapsed() < ceiling && !interactive.load(Ordering::Acquire) {
                if !this.epoch_is_current(&epoch) {
                    return;
                }
                thread::sleep(
                    Duration::from_millis(100).min(ceiling.saturating_sub(start.elapsed())),
                );
            }
            // This check avoids invoking a retired callback. Its eventual start
            // must still use start_if_current: stop can win after this check.
            if this.epoch_is_current(&epoch) {
                ensure(epoch);
            }
        });
        true
    }
    fn matches_epoch(&self, state: &State, epoch: &BootEpoch) -> bool {
        epoch.epoch == state.epoch && epoch.runtime.ptr_eq(&Arc::downgrade(&self.inner))
    }
    pub(super) fn epoch_is_current(&self, epoch: &BootEpoch) -> bool {
        let state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
        self.matches_epoch(&state, epoch)
    }
}

#[cfg(test)]
#[path = "../../../../../../tests/chat/fn4-autosync-private.rs"]
mod tests;
