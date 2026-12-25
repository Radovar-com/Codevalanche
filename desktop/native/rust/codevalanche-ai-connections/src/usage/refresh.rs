//! One refresh per store and provider. Each adapter owns its own State and
//! decides when a cached result is fresh, including provider-specific fields.
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

const BACKOFF_MS: i64 = 300_000;

#[derive(Default)]
struct Entry {
    running: bool,
    retry_after: i64,
    done: u64,
}

#[derive(Default)]
pub(super) struct State {
    entries: Mutex<BTreeMap<PathBuf, Entry>>,
    finished: Condvar,
}

impl State {
    pub(super) fn refresh<T: Clone + Send + 'static>(
        self: &Arc<Self>,
        key: PathBuf,
        now_ms: i64,
        wait: Option<Duration>,
        context: &T,
        run: fn(&T) -> bool,
    ) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let entry = entries.entry(key.clone()).or_default();
        if !entry.running && now_ms < entry.retry_after {
            return;
        }
        let generation = entry.done;
        if !entry.running {
            entry.running = true;
            let (state, ctx, key) = (self.clone(), context.clone(), key.clone());
            std::thread::spawn(move || {
                let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&ctx)))
                    .unwrap_or(false);
                let mut entries = state.entries.lock().unwrap_or_else(|e| e.into_inner());
                let entry = entries.entry(key).or_default();
                entry.retry_after = if ok { 0 } else { now_ms + BACKOFF_MS };
                entry.running = false;
                entry.done += 1;
                state.finished.notify_all();
            });
        }
        let Some(wait) = wait else { return };
        let deadline = Instant::now() + wait;
        while entries.get(&key).is_some_and(|entry| entry.done == generation) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            entries = self.finished.wait_timeout(entries, left).unwrap_or_else(|e| e.into_inner()).0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn backoff_is_local_to_one_store_and_one_provider_and_expires_at_the_boundary() {
        fn fail(calls: &Arc<AtomicUsize>) -> bool {
            calls.fetch_add(1, Ordering::SeqCst);
            false
        }
        let a = Arc::new(State::default());
        let b = Arc::new(State::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let wait = Some(Duration::from_secs(5));
        a.refresh("one".into(), 1, wait, &calls, fail);
        a.refresh("one".into(), 300_000, wait, &calls, fail);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        a.refresh("two".into(), 2, wait, &calls, fail);
        b.refresh("one".into(), 2, wait, &calls, fail);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        a.refresh("one".into(), 300_001, wait, &calls, fail);
        assert_eq!(calls.load(Ordering::SeqCst), 4);
    }
}
