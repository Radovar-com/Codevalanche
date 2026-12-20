//! The prompt-queue wakeup's production ports over this runtime: the queue
//! run owner, worker liveness and the foreign terminal settlement are the
//! runtime's own; the composition supplies only what other owners hold — the
//! FN-4 conversation listing and draft creation, the session checks, and the
//! in-process routes the queued run is started, fed and driven through.
use super::NativeRuntime;
use crate::workspace::{
    ports::{DraftConversationOwner, QueueRunOwner},
    queue_tick::QueueTickPorts,
    queue_transport::RouteTransport,
};
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use serde_json::Value;
use std::sync::Arc;

/// FN-4 `listExistingWorkspaceConversationsReadOnly`: the ids, in its order.
pub trait ConversationLister: Send + Sync {
    fn list(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<String>>;
}
/// `dispatchCodevalancheDesktopPromptQueueHead`'s session checks.
pub trait DispatchSession: Send + Sync {
    fn refusal(&self, ctx: &ProjectsContext) -> Option<&'static str>;
}

pub struct NativeQueueTickPorts {
    pub runtime: Arc<NativeRuntime>,
    pub conversations: Arc<dyn ConversationLister>,
    pub drafts: Arc<dyn DraftConversationOwner>,
    pub session: Arc<dyn DispatchSession>,
    pub transport: RouteTransport,
}
impl QueueTickPorts for NativeQueueTickPorts {
    fn queue_owner(&self) -> Arc<dyn QueueRunOwner> {
        self.runtime.clone()
    }
    fn conversations(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<String>> {
        self.conversations.list(ctx, manifest)
    }
    fn drafts(&self) -> Arc<dyn DraftConversationOwner> {
        self.drafts.clone()
    }
    fn run_worker_active(&self, run_id: &str) -> bool {
        self.runtime.run_worker_active(run_id)
    }
    fn dispatch_refusal(&self, ctx: &ProjectsContext) -> Option<&'static str> {
        self.session.refusal(ctx)
    }
    fn settle_foreign_terminal_claim(&self, ctx: &ProjectsContext, manifest: &Value, conversation: &str, claim: &Value) -> bool {
        self.runtime.settle_foreign_terminal_queue_claim(ctx, manifest, conversation, claim)
    }
    fn startup_steer_head(&self, ctx: &ProjectsContext, manifest: &Value, conversation: &str, snapshot: &Value) -> ProjectsResult<Option<crate::workspace::queue_tick::Status>> {
        self.runtime.startup_steer_head(ctx, manifest, conversation, snapshot)
    }
    fn start(&self, ctx: &ProjectsContext, run_input: &Value) -> Option<String> {
        self.transport.start(ctx, run_input)
    }
    fn input(&self, ctx: &ProjectsContext, run_id: &str, run_input: &Value) -> bool {
        self.transport.input(ctx, run_id, run_input)
    }
    fn run(&self, ctx: &ProjectsContext, run_id: &str, requested: &dyn Fn()) -> bool {
        self.transport.run(ctx, run_id, requested)
    }
}
