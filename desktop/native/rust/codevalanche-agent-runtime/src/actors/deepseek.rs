//! The existing hosted JavaScript harness remains the explicit third-party owner.
use super::{controls::*, *};
use codevalanche_deepseek_launcher::{HostedHarness, LaunchPlan};
use serde_json::Value;
use std::{sync::mpsc, time::Duration};
pub struct DeepseekRun {
    pub plan: LaunchPlan,
    pub run_id: String,
    pub requests: Vec<(String, Value)>,
    /// 27 Nov 2026: the app's tools (pages among them), on the bridge every
    /// ACP agent is given; `session/new` names its server. It lives as long
    /// as the run, so a call the harness makes finds this run.
    pub mcp: Option<super::mcp::McpOwner>,
}
pub fn spawn(resources: ActorResources, config: DeepseekRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut closure = true;
        let result = (|| -> Result<(), String> {
            resources.assert_current().map_err(|e| e.code)?;
            let runner = inbox.runner_with_owned_stop(resources.runner.clone(), resources.sink.retain_idle_process());
            let known_secrets = config
                .plan
                .child_environment()
                .get("DSH_MODEL_API_KEY")
                .filter(|s| !s.is_empty())
                .cloned()
                .into_iter()
                .collect::<Vec<_>>();
            let mut child = HostedHarness::spawn_with_helper_runner(
                config.plan,
                Some(&config.run_id),
                runner,
                resources.setup_gate(),
            )
            .map_err(|e| e.code)?;
            // In-process: a refused start ran nothing; a started harness is now owned.
            closure = false;
            let owned = resources.sink.retain_idle_process();
            let mut cancelled_turn = false;
            let mut run_result = (|| -> Result<(), String> {
                if config.requests.is_empty() {
                    return Err("deepseek_requests_missing".into());
                }
                let mut stage = 0usize;
                let mut session_id = Value::Null;
                let mut cancel_sent: Option<std::time::Instant> = None;
                // `managedGuard.send`: a first prompt is written under the source's fence.
                let _first = if config.requests[0].0 == "session/prompt" { resources.model.hold_prompt().map_err(|e| e.code)? } else { crate::ports::PromptHold::none() };
                child
                    .request(
                        &config.requests[0].0,
                        config.requests[0].1.clone(),
                        if config.requests[0].0 == "session/prompt" {
                            None
                        } else {
                            Some(Duration::from_secs(15))
                        },
                    )
                    .map_err(|e| e.code)?;
                let mut checks = super::idle_check::IdleCheck::default();
                loop {
                    if inbox.retire_requested() {
                        break;
                    }
                    if inbox.stop_requested() {
                        // n10 NATIV / B2-stop3 (native rule, no-kill rule):
                        // an owned session's Stop is its `session/cancel`;
                        // the prompt ends as cancelled and the agent stays.
                        if !owned || session_id.is_null() || stage + 1 != config.requests.len() {
                            break;
                        }
                        match cancel_sent {
                            None => {
                                let trace = inbox.stop_trace();
                                let frame = super::stop_id::acp_session_cancel(&session_id, trace.as_ref());
                                let sent = child.cancel_turn(&frame);
                                if let Some(trace) = trace {
                                    trace.written("deepseek", "session/cancel", sent.is_ok());
                                }
                                sent.map_err(|e| e.code)?;
                                cancel_sent = Some(std::time::Instant::now());
                            }
                            Some(at) if at.elapsed() >= Duration::from_secs(10) => break,
                            Some(_) => {}
                        }
                    }
                    checks.open_turn(&resources)?;
                    while let Ok(message) = inbox.commands.try_recv() {
                        checks.command(&resources, &message)?;
                        match message.command {
                            ControlCommand::Respond { id, result, .. } => {
                                resources.sink.commit(serde_json::json!({"kind":"decision","id":id,"result":result})).map_err(|e|e.code)?;
                                let answer = child
                                    .decide(&id, result["decision"].as_str().unwrap_or("deny"));
                                let _ = message.reply.try_send(match answer {
                                    Ok(()) => ControlReply::Accepted,
                                    Err(e) => ControlReply::Refused(e.code),
                                });
                            }
                            _ => {
                                let _ = message.reply.try_send(ControlReply::NextTurn);
                            }
                        }
                    }
                    let events = child.poll(Duration::from_millis(10)).map_err(|e| e.code)?;
                    let mut terminal = false;
                    for mut event in events {
                        if event["kind"] == "process_exit" {
                            return Err("deepseek_child_exited_before_result".into());
                        }
                        if event["kind"] == "error" {
                            let code = event["code"]
                                .as_str()
                                .unwrap_or("deepseek_native_request_failed")
                                .to_owned();
                            if let Some(error) = event.as_object_mut().and_then(|event| event.remove("error")) {
                                crate::runtime::agent_failure::tell(&*resources.sink, &error);
                            }
                            resources.sink.commit(event).map_err(|e| e.code)?;
                            return Err(code);
                        }
                        // A question for the person, or an answer the next request follows from.
                        if matches!(event["kind"].as_str(), Some("permission" | "result")) {
                            checks.now(&resources)?;
                        }
                        if event["kind"] == "result" && event["method"] == config.requests[stage].0
                        {
                            if config.requests[stage].0 == "session/new" {
                                session_id = event["result"]["sessionId"].clone();
                                let id = session_id
                                    .as_str()
                                    .filter(|s| !s.is_empty())
                                    .ok_or("deepseek_session_identity_missing")?;
                                inbox.set_identity(NativeIdentity::Deepseek {
                                    session_id: id.into(),
                                });
                            }
                            if event["method"] == "session/prompt" {
                                resources.sink.turn_input_accepted(&[session_id.as_str().unwrap_or(""), &event["id"].to_string()]).map_err(|e| e.code)?;
                            }
                            stage += 1;
                            if stage == config.requests.len() {
                                if cancel_sent.is_some() && event["result"]["stopReason"] == "cancelled" {
                                    resources.sink.commit(event.clone()).map_err(|e| e.code)?;
                                    cancelled_turn = true;
                                    terminal = true;
                                    break;
                                }
                                if child.assistant_text().trim().is_empty() {
                                    resources.sink.commit(event.clone()).map_err(|e| e.code)?;
                                    return Err("deepseek_harness_empty_result".into());
                                }
                                if event["result"]["stopReason"] == "cancelled" {
                                    resources.sink.commit(event.clone()).map_err(|e| e.code)?;
                                    return Err("deepseek_harness_cancelled".into());
                                }
                                terminal = true;
                                inbox.completed_answer.store(
                                    !child.assistant_text().trim().is_empty(),
                                    std::sync::atomic::Ordering::Release,
                                );
                            } else {
                                let (method, params) = &config.requests[stage];
                                let mut params = params.clone();
                                if method == "session/prompt" {
                                    params["sessionId"] = session_id.clone();
                                }
                                let _sending = if method == "session/prompt" { resources.model.hold_prompt().map_err(|e| e.code)? } else { crate::ports::PromptHold::none() };
                                child
                                    .request(
                                        method,
                                        params,
                                        if method == "session/prompt" {
                                            None
                                        } else {
                                            Some(Duration::from_secs(15))
                                        },
                                    )
                                    .map_err(|e| e.code)?;
                            }
                        }
                        resources.sink.commit(event).map_err(|e| e.code)?;
                    }
                    if terminal {
                        break;
                    }
                }
                Ok(())
            })();
            if run_result.is_ok() && !inbox.stop_requested() && !inbox.retire_requested() {
                let result = ActorResult {
                    identity: inbox.identity(),
                    answer: codevalanche_agent_process::redaction::owner(child.assistant_text().trim(), &known_secrets),
                    outcome: ActorOutcome::Completed, usage: None, context: None,
                };
                run_result = super::owned_idle::hold_with_poll(&resources, &inbox, result, |wait| {
                    child.poll(wait).is_ok_and(|events| !events.iter().any(|e| e["kind"] == "process_exit"))
                });
            } else if cancelled_turn && run_result.is_ok() && !inbox.retire_requested() {
                let result = ActorResult {
                    identity: inbox.identity(),
                    answer: codevalanche_agent_process::redaction::owner(child.assistant_text().trim(), &known_secrets),
                    outcome: ActorOutcome::Stopped, usage: None, context: None,
                };
                run_result = super::owned_idle::hold_with_poll(&resources, &inbox, result, |wait| {
                    child.poll(wait).is_ok_and(|events| !events.iter().any(|e| e["kind"] == "process_exit"))
                });
            }
            for event in child.close().map_err(|e| e.code)? {
                // The agent is closed: an answer to a question it still asked has
                // nowhere to go, so the person is not asked.
                if event["kind"] == "permission" {
                    continue;
                }
                resources.sink.commit(event).map_err(|e| e.code)?;
            }
            closure = child.closure_confirmed();
            resources
                .sink
                .result(ActorResult {
                    identity: inbox.identity(),
                    answer: codevalanche_agent_process::redaction::owner(
                        child.assistant_text().trim(),
                        &known_secrets,
                    ),
                    outcome: outcome(
                        &run_result,
                        inbox.stop_requested() || inbox.retire_requested(),
                    ),
                    usage: None,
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
