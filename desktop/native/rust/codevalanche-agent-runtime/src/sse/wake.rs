use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex, PoisonError},
    time::{Duration, Instant},
};

type Subscribers = HashMap<String, Vec<Arc<Wake>>>;

#[derive(Default)]
pub(crate) struct RunWakes(Arc<Mutex<Subscribers>>);

pub(crate) struct RunSubscription {
    run_id: String,
    subscribers: Arc<Mutex<Subscribers>>,
    pub(crate) wake: Arc<Wake>,
}

impl RunWakes {
    pub(crate) fn subscribe(&self, run_id: &str) -> RunSubscription {
        let wake = Arc::new(Wake::default());
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(run_id.to_owned())
            .or_default()
            .push(wake.clone());
        RunSubscription {
            run_id: run_id.to_owned(),
            subscribers: self.0.clone(),
            wake,
        }
    }

    pub(crate) fn notify_run(&self, run_id: &str) {
        let subscribers = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(readers) = subscribers.get(run_id) {
            for reader in readers {
                reader.notify();
            }
        }
    }

    pub(crate) fn changed_store(&self) {
        let subscribers = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        for reader in subscribers.values().flatten() {
            reader.notify();
        }
    }
}

impl Drop for RunSubscription {
    fn drop(&mut self) {
        let mut subscribers = self.subscribers.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(readers) = subscribers.get_mut(&self.run_id) {
            readers.retain(|reader| !Arc::ptr_eq(reader, &self.wake));
            if readers.is_empty() {
                subscribers.remove(&self.run_id);
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Wake {
    generation: Mutex<u64>,
    changed: Condvar,
}

impl Wake {
    pub(crate) fn generation(&self) -> u64 {
        *self.generation.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn notify(&self) {
        let mut generation = self.generation.lock().unwrap_or_else(PoisonError::into_inner);
        *generation = generation.wrapping_add(1);
        self.changed.notify_all();
    }

    /// Capture the generation before reading the predicate. Every waiter can
    /// detect a change even if another waiter already acted on it.
    pub(crate) fn wait_since(&self, before: u64, timeout: Duration, interrupted: impl Fn() -> bool) {
        let started = Instant::now();
        while !interrupted() {
            let generation = self.generation.lock().unwrap_or_else(PoisonError::into_inner);
            let remaining = timeout.saturating_sub(started.elapsed());
            if *generation != before || remaining.is_zero() {
                return;
            }
            // Atomics owned by existing callers and legacy identity predicates
            // can change without a notification. Check them without reading the store.
            let check = remaining.min(Duration::from_millis(100));
            drop(self.changed.wait_timeout(generation, check));
        }
    }
}
