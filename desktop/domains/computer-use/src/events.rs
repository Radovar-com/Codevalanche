use crate::AuthoritySnapshot;
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Mutex, Weak},
};
pub type AuthorityListener = Arc<dyn Fn(AuthoritySnapshot) + Send + Sync>;
#[derive(Default)]
pub(crate) struct Signal {
    inner: Mutex<State>,
}
#[derive(Default)]
struct State {
    next: u64,
    listeners: BTreeMap<u64, (u64, AuthorityListener)>,
    queue: VecDeque<AuthoritySnapshot>,
    delivering: bool,
}
pub struct AuthoritySubscription {
    signal: Weak<Signal>,
    id: u64,
}
impl Drop for AuthoritySubscription {
    fn drop(&mut self) {
        if let Some(s) = self.signal.upgrade() {
            s.inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .listeners
                .remove(&self.id);
        }
    }
}
impl Signal {
    pub fn subscribe(
        self: &Arc<Self>,
        after: u64,
        listener: AuthorityListener,
    ) -> AuthoritySubscription {
        let mut s = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        s.next += 1;
        let id = s.next;
        s.listeners.insert(id, (after, listener));
        AuthoritySubscription {
            signal: Arc::downgrade(self),
            id,
        }
    }
    pub fn emit(&self, snapshot: AuthoritySnapshot) {
        {
            let mut s = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            s.queue.push_back(snapshot);
            if s.delivering {
                return;
            }
            s.delivering = true;
        }
        loop {
            let batch = {
                let mut s = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let Some(snapshot) = s.queue.pop_front() else {
                    s.delivering = false;
                    break;
                };
                let mut batch = Vec::new();
                for (id, (cursor, listener)) in &mut s.listeners {
                    if snapshot.seq > *cursor {
                        *cursor = snapshot.seq;
                        batch.push((*id, listener.clone(), snapshot.clone()));
                    }
                }
                batch
            };
            for (id, listener, snapshot) in batch {
                if self
                    .inner
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .listeners
                    .contains_key(&id)
                {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        listener(snapshot)
                    }));
                }
            }
        }
    }
}
