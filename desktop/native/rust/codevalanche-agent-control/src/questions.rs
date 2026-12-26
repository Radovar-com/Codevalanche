//! Shared user-question identity, choices, text and live/deferred ownership.
use crate::{ascii_id, iso_add, js_trim, text, utf16_len, ControlResult};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// Limits on one question card, shared by admission and the wire contract.
pub const MAX_QUESTIONS: usize = 4;
pub const MAX_OPTIONS: usize = 20;
pub const MAX_ID_ASCII_BYTES: usize = 160;
pub const MAX_PROMPT_UTF16: usize = 4000;
pub const MAX_HEADER_UTF16: usize = 160;
pub const MAX_LABEL_UTF16: usize = 500;
pub const MAX_DESCRIPTION_UTF16: usize = 2000;
/// The rendered answer includes the selected labels and their separators.
pub const MAX_RENDERED_ANSWER_UTF16: usize = 4000;
/// Card lifetime, independent of the time spent delivering an answer.
pub const CARD_LIFETIME_MS: i64 = 100 * 365 * 24 * 60 * 60 * 1000;

pub const ANSWER_INVALID: &str = "ask_user_question_answer_invalid";
pub const IDENTITY_MISMATCH: &str = "ask_user_question_identity_mismatch";
pub const ALREADY_SETTLED: &str = "ask_user_question_already_settled";
pub const MISSING_REQUEST: &str = "missing_user_question_request_id";
pub const MISSING_ANSWERS: &str = "missing_user_question_answers";

pub fn valid_answers(questions: &Value, answers: &Value) -> bool {
    let Some(questions) = questions.as_array() else {
        return false;
    };
    let Some(answers) = answers.as_object() else {
        return false;
    };
    if answers
        .keys()
        .any(|id| !questions.iter().any(|q| q["id"] == id.as_str()))
    {
        return false;
    }
    questions.iter().all(|q| {
        let Some(answer) = answers.get(text(&q["id"])).filter(|a| a.is_object()) else {
            return false;
        };
        let selected = match answer.get("selectedOptionIds") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(a)) => a.as_slice(),
            _ => return false,
        };
        if selected.iter().any(|id| {
            !q["options"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|o| o["id"] == *id)
        }) {
            return false;
        }
        if q["multiSelect"] != true && selected.len() > 1 {
            return false;
        }
        let free = js_trim(text(&answer["freeText"]));
        if !free.is_empty() && q["allowOther"] != true {
            return false;
        }
        !selected.is_empty() || !free.is_empty()
    })
}

