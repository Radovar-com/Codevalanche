//! What both flow services share: the session digest, the JSON the routes answer
//! with, and the cell a repeated request waits on.
use crate::configured::ojson::write_string;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Condvar, Mutex};

pub fn digest(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
/// `JSON.stringify([tenantId, userId])`: the server-side session key both routes hash.
pub fn session_key(tenant_id: &str, user_id: &str) -> String {
    let mut out = String::from("[");
    write_string(&mut out, tenant_id);
    out.push(',');
    write_string(&mut out, user_id);
    out.push(']');
    out
}
/// `JSON.stringify` of an array of strings and nulls.
pub fn json_list(items: &[Option<&str>]) -> String {
    let mut out = String::from("[");
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        match item {
            Some(text) => write_string(&mut out, text),
            None => out.push_str("null"),
        }
    }
    out.push(']');
    out
}
pub fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A promise: finished once, awaited by any number of threads.
pub struct Gate<T: Clone> {
    value: Mutex<Option<T>>,
    changed: Condvar,
}
impl<T: Clone> Gate<T> {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { value: Mutex::new(None), changed: Condvar::new() })
    }
    pub fn finish(&self, value: T) {
        *lock(&self.value) = Some(value);
        self.changed.notify_all();
    }
    pub fn wait(&self) -> T {
        let mut value = lock(&self.value);
        loop {
            if let Some(done) = value.as_ref() {
                return done.clone();
            }
            value = self.changed.wait(value).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// The two services keep different state machines. Each live entry owns its
/// own save ordering, cancellation flag and timer lifetime.
pub(super) struct Entry<T> {
    pub(super) core: Mutex<T>,
    pub(super) abort: Arc<std::sync::atomic::AtomicBool>,
    pub(super) saving: Mutex<()>,
    pub(super) timers_done: Arc<std::sync::atomic::AtomicBool>,
}

impl<T> Entry<T> {
    pub(super) fn new(core: T) -> Arc<Self> {
        Arc::new(Self {
            core: Mutex::new(core),
            abort: Arc::default(),
            saving: Mutex::new(()),
            timers_done: Arc::default(),
        })
    }

    /// Keep save ordering through the write but release the core beforehand.
    pub(super) fn persist<R>(
        &self,
        snapshot: impl FnOnce(&mut T) -> R,
        save: impl FnOnce(&R) -> Result<(), ()>,
    ) -> Result<(), ()> {
        let _order = lock(&self.saving);
        let record = snapshot(&mut lock(&self.core));
        save(&record)
    }
}

impl<T: Send + 'static> Entry<T> {
    /// The clock is shared, but each service still owns its current-entry
    /// check and the exact operation used to request a stop.
    pub(super) fn monitor<S: Send + Sync + 'static>(
        self: &Arc<Self>,
        service: &Arc<S>,
        current: fn(&S, &Arc<Self>) -> bool,
        stop: fn(&S, &Arc<Self>) -> Result<(), ()>,
    ) {
        use std::sync::atomic::Ordering;
        use std::time::{Duration, Instant};

        const LIFETIME: Duration = Duration::from_secs(10 * 60);
        const MONITOR: Duration = Duration::from_secs(1);

        let (service, entry, done) = (service.clone(), self.clone(), self.timers_done.clone());
        std::thread::spawn(move || {
            let started = Instant::now();
            let (mut lifetime, mut last) = (false, Instant::now());
            while !done.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(10));
                if done.load(Ordering::Acquire) {
                    break;
                }
                if !lifetime && started.elapsed() >= LIFETIME {
                    lifetime = true;
                    let _ = stop(&service, &entry);
                }
                if last.elapsed() >= MONITOR {
                    last = Instant::now();
                    if !current(&service, &entry) {
                        let _ = stop(&service, &entry);
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod entry_tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn saving_serializes_writes_without_holding_the_record_or_cancelling_other_flows() {
        let entry = Entry::new(0);
        let other = Entry::new(0);
        entry.abort.store(true, Ordering::Release);
        assert!(!other.abort.load(Ordering::Acquire));
        assert!(!entry.timers_done.load(Ordering::Acquire));
        let result = entry.persist(
            |record| { *record += 1; *record },
            |snapshot| {
                assert_eq!(*snapshot, 1);
                assert!(entry.core.try_lock().is_ok());
                assert!(entry.saving.try_lock().is_err());
                assert!(other.saving.try_lock().is_ok());
                Err(())
            },
        );
        assert_eq!(result, Err(()));
        assert!(entry.saving.try_lock().is_ok());
    }
}
