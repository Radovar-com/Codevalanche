//! Controls on a live or ended session: write, resize, interrupt, close, list and replay.

use super::*;

impl PtyAuthorityImpl {
    /// Sends one correlated control frame and reports whether the host accepted.
    pub(super) fn control(&self, session_id: &str, mut frame: Value) -> bool {
        let (host, runtime, host_session_id) = {
            let Ok(state) = self.state.lock() else {
                return false;
            };
            let Some(session) = state.sessions.get(session_id) else {
                return false;
            };
            (
                Arc::clone(&session.host),
                Arc::clone(&session.runtime),
                session.host_session_id.clone(),
            )
        };
        // Serialize one session's frames without holding the directory mutex
        // across a potentially blocked OS pipe. Other terminals remain usable.
        let Ok(mut host) = host.lock() else {
            return false;
        };
        // Recheck after acquiring the writer: close/exit may have removed the
        // session while this control was waiting behind an earlier write.
        if runtime
            .lock()
            .map(|runtime| runtime.exit.is_some() || runtime.closing_by_user)
            .unwrap_or(true)
        {
            return false;
        }
        frame["sessionId"] = json!(host_session_id);
        host.send(&frame).is_ok()
    }

    /// The kill handle never takes the writer mutex. In particular, closing a
    /// stalled terminal must be able to break the OS write that stalled it.
    pub(super) fn shutdown_session(session: &LiveSession, graceful: bool) {
        if graceful {
            let host = Arc::clone(&session.host);
            let session_id = session.host_session_id.clone();
            let (sent, received) = std::sync::mpsc::sync_channel(1);
            // One bounded teardown attempt per removed session; no input queue
            // and no lock held by the caller while the close frame is written.
            std::thread::spawn(move || {
                if let Ok(mut host) = host.lock() {
                    let _ = host.send(&json!({"type":"close", "id":0, "sessionId":session_id}));
                }
                let _ = sent.send(());
            });
            let _ = received.recv_timeout(std::time::Duration::from_millis(100));
        }
        let _ = session
            .host_kill
            .terminate(std::time::Duration::from_secs(1));
        // Killing the host releases a blocked pipe write. Do not wait on the
        // writer here: its last Arc will close stdin and reap on release.
        if let Ok(mut host) = session.host.try_lock() {
            host.shutdown();
        }
    }

    pub(super) fn write(&self, request: &Value) -> Value {
        let session_id = request
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let data = request
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let encoded = base64::engine::general_purpose::STANDARD.encode(data.as_bytes());
        json!({
            "ok": self.control(session_id, json!({ "type": "write", "id": 0, "dataBase64": encoded }))
        })
    }

    pub(super) fn resize(&self, request: &Value) -> Value {
        let session_id = request
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let (cols, rows) = clamp_viewport(
            request.get("cols").and_then(Value::as_i64),
            request.get("rows").and_then(Value::as_i64),
        );
        let ok = self.control(
            session_id,
            json!({ "type": "resize", "id": 0, "cols": cols, "rows": rows }),
        );
        json!({ "ok": ok, "cols": cols, "rows": rows })
    }

    /// Ctrl+C, and the escalation behind it.
    ///
    /// A distinct protocol operation, not a Ctrl+C byte on the input queue: a
    /// control operation needs an acknowledgement, not an unobservable byte.
    ///
    /// One call, two possible frames. The FIRST press is always a real Ctrl+C,
    /// which is what a user means and what every well-behaved command answers.
    /// A press that arrives after the bounded grace escalates to `terminate`:
    /// the foreground tree is killed and the shell is kept, if the command that
    /// got the first Ctrl+C is still the one running. Only the host sees that,
    /// so only the host decides it; a later command gets a plain Ctrl+C. That is the same escalation a person performs by
    /// instinct — press Ctrl+C, wait, press it again — expressed once, in the
    /// authority, so every caller of `pty.interrupt` gets it rather than only
    /// the caller that remembered to implement it.
    ///
    /// The request shape is untouched (`{ sessionId }`, exact). No new host
    /// command, no new permission, no new schema: escalating on a repeat is a
    /// policy, and policies do not need a wire of their own.
    pub(super) fn interrupt(&self, request: &Value) -> Value {
        let session_id = request
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let step = self.record_interrupt(session_id);
        json!({
            "ok": self.control(session_id, interrupt_frame(step)),
            // What this press ASKED for. The host still refuses the kill when
            // another command runs by now.
            "escalated": step == InterruptStep::Escalate,
        })
    }

