//! L5h: a line of the run's stdout that must be spoken BEFORE the provider has
//! a sink, while the managed local model is still loading (Node: the provider
//! was entered first, and its `onLoading` wrote to the run). The first such
//! line begins the provider (the prompt, `tool.started`, `tool.provider_entered`)
//! exactly as the ordinary path would later; the ordinary path then finds it
//! begun and does not repeat it.
use super::{
    execution::identity,
    transitions::fail,
    NativeRuntime, RunScope,
};
use crate::{context::AgentContext, error::AgentResult, kernel::RunStatus};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

/// How far one tool call has entered its provider.
#[derive(Default)]
pub(super) struct ProviderEntry {
    /// The provider's own refusals start here (model resolution and after).
    pub entered: std::cell::Cell<bool>,
    /// `tool.started` is already committed: a loading notice began the provider.
    pub begun: Arc<AtomicBool>,
    /// The ordinary path committed `tool.started` itself (no loading notice).
    pub started: std::cell::Cell<bool>,
    /// The actor was launched or adopted: from here its own completion
    /// files the tool's end.
    pub launched: std::cell::Cell<bool>,
}

impl ProviderEntry {
    /// Whether a failure of the drive is this tool's own end to record. A
    /// failure after `tool.started` but before any actor ran is the provider's
    /// refusal too: unrecorded, reconciliation later filed it as "Codevalanche
    /// restarted while the external agent was running", hiding the real cause.
    pub(super) fn records_drive_failure(&self, status: &str) -> bool {
        let refused_before_actor = status == "running" && self.started.get() && !self.launched.get();
        status == "requested" || refused_before_actor || (status == "running" && self.begun.load(Ordering::SeqCst))
    }
}

impl NativeRuntime {
    /// The accepted prompt, as the person's transcript line.
    pub(super) fn persist_accepted_prompt(&self, ctx: &AgentContext, scope: &RunScope, id: &str) -> AgentResult<()> {
        let events = self.store.read_run(id)?;
        let mut prompt_payload = events[0]["payload"].clone();
        if prompt_payload.get("studioSendV1").is_some() {
            // The owner's Send is already durable. Its view can be rebuilt
            // independently of this provider's delivery or loading notice.
            return Ok(());
        }
        if let Some(prompt) = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?.get(id).and_then(|r| r.accepted_prompt.clone()) {
            prompt_payload["goal"] = json!(prompt);
        }
        self.persist_prompt(ctx, scope, id, &prompt_payload)
    }

    /// The notice for [`crate::ports::AcquireModel::notice`]: begin the
    /// provider once, then put the line on the run's stdout. Best effort: a
    /// notice only describes, so a journal that refuses it never ends the run.
    pub(super) fn provider_notice(self: &Arc<Self>, ctx: &AgentContext, scope: &RunScope, id: &str, tool: &Value, entry: &ProviderEntry) -> Arc<dyn Fn(&str) + Send + Sync> {
        let (runtime, ctx, scope, id, tool, begun) = (self.clone(), ctx.clone(), scope.clone(), id.to_owned(), tool.clone(), entry.begun.clone());
        Arc::new(move |line: &str| {
            let _ = runtime.say_before_provider(&ctx, &scope, &id, &tool, &begun, line);
        })
    }

    fn say_before_provider(&self, ctx: &AgentContext, scope: &RunScope, id: &str, tool: &Value, begun: &AtomicBool, line: &str) -> AgentResult<()> {
        let transition = self.transition_for_scope(scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        if RunStatus::read(self.state_unchecked(id)?.logic_view()) != Some(RunStatus::Running) {
            return Ok(());
        }
        if !begun.load(Ordering::SeqCst) {
            self.persist_accepted_prompt(ctx, scope, id)?;
            if tool.get("_questionResume").is_none() {
                self.commit_tool(id, "tool.started", &identity(tool), &self.clock.now())?;
                self.commit_tool(id, "tool.provider_entered", &identity(tool), &self.clock.now())?;
            }
            begun.store(true, Ordering::SeqCst);
        }
        let mut payload = identity(tool);
        payload["chunk"] = json!(line);
        self.commit_tool(id, "tool.stdout", &payload, &self.clock.now())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::ProviderEntry;
    use std::sync::atomic::Ordering;

    #[test]
    fn a_refusal_after_tool_started_and_before_any_actor_is_recorded() {
        let entry = ProviderEntry::default();
        entry.entered.set(true);
        entry.started.set(true);
        assert!(entry.records_drive_failure("running"), "e.g. claude_spawn_failed: the real code, not a restart");
    }

    #[test]
    fn a_launched_actor_files_its_own_end() {
        let entry = ProviderEntry::default();
        entry.started.set(true);
        entry.launched.set(true);
        assert!(!entry.records_drive_failure("running"));
    }

    #[test]
    fn requested_and_loading_notice_paths_keep_recording() {
        let entry = ProviderEntry::default();
        assert!(entry.records_drive_failure("requested"));
        assert!(!entry.records_drive_failure("running"), "nothing begun: not this tool's end");
        entry.begun.store(true, Ordering::SeqCst);
        entry.launched.set(true);
        assert!(entry.records_drive_failure("running"));
        assert!(!entry.records_drive_failure("cancelled"));
    }
}
