//! Single and grouped writes share projection and acknowledgement. Retained
//! events and requests stay with the execution state machine.
use super::*;

impl RunSink {
    /// The agent took its own request back: nobody waits for that answer any more.
    pub(super) fn native_request_withdrawn(&self, runtime: &NativeRuntime, event: &Value, reason: &str, now: &str) -> AgentResult<()> {
        let keys: Vec<_> = runtime
            .native_requests
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?
            .iter()
            .filter(|((run, _), request)| {
                run == &self.run_id && request["id"] == event["id"]
            })
            .map(|(key, _)| key.clone())
            .collect();
        let events = runtime.store.read_run(&self.run_id)?;
        let state = runtime.state_unchecked(&self.run_id)?;
        let open = crate::kernel::open_questions(state.logic_view());
        for key in keys {
            // An answer already recorded is settled by `question`, from the
            // agent's own reply to it.
            runtime.withdraw_question(&self.run_id, &key.1, state.logic_view(), now)?;
            if let Some(request) = events.iter().find(|e| {
                e["kind"] == "approval.requested" && e["payload"]["approvalId"] == key.1
            }) {
                if state.logic_view()["pendingApprovalIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|id| id == &key.1)
                {
                    let mut p = request["payload"].clone();
                    p["grant"] = json!("deny");
                    p["reason"] = json!(reason);
                    runtime.commit(&self.run_id, "approval.rejected", &p, now)?;
                }
            }
            // An answer that waits its turn still needs the request, to learn that it is gone.
            if runtime.answer_kept(&self.run_id) && open.iter().any(|q| q["requestId"] == key.1 && q["status"] == "answered") {
                continue;
            }
            runtime
                .native_requests
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .remove(&key);
        }
        Ok(())
    }
    pub(super) fn finish_stream(&self, mut result: crate::actors::ActorResult) -> AgentResult<()> {
        let private = self.model.private_environment_values();
        if !private.is_empty() {
            result.answer =
                codevalanche_agent_process::known_text::complete(&result.answer, private);
        }
        // The final answer hides what the same answer hid while it was written.
        result.answer = codevalanche_agent_process::redaction::answer(&result.answer);
        let terminal = matches!(
            result.outcome,
            crate::actors::ActorOutcome::Completed
                | crate::actors::ActorOutcome::Stopped
                | crate::actors::ActorOutcome::Failed(_)
        );
        if terminal {
            let mut streams = self
                .public_text
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?;
            let mut frames = Vec::new();
            for (_, (mut frame, mut stream)) in std::mem::take(&mut *streams) {
                let tail = stream.push("", true);
                if !tail.is_empty() {
                    frame["text"] = json!(tail);
                    frame["done"] = json!(true);
                    frames.push(frame);
                }
            }
            drop(streams);
            for frame in frames {
                self.commit(json!({"kind":"stdout","text":format!("{frame}\n")}))?;
            }
            // Sol W14 A3: on success, failure and stop alike; published as it
            // is (sent through the buffer again it would be held again).
            for (channel, tail) in self.take_public_tails()? {
                self.commit_as(json!({"kind":channel,"text":tail}), true)?;
            }
        }
        let runtime = self
            .runtime
            .upgrade()
            .ok_or_else(|| fail("run_owner_closed"))?;
        if terminal {
            // An error may carry no snapshot, or only an earlier prefix. Keep
            // the already journaled public deltas in that case. Never append
            // a second copy, and leave the provider's final answer authoritative.
            let mut streamed = self.answer.lock().map_err(|_| fail("run_owner_poisoned"))?;
            if !matches!(result.outcome, crate::actors::ActorOutcome::Failed(_))
                || !(result.answer.trim().is_empty() || streamed.starts_with(&result.answer))
            {
                streamed.clone_from(&result.answer);
            }
        }
        let mut observed = self.ctx.clone();
        observed.now = runtime.clock.now();
        observed.projects.now = observed.now.clone();
        runtime.services.plans.observe_result(
            &observed,
            &self.scope,
            &self.request,
            self.model.as_ref(),
            &result,
        )?;
        // 12 Nov 2026: the receipt of what the native session has seen is kept in the run, for the next turn's history.
        if let Some(delivery) = runtime.services.plans.take_handoff_delivery(&self.run_id) {
            runtime.commit(
                &self.run_id,
                "evidence.added",
                &super::super::plan_stores::handoff_delivery::evidence(
                    identity(&self.tool),
                    &delivery,
                ),
                &observed.now,
            )?;
        }
        if terminal {
            *self
                .private_result
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))? = Some(result);
        }
        Ok(())
    }

    /// Move the entry into the journal payload. The only private data needed
    /// after persistence is the original completed Codex turn, never the whole entry.
    pub(super) fn prepare_evidence(&self, mut event: Value) -> AgentResult<(Value, Option<Value>)> {
        let mut entry = event.get_mut("entry").map(Value::take).unwrap_or_default();
        for field in ["toolCallId", "capabilityId", "providerId"] {
            entry[field] = self.tool[field].clone();
        }
        let private = self.model.private_environment_values();
        let codex_stream = self.protocol == "codex" && entry["kind"] == "stream_json";
        let mut turn = None;
        if let Some(content) = entry.get_mut("content") {
            if let Some(raw) = content.as_str() {
                if codex_stream || !private.is_empty() {
                    if let Ok(mut frame) = serde_json::from_str::<Value>(raw) {
                        if !private.is_empty() {
                            *content = Value::String(self.public_record(&frame)?.to_string());
                        }
                        if codex_stream
                            && frame["schema"] == "codevalanche.harness_semantic_event.v1"
                            && frame["raw"]["type"] == "turn/completed"
                        {
                            turn = Some(
                                frame["raw"]
                                    .get_mut("turn")
                                    .map(Value::take)
                                    .unwrap_or_default(),
                            );
                        }
                    } else if !private.is_empty() {
                        *content = Value::String(codevalanche_agent_process::known_text::complete(
                            raw, private,
                        ));
                    }
                }
            } else if !private.is_empty() {
                *content = self.public_record(content)?;
            }
            browser_journal::redact_content(content);
        }
        Ok((entry, turn))
    }

    /// Only observe the committed prefix of a batch. A failed tail must not
    /// publish an answer or mark a turn complete.
    pub(super) fn observe_stream_commit(
        &self,
        event: &Value,
        turn: Option<Value>,
    ) -> AgentResult<()> {
        if let Some(turn) = turn {
            *self
                .completed_turn
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))? = Some(turn);
        } else if event["kind"] == "tool.stdout" {
            if let Ok(frame) =
                serde_json::from_str::<Value>(text(&event["payload"]["chunk"]).trim())
            {
                if frame["format"] == "codevalanche.assistant_delta.v1" {
                    self.answer
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?
                        .push_str(text(&frame["text"]));
                }
            }
        }
        Ok(())
    }
    pub(super) fn commit_stream_batch(
        &self,
        events: Vec<Value>,
        durable: &mut dyn FnMut(usize),
    ) -> AgentResult<()> {
        let events = match events.as_slice() {
            [result, telemetry] if crate::actors::claude::is_result_pair(result, telemetry) => {
                vec![Self::collector_evidence(result), Self::collector_evidence(telemetry)]
            }
            _ => events,
        };
        let mut plain = Vec::new();
        for event in events {
            if self.plain_stream_event(&event) {
                plain.push(event);
                if plain.len() == crate::store::MAX_STORE_GROUP {
                    self.commit_plain_group(std::mem::take(&mut plain), durable)?;
                }
            } else {
                self.commit_plain_group(std::mem::take(&mut plain), durable)?;
                self.commit_as(event, false)?;
                durable(1);
            }
        }
        self.commit_plain_group(plain, durable)
    }
    /// Group commit (1.1.85.3 J): the streamed events `commit_as` handles with no
    /// special step: plain output and evidence, no request, steer or control.
    fn plain_stream_event(&self, event: &Value) -> bool {
        if event.get("type").is_some() || event.get("value").is_some() {
            return false;
        }
        match text(&event["kind"]) {
            "stdout" | "stderr" => event["text"].is_string(),
            // Accepted material observes every committed evidence one by one.
            "evidence" => event.get("entry").is_some() && self.request.accepted_material.is_none(),
            _ => false,
        }
    }
    /// Plain streamed events (`plain_stream_event`), committed together: each
    /// payload, and each follow-up after the durable commit, exactly as
    /// `commit_as` makes it, in order, under one run transition lock.
    fn commit_plain_group(
        &self,
        events: Vec<Value>,
        durable: &mut dyn FnMut(usize),
    ) -> AgentResult<()> {
        if events.len() < 2 {
            for event in events {
                self.commit_as(event, false)?;
                durable(1);
            }
            return Ok(());
        }
        let runtime = self
            .runtime
            .upgrade()
            .ok_or_else(|| fail("run_owner_closed"))?;
        let transition = runtime.transition_after_a_waiting_stop(&self.scope)?;
        let serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        // A run that ended or settled keeps these as `commit_as` does: retained.
        if self.terminal.load(std::sync::atomic::Ordering::Acquire)
            || runtime
                .owned
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .get(&self.run_id)
                .is_some_and(|run| run.retained_settlement != RetainedSettlement::Pending)
        {
            drop(serial);
            for event in events {
                self.commit_as(event, false)?;
                durable(1);
            }
            return Ok(());
        }
        let now = runtime.clock.now();
        let mut items = Vec::with_capacity(events.len());
        let mut turns = Vec::with_capacity(events.len());
        for event in events {
            if event["kind"] == "evidence" {
                runtime.observe_dev_server_output(&self.run_id, &event["entry"].to_string());
                let (entry, turn) = self.prepare_evidence(event)?;
                items.push(("evidence.added".to_owned(), entry));
                turns.push(turn);
            } else {
                let output = text(&event["text"]);
                runtime.observe_dev_server_output(&self.run_id, output);
                let mut payload = identity(&self.tool);
                payload["chunk"] =
                    Value::String(self.project_public_output(output, text(&event["kind"]))?);
                let kind = if event["kind"] == "stdout" {
                    "tool.stdout"
                } else {
                    "tool.stderr"
                };
                items.push((kind.to_owned(), payload));
                turns.push(None);
            }
        }
        let (committed, failure) = runtime.commit_many(&self.run_id, &items, &now);
        for (event, turn) in committed.iter().zip(turns) {
            self.observe_stream_commit(event, turn)?;
        }
        drop(serial);
        durable(committed.len());
        match failure {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
    /// Sol W14 A3: at the run's end, what each plain channel still holds
    /// (the start of a value that never came) is the agent's own text: it is
    /// given back once, in its channel, and the buffers are emptied.
    pub(super) fn take_public_tails(&self) -> AgentResult<Vec<(String, String)>> {
        let mut plain = self
            .public_plain
            .lock()
            .map_err(|_| fail("run_owner_poisoned"))?;
        Ok(std::mem::take(&mut *plain)
            .into_iter()
            .map(|(channel, mut stream)| (channel, stream.push("", true)))
            .filter(|(_, tail)| !tail.is_empty())
            .collect())
    }
    /// Sol W14 A3: a record that names no item is complete: masked on its
    /// own, never held for a later one. A record of an item (`id`, `itemId`,
    /// `index`) may be a delta of it and keeps the item's own buffer.
    pub(super) fn public_record(&self, frame: &Value) -> AgentResult<Value> {
        let item = ["id", "itemId", "item_id", "index"]
            .iter()
            .any(|key| frame.get(*key).is_some());
        Ok(if item {
            self.public_data
                .lock()
                .map_err(|_| fail("run_owner_poisoned"))?
                .project(frame)
        } else {
            codevalanche_agent_process::known_text::native_data(
                frame,
                self.model.private_environment_values(),
            )
        })
    }
    pub(super) fn project_public_output(&self, output: &str, channel: &str) -> AgentResult<String> {
        let known = self.model.private_environment_values();
        if known.is_empty() {
            if !browser_journal::may_contain_tool(output) { return Ok(output.to_owned()); }
            let mut shown = String::new();
            for line in output.split_inclusive('\n') {
                let mut part = Value::String(line.to_owned());
                browser_journal::redact_content(&mut part);
                let safe = part.as_str().unwrap_or_default();
                shown.push_str(safe);
                if line.ends_with('\n') && !safe.ends_with('\n') { shown.push('\n'); }
            }
            return Ok(shown);
        }
        let mut shown = String::new();
        for line in output.split_inclusive('\n') {
            let mut frame = match serde_json::from_str::<Value>(line) {
                Ok(v) => v,
                Err(_) => {
                    let mut plain = self
                        .public_plain
                        .lock()
                        .map_err(|_| fail("run_owner_poisoned"))?;
                    shown.push_str(
                        &plain
                            .entry(channel.into())
                            .or_insert_with(|| {
                                codevalanche_agent_process::known_text::KnownTextStream::new(
                                    known.to_vec(),
                                )
                            })
                            .push(line, false),
                    );
                    continue;
                }
            };
            browser_journal::redact(&mut frame);
            if frame["format"] == "codevalanche.assistant_delta.v1" {
                let id = frame["itemId"].as_str().unwrap_or(&self.run_id).to_owned();
                let done = frame["done"] == true;
                let mut streams = self
                    .public_text
                    .lock()
                    .map_err(|_| fail("run_owner_poisoned"))?;
                let (_, stream) = streams.entry(id.clone()).or_insert_with(|| {
                    (
                        frame.clone(),
                        codevalanche_agent_process::known_text::KnownTextStream::new(
                            known.to_vec(),
                        ),
                    )
                });
                frame["text"] = json!(stream.push(frame["text"].as_str().unwrap_or(""), done));
                if done {
                    streams.remove(&id);
                }
            } else {
                frame = self.public_record(&frame)?;
            }
            shown.push_str(&frame.to_string());
            if line.ends_with('\n') {
                shown.push('\n')
            }
        }
        Ok(shown)
    }
    /// The public record of a Codex `item/tool/call`: the request as the
    /// owner's journal shows it. The original `event` is what runs.
    pub(super) fn native_tool_request_evidence(&self, event: &Value) -> Value {
        // Sol W14 A1: one complete snapshot, masked on its own (never through
        // the delta buffer, which would hold a prefix for a later record).
        let private = self.model.private_environment_values();
        let mut visible = event.clone();
        browser_journal::redact(&mut visible);
        let content = if private.is_empty() { visible.to_string() } else { codevalanche_agent_process::known_text::native_data(&visible, private).to_string() };
        json!({"kind":"native_tool_request","toolCallId":self.tool["toolCallId"],"capabilityId":self.tool["capabilityId"],"providerId":self.tool["providerId"],"content":content})
    }
}
