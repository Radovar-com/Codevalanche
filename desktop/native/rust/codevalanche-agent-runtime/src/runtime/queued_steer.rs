//! The composite queued-Steer operation (mandate 12.2), natively.
//!
//! Ported from the retained Node authority
//! (`app/api/codevalanche-desktop/agent/_queuedSteerAuthority.ts`, with the
//! durable delivery mapping of `_steerDeliveryAuthority.ts`): "steer this
//! queued row" is three effects that must agree -- the row leaves the runnable
//! queue, the running agent receives its words, the conversation records them
//! once -- and each state is durable in the prompt queue ledger:
//!
//!   RESERVE   `reserve_steer` takes the row out of the runnable projection
//!             before anything is sent;
//!   CONFIRM   a delivery the harness acknowledged settles the row away;
//!   REFUSE    a delivery the harness itself rejected puts the row back;
//!   UNCERTAIN anything else keeps the reservation (`outcome: "unknown"`)
//!             until the provider's own delivery evidence resolves it.
//!
//! Nothing here claims exactly-once against an external provider. The queue
//! is the native ledger (`workspace::queue`), the delivery is this runtime's
//! durable steer receipt authority (`NativeRuntime::steer`), and the
//! transcript write is the conversation owner's.
use super::transitions::text;
use super::*;
use crate::workspace::queue;
use codevalanche_agent_control::steer::definite_refusal;
use codevalanche_projects::{registry, ProjectsError, ProjectsResult};

/// What a steer that was not accepted is reported as: the receipt's own
/// definite refusal (the message was NOT taken), or an unknown delivery.
pub(crate) fn reported_refusal(outcome: &Value) -> &str {
    let reason = text(&outcome["reason"]);
    if outcome["status"] == "refused" && definite_refusal(reason) {
        reason
    } else if reason == "steer_message_identity_conflict" {
        "message_identity_conflict"
    } else {
        "delivery_indeterminate"
    }
}
pub const ROW_HAS_ATTACHMENTS: &str = "steer_row_has_attachments";
pub const ROW_IS_SESSION_COMMAND: &str = "steer_row_is_session_command";

/// `buildCodevalancheQueuedSteerId`: FNV-1a over the UTF-16 code units, then
/// the UTF-16 length in hex.
pub fn queued_steer_id(workspace_id: &str, conversation_id: &str, row_id: &str, delivery_id: &str) -> String {
    let value = format!("{workspace_id}:{conversation_id}:{row_id}:{delivery_id}");
    let mut hash: u32 = 0x811c_9dc5;
    let mut units = 0usize;
    for unit in value.encode_utf16() {
        hash ^= unit as u32;
        hash = hash.wrapping_mul(0x0100_0193);
        units += 1;
    }
    format!("pqs_{hash:08x}{units:x}")
}
/// `buildCodevalancheQueuedSteerMessageId`.
pub fn queued_steer_message_id(run_id: &str, delivery_id: &str) -> String {
    format!("desktop-run-steer:{run_id}:{delivery_id}")
}
/// `buildCodevalancheQueuedSteerResendDeliveryId`.
pub fn resend_delivery_id(delivery_id: &str) -> String {
    if let Some(at) = delivery_id.rfind(".r") {
        let digits = &delivery_id[at + 2..];
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            if let Ok(n) = digits.parse::<u64>() {
                if n < (1u64 << 53) {
                    return format!("{}.r{}", &delivery_id[..at], n + 1);
                }
            }
        }
    }
    format!("{delivery_id}.r1")
}
/// `isCodevalancheComposerSessionCommand`: `^/(?:compact|clear)(?:\s|$)`.
pub fn is_session_command(message: &str) -> bool {
    for command in ["/compact", "/clear"] {
        if let Some(rest) = message.strip_prefix(command) {
            return rest.chars().next().is_none_or(crate::peers::text::js_space);
        }
    }
    false
}

/// What the route reports.
#[derive(Clone, Debug, PartialEq)]
pub struct QueuedSteerOutcome {
    pub status: String,
    pub reason: Option<String>,
    pub snapshot: Value,
    pub message_id: Option<String>,
    pub created_at: Option<String>,
    pub body: Option<String>,
}

use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedSteerReply {
    pub ok: bool,
    pub status: String,
    pub reason: Option<String>,
    pub message_id: Option<String>,
    pub created_at: Option<String>,
    pub body: Option<String>,
    pub snapshot: Value,
}

