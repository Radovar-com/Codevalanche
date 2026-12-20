//! The host side of a session: handshake, opening, the output pump, redaction and settlement.

use super::*;

impl PtyAuthorityImpl {
    pub(super) fn handshake(host: &mut HostProcess) -> Result<(), HostProcessError> {
        host.send(&json!({
            "type": "hello",
            "protocolVersion": PROTOCOL_VERSION,
            "client": CLIENT_NAME,
        }))?;
        let acknowledged = host.recv_expected(DEFAULT_REPLY_TIMEOUT, |frame| {
            matches!(
                frame.get("type").and_then(Value::as_str),
                Some("hello_ack") | Some("fatal")
            )
        })?;
        if acknowledged.get("type").and_then(Value::as_str) == Some("fatal") {
            return Err(HostProcessError::Exited);
        }
        if !acknowledged
            .get("capabilities")
            .and_then(Value::as_array)
            .is_some_and(|capabilities| {
                capabilities
                    .iter()
                    .any(|value| value.as_str() == Some(STARTUP_ORDERING_CAPABILITY))
            })
        {
            return Err(HostProcessError::StartupOrderingUnavailable);
        }
        Ok(())
    }

    pub(super) fn open_session(
        host: &mut HostProcess,
        plan: &SpawnPlan,
        shell_executable: &std::path::Path,
        cols: u16,
        rows: u16,
        env: &[(String, String)],
    ) -> Result<(String, u32), Value> {
        let open = json!({
            "type": "open",
            "id": 1,
            // The file `plan.invocation.executable` names on this computer.
            "command": shell_executable.to_string_lossy(),
            "args": plan.invocation.args,
            "cwd": plan.cwd,
            "cols": cols,
            "rows": rows,
            // EXACTLY the declared environment. The empty list means an EMPTY
            // child environment — never "inherit the host's".
            "env": env,
        });
        host.send(&open).map_err(host_failure)?;
        let answer = host
            .recv_expected(DEFAULT_REPLY_TIMEOUT, |frame| {
                matches!(
                    frame.get("type").and_then(Value::as_str),
                    Some("opened") | Some("error") | Some("fatal")
                )
            })
            .map_err(host_failure)?;
        match answer.get("type").and_then(Value::as_str) {
            Some("opened") => Ok((
                answer
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                answer.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32,
            )),
            _ => Err(failure("codevalanche_pty_start_failed")),
        }
    }

    /// Consumes the host's asynchronous frames for one session.
    pub(super) fn spawn_pump(
        &self,
        session_id: String,
        frames: HostFrameReceiver,
        runtime: Arc<Mutex<SessionRuntime>>,
    ) {
        let state = self.state.clone();
        let sink = self.config.frame_sink.clone();
        let transcripts = self.transcripts.clone();
        std::thread::spawn(move || {
            loop {
                match frames.recv() {
                    Ok(Ok(frame)) => {
                        if let Some(exit_code) = Self::handle_host_frame(
                            &session_id,
                            &runtime,
                            &transcripts,
                            &sink,
                            frame,
                        ) {
                            Self::finish_natural(
                                &session_id,
                                &runtime,
                                &state,
                                &transcripts,
                                &sink,
                                exit_code,
                            );
                            return;
                        }
                    }
                    Ok(Err(_)) | Err(_) => {
                        // EOF without an `exited` frame is still an ending. If
                        // it were ignored, a crashed host would remain live in
                        // the directory forever.
                        Self::finish_natural(
                            &session_id,
                            &runtime,
                            &state,
                            &transcripts,
                            &sink,
                            None,
                        );
                        return;
                    }
                }
            }
        });
    }

