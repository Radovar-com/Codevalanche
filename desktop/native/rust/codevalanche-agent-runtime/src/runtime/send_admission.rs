use super::super::transitions::fail;
use super::super::*;
use crate::AgentError;
use codevalanche_projects::fs::{private_stream, read_json, write_atomic};
use std::path::PathBuf;

pub(super) enum PromptProjection {
    NewlyCommitted,
    Repair,
}

pub(super) fn identity(scope: &RunScope, key: &Value) -> String {
    let tuple = json!([
        "studio-send/v1",
        scope.tenant_id,
        scope.actor_id,
        scope.workspace(),
        key
    ]);
    format!("send_{}", sha256_text(&canonical_json(&tuple)))
}

/// The queue authorizes its current claimant separately. Reclaiming the same
/// durable row and snapshot does not change the person's command.
pub(super) fn digest(command: &Value) -> String {
    let mut semantic = command.clone();
    if let Some(claim) = semantic.pointer_mut("/workspace/queueClaim").and_then(Value::as_object_mut) {
        claim.remove("claimId");
        claim.remove("claimantId");
    }
    sha256_text(&canonical_json(&semantic))
}

fn record_path(runtime: &NativeRuntime, identity: &str) -> AgentResult<PathBuf> {
    let hash = identity
        .strip_prefix("send_")
        .filter(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| fail("send_identity_invalid"))?;
    Ok(runtime
        .store
        .journal_root()
        .join("studio-send")
        .join(format!("{hash}.json")))
}

