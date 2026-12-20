//! Process-backed ACP actor using the existing native codec and offered options.
use super::{controls::*, *};
use codevalanche_acp_client::{AcpClient, AcpEvent, PermissionDecision};
use codevalanche_agent_process::{AgentProcess, ProcessEvent};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};
pub struct AcpRun {
    pub helper: PathBuf,
    pub args: Vec<String>,
    pub initialize: Value,
    pub session: Value,
    pub prompt: Value,
}
/// n10 NATIV / B2-stop4: what must match for a later turn of the same
/// conversation to go into the held CLI. The session to load is compared by
/// the runtime with the held session.
#[derive(PartialEq, Eq)]
pub struct AcpReuseKey {
    helper: PathBuf,
    args: Vec<String>,
    initialize: Value,
    session: Value,
}
impl AcpRun {
    pub fn reuse_key(&self) -> AcpReuseKey {
        let mut session = self.session.clone();
        if let Some(fields) = session.as_object_mut() {
            fields.remove("sessionId");
        }
        AcpReuseKey { helper: self.helper.clone(), args: self.args.clone(), initialize: self.initialize.clone(), session }
    }
    pub fn resumed_session(&self) -> Option<&str> {
        self.session["sessionId"].as_str()
    }
}
fn write(process: &mut AgentProcess, frame: &Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(frame).map_err(|_| "acp_invalid_frame")?;
    bytes.push(b'\n');
    process.write(&bytes).map_err(|_| "acp_stdin_closed".into())
}
/// n10 NATIV / B2-stop4: writes the next turn's `session/prompt` into the held
/// session, under the adopting run's authority and prompt fence, as the CLI
/// takes the next message. Returns the adopting run's resources.
fn take_turn(
    process: &mut AgentProcess,
    client: &mut AcpClient,
    session_id: &Value,
    turn: super::TurnHandoff,
) -> Result<ActorResources, String> {
    if !session_id.is_string() || process.child_exit_code().is_some() {
        return Err("acp_held_session_gone".into());
    }
    turn.resources.assert_current().map_err(|e| e.code)?;
    let _guard = turn.authority.transfer().map_err(|e| e.code)?;
    turn.resources.model.assert_current().map_err(|e| e.code)?;
    let _sending = turn.resources.model.hold_prompt().map_err(|e| e.code)?;
    let mut params = turn.prompt;
    params["sessionId"] = session_id.clone();
    let frame = client.request("session/prompt", params).map_err(|e| e.code)?;
    write(process, &frame).map_err(|_| "acp_held_session_gone".to_owned())?;
    Ok(turn.resources)
}
pub fn spawn(resources: ActorResources, config: AcpRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut resources = resources;
        // B2-stop4: the runs that handed their turn on stay alive with the CLI.
        let mut handed_over: Vec<ActorResources> = Vec::new();
        let mut closure = true;
        let result = (|| -> Result<(), String> {
            resources.assert_current().map_err(|e| e.code)?;
            let launch = resources
                .model
                .launch_material(&config.args)
                .map_err(|e| e.code)?
                .into_launch(config.helper);
            // n10 NATIV / B2-stop2: an ACP session's Stop is its own
            // `session/cancel`; the runner ends the Job only on close. A
            // session the app does not keep is closed by this actor after the
            // cancel, never by the runner at Stop, which raced the cancel.
            let owned = resources.sink.retain_idle_process();
            let runner = inbox.runner_deferring_stop(resources.runner.clone());
            let mut process =
                super::started(&mut closure, resources.spawn_process(launch, runner))
                    .map_err(|e| { super::spawn_failure_diagnostic(resources.sink.as_ref(), "acp", &e); "acp_spawn_failed" })?;
            let mut client = AcpClient::new();
            let mut requests: BTreeMap<String, (Value, Value)> = BTreeMap::new();
            let mut stage = 0;
            let mut session_id = Value::Null;
            let mut answer = String::new();
            let mut usage = None;
            let mut direct_exit_observed: Option<Instant> = None;
            let mut cancel_sent = false;
            let mut stages = vec![
                ("initialize", config.initialize),
                (
                    if config.session["sessionId"].is_string() {
                        "session/load"
                    } else {
                        "session/new"
                    },
                    config.session,
                ),
                ("session/prompt", config.prompt),
            ];
            let mut run_result;
            'turns: loop {
            run_result = (|| -> Result<(), String> {
                if stage == 0 {
                    let frame = client
                        .request_with_timeout(stages[0].0, stages[0].1.clone(), Duration::from_secs(15))
                        .map_err(|e| e.code)?;
                    write(&mut process, &frame)?;
                }
                loop {
                    if inbox.stop_requested() || inbox.retire_requested() {
                        if !cancel_sent {
                            cancel_sent = true;
                            let trace = inbox.stop_trace();
                            let frame = super::stop_id::acp_session_cancel(&session_id, trace.as_ref());
                            let sent = write(&mut process, &frame);
                            if let Some(trace) = trace {
                                if session_id.is_null() {
                                    trace.provider("acp", "session/cancel", "no_target");
                                } else {
                                    trace.written("acp", "session/cancel", sent.is_ok());
                                }
                            }
                        }
                        // n10 NATIV / B2-stop2: an owned session waits for the
                        // prompt to end as cancelled, then is held, as in its CLI.
                        if !owned || inbox.retire_requested() || session_id.is_null() {
                            // A short grace, as in the connection actor: the
                            // agent reads its cancel before this actor closes it.
                            if !session_id.is_null() {
                                let end = Instant::now() + Duration::from_millis(300);
                                while Instant::now() < end {
                                    if let Ok(ProcessEvent::Exit(_)) = process.recv_timeout(Duration::from_millis(20)) {
                                        break;
                                    }
                                }
                            }
                            break;
                        }
                    }
                    resources.assert_current().map_err(|e| e.code)?;
                    if process.child_exit_code().is_some() {
                        let observed = direct_exit_observed.get_or_insert_with(Instant::now);
                        if observed.elapsed() >= Duration::from_secs(2) { return Err("acp_child_exited".into()); }
                    }
                    while let Ok(message) = inbox.commands.try_recv() {
                        match message.command {
                            ControlCommand::Respond { id, result, .. } => {
                                let key = id.to_string();
                                let Some((native_id, params)) = requests.get(&key) else {
                                    let _ = message.reply.try_send(ControlReply::Refused(
                                        "native_request_not_pending".into(),
                                    ));
                                    continue;
                                };
                                let decision = match result["decision"].as_str() {
                                    Some("allow_once") => PermissionDecision::AllowOnce,
                                    Some("allow_session") => PermissionDecision::AllowSession,
                                    _ => PermissionDecision::Deny,
                                };
                                let frame = codevalanche_acp_client::build_permission_response(
                                    native_id, params, decision,
                                )
                                .map_err(|e| e.code)?;
                                resources
                                    .sink
                                    .commit(json!({"kind":"decision","id":id,"result":result}))
                                    .map_err(|e| e.code)?;
                                write(&mut process, &frame)?;
                                requests.remove(&key);
                                let _ = message.reply.try_send(ControlReply::Accepted);
                            }
                            _ => {
                                let _ = message.reply.try_send(ControlReply::NextTurn);
                            }
                        }
                    }
                    let mut events = client.expire_timeouts(Instant::now());
                    match process.recv_timeout(Duration::from_millis(10)){
                    Ok(ProcessEvent::Stdout(bytes))=>events.extend(client.feed(&bytes).map_err(|e|e.code)?),
                    Ok(ProcessEvent::Stderr(bytes))=>resources.sink.commit(json!({"kind":"stderr","text":codevalanche_agent_process::redaction::diagnostic(&String::from_utf8_lossy(&bytes))})).map_err(|e|e.code)?,
                    Ok(ProcessEvent::Exit(_))=>return Err("acp_child_exited".into()),Err(e)if e.kind()==std::io::ErrorKind::TimedOut=>{},Err(_)=>return Err("acp_child_failed".into())}
                    let mut finished = false;
                    for event in events {
                        match &event {
                            AcpEvent::SessionUpdate { params, .. } => {
                                if params["update"]["sessionUpdate"] == "agent_message_chunk" {
                                    if let Some(text) = params["update"]["content"]["text"].as_str()
                                    {
                                        answer.push_str(text);
                                    }
                                }
                            }
                            AcpEvent::PermissionRequest { id, params, .. } => {
                                resources
                                    .sink
                                    .commit(
                                        serde_json::to_value(&event)
                                            .map_err(|_| "acp_event_invalid")?,
                                    )
                                    .map_err(|e| e.code)?;
                                requests.insert(id.to_string(), (id.clone(), params.clone()));
                                continue;
                            }
                            AcpEvent::Response { id: rpc_id, method, result, .. }
                                if method == stages[stage].0 =>
                            {
                                if stage == 1 {
                                    session_id = result
                                        .get("sessionId")
                                        .cloned()
                                        .unwrap_or_else(|| stages[1].1["sessionId"].clone());
                                    if stages[1].0 == "session/load"
                                        && session_id != stages[1].1["sessionId"]
                                    {
                                        return Err("acp_session_resume_identity_mismatch".into());
                                    }
                                    let id = session_id
                                        .as_str()
                                        .filter(|s| !s.is_empty())
                                        .ok_or("acp_session_identity_missing")?;
                                    inbox.set_identity(NativeIdentity::Acp {
                                        session_id: id.into(),
                                    });
                                }
                                if stage == 2 {
                                    resources.sink.turn_input_accepted(&[session_id.as_str().unwrap_or(""), &rpc_id.to_string()]).map_err(|e| e.code)?;
                                    usage = result.get("usage").cloned();
                                    // The agent ended the turn as cancelled with no
                                    // Stop pressed here: that is what happened, not an
                                    // answer (as `acp_connection` already reports it).
                                    if !cancel_sent && result["stopReason"] == "cancelled" {
                                        return Err("acp_cancelled".into());
                                    }
                                    if !cancel_sent {
                                        inbox
                                            .completed_answer
                                            .store(true, std::sync::atomic::Ordering::Release);
                                    }
                                    finished = true;
                                } else if cancel_sent {
                                    // Stopped before the prompt went out: nothing more is sent.
                                    finished = true;
                                } else {
                                    stage += 1;
                                    let mut params = stages[stage].1.clone();
                                    // `managedGuard.send`: the prompt is written under the source's fence.
                                    let _sending = if stage == 2 { resources.model.hold_prompt().map_err(|e| e.code)? } else { crate::ports::PromptHold::none() };
                                    if stage == 2 {
                                        params["sessionId"] = session_id.clone();
                                    }
                                    let frame = if stage == 2 {
                                        client.request(stages[stage].0, params)
                                    } else {
                                        client.request_with_timeout(
                                            stages[stage].0,
                                            params,
                                            Duration::from_secs(15),
                                        )
                                    }
                                    .map_err(|e| e.code)?;
                                    write(&mut process, &frame)?;
                                }
                            }
                            AcpEvent::RequestFailed { error, .. } => {
                                return Err(error.code.clone())
                            }
                            AcpEvent::ErrorResponse { .. } => {
                                return Err("acp_request_refused".into())
                            }
                            _ => {}
                        }
                        resources
                            .sink
                            .commit(serde_json::to_value(event).map_err(|_| "acp_event_invalid")?)
                            .map_err(|e| e.code)?;
                    }
                    if finished {
                        break;
                    }
                }
                Ok(())
            })();
            if run_result.is_ok() && (inbox.completed_answer.load(std::sync::atomic::Ordering::Acquire) || owned && cancel_sent) {
                let stopped = cancel_sent && inbox.stop_requested();
                let mut held = super::owned_idle::hold_for_next_turn(&resources, &inbox, &mut process, ActorResult {
                    identity: inbox.identity(), answer: codevalanche_agent_process::redaction::diagnostic(&answer),
                    outcome: if stopped { ActorOutcome::Stopped } else { ActorOutcome::Completed }, usage: usage.clone(), context: None,
                });
                loop {
                    match held {
                        Ok(Some((turn, reply))) => match take_turn(&mut process, &mut client, &session_id, *turn) {
                            Ok(taken) => {
                                handed_over.push(std::mem::replace(&mut resources, taken));
                                inbox.adopted();
                                let _ = reply.try_send(ControlReply::Accepted);
                                answer.clear();
                                usage = None;
                                cancel_sent = false;
                                direct_exit_observed = None;
                                stages[2].1 = Value::Null;
                                continue 'turns;
                            }
                            Err(refused) => {
                                let _ = reply.try_send(ControlReply::Refused(refused.clone()));
                                // RV1 F1 (no-kill rule): a refused hand-off with a
                                // live CLI and session keeps it held for its run.
                                if refused != "acp_held_session_gone" && process.child_exit_code().is_none() {
                                    held = super::owned_idle::keep_holding(&resources, &inbox, &mut process);
                                    continue;
                                }
                                run_result = Err(refused);
                            }
                        },
                        Ok(None) => run_result = Ok(()),
                        Err(error) => run_result = Err(error),
                    }
                    break;
                }
            }
            break;
            }
            let tail = process
                .stop_and_drain()
                .map_err(|_| "acp_owned_cleanup_unconfirmed")?;
            closure = process.closure_confirmed();
            for event in tail {
                if let ProcessEvent::Stdout(bytes) = event {
                    if let Ok(events) = client.feed(&bytes) {
                        for event in events {
                            resources
                                .sink
                                .commit(
                                    serde_json::to_value(event).map_err(|_| "acp_event_invalid")?,
                                )
                                .map_err(|e| e.code)?;
                        }
                    }
                }
            }
            for event in client.fail_all("acp_closed") {
                resources
                    .sink
                    .commit(serde_json::to_value(event).map_err(|_| "acp_event_invalid")?)
                    .map_err(|e| e.code)?;
            }
            resources
                .sink
                .result(ActorResult {
                    identity: inbox.identity(),
                    answer: codevalanche_agent_process::redaction::diagnostic(&answer),
                    outcome: outcome(
                        &run_result,
                        inbox.stop_requested() || inbox.retire_requested(),
                    ),
                    usage,
                    context: None,
                })
                .map_err(|e| e.code)?;
            run_result
        })();
        inbox.closed();
        inbox.refuse_pending();
        let _ = done.send(ActorCompletion {
            closure_confirmed: closure,
            answered_at_stop: inbox.answered_at_stop(),
            failure: result.err(),
        });
    });
    RunningActor { handle, completion }
}
