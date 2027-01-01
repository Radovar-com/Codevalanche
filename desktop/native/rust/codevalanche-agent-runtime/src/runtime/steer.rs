use super::transitions::{fail, text};
use super::*;
use crate::actors::{ControlCommand, ControlReply};
use crate::kernel::RunStatus;
use codevalanche_agent_control::{
    steer::{intent_hash, DeliveryPorts, ReceiptAuthority},
    ControlResult,
};
use std::sync::Mutex;
pub type SharedReceipts = Mutex<ReceiptAuthority<receipts::ReceiptStore>>;
pub(super) struct SteerBinding {
    pub(super) scope: Value,
    pub(super) message: String,
    materials: Value,
    /// Its files as the queue keeps them, should it wait there again.
    pub(super) queue_attachments: Vec<Value>,
    source: &'static str,
    native_session: String,
    turn: Option<String>,
    accepted_at: Option<String>,
    /// The agent gave the message back unread: it waits in the queue again.
    pub(super) withdrawn: bool,
}
/// Pure Node-compatible projection; this function does not authorize a write.
/// The transcript row of a sent message shows the files that went with it.
pub(super) fn name_files(metadata: &mut Value, materials: &Value) {
    if let Some(files) = materials.as_array().filter(|files| !files.is_empty()) {
        let ids: Vec<&Value> = files.iter().map(|file| &file["id"]).collect();
        metadata["attachmentRequest"] = json!({"attachmentIds":ids,"batchId":files[0]["batchId"]});
    }
}
pub fn acceptance_evidence(
    scope: &Value,
    message: &str,
    source: &str,
    native_session: &str,
    turn: Option<&str>,
    at: &str,
) -> Value {
    json!({"format":"codevalanche.harness_steer_delivered.v1","source":source,"runId":scope["runId"],"messageId":scope["intentId"],"turnId":if source=="codex_cli"{turn.filter(|s|!s.trim().is_empty())}else{None},"deliveredAt":at,"provenance":{"scope":scope,"intentKey":codevalanche_agent_control::steer::intent_key(scope),"bodySha256":codevalanche_agent_control::steer::body_hash(message),"nativeSessionKey":sha256_text(&format!("codevalanche.conversation-handoff-session.v1\0{native_session}"))}})
}
impl NativeRuntime {
    pub fn steer(&self, ctx: &AgentContext, id: &str, body: &Value) -> AgentResult<Value> {
        let mut input = body.clone();
        input["runId"] = json!(id);
        let mut ports = SteerPorts { runtime: self, ctx };
        let attempt = super::operations::runtime_id();
        let mut authority = self
            .services
            .receipts
            .lock()
            .map_err(|_| fail("steer_store_poisoned"))?;
        if body["action"] == "reconcile" {
            authority
                .reconcile(&mut ports, &input, &attempt, &self.clock.now())
                .map_err(Into::into)
        } else {
            authority
                .deliver(&mut ports, &input, &attempt, &self.clock.now())
                .map_err(Into::into)
        }
    }
    pub fn input(&self, ctx: &AgentContext, id: &str, body: &Value) -> AgentResult<Value> {
        self.steer(ctx, id, body)
    }
    pub(super) fn record_steer_ack(
        &self,
        id: &str,
        tool: &Value,
        event: &Value,
        now: &str,
    ) -> AgentResult<()> {
        if event["accepted"] != true {
            return Ok(());
        }
        if event["source"] == "claude_cli" {
            // The incumbent Claude stdin callback writes the delivered record to
            // stdout first (turn in flight), then the provenance evidence. This
            // is delivery only; pickup is a separate later record.
            let mut payload = super::execution::identity(tool);
            payload["chunk"] = json!(format!(
                "{}\n",
                codevalanche_claude_adapter::steer_delivered_envelope(
                    id,
                    text(&event["clientMessageId"]),
                    event["turnId"].as_str(),
                    now,
                )
            ));
            self.commit_tool(id, "tool.stdout", &payload, now)?;
        }
        let key = (id.to_owned(), text(&event["clientMessageId"]).to_owned());
        let evidence = {
            let mut bindings = self
                .steer_bindings
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?;
            let Some(binding) = bindings.get_mut(&key) else {
                return Ok(());
            };
            if binding.source == "codex_cli" && event["turnId"].as_str() != binding.turn.as_deref()
            {
                return Err(fail("steer_native_turn_binding_mismatch"));
            }
            let at = binding
                .accepted_at
                .get_or_insert_with(|| now.into())
                .clone();
            let mut evidence = acceptance_evidence(
                &binding.scope,
                &binding.message,
                binding.source,
                &binding.native_session,
                binding.turn.as_deref(),
                &at,
            );
            evidence["provenance"]["bodySha256"] = json!(intent_hash(&binding.message, &binding.materials));
            evidence
        };
        self.commit(id,"evidence.added",&json!({"kind":"artifact","toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"content":evidence.to_string()}),now)?;
        Ok(())
    }
}
/// A consumed Claude steer as the incumbent `harness_steer_picked_up` stdout
/// line; the actor proves the pickup, the run owner names the run and time.
/// Pi's pickup (its own `message_end` for the steered message) and Codex's (its
/// echo of the message by the id it was sent with) use the same record under
/// their own source.
pub(super) fn claude_picked_up_stdout(run_id: &str, pickup: &Value, now: &str) -> Value {
    let mut envelope = codevalanche_claude_adapter::steer_picked_up_envelope(run_id, pickup, now);
    if matches!(text(&pickup["source"]), "pi_cli" | "codex_cli") {
        envelope["source"] = pickup["source"].clone();
    }
    json!({"kind":"stdout","text":format!("{envelope}\n")})
}
struct SteerPorts<'a> {
    runtime: &'a NativeRuntime,
    ctx: &'a AgentContext,
}
impl DeliveryPorts for SteerPorts<'_> {
    fn authorize(&mut self, input: &Value) -> ControlResult<Value> {
        let id = text(&input["runId"]);
        let state = self.runtime.state(self.ctx, id).map_err(|e| e.code)?;
        let scope = self
            .runtime
            .authorize_state(self.ctx, state.logic_view())
            .map_err(|e| e.code)?;
        Ok(
            json!({"tenantId":scope.tenant_id,"userId":scope.actor_id,"workspaceId":scope.workspace_id,"conversationId":scope.conversation_id,"runId":id,"intentId":input["messageId"]}),
        )
    }
    fn deliver(&mut self, input: &Value) -> ControlResult<Value> {
        let id = text(&input["runId"]);
        let actor = match self.runtime.actor(id) {
            Ok(actor) => actor,
            Err(_) => return Ok(json!({"ok":false,"error":"run_not_live"})),
        };
        let identity = actor.native_identity();
        let expected = match &identity {
            Some(crate::actors::NativeIdentity::Codex { turn_id, .. }) => turn_id.clone(),
            Some(_) => String::new(),
            None => return Ok(json!({"ok":false,"error":"run_not_live"})),
        };
        let state = match self.runtime.mutable_state(self.ctx, id) {
            Ok(state) => state,
            Err(error) if error.code == "run_terminal" => {
                return Ok(json!({"ok":false,"error":"run_not_live"}))
            }
            Err(error) => return Err(error.code),
        };
        // 1.1.70.4 Astra #2: a run the person stopped takes no further message.
        if RunStatus::read(&state) == Some(RunStatus::CancelRequested) || state["cancelRequested"] == true {
            return Ok(json!({"ok":false,"error":"run_not_live"}));
        }
        self.runtime
            .reservation(self.ctx, id, &state)
            .map_err(|e| e.code)?
            .assert_current()
            .map_err(|e| e.code)?;
        let materials = input["materials"].as_array().map(Vec::as_slice).unwrap_or_default();
        let mut sent = None;
        if !materials.is_empty() {
            if !matches!(identity, Some(crate::actors::NativeIdentity::Claude { .. })) {
                return Ok(json!({"ok":false,"error":"attachments_unsupported"}));
            }
            let services = &self.runtime.services;
            let model = self.runtime.owned.lock().map_err(|_| "run_owner_poisoned")?.get(id).and_then(|run| run.model.clone());
            let files = self.runtime.authorize_state(self.ctx, &state).and_then(|scope| {
                let model = model.ok_or_else(|| fail("run_not_live"))?;
                services.materials.steered(self.ctx, &scope, id, model.facts(), materials,
                    self.runtime.clock.as_ref(), services.conversations.as_ref())
            });
            match files {
                Ok(files) => sent = Some(files),
                // Nothing was sent: the message waits in the queue with its files.
                Err(_) => return Ok(json!({"ok":false,"error":"attachments_unavailable"})),
            }
        }
        let (attachments, queue_attachments) = sent.map(|sent| (sent.files, sent.queue_rows)).unwrap_or_default();
        let source = match identity {
            Some(crate::actors::NativeIdentity::Codex { thread_id, turn_id }) => {
                Some(("codex_cli", thread_id, Some(turn_id)))
            }
            Some(crate::actors::NativeIdentity::Claude { session_id }) => {
                Some(("claude_cli", session_id, None))
            }
            _ => None,
        };
        if let Some((source, session, turn)) = source {
            let scope = self.authorize(input)?;
            let key = (id.to_owned(), text(&input["messageId"]).to_owned());
            let mut bindings = self
                .runtime
                .steer_bindings
                .lock()
                .map_err(|_| "run_owner_poisoned")?;
            // Missing receipt bytes cannot reset an already attempted write.
            if bindings.contains_key(&key) {
                return Err("steer_delivery_unknown".into());
            }
            bindings.insert(
                key,
                SteerBinding {
                    scope,
                    message: text(&input["message"]).into(),
                    materials: json!(materials),
                    queue_attachments,
                    source,
                    native_session: session,
                    turn,
                    accepted_at: None,
                    withdrawn: false,
                },
            );
        }
        let command = ControlCommand::Steer {
            text: super::native_plans::paths::with_picture_note(text(&input["message"]).into(), &attachments),
            expected_turn_id: expected,
            client_message_id: input["messageId"].as_str().map(str::to_owned),
            attachments,
        };
        // An error here comes before the actor took the words: nothing was sent.
        let response = match self.runtime.control(id, command) {
            Ok(response) => response,
            Err(error) => return Ok(json!({"ok":false,"error":error.code})),
        };
        match response {
            ControlReply::Accepted => {
                let runs = self
                    .runtime
                    .owned
                    .lock()
                    .map_err(|_| "run_owner_poisoned")?;
                let choice = runs
                    .get(id)
                    .and_then(|r| r.choice.as_ref())
                    .ok_or("run_not_live")?;
                Ok(
                    json!({"ok":true,"harnessId":choice.harness_id,"acceptedAt":self.runtime.clock.now()}),
                )
            }
            ControlReply::Refused(error) => Ok(json!({"ok":false,"error":error})),
            ControlReply::NextTurn => Ok(json!({"ok":false,"error":"run_not_live"})),
            ControlReply::Indeterminate => Err("steer_delivery_unknown".into()),
        }
    }
    fn read_evidence(&mut self, input: &Value, scope: &Value) -> ControlResult<Option<Value>> {
        let id = text(&input["runId"]);
        self.runtime
            .store
            .last_committed_head()
            .map_err(|e| e.code)?;
        let events = self.runtime.store.read_run(id).map_err(|e| e.code)?;
        let Some(start) = events
            .iter()
            .find(|e| e["kind"] == "run.started")
            .map(|e| &e["payload"])
        else {
            return Ok(None);
        };
        if start["workspace"]["id"] != scope["workspaceId"]
            || start["workspace"]["conversationId"] != scope["conversationId"]
        {
            return Ok(None);
        }
        let intent = codevalanche_agent_control::steer::intent_key(scope);
        let body = codevalanche_agent_control::steer::intent_hash(text(&input["message"]), input.get("materials").unwrap_or(&json!([])));
        let mut found = None;
        let mut found_identity = None;
        for event in &events {
            let p = &event["payload"];
            if event["kind"] != "evidence.added"
                || p["kind"] != "artifact"
                || p["capabilityId"] != "external_agent.run"
            {
                continue;
            }
            let Some(tool) = events
                .iter()
                .find(|e| {
                    e["kind"] == "tool.requested"
                        && e["payload"]["toolCallId"] == p["toolCallId"]
                        && e["payload"]["capabilityId"] == "external_agent.run"
                })
                .map(|e| &e["payload"])
            else {
                continue;
            };
            let Ok(frame) = serde_json::from_str::<Value>(text(&p["content"])) else {
                continue;
            };
            if frame["format"] != "codevalanche.harness_steer_delivered.v1"
                || frame["runId"] != id
                || frame["messageId"] != scope["intentId"]
            {
                continue;
            }
            let provenance = &frame["provenance"];
            if !provenance.is_object()
                || codevalanche_agent_control::steer::validate_scope(&provenance["scope"]).is_err()
                || provenance["scope"] != *scope
            {
                continue;
            }
            let native_key = text(&provenance["nativeSessionKey"]);
            if provenance["intentKey"] != intent
                || provenance["bodySha256"] != body
                || native_key.len() != 64
                || !native_key
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
                || !matches!(text(&frame["source"]), "codex_cli" | "claude_cli")
                || chrono::DateTime::parse_from_rfc3339(text(&frame["deliveredAt"])).is_err()
            {
                return Ok(None);
            }
            // The canonical request binds the selected harness. Protocol source
            // is producer-owned; no model/provider name allowlist is involved.
            let choice = tool["input"]
                .get("pickedChoice")
                .or_else(|| tool["input"].get("modelChoice"))
                .or_else(|| start["engine"].get("modelChoice"));
            let Some(harness) = choice
                .and_then(|c| c["harnessId"].as_str())
                .filter(|s| !s.is_empty())
            else {
                return Ok(None);
            };
            let identity = canonical_json(
                &json!({"nativeSessionKey":native_key,"turnId":frame["turnId"],"deliveredAt":frame["deliveredAt"]}),
            );
            if found_identity
                .as_ref()
                .is_some_and(|previous| previous != &identity)
            {
                return Ok(None);
            }
            found_identity = Some(identity);
            found = Some(
                json!({"ok":true,"harnessId":harness,"acceptedAt":frame["deliveredAt"],"intentKey":intent,"bodySha256":body}),
            );
        }
        self.runtime
            .store
            .last_committed_head()
            .map_err(|e| e.code)?;
        Ok(found)
    }
    fn project(&mut self, receipt: &Value) -> ControlResult<()> {
        let scope = &receipt["scope"];
        let id = text(&scope["runId"]);
        let state = self.runtime.state(self.ctx, id).map_err(|e| e.code)?;
        let run_scope = self
            .runtime
            .authorize_state(self.ctx, state.logic_view())
            .map_err(|e| e.code)?;
        let message_id = text(&scope["intentId"]);
        if self.runtime.steer_was_withdrawn(id, message_id) {
            return Ok(());
        }
        let mut metadata = json!({"title":"Prompt","modelId":state.logic_view()["engine"]["selectedModelId"].as_str().unwrap_or("codevalanche-desktop-agent")});
        name_files(&mut metadata, &receipt["materials"]);
        self.runtime
            .services
            .conversations
            .persist(
                self.ctx,
                &TranscriptWrite {
                    scope: run_scope.clone(),
                    run_id: id.into(),
                    message_id: format!("desktop-run-steer:{id}:{}",text(&scope["intentId"])),
                    role: "user".into(),
                    text: text(&receipt["message"]).into(),
                    created_at: text(&receipt["native"]["acceptedAt"]).into(),
                    metadata,
                },
            )
            .map_err(|e| e.code)?;
        // A Stop can take the message back while this row is written.
        if self.runtime.steer_was_withdrawn(id, message_id) {
            self.runtime.forget_sent_steer(self.ctx, &run_scope, id, message_id).map_err(|e| e.code)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod pi_pickup_tests {
    use serde_json::{json, Value};

    #[test]
    fn pi_a_steer_pi_read_is_recorded_as_read_under_pi() {
        let pickup = json!({"source":"pi_cli","messageId":"m1","deliveredTurnId":null,"turnId":null,"sameTurn":true,"evidenceKind":"native_user_message_replay"});
        let line = super::claude_picked_up_stdout("run-1", &pickup, "2026-12-10T17:00:00Z");
        let record: Value = serde_json::from_str(line["text"].as_str().unwrap().trim()).unwrap();
        assert_eq!(record["format"], "codevalanche.harness_steer_picked_up.v1");
        assert_eq!(record["source"], "pi_cli");
        assert_eq!(record["messageId"], "m1");
        assert_eq!(record["evidence"]["kind"], "native_user_message_replay");
        // Claude's own record is unchanged.
        let claude = super::claude_picked_up_stdout("run-1", &json!({"messageId":"m2","evidenceKind":"native_user_message_replay"}), "t");
        assert!(claude["text"].as_str().unwrap().contains("\"claude_cli\""));
    }
}
