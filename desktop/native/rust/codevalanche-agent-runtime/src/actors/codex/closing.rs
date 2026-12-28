//! How a CLI is closed, and what a failed or closing one leaves in the run's
//! own record. The runner ends a CLI the app asked to end within a few
//! milliseconds, under whatever the actor reads: the actor may meet the broken
//! connection before it looks for the request.
use super::{ActorInbox, ActorResources, Session, Value};
use serde_json::json;

#[derive(Clone, Copy)]
pub(super) enum FailurePhase {
    Spawn, Authority, PromptHold, AdoptionTransfer, SendRequest, StartupResponse, Event, Turn, Dispose,
}
impl FailurePhase {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Spawn => "spawn", Self::Authority => "authority", Self::PromptHold => "prompt_hold",
            Self::AdoptionTransfer => "adoption_transfer", Self::SendRequest => "send_request",
            Self::StartupResponse => "startup_response", Self::Event => "event", Self::Turn => "turn",
            Self::Dispose => "dispose",
        }
    }
}
/// Protocol metadata only; never the vendor's raw response, account
/// information, prompt or environment.
pub(super) fn startup_failure_evidence(resources: &ActorResources, error: &codevalanche_codex_adapter::AdapterError) {
    let bounded = |value: Option<&str>| value.map(|v| v.chars().take(96).collect::<String>());
    let details = json!({
        "code": error.code.chars().take(96).collect::<String>(),
        "requestMethod": bounded(error.request_method.as_deref()),
        "startupPhase": bounded(error.startup_phase.as_deref()),
        "protocolErrorCode": error.protocol_error_code,
        "requestErrorKind": bounded(error.request_error_kind.as_deref()),
    });
    resources.model.trace("native.startup_failed", details.clone());
    let mut diagnostic = details;
    diagnostic["format"] = json!("codevalanche.codex_startup_failure.v1");
    // The official route has no model trace engine. The run sink
    // binds this safe metadata to its current tool identity.
    let _ = resources.sink.commit(json!({"kind":"evidence","entry":{
        "kind":"diagnostic", "content":diagnostic.to_string()
    }}));
}
pub(super) fn failure_diagnostic(resources: &ActorResources, phase: FailurePhase, cleanup: bool, code: &str) {
    // Local machine codes only. Never persist a provider message, launch
    // material, path or credential accidentally returned as an actor failure.
    let safe = code.len() <= 96
        && code.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && code.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && (code.contains('_') || matches!(code, "timeout" | "cancelled" | "disconnected"))
        && !["sk_", "ghp_", "github_pat_", "xoxb_", "xapp_"].iter().any(|prefix| code.starts_with(prefix));
    let content = json!({"format":"codevalanche.codex_actor_failure.v1", "phase":phase.name(),
        "role":if cleanup {"cleanup"} else {"primary"},
        "code":if safe {code} else {"actor_failure_redacted"}}).to_string();
    // Best effort diagnostic evidence must not change the failure verdict.
    let _ = resources.sink.commit(json!({"kind":"evidence","entry":{"kind":"diagnostic","content":content}}));
}
/// The code a failed turn ends with. f105 (pas 2, lot 3, 20 Nov 2026): a turn
/// the provider refused in words files those words beside its code, so the
/// person reads why ("The run failed: Expected … (HTTP 400).") instead of "The
/// run ended without producing an answer". Known secrets never leave with them.
pub(super) fn file_turn_failure(
    resources: &ActorResources, subscription: bool, (thread, turn_id): (&str, &str),
    rate_limited: bool, refusal: Option<&Value>, turn: &Value, known: &[String],
) -> String {
    use crate::provider_routes::codex_frame::{turn_failure, usage_limit_exceeded};
    let mut code = turn_failure(rate_limited, turn);
    let denied = "codex_cli_not_signed_in";
    // A previous error must belong to this exact turn. An explicit terminal
    // cause takes precedence over any earlier notification.
    if subscription && !turn_id.is_empty() && turn["id"] == turn_id
        && (turn["status"].is_null() || turn["status"] == "failed")
        && !usage_limit_exceeded(turn)
        && (code == denied || (code == "codex_native_turn_failed"
            && turn["error"]["codexErrorInfo"].is_null() && turn["codexErrorInfo"].is_null()
            && refusal.is_some_and(|event| event["threadId"] == thread && event["turnId"] == turn_id
                && event["willRetry"] == false && turn_failure(false, event) == denied)))
    {
        resources.model.record_sign_in_refused();
        return denied.into();
    }
    if code == denied {
        code = "codex_native_turn_failed";
    }
    if code == "codex_native_turn_failed" {
        if let Some(sentence) = crate::provider_routes::codex_frame::refusal_sentence(refusal, turn) {
            let sentence = codevalanche_agent_process::redaction::owner(&sentence, known);
            // Best effort: the reason must never change the failure verdict.
            let _ = resources.sink.commit(json!({"kind":"failure_detail","code":code,"message":sentence}));
        }
    }
    code.into()
}

/// The agent is being closed, or a Stop ends a CLI that is not kept.
fn asked_for(inbox: &ActorInbox) -> bool {
    inbox.retire_requested() || inbox.stop_requested() && !inbox.turn_scoped()
}

/// Closes the CLI and files a close that failed.
pub(super) fn dispose(session: &mut Session, inbox: &ActorInbox, resources: &ActorResources) -> Result<(), String> {
    let closed = if asked_for(inbox) { session.dispose_on_request() } else { session.dispose() };
    closed.map_err(|error| {
        failure_diagnostic(resources, FailurePhase::Dispose, true, &error.code);
        error.code
    })
}

/// `code` is only the connection that broke when the app ended this CLI, now
/// `closed`: no failure. A CLI that had exited by itself, or one that could not be
/// shown gone, failed all the same.
pub(super) fn cut(code: &str, closed: &Result<(), String>, session: &Session, inbox: &ActorInbox) -> bool {
    code == "process_failed" && asked_for(inbox) && closed.is_ok() && !session.cli_exited()
}

/// Closes the CLI of a turn that lost its connection while the app ends it, and
/// clears the result it only cut. `None`: any other turn, still to be closed.
pub(super) fn lost(
    result: &mut Result<(), String>,
    session: &mut Session,
    inbox: &ActorInbox,
    resources: &ActorResources,
) -> Option<Result<(), String>> {
    let code = result.as_ref().err().filter(|code| *code == "process_failed" && asked_for(inbox))?;
    let closed = dispose(session, inbox, resources);
    if cut(code, &closed, session, inbox) {
        *result = Ok(());
    }
    Some(closed)
}
