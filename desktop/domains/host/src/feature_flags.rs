use crate::HttpReply;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

pub trait FeatureFlagSignals: Send + Sync {
    fn remotely_disabled(&self) -> bool;
}

/// Constructed with the profile and sealed configuration of the shell. Route
/// input cannot select a profile or override the verified remote authority.
pub struct FeatureFlagsOwner {
    path: Option<PathBuf>,
    environment_override: Option<String>,
    signals: Arc<dyn FeatureFlagSignals>,
}

impl FeatureFlagsOwner {
    pub fn new(
        path: Option<PathBuf>,
        environment_override: Option<String>,
        signals: Arc<dyn FeatureFlagSignals>,
    ) -> Self {
        Self {
            path,
            environment_override,
            signals,
        }
    }
    pub fn handle(&self, method: &str, body: &str) -> Option<HttpReply> {
        if !matches!(method, "GET" | "PUT") {
            return None;
        }
        let response = codevalanche_native_host::feature_flags::handle(
            self.path.as_deref(),
            self.environment_override.as_deref(),
            self.signals.remotely_disabled(),
            method,
            body,
        );
        let reply = response
            .get("status")
            .and_then(|status| status.as_u64())
            .and_then(|status| u16::try_from(status).ok())
            .zip(
                response
                    .get("bodyJson")
                    .and_then(|body| body.as_str())
                    .and_then(|body| serde_json::from_str(body).ok()),
            );
        Some(
            match reply {
                Some((status, body)) => HttpReply::json(status, body),
                None => HttpReply::json(
                    500,
                    json!({"ok":false,"error":"feature_flags_native_failed"}),
                ),
            }
            .no_store("no-store, max-age=0"),
        )
    }
}