    /// Stamps the interrupt clock and answers which step this press is.
    /// An unknown session answers `Interrupt`; `control` refuses it a moment
    /// later, and inventing an escalation for a session that does not exist
    /// would be a worse answer than the refusal.
    pub(super) fn record_interrupt(&self, session_id: &str) -> InterruptStep {
        let Ok(mut state) = self.state.lock() else {
            return InterruptStep::Interrupt;
        };
        let Some(session) = state.sessions.get_mut(session_id) else {
            return InterruptStep::Interrupt;
        };
        let now = std::time::Instant::now();
        let step = resolve_interrupt_step(
            session
                .last_interrupt_at
                .map(|at| now.saturating_duration_since(at)),
        );
        // The clock knows presses, not commands. It stays armed: the host may
        // have answered this press with a plain Ctrl+C, and it alone keeps the
        // next command safe from the one after.
        session.last_interrupt_at = Some(now);
        step
    }

    pub(super) fn close(&self, request: &Value) -> Value {
        let session_id = request
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let Ok(mut state) = self.state.lock() else {
            return failure("codevalanche_pty_start_failed");
        };
        // Cancel-before-spawn: removing the plan removes the only authorization
        // a start call could have used.
        let had_plan = state.plans.remove(&session_id).is_some();
        let pending = state.starting.remove(&session_id);
        let Some(session) = state.sessions.get(&session_id) else {
            let cancelled_before_spawn = had_plan || pending.is_some();
            drop(state);
            if let Some(Some(host)) = pending {
                host.terminate(std::time::Duration::from_secs(1));
            }
            return json!({
                "ok": true,
                "cancelledBeforeSpawn": cancelled_before_spawn,
                "sessionId": session_id,
                "closed": false,
                "reason": "unknown_session",
            });
        };
        if let Ok(mut runtime) = session.runtime.lock() {
            runtime.closing_by_user = true;
        }
        let Some(session) = state.sessions.remove(&session_id) else {
            return failure("codevalanche_pty_start_failed");
        };
        drop(state);
        let pid = session.pid;
        // Claim settlement before killing the host. This path already owns the
        // removed session, so the pump cannot publish an exit before the ended
        // directory is populated.
        let settlement = Self::settle(&session_id, &session.runtime, &self.transcripts, None, true);
        // The host owns tree collection through its Job object; dropping the
        // process is the backstop, not the mechanism.
        Self::shutdown_session(&session, true);
        if let Ok(mut state) = self.state.lock() {
            Self::record_ended(&mut state, &session_id, &session);
        }
        if let Some(settlement) = settlement {
            Self::emit_settlement(&self.config.frame_sink, settlement);
        }
        json!({
            "ok": true,
            "cancelledBeforeSpawn": had_plan,
            "sessionId": session_id,
            "closed": true,
            "pid": pid,
        })
    }

    /// METADATA ONLY. Not one byte of output goes in here.
    pub(super) fn record_ended(state: &mut State, session_id: &str, session: &LiveSession) {
        let Ok(runtime) = session.runtime.lock() else {
            return;
        };
        let exit = runtime.exit.clone();
        state.ended.push_back(json!({
            "sessionId": session_id,
            "state": "ended",
            // Frozen at creation, carried through death unchanged.
            "owner": session.plan.owner,
            "shell": session.plan.shell,
            "cwd": session.plan.cwd,
            "workspaceRoot": session.plan.workspace_root,
            "workspaceId": session.plan.workspace_id,
            // The pid it HAD. Never presented as live — the state says otherwise.
            "pid": session.pid,
            "startedAt": session.started_at,
            "endedAt": exit.as_ref().map(|exit| exit.ended_at.clone()),
            "exitCode": exit.as_ref().and_then(|exit| exit.exit_code),
            "signal": Value::Null,
            "closedByUser": exit.as_ref().is_some_and(|exit| exit.closed_by_user),
            "producedBytes": runtime.replay.produced_bytes,
            "totalDrops": {
                "droppedBytes": runtime.dropped_bytes,
                "droppedChunks": runtime.dropped_chunks,
            },
            "redactedSpans": runtime.redacted_spans,
            "nativeOperationResults": [],
        }));
        // Oldest first: the exit nobody is waiting to hear about is the oldest.
        while state.ended.len() > MAX_ENDED_SESSIONS {
            state.ended.pop_front();
        }
    }

