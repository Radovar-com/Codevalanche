use crate::{
    compatibility,
    events::{NativeListener, Signal, Subscription},
};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
pub(crate) struct RemoteFeatures {
    root: PathBuf,
    state: Mutex<Value>,
    events: Signal,
}
impl RemoteFeatures {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.into(),
            state: Mutex::new(compatibility::load_remote_features(root)),
            events: Signal::default(),
        }
    }
    pub fn snapshot(&self) -> Value {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
    pub fn disabled(&self, id: &str) -> bool {
        compatibility::FEATURES.contains(&id) && self.snapshot()["features"][id]["disabled"] == true
    }
    pub fn subscribe(&self, listener: NativeListener) -> Subscription {
        self.events.subscribe(listener)
    }
    pub fn observe(&self, body: &Value) {
        let (changed, next) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(next) = compatibility::apply_remote_features(&state, body) else {
                return;
            };
            let changed = compatibility::FEATURES.iter().any(|id| {
                (state["features"][*id]["disabled"] == true)
                    != (next["features"][*id]["disabled"] == true)
            });
            *state = next.clone();
            (changed, next)
        };
        let _ = compatibility::persist_remote_features(&self.root, &next);
        if changed {
            self.events.emit(next);
        }
    }
}
