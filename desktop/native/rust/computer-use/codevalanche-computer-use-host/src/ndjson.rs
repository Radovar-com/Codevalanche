use std::io::{self, BufRead, Write};

use codevalanche_computer_use_protocol::{
    validate_protocol_version, ComputerUseError, ComputerUseErrorCode, ComputerUseRequest,
    ComputerUseResponse, RequestEnvelope, ResponseEnvelope, HOST_EVENT_REQUEST_ID,
    PROTOCOL_VERSION,
};

use crate::{ComputerUseBackend, ComputerUseHost};

// Sixteen 100000-byte Type/SetValue actions can expand to about 9.6 MB
// when JSON escapes control characters. Keep those valid batches supported.
const MAX_REQUEST_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Shared by the library readers and the binary's Windows lifecycle reader.
/// Bound allocation before parsing, including when the peer never sends '\n'.
pub fn read_request_line(reader: &mut impl BufRead) -> io::Result<Option<String>> {
    let mut line = String::new();
    let count = std::io::Read::take(reader, (MAX_REQUEST_FRAME_BYTES + 1) as u64)
        .read_line(&mut line)?;
    if line.len() > MAX_REQUEST_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "computer_use_request_frame_too_large",
        ));
    }
    // read_line preserves the existing final-frame-at-EOF behavior.
    Ok((count != 0).then_some(line))
}

pub fn run_ndjson<R, W, B>(
    mut reader: R,
    mut writer: W,
    host: &mut ComputerUseHost<B>,
) -> io::Result<()>
where
    R: BufRead,
    W: Write,
    B: ComputerUseBackend,
{
    while let Some(line) = read_request_line(&mut reader)? {
        let (request_id, response, shutdown) = match serde_json::from_str::<RequestEnvelope>(&line)
        {
            Ok(envelope) => {
                let request_id = envelope.request_id.clone();
                match dispatch_request(host, envelope) {
                    Ok((response, shutdown)) => (request_id, response, shutdown),
                    Err(error) => (request_id, ComputerUseResponse::Error { error }, false),
                }
            }
            Err(_) => (
                "invalid-request".to_owned(),
                ComputerUseResponse::Error {
                    error: ComputerUseError::new(
                        ComputerUseErrorCode::RequestInvalid,
                        "Computer Use received malformed JSON.",
                        false,
                    ),
                },
                false,
            ),
        };
        write_host_events(&mut writer, host)?;
        let envelope = ResponseEnvelope {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id,
            response,
        };
        serde_json::to_writer(&mut writer, &envelope).map_err(io::Error::other)?;
        writer.write_all(b"\n")?;
        writer.flush()?;
        if shutdown {
            break;
        }
    }
    Ok(())
}