    pub(super) fn list(&self) -> Value {
        let Ok(state) = self.state.lock() else {
            return failure("codevalanche_pty_start_failed");
        };
        let sessions: Vec<Value> = state
            .sessions
            .iter()
            .filter_map(|(session_id, session)| {
                let runtime = session.runtime.lock().ok()?;
                Some(json!({
                    "sessionId": session_id,
                    "pid": session.pid,
                    "cwd": session.plan.cwd,
                    "workspaceRoot": session.plan.workspace_root,
                    // The project it was opened in (ui-1141); null for one opened without.
                    "workspaceId": session.plan.workspace_id,
                    "shell": session.plan.shell,
                    "owner": session.plan.owner,
                    "startedAt": session.started_at,
                    "scrollbackBytes": runtime.replay.retained_bytes(),
                    "producedBytes": runtime.replay.produced_bytes,
                    "retainedFromOffset": runtime.replay.retained_from_offset,
                    "totalDrops": {
                        "droppedBytes": runtime.dropped_bytes,
                        "droppedChunks": runtime.dropped_chunks,
                    },
                    "redactedSpans": runtime.redacted_spans,
                    "nativeOperationResults": [],
                    "redactionFingerprints": [],
                    "redactionFailedBytes": runtime.redaction_failed_bytes,
                }))
            })
            .collect();
        json!({ "ok": true, "sessions": sessions, "ended": state.ended.iter().cloned().collect::<Vec<_>>(), "supportsBoundedReplay": true })
    }

    fn replay_refusal(
        status: ReplayStatus,
        requested_from_offset: u64,
        produced_bytes: u64,
        retained_from_offset: u64,
    ) -> ReplayResult {
        ReplayResult {
            status,
            requested_from_offset,
            from_offset: None,
            to_offset: None,
            data: String::new(),
            missing_bytes: 0,
            produced_bytes,
            retained_from_offset,
        }
    }

    /// Replays a naturally ended session from the durable, redaction-attested
    /// transcript. The transcript and ended record must agree on the cursor
    /// space before a single byte is served.
    fn replay_ended(
        &self,
        ended: Option<&Value>,
        session_id: &str,
        from_offset: u64,
    ) -> ReplayResult {
        let unknown = || ReplayLog::unknown_session(from_offset);
        let Some(ended) = ended else {
            return unknown();
        };
        // A deliberate close stays closed. Reopening output from a tab the user
        // explicitly dismissed would make close and natural completion
        // indistinguishable.
        if ended.get("closedByUser").and_then(Value::as_bool) == Some(true) {
            return unknown();
        }
        let Some(recorded_produced) = ended.get("producedBytes").and_then(Value::as_u64) else {
            return unknown();
        };
        // Frames still queued for the disk belong in what is read back.
        self.transcripts.drained(std::time::Duration::from_secs(2));
        let transcript = self
            .transcripts
            .store()
            .lock()
            .ok()
            .and_then(|transcripts| transcripts.read(session_id));
        let Some(transcript) = transcript else {
            return unknown();
        };
        if transcript.get("redacted").and_then(Value::as_bool) != Some(true) {
            return unknown();
        }
        let Some(produced_bytes) = transcript.get("producedBytes").and_then(Value::as_u64) else {
            return unknown();
        };
        let Some(retained_from_offset) =
            transcript.get("retainedFromOffset").and_then(Value::as_u64)
        else {
            return unknown();
        };
        let Some(data) = transcript.get("data").and_then(Value::as_str) else {
            return unknown();
        };
        // Astra's audit (4 Dec): the last frames may not have reached the disk
        // before the session ended. What was written stays readable and the
        // tail is reported missing, instead of the whole session unknown.
        let lost_tail = if produced_bytes < recorded_produced && Self::tail_lost(&transcript, produced_bytes) {
            recorded_produced - produced_bytes
        } else {
            0
        };
        if (produced_bytes != recorded_produced && lost_tail == 0)
            || retained_from_offset.checked_add(data.len() as u64) != Some(produced_bytes)
        {
            return unknown();
        }
        if from_offset > recorded_produced {
            return Self::replay_refusal(ReplayStatus::AheadOfProduction, from_offset, recorded_produced, retained_from_offset);
        }
        if lost_tail == 0 {
            return Self::serve_written(from_offset, produced_bytes, retained_from_offset, data);
        }
        let mut result = Self::serve_written(from_offset.min(produced_bytes), produced_bytes, retained_from_offset, data);
        if !matches!(result.status, ReplayStatus::Exact | ReplayStatus::Gap) {
            return result;
        }
        result.requested_from_offset = from_offset;
        if from_offset > produced_bytes {
            result.data.clear();
            result.from_offset = Some(from_offset);
        }
        result.status = if from_offset == recorded_produced { ReplayStatus::Exact } else { ReplayStatus::Gap };
        result.to_offset = Some(recorded_produced);
        result.missing_bytes += recorded_produced - from_offset.max(produced_bytes);
        result.produced_bytes = recorded_produced;
        result
    }

