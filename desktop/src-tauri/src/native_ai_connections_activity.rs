//! A live execution observation belongs to the native agent runtime.
use codevalanche_ai_connections::{qualification::CliActivity, Context};
use std::sync::{Arc, RwLock, Weak};

#[derive(Default)]
pub(super) struct ActivityPort {
    owner: RwLock<Option<Weak<dyn CliActivity>>>,
}
impl ActivityPort {
    pub(super) fn attach(&self, activity: &Arc<dyn CliActivity>) {
        *self
            .owner
            .write()
            .unwrap_or_else(|error| error.into_inner()) = Some(Arc::downgrade(activity));
    }
}
impl CliActivity for ActivityPort {
    fn in_use(&self, context: &Context, cli: &str) -> Result<bool, String> {
        let owner = self
            .owner
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .and_then(Weak::upgrade);
        owner
            .ok_or_else(|| "cli_update_active_state_unknown".to_owned())?
            .in_use(context, cli)
    }

    fn in_use_for_update(&self, context: &Context, cli: &str) -> Result<bool, String> {
        let owner = self.owner.read().map_err(|_| "cli_update_active_state_unknown")?
            .as_ref().and_then(Weak::upgrade).ok_or("cli_update_active_state_unknown")?;
        owner.in_use_for_update(context, cli)
    }

    fn release_idle_codex(&self, context: &Context) -> Result<(), String> {
        let owner = self.owner.read().map_err(|_| "cli_update_active_state_unknown")?
            .as_ref().and_then(Weak::upgrade).ok_or("cli_update_active_state_unknown")?;
        owner.release_idle_codex(context)
    }
}
