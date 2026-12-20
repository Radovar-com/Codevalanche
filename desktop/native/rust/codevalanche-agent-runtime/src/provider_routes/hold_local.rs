//! L5h: what a managed engine Codex run reads from the engine beside its
//! process: the transport line of a native error, the generation progress of
//! this run, and the sentence a terminal failure is filed under.
use super::{
    codex_budget::{describe_exhaustion, ExhaustionInput, TransportFailure},
    codex_frame::{self, ANSWER_INCOMPLETE, RESPONSE_STOP_CODES},
    engine::EngineHold,
};
use codevalanche_ai_connections::HttpRequest;
use serde_json::Value;
use std::sync::Arc;

impl EngineHold {
    fn redact(&self, text: &str) -> String {
        use codevalanche_agent_process::redaction::{diagnostic, owner};
        owner(&owner(&diagnostic(text), &[]), &self.secrets())
    }

    /// `frame.envelope` of a native Codex `error` (the managed route's reading).
    pub fn transport_envelope(&self, error: &Value) -> Option<(String, bool)> {
        if self.claude {
            return None;
        }
        let redact = |text: &str| self.redact(text);
        let frame = codex_frame::read(error, codex_frame::CredentialRoute::LocalEngine, "OpenAI", &redact);
        Some((frame.envelope, frame.will_retry))
    }

    /// `traceCodevalancheRun(runId, step, details)`, keyed by the raw run id.
    pub fn trace(&self, step: &str, details: Value) {
        if let Some(run_id) = self.trace_run_id.as_deref() {
            crate::runtime::run_trace::trace(run_id, step, details);
        }
    }

    /// `classifyCodexRunFailure`, managed local route: after the death and
    /// admission verdicts (which, once decided, are kept), a failure that is the
    /// window or an answer the engine ended itself is named as that. A
    /// genuine infrastructure fault is never relabelled as a full window.
    pub fn classify_failure(&self, message: &str, active_context_tokens: Option<u64>) {
        if self.claude {
            return;
        }
        let mut ended = self.ended.lock().unwrap_or_else(|e| e.into_inner());
        if ended.is_some() {
            return;
        }
        let failure = self.last_failure.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| TransportFailure { status: None, code: None, reason: self.redact(message) });
        let context = self.context.as_ref();
        let exhaustion = describe_exhaustion(&ExhaustionInput {
            failure: Some(&failure),
            active_context_tokens,
            effective_window_tokens: context.and_then(|c| c.effective_window_tokens),
            model_label: context.map_or("", |c| c.model_label.as_str()),
        });
        if let Some(verdict) = exhaustion {
            *ended = Some((verdict.code, verdict.message));
            return;
        }
        // An answer cut or stopped by the engine: its code reads as its sentence.
        if let Some(code) = failure.code.as_deref().filter(|code| *code == ANSWER_INCOMPLETE || RESPONSE_STOP_CODES.contains(code)) {
            *ended = Some((code.to_owned(), code.to_owned()));
        }
    }

    /// `startManagedLocalGenerationProgress`'s read: the engine's own loopback
    /// surface only, keyed by the opaque id the engine journals this run under.
    pub fn generation_poll(&self) -> Option<Arc<dyn Fn() -> Option<Value> + Send + Sync>> {
        if self.claude {
            return None;
        }
        let url = progress_url(&self.base, self.round_id.as_deref()?)?;
        let (transport, token) = (self.transport.clone(), self.token.clone());
        Some(Arc::new(move || {
            let response = transport
                .execute(HttpRequest {
                    method: "GET".into(),
                    url: url.clone(),
                    headers: [("Authorization".to_owned(), format!("Bearer {token}"))].into_iter().collect(),
                    body: Vec::new(),
                    timeout_ms: super::harness_telemetry::PROGRESS_FETCH_TIMEOUT_MS,
                    max_bytes: 1024 * 1024,
                    purpose: "loopback_runtime",
                })
                .ok()?;
            if !(200..300).contains(&response.status) {
                return None;
            }
            serde_json::from_slice(&response.body).ok()
        }))
    }
}

/// The poll's address: `http` on the engine's loopback host only (`None`: no poller).
pub fn progress_url(base: &str, opaque_run_id: &str) -> Option<String> {
    let origin = url::Url::parse(base).ok()?;
    if origin.scheme() != "http" || !matches!(origin.host_str()?, "127.0.0.1" | "localhost" | "[::1]") {
        return None;
    }
    Some(origin.join(&format!("/generation-progress?runId={opaque_run_id}")).ok()?.to_string())
}
