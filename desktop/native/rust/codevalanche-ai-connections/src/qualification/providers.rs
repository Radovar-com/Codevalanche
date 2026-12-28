//! Provider discovery and the public CLI qualification entry point.
use crate::{Context, Request, Response};
use codevalanche_local_ai::qualification::operations;
pub use operations::{read_auto_update_report, QualificationLog, UpdateAcquired, UpdateReleased};
use std::{path::PathBuf, sync::Arc};
pub use codevalanche_local_ai::qualification::{
    manifest, packs, timestamp, CliActivity, UpdateLeaseGate,
};
#[cfg(feature = "connections")]
pub mod claude_channel;
#[path = "provider_discovery.rs"]
pub(crate) mod discovery;
mod launch;
pub mod npm_shims;
pub(crate) mod official_auth;
pub use launch::{official_cli_launch, user_node, CliLaunch};
pub use official_auth::sign_in_environment;
pub use discovery::report as qualify_all;
pub use discovery::report_with_cancellation as qualify_all_with_cancellation;
pub use discovery::{
    codex_run_refused, reconcile_runtime_sign_in, refresh_readiness, unavailable_update_route,
    verify_update_route,
};
pub use discovery::{qualify_cli, resolve_trusted_codex, runtime_executable, TrustedCodex};

/// The person's own installed program of a third-party CLI (`gemini`, `kimi`): the entrypoint they
/// would run themselves (an npm shim or a native program), re-derived now, never a prior report.
pub fn user_cli_program(ctx: &Context, id: &str) -> Option<PathBuf> {
    if !["gemini", "kimi"].contains(&id) || launch::named_and_missing(ctx, id) {
        return None;
    }
    discovery::user_cli_entrypoint(ctx, id, codevalanche_platform::WINDOWS)
}

pub struct QualificationService {
    pub gate: Arc<UpdateLeaseGate>,
    operations: operations::CliQualificationOperations,
}
impl Default for QualificationService {
    fn default() -> Self {
        Self::new()
    }
}
impl QualificationService {
    pub fn new() -> Self {
        Self {
            gate: UpdateLeaseGate::shared(),
            operations: operations::CliQualificationOperations::new(),
        }
    }
    pub fn with_activity(activity: Arc<dyn CliActivity>, gate: Arc<UpdateLeaseGate>) -> Self {
        Self {
            gate,
            operations: operations::CliQualificationOperations::with_activity(activity),
        }
    }
    pub fn with_decision_log(mut self, log: Arc<dyn QualificationLog>) -> Self {
        self.operations = self.operations.with_decision_log(log);
        self
    }
    pub fn handle(&self, ctx: &Context, req: &Request) -> Option<Response> {
        self.operations.handle(ctx, req, &self.gate, discovery::report, discovery::sign_in)
    }
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/local-models/fn2-qualification.rs"
    ));
}