    /// The transcript names a lost range that starts where its written bytes
    /// end and was never followed by a written frame.
    fn tail_lost(transcript: &Value, written_to: u64) -> bool {
        transcript["lostRanges"].as_array().and_then(|ranges| ranges.last()).is_some_and(|range| {
            range["toOffset"].is_null() && range["fromOffset"].as_u64() == Some(written_to)
        })
    }

    /// Serves the cursor space the transcript holds on disk.
    fn serve_written(from_offset: u64, produced_bytes: u64, retained_from_offset: u64, data: &str) -> ReplayResult {
        if from_offset > produced_bytes {
            return Self::replay_refusal(
                ReplayStatus::AheadOfProduction,
                from_offset,
                produced_bytes,
                retained_from_offset,
            );
        }
        if from_offset < retained_from_offset {
            return ReplayResult {
                status: ReplayStatus::Gap,
                requested_from_offset: from_offset,
                from_offset: Some(retained_from_offset),
                to_offset: Some(produced_bytes),
                data: data.to_owned(),
                missing_bytes: retained_from_offset - from_offset,
                produced_bytes,
                retained_from_offset,
            };
        }

        let slice_at = (from_offset - retained_from_offset) as usize;
        if slice_at > data.len() || !data.is_char_boundary(slice_at) {
            return Self::replay_refusal(
                ReplayStatus::UnalignedCursor,
                from_offset,
                produced_bytes,
                retained_from_offset,
            );
        }
        ReplayResult {
            status: ReplayStatus::Exact,
            requested_from_offset: from_offset,
            from_offset: Some(from_offset),
            to_offset: Some(produced_bytes),
            data: data[slice_at..].to_owned(),
            missing_bytes: 0,
            produced_bytes,
            retained_from_offset,
        }
    }

    pub(super) fn replay(&self, request: &Value) -> Value {
        let session_id = request
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let from_offset = request
            .get("fromOffset")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let max_bytes = request.get("maxBytes").and_then(Value::as_u64);
        let Ok(state) = self.state.lock() else {
            return failure("codevalanche_pty_start_failed");
        };
        if let Some(session) = state.sessions.get(session_id) {
            let resolved = match session.runtime.lock() {
                Ok(runtime) => match max_bytes {
                    Some(max_bytes) => runtime.replay.resolve_bounded(from_offset, max_bytes),
                    None => runtime.replay.resolve(from_offset),
                },
                Err(_) => ReplayLog::unknown_session(from_offset),
            };
            return json!({ "ok": true, "replay": resolved.to_value() });
        }
        if max_bytes.is_some() {
            return json!({ "ok": true, "replay": ReplayLog::unknown_session(from_offset).to_value() });
        }
        let ended = state
            .ended
            .iter()
            .find(|record| record.get("sessionId").and_then(Value::as_str) == Some(session_id))
            .cloned();
        drop(state);
        let resolved = self.replay_ended(ended.as_ref(), session_id, from_offset);
        json!({ "ok": true, "replay": resolved.to_value() })
    }
}
