use crate::scenario::{Mode, Scenario};
use crate::t404::{self, Barrier, Event};
use serde_json::{json, Value};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[path = "protocol_t414.rs"]
mod t414;
#[path = "protocol_hooks.rs"]
pub(crate) mod hooks;

pub const IDENTITY: &str = "CODEVALANCHE_PLAYLIST_MISSION_CLI_V1";
const NORMAL: &str = "MISSION_FIXTURE_OK";
const LONG_PREFIX: &str = "MISSION_FIXTURE_LONG:";
const LONG_BYTES: usize = 1024 * 1024;
const CHUNK_BYTES: usize = 16 * 1024;

pub enum Output {
    Frame(Value),
    Witness(String, Event),
    Malformed,
    Crash,
    Close,
}

struct ActiveTurn {
    id: String,
    pending: Option<(String, Mode)>,
    barrier: Option<Barrier>,
    t414_corrections: u32,
    /// `approval_expires`: when the CLI settles its pending request itself.
    expires_at: Option<Instant>,
}

pub struct Server {
    process_id: u32,
    thread_number: u64,
    turn_number: u64,
    thread_id: Option<String>,
    active: Option<ActiveTurn>,
    initialized: bool,
    quota_released: bool,
    quota_resets_at: u64,
    session_hook: Option<hooks::SessionHook>,
    workdir: PathBuf,
}

impl Server {
    pub fn new(process_id: u32) -> Self {
        Self {
            process_id,
            thread_number: 0,
            turn_number: 0,
            thread_id: None,
            active: None,
            initialized: false,
            quota_released: false,
            quota_resets_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs()
                + 12,
            session_hook: None,
            workdir: std::env::current_dir().unwrap_or_default(),
        }
    }

    /// What the launch declared: the session hook and the working folder.
    pub fn with_launch(mut self, session_hook: Option<hooks::SessionHook>, workdir: PathBuf) -> Self {
        self.session_hook = session_hook;
        self.workdir = workdir;
        self
    }

    /// `approval_expires`: the CLI withdraws its own request when its time is up.
    pub fn poll_timers(&mut self, now: Instant) -> Vec<Output> {
        let Some(turn) = self.active.as_ref() else { return vec![] };
        let (Some(expires_at), Some((request_id, _))) = (turn.expires_at, turn.pending.as_ref()) else {
            return vec![];
        };
        if now < expires_at {
            return vec![];
        }
        let resolved = json!({"method": "serverRequest/resolved",
            "params": {"threadId": self.thread_id, "requestId": request_id}});
        let mut frames = vec![Output::Frame(resolved)];
        frames.extend(self.finish("MISSION_FIXTURE_REQUEST_EXPIRED".to_owned()));
        frames
    }

    pub fn set_quota_released(&mut self, released: bool) {
        self.quota_released = released;
    }

    pub fn poll_barrier(&mut self, directory: &Path, scenario_id: &str) -> io::Result<Vec<Output>> {
        let Some(turn) = self.active.as_ref() else {
            return Ok(vec![]);
        };
        let Some(barrier) = turn.barrier else {
            return Ok(vec![]);
        };
        if !barrier.released(directory, scenario_id)? {
            return Ok(vec![]);
        }
        let turn_id = turn.id.clone();
        let text = match barrier {
            Barrier::Coordinator => "MISSION_FIXTURE_DELEGATED".to_owned(),
            Barrier::Worker(slot) => t404::worker_result(scenario_id, slot),
        };
        let mut frames = self.finish(text);
        frames.push(Output::Witness(turn_id, Event::Completed(barrier)));
        Ok(frames)
    }

    fn rate_limits(&self) -> Value {
        json!({"limitId": "codex", "planType": "plus", "rateLimitReachedType": null,
            "primary": {"usedPercent": if self.quota_released { 0 } else { 100 },
                "windowDurationMins": 300, "resetsAt": self.quota_resets_at},
            "secondary": {"usedPercent": 12, "windowDurationMins": 10_080, "resetsAt": null}
        })
    }