/// Render only the person's answer. This intentionally mirrors the deferred
/// path's validation, which is distinct from live-card `valid_answers`.
pub fn answer_text(resume: &Value, prefix: &str) -> ControlResult<String> {
    if !ascii_id(js_trim(text(&resume["requestId"])), MAX_ID_ASCII_BYTES) {
        return Err(format!("{prefix}_identity_invalid"));
    }
    let invalid = || format!("{prefix}_answer_invalid");
    let questions = resume["questions"].as_array().ok_or_else(invalid)?;
    let answers = resume["answers"].as_object().ok_or_else(invalid)?;
    if answers
        .keys()
        .any(|id| !questions.iter().any(|q| q["id"] == id.as_str()))
    {
        return Err(invalid());
    }
    let mut lines = Vec::new();
    for question in questions {
        let Some(answer) = answers.get(text(&question["id"])).filter(|a| !a.is_null()) else {
            continue;
        };
        let mut labels = Vec::new();
        if let Some(selected) = answer.get("selectedOptionIds").filter(|v| !v.is_null()) {
            for id in selected.as_array().ok_or_else(invalid)? {
                let option = question["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|o| o["id"] == *id)
                    .ok_or_else(invalid)?;
                labels.push(text(&option["label"]));
            }
        }
        let selected = labels.join(", ");
        let free = js_trim(text(&answer["freeText"]));
        let value = match (selected.is_empty(), free.is_empty()) {
            (false, false) => format!("{selected}; {free}"),
            (false, true) => selected,
            (true, false) => free.into(),
            _ => return Err(invalid()),
        };
        if utf16_len(&value) > MAX_RENDERED_ANSWER_UTF16 {
            return Err(invalid());
        }
        // An unworded question is answered by its value alone.
        let prompt = text(&question["prompt"]);
        lines.push(if js_trim(prompt).is_empty() { value } else { format!("{prompt}: {value}") });
    }
    if lines.is_empty() || lines.len() > MAX_QUESTIONS {
        return Err(invalid());
    }
    Ok(lines.join("\n"))
}

/// `promptCode` of a question asked without words: its prompt is empty and the card words it.
pub const UNWORDED: &str = "unworded";

pub fn valid_definition(questions: &Value) -> bool {
    let Some(questions) = questions
        .as_array()
        .filter(|q| !q.is_empty() && q.len() <= MAX_QUESTIONS)
    else {
        return false;
    };
    let mut ids = HashSet::new();
    questions.iter().all(|q| {
        let id = text(&q["id"]);
        let prompt = text(&q["prompt"]);
        if !ascii_id(id, MAX_ID_ASCII_BYTES)
            || !ids.insert(id)
            || (js_trim(prompt).is_empty() && q["promptCode"] != UNWORDED)
            || utf16_len(prompt) > MAX_PROMPT_UTF16
            || utf16_len(text(&q["header"])) > MAX_HEADER_UTF16
        {
            return false;
        }
        let Some(options) = q["options"]
            .as_array()
            .filter(|o| o.len() <= MAX_OPTIONS)
        else {
            return false;
        };
        let mut option_ids = HashSet::new();
        options.iter().all(|o| {
            let id = text(&o["id"]);
            let label = text(&o["label"]);
            ascii_id(id, MAX_ID_ASCII_BYTES)
                && option_ids.insert(id)
                && !js_trim(label).is_empty()
                && utf16_len(label) <= MAX_LABEL_UTF16
                && utf16_len(text(&o["description"])) <= MAX_DESCRIPTION_UTF16
        })
    })
}

pub fn normalize(
    request: &Value,
    tool_call_id: &str,
    provider_id: &str,
    now: &str,
) -> ControlResult<Value> {
    if !ascii_id(text(&request["requestId"]), MAX_ID_ASCII_BYTES)
        || !valid_definition(&request["questions"])
    {
        return Err("ask_user_question_request_invalid".into());
    }
    let expires = iso_add(now, CARD_LIFETIME_MS)
        .ok_or("ask_user_question_timestamp_invalid")?;
    Ok(
        json!({"requestId":request["requestId"],"toolCallId":tool_call_id,"providerId":provider_id,"expiresAt":expires,"questions":request["questions"]}),
    )
}

pub fn follow_up(
    request: Option<&Value>,
    answered_request_id: &str,
    tool_call_id: &str,
    provider_id: &str,
    now: &str,
) -> Option<Value> {
    let request = request?;
    if request["requestId"] == answered_request_id {
        return None;
    }
    normalize(request, tool_call_id, provider_id, now).ok()
}

/// Process-local waiters. Dropping this registry (restart) leaves no live
/// waiter, so delivery returns `None` and the caller uses deferred answer text.
#[derive(Default)]
pub struct LiveQuestions {
    waiters: HashMap<String, Value>,
}
pub struct QuestionContext<'a> {
    pub tool_call_id: &'a str,
    pub provider_id: &'a str,
    pub now: &'a str,
}
impl LiveQuestions {
    /// Journal before installing a waiter. Failed appends must leave no
    /// process-local waiter that can consume an answer to an invisible card.
    pub fn register_with_journal(
        &mut self,
        run_id: Option<&str>,
        request: &Value,
        context: &QuestionContext<'_>,
        aborted: bool,
        append: impl FnOnce(&Value) -> ControlResult<()>,
    ) -> ControlResult<Value> {
        let run_id = run_id
            .filter(|r| !r.is_empty())
            .ok_or("ask_user_question_run_missing")?;
        if aborted {
            return Err("ask_user_question_withdrawn".into());
        }
        let key = Self::key(run_id, text(&request["requestId"]));
        if self.waiters.contains_key(&key) {
            return Err("ask_user_question_already_pending".into());
        }
        let normalized = normalize(
            request,
            context.tool_call_id,
            context.provider_id,
            context.now,
        )?;
        append(&normalized)?;
        self.waiters.insert(key, normalized.clone());
        Ok(normalized)
    }
    fn key(run_id: &str, request_id: &str) -> String {
        format!("{run_id}/{request_id}")
    }
    pub fn register(
        &mut self,
        run_id: Option<&str>,
        request: &Value,
        tool_call_id: &str,
        provider_id: &str,
        now: &str,
        aborted: bool,
    ) -> ControlResult<Value> {
        self.register_with_journal(
            run_id,
            request,
            &QuestionContext {
                tool_call_id,
                provider_id,
                now,
            },
            aborted,
            |_| Ok(()),
        )
    }
    /// Answers are cloned just as the TS delivery port does; validate the card
    /// answers before calling this method, as the run owner already does.
    pub fn deliver(
        &mut self,
        run_id: Option<&str>,
        request_id: &str,
        answers: &Value,
    ) -> Option<Value> {
        self.waiters.remove(&Self::key(run_id?, request_id))?;
        let cloned = answers
            .as_object()
            .map(|m| {
                m.iter()
                    .map(|(id, a)| {
                        let mut answer = serde_json::Map::new();
                        if let Some(ids) = a.get("selectedOptionIds").filter(|v| !v.is_null()) {
                            answer.insert("selectedOptionIds".into(), ids.clone());
                        }
                        if let Some(free) = a.get("freeText") {
                            answer.insert("freeText".into(), free.clone());
                        }
                        (id.clone(), Value::Object(answer))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Some(Value::Object(cloned))
    }
    /// Explicit withdrawal journals at the caller; signal withdrawal requests
    /// a cancellation record only while the matching card is still waiting.
    pub fn withdraw(
        &mut self,
        run_id: Option<&str>,
        request_id: &str,
        journal: bool,
        pending: Option<&Value>,
    ) -> Option<Value> {
        let requested = self.waiters.remove(&Self::key(run_id?, request_id))?;
        let append = journal
            && pending.is_some_and(|p| {
                p["requestId"] == requested["requestId"] && p["status"] == "waiting"
            });
        Some(if append {
            json!({"requestId":requested["requestId"],"toolCallId":requested["toolCallId"],"providerId":requested["providerId"]})
        } else {
            Value::Null
        })
    }
}

#[cfg(test)]
mod contract_tests;

#[cfg(test)]
mod unworded_tests {
    use super::*;

    fn question(prompt: &str, code: Option<&str>) -> Value {
        let mut q = json!({"id":"question_1","prompt":prompt,"multiSelect":false,"allowOther":true,"options":[{"id":"option_1","label":"Yes"}]});
        if let Some(code) = code {
            q["promptCode"] = json!(code);
        }
        json!([q])
    }

    #[test]
    fn an_empty_prompt_is_valid_only_with_the_unworded_code() {
        assert!(valid_definition(&question("", Some(UNWORDED))));
        assert!(!valid_definition(&question("", None)));
        assert!(!valid_definition(&question("  ", Some("other"))));
        assert!(valid_definition(&question("Pick one", None)));
    }

    #[test]
    fn an_unworded_question_is_answered_by_its_value_alone() {
        let resume = |prompt: &str| json!({"requestId":"r1","questions":question(prompt, Some(UNWORDED)),
            "answers":{"question_1":{"selectedOptionIds":["option_1"]}}});
        assert_eq!(answer_text(&resume(""), "x").unwrap(), "Yes");
        assert_eq!(answer_text(&resume("Pick one"), "x").unwrap(), "Pick one: Yes");
    }
}
