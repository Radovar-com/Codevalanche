//! Eventful, cloneable cancellation for native request and body ownership.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
#[derive(Clone)]
pub struct Cancellation {
    sender: tokio::sync::watch::Sender<bool>,
    client_gone: Option<Arc<AtomicBool>>,
}
impl Default for Cancellation {
    fn default() -> Self {
        Self::new()
    }
}
impl Cancellation {
    pub fn new() -> Self {
        let (sender, _) = tokio::sync::watch::channel(false);
        Self {
            sender,
            client_gone: None,
        }
    }
    /// Connect an admitted finite read to its HTTP ingress lifetime. No
    /// watcher task is kept alive after the read finishes.
    pub fn from_client_gone(flag: Arc<AtomicBool>) -> Self {
        Self {
            client_gone: Some(flag),
            ..Self::new()
        }
    }
    fn disconnected(&self) -> bool {
        self.client_gone
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
    }
    pub fn cancel(&self) {
        self.sender.send_replace(true);
    }
    pub fn is_cancelled(&self) -> bool {
        *self.sender.borrow() || self.disconnected()
    }
    pub(crate) async fn cancelled(&self) {
        let mut receiver = self.sender.subscribe();
        while !*receiver.borrow_and_update() && !self.disconnected() {
            if self.client_gone.is_none() {
                if receiver.changed().await.is_err() {
                    return;
                }
            } else {
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_millis(40)) => {},
                    changed = receiver.changed() => if changed.is_err() { return; },
                }
            }
        }
    }
}