    pub fn handle(&mut self, frame: &Value, scenario: &Scenario) -> Vec<Output> {
        let id = &frame["id"];
        let Some(method) = frame["method"].as_str() else {
            return self.resolve_native_request(frame);
        };
        if !id.is_string() && !id.is_number() {
            return vec![];
        }
        let params = &frame["params"];
        match method {
            "initialize" => {
                self.initialized = true;
                reply(id, json!({"userAgent": IDENTITY}))
            }
            _ if !self.initialized => error(id, -32002, "fixture is not initialized"),
            "config/read" => reply(
                id,
                json!({"config": {
                    "approval_policy": "on-request", "approvals_reviewer": "user"
                }}),
            ),
            "account/read" => reply(id, json!({"account": null, "requiresOpenaiAuth": false})),
            "account/rateLimits/read" if scenario.scenario_id == "T407" => {
                reply(id, json!({"rateLimits": self.rate_limits()}))
            }
            // Workers of the Coordinator run on Full (`:danger-full-access`).
            "permissionProfile/list" => reply(
                id,
                json!({"data": [{"id": ":read-only", "allowed": true, "description": null},
                    {"id": ":danger-full-access", "allowed": true, "description": null}],
                    "nextCursor": null}),
            ),
            "hooks/list" => reply(id, hooks::hooks_list(self.session_hook.as_ref(), params)),
            "thread/start" | "thread/fork" | "thread/resume" => {
                if self.active.is_some() {
                    return error(id, -32000, "fixture already has an active turn");
                }
                let thread_id = if method == "thread/resume" {
                    let Some(prior) = params["threadId"]
                        .as_str()
                        .filter(|value| !value.is_empty())
                    else {
                        return error(id, -32602, "fixture requires a thread id to resume");
                    };
                    prior.to_owned()
                } else {
                    self.thread_number += 1;
                    format!(
                        "mission-fixture-thread-{}-{}",
                        self.process_id, self.thread_number
                    )
                };
                self.thread_id = Some(thread_id.clone());
                reply(
                    id,
                    json!({
                        "thread": {"id": thread_id}, "approvalPolicy": "on-request", "approvalsReviewer": "user",
                        "activePermissionProfile": {"id": params["permissions"]},
                    }),
                )
            }
            "turn/start" => self.start_turn(id, params, scenario),
            "turn/steer" => {
                if let Some(turn) = self.live_turn(params, "expectedTurnId") {
                    let mut frames = reply(id, json!({"turnId": turn.id}));
                    if scenario.scenario_id == "T414" {
                        frames.extend(self.t414_steer(params));
                    }
                    frames
                } else {
                    error(id, -32000, "fixture has no matching live turn")
                }
            }
            "turn/interrupt" => {
                if self.live_turn(params, "turnId").is_none() {
                    return error(id, -32000, "fixture has no matching live turn");
                }
                self.active = None;
                let mut frames = reply(id, json!({}));
                frames.push(Output::Close);
                frames
            }
            _ => error(id, -32601, "method is outside the mission fixture protocol"),
        }
    }

    fn live_turn(&self, params: &Value, turn_key: &str) -> Option<&ActiveTurn> {
        let thread = self.thread_id.as_deref()?;
        self.active.as_ref().filter(|turn| {
            params["threadId"].as_str() == Some(thread)
                && params[turn_key].as_str() == Some(turn.id.as_str())
        })
    }

