use serde_json::Value;
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
};
pub type NativeListener = Arc<dyn Fn(Value) + Send + Sync>;
#[derive(Default)]
struct SignalInner {
    next: AtomicU64,
    listeners: Mutex<BTreeMap<u64, NativeListener>>,
}
#[derive(Clone, Default)]
pub(crate) struct Signal(Arc<SignalInner>);
/// Retain the handle while observing. Dropping it detaches only this observer.
pub struct Subscription {
    signal: Weak<SignalInner>,
    id: u64,
}
impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(signal) = self.signal.upgrade() {
            signal
                .listeners
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&self.id);
        }
    }
}
impl Signal {
    pub fn subscribe(&self, listener: NativeListener) -> Subscription {
        let id = self.0.next.fetch_add(1, Ordering::Relaxed);
        self.0
            .listeners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id, listener);
        Subscription {
            signal: Arc::downgrade(&self.0),
            id,
        }
    }
    pub fn emit(&self, value: Value) {
        let listeners: Vec<_> = self
            .0
            .listeners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        for listener in listeners {
            let _ =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| listener(value.clone())));
        }
    }
}