impl QueuedSteerOutcome {
    pub fn route_body(self) -> Value {
        json!(QueuedSteerReply {
            ok: self.status == "delivered" || self.status == "discarded",
            status: self.status,
            reason: self.reason,
            message_id: self.message_id,
            created_at: self.created_at,
            body: self.body,
            snapshot: self.snapshot,
        })
    }
}

/// The harness side the operation talks to. [`NativeSteerChannel`] is the
/// production one; the evidence and receipt answers carry the durable receipt.
pub trait SteerChannel {
    /// `deliverCodevalancheDurableSteerDispatch`: `{ok, harnessId?, error?, durableReceipt?}`.
    fn deliver(&self, run_id: &str, message: &str, materials: &Value, message_id: &str) -> Value;
    /// `readCodevalancheDurableSteerEvidence`: `{outcome, error?|reason?, durableReceipt?}`.
    fn evidence(&self, run_id: &str, message_id: &str, message: &str, materials: &Value) -> Value;
    /// `readCodevalancheDurableSteerReceipt` (errors read as no receipt).
    fn receipt(&self, run_id: &str, message_id: &str) -> Option<Value>;
    /// `probeCodevalancheHarnessLiveFollowUpRun`.
    fn liveness(&self, run_id: &str) -> &'static str;
    /// The live agent takes a message's files with it.
    fn takes_files(&self, _run_id: &str) -> bool {
        false
    }
}

pub struct NativeSteerChannel<'a> {
    pub runtime: &'a NativeRuntime,
    pub ctx: &'a AgentContext,
}
impl NativeSteerChannel<'_> {
    fn receipt_scope(&self, run_id: &str, message_id: &str) -> AgentResult<Value> {
        let state = self.runtime.state(self.ctx, run_id)?;
        let scope = self.runtime.authorize_state(self.ctx, state.logic_view())?;
        Ok(json!({"tenantId":scope.tenant_id,"userId":scope.actor_id,"workspaceId":scope.workspace_id,
            "conversationId":scope.conversation_id,"runId":run_id,"intentId":message_id}))
    }
}
impl SteerChannel for NativeSteerChannel<'_> {
    fn deliver(&self, run_id: &str, message: &str, materials: &Value, message_id: &str) -> Value {
        let outcome = match self.runtime.steer(self.ctx, run_id, &json!({"messageId":message_id,"message":message,"materials":materials})) {
            Ok(outcome) => outcome,
            // The write may have landed; only the answer was lost.
            Err(_) => return json!({"ok":false,"error":"delivery_indeterminate"}),
        };
        let receipt = &outcome["receipt"];
        if outcome["status"] == "accepted" && receipt["native"].is_object() {
            return json!({"ok":true,"harnessId":receipt["native"]["harnessId"],"durableReceipt":receipt});
        }
        let mut dispatch = json!({"ok":false,"error":reported_refusal(&outcome)});
        if receipt.is_object() {
            dispatch["durableReceipt"] = receipt.clone();
        }
        dispatch
    }
    fn evidence(&self, run_id: &str, message_id: &str, message: &str, materials: &Value) -> Value {
        let unknown = json!({"outcome":"unknown","reason":"indeterminate"});
        let Ok(outcome) = self.runtime.steer(
            self.ctx,
            run_id,
            &json!({"action":"reconcile","messageId":message_id,"message":message,"materials":materials}),
        ) else {
            return unknown;
        };
        let receipt = &outcome["receipt"];
        if outcome["status"] == "accepted" && receipt["native"].is_object() {
            return json!({"outcome":"delivered","harnessId":receipt["native"]["harnessId"],"durableReceipt":receipt});
        }
        if outcome["status"] == "refused" && !receipt["refusal"].is_null() && receipt.is_object() {
            return json!({"outcome":"not_delivered","error":receipt["refusal"],"durableReceipt":receipt});
        }
        unknown
    }
    fn receipt(&self, run_id: &str, message_id: &str) -> Option<Value> {
        let scope = self.receipt_scope(run_id, message_id).ok()?;
        let mut authority = self.runtime.services.receipts.lock().ok()?;
        let run_key = codevalanche_agent_control::steer::run_key(&scope);
        let intent_key = codevalanche_agent_control::steer::intent_key(&scope);
        use codevalanche_agent_control::steer::{ReceiptPersistence, ReceiptTransaction};
        authority
            .persistence
            .transaction(&run_key, &intent_key, &mut |existing, _| {
                Ok(ReceiptTransaction { commit: None, output: existing.unwrap_or(Value::Null) })
            })
            .ok()
            .filter(|receipt| !receipt.is_null())
    }
    fn liveness(&self, run_id: &str) -> &'static str {
        match self.runtime.actor(run_id) {
            Ok(actor) if actor.native_identity().is_some() => "live",
            _ => "not_live",
        }
    }
    fn takes_files(&self, run_id: &str) -> bool {
        self.runtime.actor(run_id).is_ok_and(|actor| matches!(actor.native_identity(), Some(crate::actors::NativeIdentity::Claude { .. })))
    }
}

