//! A provider's notice is evidence of a refusal, never an authorization.
//! The alternate stream is private until a matching, text-only assistant frame.
//! Do not wait for a result or let a delta bypass the normal model check.
use super::{redact_sessions, redaction, text, uuid, Collector};
use codevalanche_agent_durable_writer::evidence_fit::FRAME_BUDGET;
use serde_json::Value;

#[derive(Default)]
pub(super) struct Observation {
    replayed: bool,
    previous: Option<String>,
    pending: Option<Pending>,
    reply: Option<String>,
    refused: bool,
}

struct Pending {
    target: String,
    retracted: String,
    message: String,
    body: String,
    stage: Stage,
}

#[derive(Clone, Copy)]
enum Stage {
    Refusal,
    Stop,
    Start,
    Block,
    Text,
}

impl Pending {
    fn accept_stream(&mut self, e: &Value) -> bool {
        let event = &e["event"];
        let kind = text(&event["type"]);
        match self.stage {
            Stage::Refusal if kind == "message_delta" && event["delta"]["stop_reason"] == "refusal" => {
                self.stage = Stage::Stop;
            }
            Stage::Stop if kind == "message_stop" => self.stage = Stage::Start,
            Stage::Start if kind == "message_start" => {
                let message = &event["message"];
                let id = text(&message["id"]);
                if message["model"] != self.target || message["role"] != "assistant"
                    || !message["content"].as_array().is_some_and(Vec::is_empty)
                    || id.is_empty() || id.len() > 256
                {
                    return false;
                }
                self.message = id.into();
                self.stage = Stage::Block;
            }
            Stage::Block if kind == "content_block_start" && event["index"] == 0
                && event["content_block"]["type"] == "text"
                && event["content_block"]["text"] == "" => self.stage = Stage::Text,
            Stage::Text if kind == "content_block_delta" && event["index"] == 0
                && event["delta"]["type"] == "text_delta" => {
                let Some(delta) = event["delta"]["text"].as_str() else { return false };
                if self.body.len().saturating_add(delta.len()) > FRAME_BUDGET {
                    return false;
                }
                self.body.push_str(delta);
            }
            _ => return false,
        }
        true
    }

    fn confirms(&self, frame: &Value) -> bool {
        let message = &frame["message"];
        matches!(self.stage, Stage::Text)
            && !self.body.trim().is_empty()
            && message["id"] == self.message && message["model"] == self.target
            && message["role"] == "assistant"
            && message["content"].as_array().is_some_and(|blocks| blocks.len() == 1
                && blocks[0]["type"] == "text" && blocks[0]["text"] == self.body)
            && frame["supersedes"].as_array().is_some_and(|ids| ids.len() == 1 && ids[0] == self.retracted)
            && uuid(text(&frame["uuid"])) && frame["uuid"] != self.retracted
            && frame["isSynthetic"] != true && frame["is_error"] != true
            && frame["isReplay"] != true && frame["message"]["is_error"] != true
            && frame["error"].is_null() && message["error"].is_null()
            && frame["stop_reason"].is_null() && message["stop_reason"].is_null()
    }
}

impl Collector {
    /// Control requests are routed before normal projection. A refused stream
    /// may not ask the host to do anything, even in the same read as the notice.
    pub fn observing_refusal(&self) -> bool {
        self.observation.pending.is_some()
    }

    pub fn refused_stream_closed(&self) -> bool {
        self.observation.refused
    }

    pub(super) fn note_refusal_context(&mut self, frame: &Value) {
        if !matches!(text(&frame["type"]), "assistant" | "user" | "system")
            || self.options.get("expectedIdentity").is_none() || !self.owns_session_frame(frame)
        {
            return;
        }
        let observation = &mut self.observation;
        match text(&frame["type"]) {
            "system" if frame["subtype"] == "init" => {
                *observation = Observation::default();
            }
            "user" if frame["isSynthetic"] != true => {
                let sent = text(&self.options["refusalTurn"]);
                observation.replayed = uuid(sent) && frame["isReplay"] == true && frame["uuid"] == sent;
                observation.previous = None;
            }
            "assistant" => {
                observation.previous = frame["uuid"].as_str().filter(|id| {
                    uuid(id) && frame["message"]["role"] == "assistant" && frame["isSynthetic"] != true
                        && self.model.as_deref() == frame["message"]["model"].as_str()
                }).map(str::to_owned);
            }
            "system" if frame["subtype"] == "model_refusal_fallback"
                && frame["trigger"] == "refusal" && frame["direction"] == "retry"
                && frame["scope"] == "session" => {
                let Some(initial) = self.model.as_deref() else { return };
                let Some(target) = frame["fallback_model"].as_str() else { return };
                if initial == target || target.is_empty() || target.len() > 96
                    || frame["original_model"] != initial
                {
                    return;
                }
                let previous = observation.previous.take().unwrap_or_default();
                let eligible = observation.replayed && !previous.is_empty()
                    && frame["refused_user_message_uuid"] == self.options["refusalTurn"]
                    && frame["retracted_message_uuids"].as_array().is_some_and(|ids|
                        ids.len() == 1 && ids[0] == previous)
                    && self.options["requireEmptyToolInventory"] != true
                    && !self.malformed && frame["isSynthetic"] != true && self.failure.is_none() && self.model_failure.is_none()
                    && self.continuation.is_none() && self.native_background.is_empty();
                observation.pending = Some(Pending {
                    target: target.into(), retracted: if eligible { previous } else { String::new() },
                    message: String::new(), body: String::new(), stage: Stage::Refusal,
                });
            }
            _ => {}
        }
    }

    /// The normal verifier is authoritative. On aliases a second concrete model
    /// could otherwise pass its wildcard. Never feed that frame to the projector.
    pub(super) fn observe_refused_frame(&mut self, frame: &Value) {
        let Some(mut pending) = self.observation.pending.take() else { return };
        self.observation.refused = true;
        let same_session = self.owns_session_frame(frame) && frame["parent_tool_use_id"].is_null()
            && !self.malformed && frame["error"].is_null() && frame["is_error"] != true;
        let verified = self.verify(frame);
        if verified && self.options["requireEmptyToolInventory"] == true && !self.admit_restricted(frame) {
            return;
        }
        if same_session && verified && frame["type"] == "stream_event"
            && pending.accept_stream(frame) && (pending.message.is_empty() || pending.message != self.message_id)
        {
            self.observation.refused = false;
            self.observation.pending = Some(pending);
            return;
        }
        if same_session && frame["type"] == "assistant" && frame["message"]["model"] == pending.target {
            if verified {
                let initial = self.model.as_deref().unwrap_or("");
                self.fail_identity("claude_cli_executed_model_mismatch",
                    format!("Claude executed {} instead of {initial}.", pending.target));
            }
            if self.identity_failure["code"] == "claude_cli_executed_model_mismatch"
                && !pending.retracted.is_empty() && pending.confirms(frame)
            {
                let body = redaction::owner(&pending.body, &self.private_known);
                let safe = redact_sessions(&redaction::provider(&body), &self.known);
                if !safe.trim().is_empty()
                    && serde_json::to_string(&safe).is_ok_and(|value| value.len() <= FRAME_BUDGET) {
                    self.observation.reply = Some(safe);
                }
            }
        } else if verified {
            let code = "claude_cli_stream_identity_required";
            self.fail_identity(code, code.into());
        }
    }

    pub(super) fn observed_reply(&self) -> Option<&str> {
        self.observation.reply.as_deref()
    }
}
