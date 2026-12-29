use super::super::{agents, agents_automations, agents_tools_approvals, missions};
use super::{android, browser, computer, peer, preview, reactions, real_browser, supabase};
use super::{ModelChoice, Offer, RunScope, ToolEnv};

impl Offer {
    /// The run's hosts, read now: Computer Use while this process owns its
    /// runtime, it is switched on and the run's model reads screenshots; the
    /// browser while the Studio serves this project (its screenshot only for
    /// a model that reads images, Lot E5); the preview while its native owner
    /// is composed; messaging while the app owner's switches leave it on and
    /// the runtime owns the journal. Without the run's model (a call answered after the run
    /// left this runtime), the browser keeps the incumbent's absent
    /// `modelSeesImages` and Computer Use fails closed.
    pub fn resolve(env: &ToolEnv, scope: &RunScope, choice: Option<&ModelChoice>) -> Self {
        Self::resolve_with_images(env, scope, choice, None)
    }
    /// Preserve the normal durable thread catalog even if the first turn uses
    /// Chrome. The user's browser is ephemeral MCP. Embedded calls are blocked
    /// by execute_codex while that turn owns the connected browser.
    pub(in super::super) fn codex_thread(env: &ToolEnv, scope: &RunScope, choice: &ModelChoice, images: Option<bool>) -> Self {
        let mut offer = Self::resolve_with_images(env, scope, Some(choice), images);
        if let Some(sees) = offer.user_browser.take() {
            offer.browser = browser::offer(&scope.workspace_id, sees);
        }
        offer
    }
    /// One browser per run: the profile the person chose while this run still
    /// owns it, otherwise the embedded one.
    pub(super) fn for_run_browser(mut self, scope: &RunScope, run_id: &str) -> Self {
        if real_browser::selected(run_id) {
            self.browser = None;
            if !crate::real_browser::owns(&scope.workspace_id, &scope.conversation_id, run_id) {
                self.user_browser = None;
            }
        } else if let Some(sees) = self.user_browser.take() {
            self.browser = browser::offer(&scope.workspace_id, sees);
        }
        self
    }
    pub(in super::super) fn resolve_with_images(env: &ToolEnv, scope: &RunScope, choice: Option<&ModelChoice>, images: Option<bool>) -> Self {
        let sees = choice.is_none_or(|choice| images.unwrap_or_else(||
            computer::model_sees_images(Some(&choice.driver_id), Some(&choice.model_id))));
        let connected = choice.is_some() && crate::real_browser::available(scope, "");
        let offer = Self {
            browser: if connected { None } else { browser::offer(&scope.workspace_id, sees) },
            user_browser: connected.then_some(sees),
            preview: preview::offer(&scope.workspace_id, &scope.workspace_root),
            peer: agents::composed_runtime().is_some() && peer::offer(&env.peers, &scope.workspace_id),
            wake: Self::wake(env),
            supabase: supabase::available(env.user_data.as_deref()),
            computer: match images {
                Some(_) => computer::offered_with_images(choice, images),
                None => computer::offered(choice),
            },
            automation: agents_automations::owned(),
            missions: missions::offered(scope),
            android: android::offer(scope),
            pages: choice.is_some() && scope.conversation_id != missions::coordinator_conversation(&scope.workspace_id),
            reactions: choice.is_some(),
            suggest_tasks: choice.is_some_and(|choice| reactions::suggests_tasks(&choice.harness_id)),
        };
        if missions::is_coordinator(scope) { offer.for_coordinator() } else { offer }
    }
}

pub(super) fn run_images(run_id: &str, choice: &ModelChoice) -> Option<bool> {
    if !matches!(choice.driver_id.as_str(), "creator-local" | "lmstudio" | "openai-compatible-local") {
        return None;
    }
    agents_tools_approvals::runtime_for(run_id)?.run_local_image_input(run_id, choice)
}