    fn start_turn(&mut self, id: &Value, params: &Value, scenario: &Scenario) -> Vec<Output> {
        let Some(thread) = self.thread_id.as_deref() else {
            return error(id, -32000, "fixture has no open thread");
        };
        if params["threadId"].as_str() != Some(thread) || self.active.is_some() {
            return error(id, -32000, "fixture cannot start a turn for this thread");
        }
        self.turn_number += 1;
        let turn = format!(
            "mission-fixture-turn-{}-{}",
            self.process_id, self.turn_number
        );
        let mut frames = reply(id, json!({"turn": {"id": turn}}));
        self.active = Some(ActiveTurn {
            id: turn.clone(),
            pending: None,
            barrier: None,
            t414_corrections: 0,
            expires_at: None,
        });
        if scenario.scenario_id == t404::SCENARIO_ID {
            if let Some(markers) = t404::wake_markers(&params["input"]) {
                frames.push(Output::Witness(turn, Event::Wake(markers)));
                frames.extend(self.finish(NORMAL.to_owned()));
                return frames;
            }
        }
        let mode = scenario.mode_for(&params["input"]);
        let rule = scenario.rule_for(&params["input"]);
        match mode {
            Mode::Normal => frames.extend(self.finish(NORMAL.to_owned())),
            Mode::Reply => {
                let text = rule.and_then(|rule| rule.text.clone()).unwrap_or_else(|| NORMAL.to_owned());
                frames.extend(self.finish(text));
            }
            Mode::CorrectReply | Mode::VerifyRead => {
                let Some((tool, arguments)) = hooks::coordinator_call(mode, rule) else {
                    frames.extend(self.finish("MISSION_FIXTURE_HOOK_WITHOUT_RULE".to_owned()));
                    return frames;
                };
                let request_id = format!("mission-fixture-request/{turn}");
                frames.push(Output::Frame(json!({
                    "id": request_id, "method": "item/tool/call",
                    "params": {
                        "threadId": thread, "turnId": turn, "callId": format!("mission-fixture-call/{turn}"),
                        "tool": tool, "arguments": arguments,
                    }
                })));
                self.active.as_mut().unwrap().pending = Some((request_id, mode));
            }
            Mode::WriteFile | Mode::WritePdfVerify => {
                match hooks::write_worker_file(&self.workdir, mode, rule, &turn) {
                    Ok((path, created, attempt)) => {
                        let name = Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                        let thread = thread.to_owned();
                        frames.push(Output::Frame(hooks::file_change(&thread, &turn, &path, created)));
                        frames.extend(self.finish(hooks::worker_answer(mode, &name, attempt)));
                    }
                    Err(_) => {
                        let thread = thread.to_owned();
                        self.active = None;
                        frames.push(Output::Frame(json!({"method": "turn/completed", "params": {
                            "threadId": thread, "turn": {"id": turn, "status": "failed",
                                "error": {"message": "MISSION_FIXTURE_WRITE_FAILED"}}}})));
                    }
                }
            }
            Mode::Correction => {
                if let Some((request_id, request)) =
                    t414::correction_request(params, thread, &turn, scenario)
                {
                    self.active.as_mut().unwrap().pending = Some((request_id, mode));
                    frames.push(Output::Frame(request));
                } else {
                    frames.extend(self.finish(NORMAL.to_owned()));
                }
            }
            Mode::Silent if scenario.scenario_id == "T414" => {
                frames.push(Output::Frame(json!({
                    "method": "turn/started",
                    "params": {"threadId": thread, "turn": {"id": turn, "status": "inProgress"}}
                })));
            }
            Mode::Silent => {}
            Mode::Crash => frames.push(Output::Crash),
            Mode::CrashMidTurn => {
                frames.push(Output::Frame(json!({
                    "method": "item/agentMessage/delta",
                    "params": {"threadId": thread, "turnId": turn,
                        "itemId": format!("{turn}-answer"), "delta": "QA_T802_PARTIAL"}
                })));
                frames.push(Output::Crash);
            }
            Mode::QuotaLimit if self.quota_released => {
                frames.extend(self.finish("MISSION_FIXTURE_QUOTA_RESUMED".to_owned()));
            }
            Mode::QuotaLimit => {
                let cause = json!({"message": "Fixture Codex usage limit reached.",
                    "codexErrorInfo": "usageLimitExceeded", "additionalDetails": null});
                frames.push(Output::Frame(
                    json!({"method": "account/rateLimits/updated",
                    "params": {"rateLimits": self.rate_limits()}}),
                ));
                frames.push(Output::Frame(json!({"method": "error", "params": {
                    "threadId": thread, "turnId": turn, "willRetry": false, "error": cause
                }})));
                frames.push(Output::Frame(
                    json!({"method": "turn/completed", "params": {
                        "threadId": thread, "turn": {"id": turn, "status": "failed", "error": cause}
                    }}),
                ));
                self.active = None;
            }
            Mode::Long => {
                let mut text = LONG_PREFIX.to_owned();
                text.push_str(&"x".repeat(LONG_BYTES - text.len()));
                frames.extend(self.finish(text));
            }
            Mode::InvalidJson => {
                frames.push(Output::Malformed);
                frames.extend(self.finish(NORMAL.to_owned()));
            }
            Mode::Delegate | Mode::DelegateHold => {
                let request_id = format!("mission-fixture-request/{turn}");
                frames.push(Output::Frame(json!({
                    "id": request_id, "method": "item/tool/call",
                    "params": {
                        "threadId": thread, "turnId": turn, "callId": format!("mission-fixture-call/{turn}"),
                        "tool": "missions_start_agents", "arguments": {"agents": scenario.workers},
                    }
                })));
                self.active.as_mut().unwrap().pending = Some((request_id, mode));
            }
            Mode::BarrierWorker => {
                let Some(slot) = t404::worker_slot(&params["input"], &scenario.scenario_id) else {
                    self.active = None;
                    return error(id, -32602, "mission fixture requires one declared worker slot");
                };
                frames.push(self.hold(Barrier::Worker(slot)));
            }
            Mode::Approval | Mode::Question | Mode::ApprovalExpires => {
                let request_id = format!("mission-fixture-request/{turn}");
                // These are protocol data for the UI. The fixture never runs the requested command.
                let request = if mode != Mode::Question {
                    json!({
                        "id": request_id, "method": "item/commandExecution/requestApproval",
                        "params": {"threadId": thread, "turnId": turn, "itemId": "fixture-command",
                            "command": "git status", "cwd": params["cwd"]}
                    })
                } else {
                    json!({
                        "id": request_id, "method": "item/tool/requestUserInput",
                        "params": {"threadId": thread, "turnId": turn, "itemId": "fixture-question",
                            "questions": [{"id": "choice", "header": "QA", "question": "Pick a fixture option",
                                "options": [{"label": "One"}, {"label": "Two"}]}]}
                    })
                };
                let active = self.active.as_mut().unwrap();
                active.pending = Some((request_id, mode));
                if mode == Mode::ApprovalExpires {
                    let after = rule.and_then(|rule| rule.expire_after_ms).unwrap_or(hooks::EXPIRE_DEFAULT_MS);
                    active.expires_at = Some(Instant::now() + Duration::from_millis(after));
                }
                frames.push(Output::Frame(request));
            }
        }
        frames
    }

