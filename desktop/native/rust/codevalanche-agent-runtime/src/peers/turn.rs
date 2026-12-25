//! A woken turn on the recipient's prompt queue, as Node writes it for a
//! peer message (`queueCodevalanchePeerMessageTurn`) and for a wake-up
//! (`createCodevalancheWakeQueueWriter`): the asking run's own selection plus
//! the woken text, enqueued at the back under a server actor with a
//! per-message idempotency key, retried on a stale generation or sequence.
//!
//! The settle wake Node asks for after a write that left the queue idle with
//! rows is `queue::apply_as`'s own `owner.wake` (same condition).
use super::service::WakeOutcome;
use crate::workspace::{ports::{QueueRunOwner, Scope}, queue};
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use serde_json::{json, Value};

/// `CODEVALANCHE_PEER_MESSAGE_QUEUE_ACTOR`.
pub const PEER_ACTOR: &str = "codevalanche-peer-message";
/// `CODEVALANCHE_WAKE_QUEUE_ACTOR`.
pub const WAKE_ACTOR: &str = "codevalanche-wake";

/// `{ ...template, id, conversationId, body, createdAt, attachments: [] }`.
pub fn payload(template: &Value, id: &str, conversation_id: &str, body: &str, created_at: &str) -> Value {
    let mut payload = template.as_object().cloned().unwrap_or_default();
    payload.insert("id".into(), json!(id));
    payload.insert("conversationId".into(), json!(conversation_id));
    payload.insert("body".into(), json!(body));
    payload.insert("createdAt".into(), json!(created_at));
    payload.insert("attachments".into(), json!([]));
    Value::Object(payload)
}

/// The payload the queue accepts: as built, else without its optional
/// execution context (`dropped`), else none (the selection is gone).
pub fn accepted(payload: Value) -> Option<(Value, bool)> {
    if queue::valid_payload_schema(&payload) {
        return Some((payload, false));
    }
    let mut rest = payload;
    rest.as_object_mut()?.shift_remove("executionContext");
    queue::valid_payload_schema(&rest).then_some((rest, true))
}

/// What one enqueue answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Enqueued {
    /// Written: whether the recipient is working (a claim) and whether its
    /// dispatch is paused (the person stopped it with prompts waiting).
    Queued { claims: bool, paused: bool },
    /// A queue refusal other than a stale read (`outcome.reason`).
    Refused(String),
    /// Three stale reads in a row.
    Busy,
}

/// The enqueue loop. `Err` is a queue read or write that threw.
pub fn enqueue(ctx: &ProjectsContext, manifest: &Value, conversation_id: &str, payload: &Value, idempotency_key: &str, actor: &str, owner: &dyn QueueRunOwner) -> ProjectsResult<Enqueued> {
    // 23 Nov 2026 (Google's consumer terms, switch on): no other agent, wake
    // or schedule puts text into an Antigravity conversation.
    if crate::acp_connections::restricted_antigravity_choice(&ctx.profile_dir, &payload["modelChoice"]) {
        return Ok(Enqueued::Refused(codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_REFUSED.into()));
    }
    let key = super::text::slice16(idempotency_key, 200);
    for _ in 0..3 {
        let snapshot = queue::read(ctx, manifest, conversation_id)?;
        let intent = json!({"kind":"enqueue","expectedGeneration":snapshot["queueGeneration"],"expectedSequence":snapshot["sequence"],
            "idempotencyKey":key,"actor":actor,"priority":"back","payload":payload});
        let queued = |snapshot: &Value| Enqueued::Queued {
            claims: snapshot["claims"].as_array().is_some_and(|c| !c.is_empty()),
            paused: snapshot["dispatchPaused"] == true,
        };
        match queue::apply_as(ctx, manifest, conversation_id, &intent, owner, actor) {
            Ok(outcome) => return Ok(queued(&outcome["snapshot"])),
            // The key names one message: the queue already took it, only its
            // time and envelope differ. Never told as "not queued", never twice.
            Err(error) if error.code == "prompt_queue_refusal" && error.message == "idempotency_conflict" => return Ok(queued(&snapshot)),
            Err(error) if error.code == "prompt_queue_refusal" => {
                if error.message != "stale_generation" && error.message != "stale_sequence" {
                    return Ok(Enqueued::Refused(error.message));
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(Enqueued::Busy)
}

/// `queueCodevalanchePeerMessageTurn`: the woken turn for message
/// `message_id`, its payload id `peer_<messageId>`.
pub fn queue_peer_turn(ctx: &ProjectsContext, manifest: &Value, request: &super::service::WakeRequest, now: &str, owner: &dyn QueueRunOwner) -> ProjectsResult<WakeOutcome> {
    if crate::acp_connections::restricted_antigravity_choice(&ctx.profile_dir, &request.template["modelChoice"]) {
        return Ok(WakeOutcome::NotQueued(codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_REFUSED.into()));
    }
    let built = payload(&request.template, &format!("peer_{}", request.message_id), &request.conversation_id, &request.prompt, now);
    let Some((payload, _)) = accepted(built) else { return Ok(WakeOutcome::NotQueued("selection_unavailable".into())) };
    let held = owner.holds_automatic(&Scope { ctx, manifest, conversation_id: &request.conversation_id });
    Ok(match enqueue(ctx, manifest, &request.conversation_id, &payload, &format!("peer-message:{}", request.message_id), PEER_ACTOR, owner)? {
        Enqueued::Queued { claims, paused } => {
            // Unwritten, the message only goes on counting as one nobody has.
            let _ = super::coordination::handed_over(ctx, manifest, &request.message_id, now);
            WakeOutcome::Queued { recipient_busy: claims || paused || held, recipient_paused: paused, recipient_held: held }
        }
        Enqueued::Refused(reason) => WakeOutcome::NotQueued(reason),
        Enqueued::Busy => WakeOutcome::NotQueued("queue_busy".into()),
    })
}
