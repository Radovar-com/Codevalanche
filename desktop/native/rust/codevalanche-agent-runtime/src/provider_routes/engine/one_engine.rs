//! The one local engine, as Settings › Your AIs drives it.
//!
//! Check of 1.1.56 (11 Nov 2026): Settings used to start a second local
//! engine inside the app's own process, while every conversation started its
//! engine through engine-control. Both engine hosts wanted the same loopback
//! port, so once Settings had loaded a model a conversation's engine could not
//! start, and the run ended "Failed" with no answer. There is one engine now:
//! engine-control, started by the app's one starter. Settings reads its
//! status, starts a model through the same Start a conversation uses
//! (`lifecycle::start_model`), and stops, recovers and restarts that engine.
use super::{control::{recovery_outcome, EngineControl, Ownership}, lifecycle::{self, LiveLifecycle}, EngineStarter};
use crate::provider_routes::env::Env;
use codevalanche_ai_connections::{
    self as fn2,
    local_ai::{engine::EngineOwner, LocalError},
    Context, HttpTransport,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

pub struct OneEngine {
    control: Arc<EngineControl>,
    env: Env,
    ctx: Context,
    transport: Arc<dyn HttpTransport>,
}

fn unreachable() -> LocalError {
    LocalError::new(503, "codevalanche_local_engine_unreachable", "The Codevalanche local engine is not reachable.")
}

impl OneEngine {
    /// Over the app's one engine-control starter, the environment it runs
    /// with and the profile it serves.
    pub fn new(control: Arc<EngineControl>, env: Env, ctx: Context) -> Self {
        let transport = Arc::clone(&ctx.transport);
        Self { control, env, ctx, transport }
    }
    fn base(&self) -> String {
        super::base_url(&self.env)
    }
    fn root(&self) -> Result<PathBuf, LocalError> {
        super::engine_root(&self.env).ok_or_else(unreachable)
    }
    fn action(&self, action: &str, body: &Value) -> Result<(), LocalError> {
        let outcome = super::send_action(self.transport.as_ref(), &self.base(), &self.root()?, action, body);
        if outcome.ok {
            return Ok(());
        }
        Err(LocalError::new(
            outcome.status,
            outcome.code.as_deref().unwrap_or("codevalanche_local_engine_unreachable"),
            outcome.message.as_deref().unwrap_or("The Codevalanche local engine refused the request."),
        ))
    }
}

impl EngineOwner for OneEngine {
    fn status(&self) -> Option<fn2::json::Value> {
        let root = super::engine_root(&self.env)?;
        let base = self.base();
        let token = super::client_token(self.transport.as_ref(), &base, &root)?;
        let (status, payload) =
            super::get(self.transport.as_ref(), &format!("{base}/api/runtime/status"), super::auth(&token), super::STATUS_TIMEOUT_MS).ok()?;
        if !(200..300).contains(&status) {
            return None;
        }
        payload.map(|payload| fn2::json_compat::from_host(&payload["runtime"])).filter(|runtime| runtime.is_object())
    }
    fn start(&self, model_id: &str, replan: bool) -> Result<(), LocalError> {
        let root = self.root()?;
        let base = self.base();
        let starter: &dyn EngineStarter = self.control.as_ref();
        starter.ensure_started(&base, &root);
        let deps = LiveLifecycle { transport: self.transport.as_ref(), base: &base, engine_root: &root, env: &self.env, ctx: &self.ctx, starter };
        let result = lifecycle::start_model(model_id, replan, &deps);
        if result.ok {
            return Ok(());
        }
        Err(LocalError::new(result.status, result.error.as_deref().unwrap_or("codevalanche_local_engine_unreachable"), &result.message))
    }
    fn stop_model(&self, tag: &str) -> Result<(), LocalError> {
        self.action("stop", &json!({"model": tag}))
    }
    fn recover(&self) -> Result<(), LocalError> {
        // An engine that does not answer is started: the person is told it
        // was recovered or restarted only when it answers again.
        if self.status().is_none() {
            let root = self.root()?;
            // Read before the start, which may replace a lock it can prove stale.
            let lock = self.control.reclaim_stale_lock();
            let starter: &dyn EngineStarter = self.control.as_ref();
            starter.ensure_started(&self.base(), &root);
            if self.status().is_some() {
                return Ok(());
            }
            if lock.spawnable || lock.ownership == Ownership::Held {
                return Err(unreachable());
            }
            let refused = recovery_outcome(lock, None);
            return Err(LocalError::new(refused.status, refused.error.unwrap_or("codevalanche_local_engine_unreachable"), &refused.message));
        }
        self.action("recover", &json!({}))
    }
    fn refresh_inference_runtime(&self) -> Result<(), LocalError> {
        self.control
            .restart_for_inference_runtime()
            .map_err(|message| LocalError::new(503, "codevalanche_local_engine_unreachable", &message))
    }
    fn shutdown(&self) {
        self.control.shutdown();
    }
}
