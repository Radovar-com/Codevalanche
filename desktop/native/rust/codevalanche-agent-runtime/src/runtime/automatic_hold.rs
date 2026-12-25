//! F04: turns nobody asked for now (an agent's timer or monitor, another
//! agent's message, a usage limit that reset) wait while the project is paused
//! or its owner stopped the agent. Who holds them is the Missions engine's
//! answer, through the hook its composition installs; without one, nothing waits.
use super::NativeRuntime;
use std::{collections::HashMap, sync::{Mutex, OnceLock}};

/// Whether an automatic turn has to wait in `(workspace, conversation)`.
/// `None`: it cannot be told now. The turn waits, but no wait of the owner's was
/// seen, so the answer that comes later ends none and lifts no Stop (A9).
pub type Hook = Box<dyn Fn(&str, &str) -> Option<bool> + Send + Sync>;

#[derive(Default)]
pub(super) struct AutomaticHold {
    hook: OnceLock<Hook>,
    /// Conversations where a wait was seen, and whether it ended since.
    seen: Mutex<HashMap<(String, String), bool>>,
}

impl NativeRuntime {
    /// Installed once, by the composition.
    pub fn set_automatic_hold(&self, hook: Hook) {
        let _ = self.automatic_hold.hook.set(hook);
    }
    pub fn holds_automatic_turn(&self, workspace_id: &str, conversation_id: &str) -> bool {
        let held = self.automatic_hold.hook.get().map_or(Some(false), |hook| hook(workspace_id, conversation_id));
        if held == Some(true) {
            self.holds_seen().insert((workspace_id.to_owned(), conversation_id.to_owned()), false);
        }
        held.unwrap_or(true)
    }
    /// A project changed: what waited in it and no longer has to is looked at
    /// now, not at the next beat. One wake for each wait that ended.
    pub fn release_ended_holds(&self, workspace_id: &str) {
        let Some(hook) = self.automatic_hold.hook.get() else { return };
        let waiting: Vec<String> = self.holds_seen().iter()
            .filter(|((workspace, _), ended)| workspace == workspace_id && !**ended)
            .map(|((_, conversation), _)| conversation.clone()).collect();
        let mut released = false;
        for conversation in waiting.into_iter().filter(|c| hook(workspace_id, c) == Some(false)) {
            self.holds_seen().insert((workspace_id.to_owned(), conversation), true);
            released = true;
        }
        if released {
            crate::workspace::queue_tick::request_settle_wake(None);
        }
    }
    pub(super) fn take_ended_hold(&self, workspace_id: &str, conversation_id: &str) -> bool {
        self.holds_seen().remove(&(workspace_id.to_owned(), conversation_id.to_owned())).is_some()
    }
    fn holds_seen(&self) -> std::sync::MutexGuard<'_, HashMap<(String, String), bool>> {
        self.automatic_hold.seen.lock().unwrap_or_else(|p| p.into_inner())
    }
}