fn read_record(path: &std::path::Path) -> AgentResult<Option<Value>> {
    match read_json(path) {
        Ok(record) => Ok(Some(record)),
        Err(error) if error.status == 404 => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn save(path: &std::path::Path, record: &Value) -> AgentResult<()> {
    let bytes = record.to_string();
    Ok(write_atomic(path, private_stream(|file| Ok(file.write_all(bytes.as_bytes())?)))?)
}

fn scope_key(scope: &RunScope) -> [String; 4] {
    [scope.tenant_id.clone(), scope.actor_id.clone(), scope.workspace_id.clone(), scope.conversation_id.clone()]
}

/// A retry must not mint a new native operation across a generation change.
pub(super) fn reserve(
    runtime: &NativeRuntime,
    ctx: &AgentContext,
    request: &AdmissionRequest,
) -> AgentResult<Arc<dyn RunReservation>> {
    let path = record_path(runtime, &request.admission_request_id)?;
    if let Some(record) = read_record(&path)? {
        let recorded_digest = record["requestSha256"].as_str().map(str::to_owned)
            .unwrap_or_else(|| digest(&record["command"]));
        if recorded_digest != request.request_sha256 {
            return Err(fail("start_request_conflict"));
        }
        if record["binding"].is_object() {
            return runtime.services.host.recover(ctx, &request.scope, &record["binding"]);
        }
        if record["unissued"] != true {
            return Err(fail("send_reservation_unconfirmed"));
        }
    }
    let mut record = json!({"requestSha256":request.request_sha256});
    // A freshly staged command is safe to retry through native preflight.
    // The host fences the attempt immediately before it can issue ReserveRun.
    let staged = json!({"requestSha256":request.request_sha256,"unissued":true});
    save(&path, &staged)?;
    let before_issue = || save(&path, &record);
    let reservation = match runtime.services.host.reserve_send(ctx, request, &before_issue) {
        Ok(reservation) => reservation,
        Err(SendReservationError::Unissued(error)) => {
            save(&path, &staged)?;
            return Err(error);
        }
        Err(SendReservationError::Unconfirmed(error)) => return Err(error),
    };
    record["binding"] = reservation.binding();
    save(&path, &record)?;
    Ok(reservation)
}

pub(super) fn projection_error(run_id: &str) -> AgentError {
    let code = "codevalanche_desktop_accepted_prompt_not_persisted";
    let mut error = AgentError::new(500, code, code);
    error.details = Some(json!({"runId":run_id}));
    error
}

fn verified_record(
    runtime: &NativeRuntime,
    start: &Value,
    run: &str,
) -> AgentResult<(PathBuf, Value)> {
    let id = start["admissionRequestId"]
        .as_str()
        .ok_or_else(|| fail("send_identity_invalid"))?;
    let path = record_path(runtime, id)?;
    let record = read_record(&path)?.ok_or_else(|| fail("send_command_missing"))?;
    if record["binding"] != start["nativeRunBinding"]
        || record["binding"]["runId"] != run
        || start["admissionRequestHash"] != digest(&record["command"])
        || record["received"].as_bool().is_none()
    {
        return Err(fail("send_command_mismatch"));
    }
    Ok((path, record))
}

/// An authorized journal window owns the Studio input. Only older runs keep
/// a separate signed command and receipt on disk.
struct SendRecord {
    first: Value,
    legacy: Option<Value>,
}

impl SendRecord {
    fn received(&self) -> bool {
        self.legacy.as_ref().is_none_or(|record| record["received"] == true)
    }

    fn into_tool_request(mut self, run: &str) -> Option<Value> {
        if !self.received() {
            return None;
        }
        let mut request = json!({
            "action":"request_tool","capabilityId":"external_agent.run","providerId":"external-agent",
            "toolCallId":format!("external_{run}"),"toolInput":null
        });
        if let Some(record) = self.legacy {
            let send = &record["command"]["send"];
            request["capabilityId"] = send["capabilityId"].clone();
            request["providerId"] = send["providerId"].clone();
            request["toolInput"] = send["toolInput"].clone();
        } else {
            // committed_send checked the input on this same owned snapshot.
            request["toolInput"] = self.first["payload"]["studioSendV1"]["input"].take();
        }
        Some(request)
    }
}

impl NativeRuntime {
    pub(super) fn project_send(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        run: &str,
        start: &Value,
        projection: PromptProjection,
    ) -> AgentResult<()> {
        if start.get("studioSendV1").is_some() {
            let key = scope_key(scope);
            if !self.store.pending_send_prompts(key.clone())?.iter().any(|id| id == run) {
                return Ok(());
            }
            // The fresh FN4 append checks for the canonical prompt or its removal
            // under the transcript write lease. Recovery can skip writing altogether.
            let recorded = matches!(projection, PromptProjection::Repair)
                && self.services.conversations.recorded_send_prompts(ctx, scope, &[run])? == [true];
            if !recorded {
                self.materialize_committed_send(ctx, scope, run, start)?;
            }
            return self.store.send_prompt_projected(key, run);
        }
        let (path, mut record) = verified_record(self, start, run)?;
        if record["received"] == true {
            return Ok(());
        }
        let command = &record["command"];
        let mut prompt = start.clone();
        prompt["goal"] = command["acceptedPrompt"].clone();
        prompt["sendInput"] = command["send"]["toolInput"].clone();
        self.persist_prompt(ctx, scope, run, &prompt)
            .map_err(|_| projection_error(run))?;
        record["received"] = json!(true);
        save(&path, &record).map_err(|_| projection_error(run))
    }

    fn materialize_committed_send(
        &self, ctx: &AgentContext, scope: &RunScope, run: &str, start: &Value,
    ) -> AgentResult<()> {
        let write = self.committed_send_write(scope, run, start)?;
        self.services.conversations.persist(ctx, &write).map_err(|_| projection_error(run))
    }

    fn committed_send_write(&self, scope: &RunScope, run: &str, start: &Value) -> AgentResult<TranscriptWrite> {
        let command = committed_send(start)?;
        if start["sendAdmissionKey"].as_str().is_none_or(str::is_empty) {
            return Err(fail("send_command_mismatch"));
        }
        let mut prompt = start.clone();
        prompt["goal"] = command["prompt"].clone();
        prompt["sendInput"] = command["input"].clone();
        self.prompt_write(scope, run, &prompt)?.ok_or_else(|| fail("send_command_mismatch"))
    }

    /// FN4 calls this before selecting or validating a transcript slice.
    /// It visits only unprojected, committed Starts for the current subject
    /// and conversation, and never dispatches or touches the reservation.
    pub fn repair_send_prompts_for_conversation(&self, ctx: &AgentContext, wid: &str, cid: &str) -> AgentResult<()> {
        self.project_send_prompts(ctx, wid, cid, false).map(|_| ())
    }

    pub fn read_send_prompts_for_conversation(&self, ctx: &AgentContext, wid: &str, cid: &str) -> AgentResult<Vec<TranscriptWrite>> {
        self.project_send_prompts(ctx, wid, cid, true)
    }

    fn project_send_prompts(&self, ctx: &AgentContext, wid: &str, cid: &str, allow_unwritten: bool) -> AgentResult<Vec<TranscriptWrite>> {
        let key = [ctx.projects.tenant_id.clone(), ctx.projects.owner_id.clone(), wid.to_owned(), cid.to_owned()];
        let pending = match self.store.pending_send_prompts(key.clone()) {
            // 28 Nov 2026 (Maintainer's log, a 25 s start): an accepted prompt that had not reached the
            // transcript yet made every read of its conversation fail with this refusal until the
            // whole journal (485 MB) was verified, and the window waited on that read. A READ now
            // answers without that prompt; nothing is written and nothing is marked projected, so
            // the first read after verification projects it exactly as before. Repairs (the callers
            // that must not go on without it, such as deleting a run's messages) still refuse.
            Err(error) if allow_unwritten && error.code == "journal_verification_pending" => return Ok(Vec::new()),
            other => other?,
        };
        if pending.is_empty() {
            return Ok(Vec::new());
        }
        let scope = self.services.conversations.read_scope(ctx, wid, Some(cid), None)?;
        self.check_scope(ctx, &scope)?;
        if scope_key(&scope) != key || self.services.conversations.conversation_gone(ctx, &scope)? {
            return Ok(Vec::new());
        }
        let archive = self.services.conversations.archive_deletions(ctx, &scope)?;
        let ids: Vec<_> = pending.iter().map(String::as_str).collect();
        let known = self.services.conversations.recorded_send_prompts(ctx, &scope, &ids)?;
        if known.len() != ids.len() {
            return Err(fail("send_prompt_index_mismatch"));
        }
        let mut unwritten = Vec::new();
        let mut search_locked = false;
        for (id, known) in ids.into_iter().zip(known) {
            if !known && !archive.iter().any(|row| row.run_ids.iter().any(|run| run == id)) {
                let first = self.store.read_window_for_wire(id, 0, 1)?
                    .and_then(|window| window.events.into_iter().next()).ok_or_else(|| fail("send_command_missing"))?;
                if first.value["payload"]["workspace"]["rootRef"] != scope.workspace()["rootRef"] {
                    // The same registry ID may now name a different root.
                    self.store.send_prompt_projected(key.clone(), id)?;
                    continue;
                }
                self.authorize_run_start(ctx, id, Some(&first))?;
                let write = self.committed_send_write(&scope, id, &first.value["payload"])?;
                if search_locked {
                    unwritten.push(write);
                    continue;
                }
                if let Err(error) = self.services.conversations.persist(ctx, &write) {
                    if allow_unwritten && error.message.starts_with("conversation_search_lock_held:") {
                        // FN4 is only a cache for this message. The signed
                        // acceptance can be read without reclaiming a lease
                        // or marking the missing row as materialized.
                        search_locked = true;
                        unwritten.push(write);
                        continue;
                    }
                    return Err(projection_error(id));
                }
            }
            self.store.send_prompt_projected(key.clone(), id)?;
        }
        Ok(unwritten)
    }

    fn read_send_record(
        &self,
        ctx: &AgentContext,
        run: &str,
    ) -> AgentResult<Option<SendRecord>> {
        let first = self
            .store
            .read_window_for_wire(run, 0, 1)?
            .and_then(|window| window.events.into_iter().next());
        let Some(first) = first else {
            return Err(fail("run_not_found"));
        };
        self.authorize_run_start(ctx, run, Some(&first))?;
        let start = &first.value["payload"];
        if start.get("sendAdmissionKey").is_none() {
            return Ok(None);
        }
        if start["nativeRunBinding"]["tenantId"] != ctx.projects.tenant_id
            || start["nativeRunBinding"]["userId"] != ctx.projects.owner_id
        {
            return Err(AgentError::new(
                403,
                "send_scope_mismatch",
                "send_scope_mismatch",
            ));
        }
        let legacy = if start.get("studioSendV1").is_some() {
            committed_send(start)?;
            if start["nativeRunBinding"]["runId"] != run {
                return Err(fail("send_command_mismatch"));
            }
            None
        } else {
            Some(verified_record(self, start, run)?.1)
        };
        Ok(Some(SendRecord { first: first.value, legacy }))
    }

    /// Finish the original Send's conversation projection on authorized recovery.
    /// Scheduling and actor delivery are owned by the caller.
    pub fn repair_received_send(&self, ctx: &AgentContext, run: &str) -> AgentResult<()> {
        let Some(record) = self.read_send_record(ctx, run)? else {
            return Ok(());
        };
        let first = &record.first;
        if record.legacy.is_none() {
            let w = &first["payload"]["workspace"];
            return self.repair_send_prompts_for_conversation(
                ctx, w["id"].as_str().ok_or_else(|| fail("send_scope_mismatch"))?,
                w["conversationId"].as_str().ok_or_else(|| fail("send_scope_mismatch"))?,
            );
        }
        if record.received() {
            return Ok(());
        }
        let state = self.state_unchecked(run)?;
        let scope = self.authorize_state(ctx, state.logic_view())?;
        // On the queued route, admission can precede the queue's start_claim commit.
        // Only its durable binding authorizes boot to finish that handoff.
        if let Some(claim) = first["payload"]["workspace"].get("queueClaim") {
            let manifest = codevalanche_projects::registry::read_manifest(&ctx.projects, &scope.workspace_id)?;
            let snapshot = crate::workspace::queue::read(&ctx.projects, &manifest, &scope.conversation_id)?;
            if !crate::workspace::queue_authority::claim_bound_to_run(&snapshot, claim, run) {
                return Ok(());
            }
        }
        let _guard = self.services.host.lock_admission(ctx, &scope)?;
        let transition = self.transition_for_scope(&scope)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        self.project_send(ctx, &scope, run, &first["payload"], PromptProjection::Repair)
    }

    /// A direct text Send from the previous process can lose its reservation
    /// between the durable Start and the first tool request. A generic host
    /// refusal is not sufficient. Require the exact signed, never-dispatched
    /// command and recheck custody under the conversation transition.
    pub(in crate::runtime) fn finish_unissued_text_send(
        &self, ctx: &AgentContext, id: &str, state: &WireProjection, event: &Value,
    ) -> AgentResult<bool> {
        let start = &event["payload"];
        let binding = &start["nativeRunBinding"];
        let workspace = &start["workspace"];
        if event["kind"] != "run.started" || event["runId"] != id
            || start["studioTextSend"] != true || start["admittedVia"] != OWNER_ROUTE_MARK
            || start["studioSendV1"]["prompt"].as_str().is_none_or(|p| p.trim().is_empty())
            || !start["studioSendV1"]["input"].is_object()
            || start["sendAdmissionKey"].as_str().is_none_or(str::is_empty)
            || workspace.get("queueClaim").is_some() || workspace.get("queueRequest").is_some()
            || binding["origin"] != "studio" || binding["runId"] != id
            || binding["tenantId"] != ctx.projects.tenant_id || binding["userId"] != ctx.projects.owner_id
            || binding["userId"] != start["actor"]["id"]
            || binding["workspaceId"] != workspace["id"] || binding["conversationId"] != workspace["conversationId"]
            || binding["admissionRequestId"] != start["admissionRequestId"]
            || binding["requestSha256"] != start["admissionRequestHash"]
            || !self.store.run_predates_open(id)? || self.store.runtime_truth()?["truthMode"] != "durable"
            || binding["journalLogId"] != self.store.last_committed_head()?.log_id()
            || self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?.contains_key(id)
        {
            return Ok(false);
        }
        state.assert_policy_known()?;
        let scope = self.authorize_state(ctx, state.logic_view())?;
        if identity(&scope, &start["sendAdmissionKey"]) != start["admissionRequestId"]
            || self.services.conversations.conversation_gone(ctx, &scope)?
            || !matches!(self.services.host.recover(ctx, &scope, binding),
                Err(error) if error.code == "fn3_reservation_not_owned")
        {
            return Ok(false);
        }
        // A crash can also precede the transcript append. Restore the same
        // user row through the normal idempotent path before its failure notice.
        self.project_send(ctx, &scope, id, start, PromptProjection::Repair)?;
        if self.run_worker_active(id) || self.store.head_sequence(id)? != 1 {
            return Ok(false);
        }
        self.commit(id, "run.failed", &json!({"reason":"fn3_reservation_not_owned"}), &self.clock.now())?;
        let failed = self.state_unchecked(id)?;
        self.publish_terminal_projection(ctx, &scope, id, failed.logic_view(), None);
        Ok(true)
    }

    pub fn received_send(&self, ctx: &AgentContext, run: &str) -> AgentResult<Option<Value>> {
        Ok(self.read_send_record(ctx, run)?.and_then(|record| record.into_tool_request(run)))
    }

    /// The durable receipt of a received Send and the command to deliver.
    /// It reads; the caller dispatches (`drive_admitted_send`) only after it,
    /// keeping the verified receipt beside a dispatch failure so the transport
    /// can report the original admission.
    pub(crate) fn received_send_with_receipt(&self, ctx: &AgentContext, run: &str) -> AgentResult<(Value, Value)> {
        let record = self.read_send_record(ctx, run)?
            .ok_or_else(|| fail("send_not_received"))?;
        let receipt = admission_receipt(run, &record)?;
        let command = record.into_tool_request(run)
            .ok_or_else(|| fail("send_not_received"))?;
        Ok((receipt, command))
    }

    pub(crate) fn send_receipt(&self, ctx: &AgentContext, run: &str) -> AgentResult<Option<Value>> {
        let Some(mut receipt) = self.send_admission_receipt(ctx, run)? else {
            return Ok(None);
        };
        self.attach_send_facts(ctx, &mut receipt, run)?;
        Ok(Some(receipt))
    }

    pub(crate) fn attach_send_facts(&self, ctx: &AgentContext, receipt: &mut Value,
        run: &str) -> AgentResult<()> {
        // Keep both live authorizations. Delivery and Stop must describe the
        // same committed prefix even if the worker settles during this read.
        self.state(ctx, run)?;
        let events = self.store.read_checked_run(run)?;
        let stop = self.stop_facts_in(ctx, run, &events)?;
        let values: Vec<_> = events.into_iter().map(|event| event.value).collect();
        let facts = hosted_runs::SendDeliveryFacts::read(run, &values);
        receipt["stopRequestedSeq"] = json!(stop.requested_seq);
        receipt["stopConfirmedSeq"] = json!(stop.confirmed_seq);
        receipt["toolCallId"] = json!(facts.tool_call_id);
        receipt["scheduledSeq"] = json!(facts.scheduled_seq);
        receipt["claimSeq"] = json!(facts.claim_seq);
        receipt["deliveredSeq"] = json!(facts.delivered_seq);
        receipt["terminalSeq"] = json!(facts.terminal_seq);
        Ok(())
    }

    pub(crate) fn send_admission_receipt(&self, ctx: &AgentContext, run: &str) -> AgentResult<Option<Value>> {
        self.read_send_record(ctx, run)?
            .map(|record| admission_receipt(run, &record))
            .transpose()
    }
}

fn admission_receipt(run: &str, record: &SendRecord) -> AgentResult<Value> {
    let start = &record.first["payload"];
    let workspace = &start["workspace"];
    let root = workspace["rootRef"]
        .as_str()
        .and_then(|v| v.strip_prefix("local:"))
        .ok_or_else(|| fail("send_identity_invalid"))?;
    let mut receipt = json!({"runId":run,"admissionKey":start["sendAdmissionKey"],"workspaceId":workspace["id"],
        "workspaceRoot":root,"conversationId":workspace["conversationId"],"received":record.received()});
    if let Some(incident) = start.get("incidentId") {
        receipt["incidentId"] = incident.clone();
    }
    Ok(receipt)
}

fn committed_send(start: &Value) -> AgentResult<&Value> {
    let send = &start["studioSendV1"];
    if !send["input"].is_object() || send["prompt"].as_str().is_none_or(|prompt| prompt.trim().is_empty()) {
        return Err(fail("send_command_mismatch"));
    }
    Ok(send)
}