    /// Handles one native frame. The outer option says "the stream ended";
    /// the inner option is the process exit code, which may itself be absent.
    pub(super) fn handle_host_frame(
        session_id: &str,
        runtime: &Arc<Mutex<SessionRuntime>>,
        transcripts: &TranscriptJournal,
        sink: &FrameSink,
        frame: Value,
    ) -> Option<Option<i64>> {
        match frame.get("type").and_then(Value::as_str) {
            Some("output") => {
                let encoded = frame
                    .get("dataBase64")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
                    return None;
                };
                let dropped_before = frame
                    .get("droppedBefore")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                Self::publish(
                    session_id,
                    runtime,
                    transcripts,
                    sink,
                    &bytes,
                    dropped_before,
                );
                None
            }
            Some("exited") => Some(frame.get("exitCode").and_then(Value::as_i64)),
            Some("fatal") => Some(None),
            _ => None,
        }
    }

    fn finish_natural(
        session_id: &str,
        runtime: &Arc<Mutex<SessionRuntime>>,
        state: &Arc<Mutex<State>>,
        transcripts: &TranscriptJournal,
        sink: &FrameSink,
        exit_code: Option<i64>,
    ) {
        // State is the linearization point shared with close/shutdown. If a
        // user teardown removed the session first, that path owns settlement;
        // if natural exit removes it first, a later close observes `ended` and
        // cannot relabel the outcome.
        let Ok(mut state) = state.lock() else {
            return;
        };
        let Some(session) = state.sessions.remove(session_id) else {
            return;
        };
        let settlement = Self::settle(session_id, runtime, transcripts, exit_code, false);
        Self::record_ended(&mut state, session_id, &session);
        drop(state);
        // The child already exited; this collects the now-idle one-session host
        // and closes its kernel containment handles.
        Self::shutdown_session(&session, false);
        if let Some(settlement) = settlement {
            Self::emit_settlement(sink, settlement);
        }
    }

    /// Decodes native bytes and gates the resulting text on secret redaction.
    pub(super) fn publish(
        session_id: &str,
        runtime: &Arc<Mutex<SessionRuntime>>,
        transcripts: &TranscriptJournal,
        sink: &FrameSink,
        bytes: &[u8],
        dropped_before: u64,
    ) {
        let frame = {
            let Ok(mut runtime) = runtime.lock() else {
                return;
            };
            // Settlement closes the stream. A native output frame that was
            // already queued behind this lock must not reopen replay, append
            // after transcript finalization, or run through a freshly drained
            // streaming redactor state.
            if runtime.exit.is_some() {
                return;
            }
            let (mut text, mut source_bytes) = if dropped_before > 0 {
                runtime.dropped_bytes += dropped_before;
                runtime.dropped_chunks += 1;
                // Bytes on opposite sides of a native drop are not contiguous
                // and must never be combined into a fabricated character.
                decode_utf8(&mut runtime.utf8_pending, &[], true)
            } else {
                (String::new(), 0)
            };
            let (decoded, decoded_bytes) = decode_utf8(&mut runtime.utf8_pending, bytes, false);
            text.push_str(&decoded);
            source_bytes += decoded_bytes;
            let Some(redacted) = Self::redact_decoded(&mut runtime, &text, source_bytes) else {
                return;
            };
            Self::publish_redacted(session_id, &mut runtime, transcripts, redacted)
        };
        if let Some(frame) = frame {
            // Never call an injected sink while holding SessionRuntime: a
            // synchronous sink may re-enter replay/list.
            sink(frame);
        }
    }

    fn redact_decoded(
        runtime: &mut SessionRuntime,
        text: &str,
        source_bytes: u64,
    ) -> Option<RedactedChunk> {
        if text.is_empty() {
            return None;
        }
        match runtime.redactor.redact(text) {
            Ok(redacted) => Some(redacted),
            Err(RedactionUnavailable) => {
                // Fail closed and count original bytes, not the UTF-8 width of
                // replacement characters introduced during decoding.
                runtime.redaction_failed_bytes += source_bytes;
                runtime.dropped_bytes += source_bytes;
                runtime.dropped_chunks += 1;
                if runtime.redaction_notice_shown {
                    return None;
                }
                runtime.redaction_notice_shown = true;
                Some(RedactedChunk {
                    text: REDACTION_FAILED_NOTICE.to_owned(),
                    redacted_spans: 0,
                })
            }
        }
    }

    /// Commits text that has already passed the redaction boundary to every
    /// representation of the published stream. Keeping replay, the live frame,
    /// and the transcript in one operation prevents their cursor spaces from
    /// diverging when a streaming redactor releases its final held suffix.
    fn publish_redacted(
        session_id: &str,
        runtime: &mut SessionRuntime,
        transcripts: &TranscriptJournal,
        redacted: RedactedChunk,
    ) -> Option<Value> {
        if redacted.text.is_empty() {
            return None;
        }
        runtime.redacted_spans += redacted.redacted_spans;
        let placed = runtime.replay.append(&redacted.text);
        let produced = runtime.replay.produced_bytes;
        let drops = if runtime.dropped_bytes > 0 {
            json!({ "droppedBytes": runtime.dropped_bytes, "droppedChunks": runtime.dropped_chunks })
        } else {
            Value::Null
        };
        // The durable copy mirrors the PUBLISHED stream, so a transcript can
        // never contain a secret the screen did not show.
        transcripts.append(session_id, &redacted.text, produced);
        Some(json!({
            "type": "data",
            "sessionId": session_id,
            "data": redacted.text,
            "fromOffset": placed.start_offset,
            "toOffset": placed.end_offset,
            "drops": drops,
        }))
    }

    pub(super) fn settle(
        session_id: &str,
        runtime: &Arc<Mutex<SessionRuntime>>,
        transcripts: &TranscriptJournal,
        exit_code: Option<i64>,
        closed_by_user: bool,
    ) -> Option<Settlement> {
        let Ok(mut runtime) = runtime.lock() else {
            return None;
        };
        // A session the user already closed keeps its recorded outcome: a late
        // exit from a killed tree must not turn a close into a clean success.
        if runtime.exit.is_some() {
            return None;
        }
        // Flush the decoder through redaction before draining the redactor:
        // neither held suffix can receive any more native bytes after exit.
        let (text, source_bytes) = decode_utf8(&mut runtime.utf8_pending, &[], true);
        let mut tail = Self::redact_decoded(&mut runtime, &text, source_bytes).unwrap_or_default();
        if let Ok(drained) = runtime.redactor.drain() {
            tail.text.push_str(&drained.text);
            tail.redacted_spans += drained.redacted_spans;
        }
        let tail_frame = Self::publish_redacted(session_id, &mut runtime, transcripts, tail);
        let ended_at = now_iso();
        let closed_by_user = closed_by_user || runtime.closing_by_user;
        runtime.exit = Some(ExitRecord {
            ended_at: ended_at.clone(),
            exit_code,
            closed_by_user,
        });
        transcripts.close(session_id, &ended_at, exit_code, runtime.replay.produced_bytes, closed_by_user);
        let exit_frame = json!({
            "type": "exit",
            "sessionId": session_id,
            "exitCode": exit_code,
            "signal": Value::Null,
            "endedAt": ended_at,
            "closedByUser": closed_by_user,
            "totalDrops": {
                "droppedBytes": runtime.dropped_bytes,
                "droppedChunks": runtime.dropped_chunks,
            },
            "redactedSpans": runtime.redacted_spans,
            "nativeOperationResults": [],
            "redactionFailedBytes": runtime.redaction_failed_bytes,
        });
        Some(Settlement {
            tail_frame,
            exit_frame,
        })
    }

    pub(super) fn emit_settlement(sink: &FrameSink, settlement: Settlement) {
        if let Some(frame) = settlement.tail_frame {
            sink(frame);
        }
        sink(settlement.exit_frame);
    }
}
