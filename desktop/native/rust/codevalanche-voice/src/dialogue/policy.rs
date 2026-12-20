//! Decisions and authority derived only from the current utterance.
use super::util::*;
use super::Outcome;
use serde_json::{json, Value};
pub fn parse_decision(raw: &str) -> Outcome<Value> {
    let raw = trimmed(raw);
    let fence = re(r"^```(?:json)?\s*\n((?s:.*?))\n```$");
    let raw = fence
        .captures(raw)
        .and_then(|captures| captures.get(1))
        .map(|value| value.as_str())
        .unwrap_or(raw);
    let value: Value =
        serde_json::from_str(raw).map_err(|_| fail("voice_dialogue_answer_malformed", 422))?;
    let reply = text(&value, "reply");
    if !value.is_object()
        || trimmed(reply).is_empty()
        || utf16_len(reply) > 1000
        || !["none", "submit", "steer", "cancel"].contains(&js_string(&value["action"]).as_str())
    {
        return Err(fail("voice_dialogue_answer_malformed", 422));
    }
    Ok(json!({"reply":trimmed(reply),"action":value["action"]}))
}
pub fn is_explicit_work_stop(value: &str) -> bool {
    let value = folded(value);
    re(r"\b(?:stop|cancel|end|terminate|halt)\s+(?:(?:the|this|my)\s+)?(?:current\s+)?(?:(?:worker|agent|coding)\s+)?(?:work|worker|run|task|job|coding|agent)\b").is_match(&value)||re(r"\b(?:work|worker|run|task|job|coding|agent)\s+(?:should\s+)?(?:stop|cancel|end|terminate|halt)\b").is_match(&value)
}
pub fn authorize_action(
    proposed: &Value,
    original: &str,
    pending: Option<&Value>,
    target: Option<&str>,
    now_ms: i64,
) -> &'static str {
    let utterance = trimmed(original);
    if utterance.is_empty() || utterance.starts_with(['"', '\'', '“', '‘']) {
        return "none";
    }
    let folded = folded(utterance);
    let affirmative=re(r"^(?:yes|yeah|yep|confirm|confirmed|yes[,. ]+stop(?: the)? (?:work|worker|run|task)|confirm[,. ]+cancel(?: the)? (?:work|worker|run|task))[.! ]*$").is_match(&folded);
    if affirmative {
        if let Some(pending) = pending {
            let expires = chrono::DateTime::parse_from_rfc3339(text(pending, "expiresAt"))
                .ok()
                .map(|date| date.timestamp_millis());
            if target == Some(text(pending, "targetRunId"))
                && expires.is_some_and(|time| time > now_ms)
            {
                return "cancel";
            }
        }
    }
    if proposed == "cancel" {
        return if target.is_some_and(|id| !id.is_empty())
            && !re(r"\b(?:do not|don't|never|without)\b|\?").is_match(&folded)
            && is_explicit_work_stop(utterance)
            && re(r"^(?:please\s+)?(?:stop|cancel|end|terminate|halt)\b").is_match(&folded)
        {
            "confirm_cancel"
        } else {
            "none"
        };
    }
    let command = re(r"^(?:(?:please\s+)|(?:(?:can|could|would)\s+you\s+(?:please\s+)?))")
        .replace(&folded, "");
    let direct=re(r"^(?:fix|build|create|implement|add|remove|update|change|write|refactor|test|debug|inspect)\b").is_match(&command)||re(r"^run\s+(?:(?:the|a)\s+)?(?:tests?|test\s+suite|build|lint)\b").is_match(&command);
    let new_task=re(r"^(?:submit\b|(?:start|create)\s+(?:a\s+)?new\s+task\b|send\s+this\s+as\s+(?:a\s+)?(?:new\s+)?task\b)").is_match(&command);
    if proposed == "steer" {
        return if target.is_some_and(|id|!id.is_empty())&&!new_task&&(direct||re(r"^(?:tell|ask|instruct|steer|update)\s+(?:the\s+|my\s+|current\s+)?(?:worker|agent|run|task)\b").is_match(&command)||re(r"^(?:do not|don't)\s+(?:change|modify|delete|remove|touch|edit)\b").is_match(&command)){"steer"}else{"none"};
    }
    if proposed == "submit" && (direct || new_task) {
        return "submit";
    }
    "none"
}
pub fn plan_response(
    decision: &Value,
    original: &str,
    pending: Option<&Value>,
    target: Option<&str>,
    now_ms: i64,
) -> Value {
    let action = authorize_action(&decision["action"], original, pending, target, now_ms);
    let reply = if decision["action"] != "none" && action == "none" {
        "I didn't change the worker. Ask me explicitly if you want to update it or start a new task."
    } else if action == "confirm_cancel" {
        "I will stop the work. Confirm?"
    } else if action == "submit" {
        "I will pass that request to the agent."
    } else {
        text(decision, "reply")
    };
    json!({"action":action,"reply":reply})
}
