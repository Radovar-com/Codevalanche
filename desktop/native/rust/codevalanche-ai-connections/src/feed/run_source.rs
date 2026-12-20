//! The source a run over a native sign-in is bound to
//! (`captureCodevalancheDesktopConfiguredNativeRunSource`,
//! `codevalancheDesktopNativeDefaultAuthority.ts`): the connection must still
//! name the account the model choice was observed under (`nativeSourceRef`), and
//! the source (home, subject, credential, environment, key, policy revision)
//! and its managed configuration must be the same when the run checks again.
//! `captureCodevalancheDesktopNativeDefaultRun` (a model-omitted run: the
//! native configuration fingerprint, the workspace fingerprint, the CLI
//! executable) is not ported.
use super::native::{current_source, source_reference};
use crate::configured::guard::RunGuard;
use crate::Context;
use std::path::PathBuf;

/// What a caller sees of any refusal (`native_source_context_changed`), whatever step refused.
pub const CHANGED: &str = "native_source_context_changed";
pub const UNAVAILABLE: &str = "native_default_configuration_unavailable";
pub const SIGNED_OUT: &str = "native_source_authentication_required";

pub struct NativeRunSource {
    ctx: Context,
    connection_id: String,
    driver: String,
    harness: &'static str,
    reference: String,
    home: PathBuf,
    subject: String,
    environment_id: String,
    source_key: String,
    policy_revision: u64,
    guard: RunGuard,
}
impl NativeRunSource {
    /// `captureCodevalancheDesktopConfiguredNativeRunSource({connectionId, driverId, harnessId, env, expectedSourceReference})`.
    pub fn capture(ctx: &Context, connection_id: &str, driver: &str, expected_reference: Option<&str>) -> Result<Self, &'static str> {
        let harness = match driver {
            "codex" => "codex",
            "anthropic-cli" => "claude-code",
            _ => return Err(UNAVAILABLE),
        };
        // `targetFor`: a connection that names no native source of this driver.
        let current = current_source(ctx, connection_id, driver, harness).ok_or(UNAVAILABLE)?;
        let subject = current.source.subject.clone().filter(|_| current.source.credential_present).ok_or(SIGNED_OUT)?;
        let reference = source_reference(connection_id, driver, harness, &current);
        // A choice taken under another account is refused; a caller that names no reference is not asked.
        if expected_reference.is_some_and(|expected| expected != reference) {
            return Err(CHANGED);
        }
        let guard = RunGuard::capture(ctx, current.source.provider_id, Some(connection_id));
        let run = Self {
            ctx: ctx.clone(),
            connection_id: connection_id.to_owned(),
            driver: driver.to_owned(),
            harness,
            reference,
            home: current.home.clone(),
            subject,
            environment_id: current.source.environment_id.clone(),
            source_key: current.source.source_key.clone(),
            policy_revision: current.source.policy_revision,
            guard,
        };
        run.assert_current()?;
        Ok(run)
    }

    pub fn source_reference(&self) -> &str {
        &self.reference
    }

    /// `assertCurrent`.
    pub fn assert_current(&self) -> Result<(), &'static str> {
        let current = current_source(&self.ctx, &self.connection_id, &self.driver, self.harness).ok_or(CHANGED)?;
        let unchanged = current.home == self.home
            && current.source.subject.as_deref() == Some(self.subject.as_str())
            && current.source.credential_present
            && current.source.environment_id == self.environment_id
            && current.source.source_key == self.source_key
            && current.source.policy_revision == self.policy_revision
            && self.guard.configured_connection_id() == Some(self.connection_id.as_str())
            && self.guard.can_dispatch_new_prompt();
        if unchanged { Ok(()) } else { Err(CHANGED) }
    }
}