pub fn run_ndjson_with_emergency_stop<R, W, B>(
    mut reader: R,
    mut writer: W,
    host: &mut ComputerUseHost<B>,
) -> io::Result<()>
where
    R: BufRead + Send + 'static,
    W: Write,
    B: ComputerUseBackend,
{
    let (sender, receiver) = std::sync::mpsc::sync_channel(16);
    std::thread::spawn(move || {
        loop {
            let line = match read_request_line(&mut reader) {
                Ok(Some(line)) => Ok(line),
                Ok(None) => break,
                Err(error) => Err(error),
            };
            let failed = line.is_err();
            if sender.send(line).is_err() || failed {
                break;
            }
        }
    });
    loop {
        if host.poll_emergency_stop() {
            write_host_events(&mut writer, host)?;
        }
        match receiver.recv_timeout(std::time::Duration::from_millis(40)) {
            Ok(Ok(line)) => {
                let shutdown = write_ndjson_response(&line, &mut writer, host)?;
                write_host_events(&mut writer, host)?;
                if shutdown {
                    break;
                }
            }
            Ok(Err(error)) => return Err(error),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if host.poll_emergency_stop() {
                    write_host_events(&mut writer, host)?;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(())
}

/// Write every event the host raised on its own as one NDJSON line each, under
/// `HOST_EVENT_REQUEST_ID` so the desktop never mistakes one for a reply.
pub fn write_host_events<W: Write, B: ComputerUseBackend>(
    writer: &mut W,
    host: &mut ComputerUseHost<B>,
) -> io::Result<()> {
    for response in host.take_host_events() {
        let envelope = ResponseEnvelope {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id: HOST_EVENT_REQUEST_ID.to_owned(),
            response,
        };
        serde_json::to_writer(&mut *writer, &envelope).map_err(io::Error::other)?;
        writer.write_all(b"\n")?;
    }
    writer.flush()
}

fn write_ndjson_response<W: Write, B: ComputerUseBackend>(
    line: &str,
    writer: &mut W,
    host: &mut ComputerUseHost<B>,
) -> io::Result<bool> {
    let (request_id, response, shutdown) = match serde_json::from_str::<RequestEnvelope>(line) {
        Ok(envelope) => {
            let request_id = envelope.request_id.clone();
            match dispatch_request(host, envelope) {
                Ok((response, shutdown)) => (request_id, response, shutdown),
                Err(error) => (request_id, ComputerUseResponse::Error { error }, false),
            }
        }
        Err(_) => (
            "invalid-request".to_owned(),
            ComputerUseResponse::Error {
                error: ComputerUseError::new(
                    ComputerUseErrorCode::RequestInvalid,
                    "Computer Use received malformed JSON.",
                    false,
                ),
            },
            false,
        ),
    };
    let envelope = ResponseEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id,
        response,
    };
    // Recovery may have finalized the old owner while admitting this request.
    // Publish that withdrawal before a new SessionStarted can become visible.
    write_host_events(writer, host)?;
    serde_json::to_writer(&mut *writer, &envelope).map_err(io::Error::other)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(shutdown)
}

fn dispatch_request<B: ComputerUseBackend>(
    host: &mut ComputerUseHost<B>,
    envelope: RequestEnvelope,
) -> Result<(ComputerUseResponse, bool), ComputerUseError> {
    validate_protocol_version(&envelope.protocol_version)?;
    envelope.request.validate()?;
    match &envelope.request {
        ComputerUseRequest::Observe { session_id, .. }
        | ComputerUseRequest::Act { session_id, .. } => {
            host.assert_session_owner(session_id, &envelope.run_id, &envelope.turn_id)?;
        }
        ComputerUseRequest::StopSession { session_id, .. } => {
            // The trusted runtime management path alone constructs this pair;
            // its tool-facing port rejects either reserved identity. It may
            // release a session, never observe or act as its owner.
            if envelope.run_id != "codevalanche-settings"
                || envelope.turn_id != "codevalanche-settings"
            {
                host.assert_session_owner(session_id, &envelope.run_id, &envelope.turn_id)?;
            }
        }
        _ => {}
    }
    let response = match envelope.request {
        ComputerUseRequest::Hello => ComputerUseResponse::Hello {
            capabilities: host.capabilities()?,
        },
        ComputerUseRequest::ListApps => ComputerUseResponse::Apps {
            apps: host.list_apps()?,
        },
        ComputerUseRequest::ListRules => ComputerUseResponse::Rules {
            rules: host.list_rules(),
        },
        ComputerUseRequest::UpsertRule { rule } => {
            let previous: Vec<_> = host.sessions.keys().cloned().collect();
            let rule = host.upsert_rule(rule)?;
            ComputerUseResponse::RuleUpdated {
                rule,
                active_session_ids: host.sessions.keys().cloned().collect(),
                invalidated_session_ids: previous
                    .into_iter()
                    .filter(|id| !host.sessions.contains_key(id))
                    .collect(),
            }
        }
        ComputerUseRequest::RevokeRule {
            grant_id,
            revoked_at_ms,
        } => {
            let previous: Vec<_> = host.sessions.keys().cloned().collect();
            host.revoke_rule(&grant_id, revoked_at_ms)?;
            ComputerUseResponse::RuleRevoked {
                grant_id,
                active_session_ids: host.sessions.keys().cloned().collect(),
                invalidated_session_ids: previous
                    .into_iter()
                    .filter(|id| !host.sessions.contains_key(id))
                    .collect(),
            }
        }
        ComputerUseRequest::ListWindows { app_id } => ComputerUseResponse::Windows {
            windows: host.list_windows(app_id.as_deref())?,
        },
        ComputerUseRequest::LaunchApp { app_id } => {
            host.request_effect(&envelope.run_id, &envelope.turn_id, |host| {
                host.launch_app(&app_id)
            })?;
            ComputerUseResponse::AppLaunched { app_id }
        }
        ComputerUseRequest::OpenApp { name } => ComputerUseResponse::AppOpened {
            name: host.request_effect(&envelope.run_id, &envelope.turn_id, |host| {
                host.open_app(&name)
            })?,
        },
        ComputerUseRequest::BeginSession {
            app_id,
            window_id,
            grant_id,
            full_access,
        } => ComputerUseResponse::SessionStarted {
            session: host.begin_session_with_access(
                &envelope.run_id,
                &envelope.turn_id,
                &app_id,
                &window_id,
                &grant_id,
                full_access,
            )?,
        },
        ComputerUseRequest::Observe {
            session_id,
            include_screenshot,
            include_accessibility,
        } => {
            let mut observation = host.observe(&session_id)?;
            if !include_screenshot {
                observation.screenshot = None;
            }
            if !include_accessibility {
                observation.accessibility = None;
            }
            ComputerUseResponse::Observation { observation }
        }
        ComputerUseRequest::Act {
            session_id,
            target_id,
            observation_id,
            actions,
        } => ComputerUseResponse::ActionCompleted {
            observation: host
                .act(&session_id, &target_id, &observation_id, actions)?
                .observation,
        },
        ComputerUseRequest::StopSession { session_id, reason } => {
            host.stop_session(&session_id, reason)?;
            ComputerUseResponse::SessionStopped { session_id, reason }
        }
        ComputerUseRequest::Shutdown => {
            host.try_shutdown()?;
            return Ok((ComputerUseResponse::Shutdown, true));
        }
    };
    Ok((response, false))
}