/// The references a waiting row's files are sent by; `None` when they cannot go as one message.
fn row_materials(row: &Value) -> Option<Value> {
    let files = row["payload"]["attachments"].as_array().map(Vec::as_slice).unwrap_or_default();
    let materials = Value::Array(files.iter().map(|file| json!({"type":"attachment","batchId":file["batchId"],"id":file["id"]})).collect());
    codevalanche_agent_control::steer::valid_materials(&materials).then_some(materials)
}

/// The queue and conversation this operation is bound to.
pub struct QueuedSteerScope<'a> {
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub row_id: &'a str,
}

struct Bound<'a> {
    runtime: &'a NativeRuntime,
    ctx: &'a AgentContext,
    manifest: Value,
    scope: &'a QueuedSteerScope<'a>,
    channel: &'a dyn SteerChannel,
    expected_hash: Option<&'a str>,
}

fn refusal_reason(error: &ProjectsError) -> Option<&str> {
    (error.code == "prompt_queue_refusal").then_some(error.message.as_str())
}

impl Bound<'_> {
    fn snapshot(&self) -> AgentResult<Value> {
        Ok(queue::read(&self.ctx.projects, &self.manifest, self.scope.conversation_id)?)
    }
    /// Read the expectation right before submitting; retry a stale CAS twice.
    fn submit(&self, intent: Value, subject: &str, pending: Option<&Value>) -> AgentResult<Result<Value, String>> {
        for _ in 0..3 {
            let current = self.snapshot()?;
            // A retry can refresh the queue sequence, never the text already read for delivery.
            if let Some(source) = pending {
                if !current["rows"].as_array().into_iter().flatten().any(|r| {
                    r["rowId"] == source["rowId"] && r["revision"] == source["revision"]
                        && r["editing"] != true && r["snapshotSha256"] == source["snapshotSha256"]
                }) {
                    return Ok(Err("steer_row_mismatch".into()));
                }
            }
            let mut intent = intent.clone();
            intent["expectedGeneration"] = current["queueGeneration"].clone();
            intent["expectedSequence"] = current["sequence"].clone();
            intent["idempotencyKey"] = json!(format!("pqsteer_{subject}"));
            match queue::apply(&self.ctx.projects, &self.manifest, self.scope.conversation_id, &intent, self.runtime) {
                Ok(outcome) => return Ok(Ok(outcome["snapshot"].clone())),
                Err(error) => match refusal_reason(&error) {
                    Some("stale_generation" | "stale_sequence") => continue,
                    Some(reason) => return Ok(Err(reason.to_owned())),
                    None => return Err(error.into()),
                },
            }
        }
        Ok(Err("stale_sequence".into()))
    }
    fn record_steered_message(&self, run_id: &str, message_id: &str, body: &str, files: &Value, created_at: &str, model_id: &str) {
        // The agent already has the message and the row is settled; a
        // transcript miss is never turned into "not delivered".
        let Ok(scope) = self.runtime.services.conversations.read_scope(
            self.ctx,
            self.scope.workspace_id,
            Some(self.scope.conversation_id),
            None,
        ) else {
            return;
        };
        let delivery_id = message_id.rsplit(':').next().unwrap_or("");
        if self.runtime.steer_was_withdrawn(run_id, delivery_id) {
            return;
        }
        // "Automatic" names no model.
        let mut metadata = json!({"title":"Prompt","modelId":Some(model_id).filter(|id| !id.is_empty())});
        super::steer::name_files(&mut metadata, files);
        let _ = self.runtime.services.conversations.persist(
            self.ctx,
            &TranscriptWrite {
                scope: scope.clone(),
                run_id: run_id.into(),
                message_id: message_id.into(),
                role: "user".into(),
                text: body.into(),
                created_at: created_at.into(),
                metadata,
            },
        );
        if self.runtime.steer_was_withdrawn(run_id, delivery_id) {
            let _ = self.runtime.forget_sent_steer(self.ctx, &scope, run_id, delivery_id);
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn settle(
        &self,
        steer_id: &str,
        delivery_id: &str,
        run_id: &str,
        body: &str,
        model_id: &str,
        resolution: &str,
        reason: Option<String>,
        receipt: Option<&Value>,
    ) -> AgentResult<QueuedSteerOutcome> {
        let ledger = if resolution == "needs_decision" { "unresolved" } else { resolution };
        let settled = self.submit(
            json!({"kind":"settle_steer","rowId":self.scope.row_id,"steerId":steer_id,"deliveryId":delivery_id,"resolution":ledger}),
            &format!("settle:{steer_id}:{ledger}"),
            None,
        )?;
        let snapshot = match settled {
            Ok(snapshot) => snapshot,
            Err(reason) => {
                return Ok(QueuedSteerOutcome {
                    status: "uncertain".into(),
                    reason: Some(reason),
                    snapshot: self.snapshot()?,
                    message_id: None,
                    created_at: None,
                    body: Some(body.into()),
                })
            }
        };
        let created_at = receipt
            .and_then(|r| r["native"]["acceptedAt"].as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| self.runtime.clock.now());
        let message_id = queued_steer_message_id(run_id, delivery_id);
        let delivered = resolution == "delivered";
        if delivered && receipt.is_none_or(|r| r["projection"] != "complete") {
            let files = receipt.map(|r| &r["materials"]).unwrap_or(&Value::Null);
            self.record_steered_message(run_id, &message_id, body, files, &created_at, model_id);
        }
        Ok(QueuedSteerOutcome {
            status: resolution.into(),
            reason,
            snapshot,
            message_id: delivered.then_some(message_id),
            created_at: delivered.then_some(created_at),
            body: Some(body.into()),
        })
    }
    fn missing(&self, snapshot: Value, reason: &str) -> QueuedSteerOutcome {
        QueuedSteerOutcome { status: "uncertain".into(), reason: Some(reason.into()), snapshot, message_id: None, created_at: None, body: None }
    }
    fn reserved_row(snapshot: &Value, row_id: &str) -> Option<Value> {
        snapshot["steering"].as_array().into_iter().flatten().find(|r| r["rowId"] == row_id).cloned()
    }

    /// `runCodevalancheQueuedSteerOperation` (production: no injected deliver).
    fn steer(&self, prompt_id: &str, run_id: &str, delivery_id: &str) -> AgentResult<QueuedSteerOutcome> {
        let s = self.scope;
        let steer_id = queued_steer_id(s.workspace_id, s.conversation_id, s.row_id, delivery_id);
        let snapshot = self.snapshot()?;
        let reserved = Self::reserved_row(&snapshot, s.row_id);
        let pending = snapshot["rows"].as_array().into_iter().flatten().find(|r| r["rowId"] == s.row_id).cloned();
        let row = reserved.clone().or(pending);
        if row.is_none() {
            if let Some(receipt) = self.channel.receipt(run_id, delivery_id) {
                if receipt["phase"] == "accepted"
                    && receipt["scope"]["workspaceId"] == s.workspace_id
                    && receipt["scope"]["conversationId"] == s.conversation_id
                {
                    return Ok(QueuedSteerOutcome {
                        status: "delivered".into(),
                        reason: None,
                        snapshot,
                        message_id: Some(queued_steer_message_id(run_id, delivery_id)),
                        created_at: receipt["native"]["acceptedAt"].as_str().map(str::to_owned),
                        body: receipt["message"].as_str().map(str::to_owned),
                    });
                }
            }
        }
        let Some(row) = row.filter(|r| r["payload"]["id"] == prompt_id) else {
            let found = reserved.is_some()
                || snapshot["rows"].as_array().into_iter().flatten().any(|r| r["rowId"] == s.row_id);
            return Ok(QueuedSteerOutcome {
                status: "refused".into(),
                reason: Some(if found { "steer_row_mismatch" } else { "row_not_found" }.into()),
                snapshot,
                message_id: None,
                created_at: None,
                body: None,
            });
        };
        if self.expected_hash.is_some_and(|hash| row["snapshotSha256"] != hash) {
            return Ok(self.missing(snapshot, "steer_row_mismatch"));
        }
        let body = text(&row["payload"]["body"]).to_owned();
        if reserved.is_none() {
            let attachments = row["payload"]["attachments"].as_array().is_some_and(|a| !a.is_empty())
                && (body.trim().is_empty() || row_materials(&row).is_none() || !self.channel.takes_files(run_id));
            if attachments || is_session_command(&body) {
                return Ok(QueuedSteerOutcome {
                    status: "refused".into(),
                    reason: Some(if attachments { ROW_HAS_ATTACHMENTS } else { ROW_IS_SESSION_COMMAND }.into()),
                    snapshot,
                    message_id: None,
                    created_at: None,
                    body: None,
                });
            }
        }
        let materials = row_materials(&row).unwrap_or_else(|| json!([]));
        let model_id = text(&row["payload"]["modelId"]).to_owned();
        let mut reserve = json!({"kind":"reserve_steer","rowId":s.row_id,"promptId":prompt_id,"steerId":steer_id,"deliveryId":delivery_id,"runId":run_id});
        if let Some(hash) = self.expected_hash { reserve["snapshotSha256"] = json!(hash); }
        let reservation = self.submit(
            reserve,
            &format!("reserve:{steer_id}"),
            reserved.is_none().then_some(&row),
        )?.and_then(|current| {
            // A replayed receipt reports today's snapshot. It grants no new delivery.
            if !Self::reserved_row(&current, s.row_id).is_some_and(|r| {
                r["delivery"]["steerId"] == steer_id && r["delivery"]["deliveryId"] == delivery_id
                    && r["snapshotSha256"] == row["snapshotSha256"]
            }) {
                return Err("steer_row_mismatch".into());
            }
            Ok(current)
        });
        if let Err(reason) = reservation {
            return Ok(QueuedSteerOutcome {
                status: "refused".into(),
                reason: Some(reason),
                snapshot: self.snapshot()?,
                message_id: None,
                created_at: None,
                body: Some(body),
            });
        }
        if reserved.as_ref().is_some_and(|r| r["delivery"]["deliveryId"] == delivery_id) {
            // A reservation that survived a restart is not a new dispatch.
            let evidence = self.channel.evidence(run_id, delivery_id, &body, &materials);
            let (resolution, reason) = match text(&evidence["outcome"]) {
                "delivered" => ("delivered", None),
                "not_delivered" => ("refused", evidence["error"].as_str().map(str::to_owned)),
                _ => ("uncertain", evidence["reason"].as_str().map(str::to_owned)),
            };
            return self.settle(&steer_id, delivery_id, run_id, &body, &model_id, resolution, reason, evidence.get("durableReceipt"));
        }
        self.runtime.note_steer_source(run_id, delivery_id, &row["payload"]);
        let dispatch = self.channel.deliver(run_id, &body, &materials, delivery_id);
        let (resolution, reason) = if dispatch["ok"] == true {
            ("delivered", None)
        } else {
            self.runtime.drop_steer_source(run_id, delivery_id);
            let error = text(&dispatch["error"]).to_owned();
            (if definite_refusal(&error) { "refused" } else { "uncertain" }, Some(error))
        };
        self.settle(&steer_id, delivery_id, run_id, &body, &model_id, resolution, reason, dispatch.get("durableReceipt"))
    }

    /// `reconcileCodevalancheQueuedSteerReservation`.
    fn reconcile(&self) -> AgentResult<QueuedSteerOutcome> {
        let snapshot = self.snapshot()?;
        let Some(row) = Self::reserved_row(&snapshot, self.scope.row_id) else {
            return Ok(self.missing(snapshot, "no_reservation"));
        };
        let d = &row["delivery"];
        let (run_id, delivery_id, body) = (text(&d["runId"]), text(&d["deliveryId"]), text(&row["payload"]["body"]));
        let evidence = self.channel.evidence(run_id, delivery_id, body, &row_materials(&row).unwrap_or_else(|| json!([])));
        let (resolution, reason) = match text(&evidence["outcome"]) {
            "delivered" => ("delivered", None),
            "not_delivered" => ("refused", evidence["error"].as_str().map(str::to_owned)),
            _ if evidence["reason"] == "in_flight" => ("uncertain", Some("in_flight".to_owned())),
            _ => {
                let why = text(&evidence["reason"]).to_owned();
                if self.channel.liveness(run_id) == "not_live" {
                    ("needs_decision", Some(format!("{why}:run_gone")))
                } else {
                    ("uncertain", Some(why))
                }
            }
        };
        self.settle(
            text(&d["steerId"]),
            delivery_id,
            run_id,
            body,
            text(&row["payload"]["modelId"]),
            resolution,
            reason,
            evidence.get("durableReceipt"),
        )
    }

    /// `resendCodevalancheQueuedSteerReservation`.
    fn resend(&self, run_id: &str) -> AgentResult<QueuedSteerOutcome> {
        let snapshot = self.snapshot()?;
        let Some(row) = Self::reserved_row(&snapshot, self.scope.row_id) else {
            return Ok(self.missing(snapshot, "no_reservation"));
        };
        let d = &row["delivery"];
        if d["outcome"] != "unresolved" {
            return Ok(self.missing(snapshot, "reservation_not_exhausted"));
        }
        let body = text(&row["payload"]["body"]);
        if let Some(receipt) = self.channel.receipt(text(&d["runId"]), text(&d["deliveryId"])) {
            if receipt["phase"] == "accepted" {
                if receipt["message"] != body
                    || receipt["scope"]["workspaceId"] != self.scope.workspace_id
                    || receipt["scope"]["conversationId"] != self.scope.conversation_id
                {
                    return Ok(self.missing(snapshot, "steer_receipt_binding_mismatch"));
                }
                return self.settle(
                    text(&d["steerId"]),
                    text(&d["deliveryId"]),
                    text(&d["runId"]),
                    body,
                    text(&row["payload"]["modelId"]),
                    "delivered",
                    None,
                    Some(&receipt),
                );
            }
        }
        let trimmed = crate::projection::js_trim(run_id);
        let run = if trimmed.is_empty() { text(&d["runId"]) } else { trimmed };
        self.steer(text(&row["payload"]["id"]), run, &resend_delivery_id(text(&d["deliveryId"])))
    }

    /// `discardCodevalancheQueuedSteerReservation`.
    fn discard(&self) -> AgentResult<QueuedSteerOutcome> {
        let snapshot = self.snapshot()?;
        let Some(row) = Self::reserved_row(&snapshot, self.scope.row_id) else {
            return Ok(self.missing(snapshot, "no_reservation"));
        };
        let d = &row["delivery"];
        self.settle(
            text(&d["steerId"]),
            text(&d["deliveryId"]),
            text(&d["runId"]),
            text(&row["payload"]["body"]),
            text(&row["payload"]["modelId"]),
            "discarded",
            None,
            None,
        )
    }
}

impl NativeRuntime {
    /// The workspace the queue belongs to, under the caller's authority
    /// (Node: `getCodevalancheWorkspace(workspaceId, { session })`).
    fn queued_steer_manifest(&self, ctx: &AgentContext, workspace_id: &str) -> ProjectsResult<Value> {
        let hint = registry::read_manifest_raw(&ctx.projects, workspace_id)?;
        ctx.projects.authorize_workspace(&hint, "workspace.edit")?;
        let manifest = registry::get(&ctx.projects, workspace_id)?;
        ctx.projects.authorize_workspace(&manifest, "workspace.edit")?;
        Ok(manifest)
    }
    /// Startup preflight and reservation must name the same immutable payload.
    pub(super) fn queued_startup_steer(&self, ctx: &AgentContext, scope: &QueuedSteerScope<'_>, prompt: &str, run: &str, delivery: &str, expected_hash: &str, channel: &dyn SteerChannel) -> AgentResult<QueuedSteerOutcome> {
        let manifest = self.queued_steer_manifest(ctx, scope.workspace_id)?;
        Bound { runtime:self, ctx, manifest, scope, channel, expected_hash:Some(expected_hash) }.steer(prompt,run,delivery)
    }
    /// One queued-Steer action (`steer`, `reconcile`, `resend`, `discard`).
    /// The route has already validated identities and, for the two actions
    /// that write into a run, the run gate.
    pub fn queued_steer(
        &self,
        ctx: &AgentContext,
        scope: &QueuedSteerScope<'_>,
        action: &str,
        prompt_id: &str,
        run_id: &str,
        delivery_id: &str,
        channel: &dyn SteerChannel,
    ) -> AgentResult<QueuedSteerOutcome> {
        let manifest = self.queued_steer_manifest(ctx, scope.workspace_id)?;
        let bound = Bound { runtime: self, ctx, manifest, scope, channel, expected_hash: None };
        match action {
            "reconcile" => bound.reconcile(),
            "resend" => bound.resend(run_id),
            "discard" => bound.discard(),
            _ => bound.steer(prompt_id, run_id, delivery_id),
        }
    }
}