    fn resolve_native_request(&mut self, frame: &Value) -> Vec<Output> {
        let Some((request, mode)) = self.active.as_ref().and_then(|turn| turn.pending.as_ref())
        else {
            return vec![];
        };
        if frame["id"].as_str() != Some(request.as_str())
            || (frame.get("result").is_none() && frame.get("error").is_none())
        {
            return vec![];
        }
        let answer = match mode {
            Mode::DelegateHold if frame["error"].is_null() && frame["result"]["success"] == true => {
                return vec![self.hold(Barrier::Coordinator)];
            }
            Mode::Delegate if frame["error"].is_null() && frame["result"]["success"] == true => {
                "MISSION_FIXTURE_DELEGATED"
            }
            Mode::Delegate | Mode::DelegateHold => {
                let turn = self.active.take().unwrap().id;
                return vec![Output::Frame(json!({
                    "method": "turn/completed",
                    "params": {"threadId": self.thread_id, "turn": {
                        "id": turn, "status": "failed",
                        "error": {"message": "MISSION_FIXTURE_DELEGATION_REFUSED"},
                    }}
                }))];
            }
            Mode::Correction => t414::correction_reply(frame),
            Mode::Approval | Mode::ApprovalExpires if frame["result"]["decision"] == "accept" => "MISSION_FIXTURE_APPROVED",
            Mode::Approval | Mode::ApprovalExpires => "MISSION_FIXTURE_APPROVAL_DECLINED",
            Mode::CorrectReply if hooks::tool_succeeded(frame) => "MISSION_FIXTURE_CORRECTED",
            Mode::CorrectReply => "MISSION_FIXTURE_CORRECTION_REFUSED",
            Mode::VerifyRead if hooks::tool_succeeded(frame) => "MISSION_FIXTURE_VERIFIED",
            Mode::VerifyRead => "MISSION_FIXTURE_VERIFY_REFUSED",
            Mode::Question if frame["result"]["answers"]["choice"]["answers"].is_array() => {
                "MISSION_FIXTURE_QUESTION_ANSWERED"
            }
            Mode::Question => "MISSION_FIXTURE_QUESTION_DECLINED",
            _ => unreachable!("mode has no pending native request"),
        };
        self.finish(answer.to_owned())
    }

    fn hold(&mut self, barrier: Barrier) -> Output {
        let turn = self.active.as_mut().unwrap();
        turn.pending = None;
        turn.barrier = Some(barrier);
        Output::Witness(turn.id.clone(), Event::Ready(barrier))
    }

    fn finish(&mut self, text: String) -> Vec<Output> {
        let thread = self.thread_id.as_deref().unwrap();
        let turn = self.active.take().unwrap().id;
        let item = format!("{turn}-answer");
        // All answers are generated ASCII, so each boundary is a UTF-8 boundary.
        let mut frames = Vec::new();
        for start in (0..text.len()).step_by(CHUNK_BYTES) {
            let delta = &text[start..(start + CHUNK_BYTES).min(text.len())];
            frames.push(Output::Frame(json!({
                "method": "item/agentMessage/delta",
                "params": {"threadId": thread, "turnId": turn, "itemId": item, "delta": delta}
            })));
        }
        frames.push(Output::Frame(json!({
            "method": "item/completed",
            "params": {"threadId": thread, "turnId": turn,
                "item": {"id": item, "type": "agentMessage", "text": text}}
        })));
        frames.push(Output::Frame(json!({
            "method": "turn/completed",
            "params": {"threadId": thread, "turn": {"id": turn, "status": "completed"}}
        })));
        frames
    }
}

fn reply(id: &Value, result: Value) -> Vec<Output> {
    vec![Output::Frame(json!({"id": id, "result": result}))]
}

fn error(id: &Value, code: i32, message: &str) -> Vec<Output> {
    vec![Output::Frame(
        json!({"id": id, "error": {"code": code, "message": message}}),
    )]
}

#[cfg(test)]
#[path = "protocol_tests.rs"]
mod tests;
