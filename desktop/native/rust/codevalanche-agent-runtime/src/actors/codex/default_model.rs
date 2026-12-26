//! "Automatic" on a thread that continues. A resumed thread keeps the model
//! and effort of its last turn, and a new thread takes the CLI's own default;
//! so that a continued conversation follows the default too (the person changed
//! it, or the last message was on a chosen model), Codex is asked what a new
//! thread would take: its settings, then the model it recommends.
use serde_json::{json, Value};

/// The stages asked before the thread and the turn that take the answer.
pub(super) fn stage() -> (&'static str, Value) {
    ("model/list", json!({}))
}

/// Names the default in the stages after the answer. What Codex did not say
/// stays unnamed, and the thread keeps its own.
pub(super) fn apply(config: &Value, list: &Value, next: &mut [(&'static str, Value)]) {
    let rows = || list["data"].as_array().into_iter().flatten();
    let text = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
    let model = text(&config["model"])
        .or_else(|| rows().find(|row| row["isDefault"] == true).and_then(|row| text(&row["model"])));
    let Some(model) = model else { return };
    let effort = text(&config["model_reasoning_effort"])
        .or_else(|| rows().find(|row| row["model"] == model.as_str()).and_then(|row| text(&row["defaultReasoningEffort"])));
    for (method, params) in next {
        match *method {
            "thread/resume" | "thread/fork" => params["model"] = json!(model),
            "turn/start" => {
                params["model"] = json!(model);
                if let Some(effort) = effort.as_ref().filter(|_| params.get("effort").is_none_or(Value::is_null)) {
                    params["effort"] = json!(effort);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn next(config: Value) -> Vec<(&'static str, Value)> {
        let list = json!({"data": [
            {"model": "other", "isDefault": false, "defaultReasoningEffort": "medium"},
            {"model": "recommended", "isDefault": true, "defaultReasoningEffort": "low"},
        ]});
        let mut next = vec![("thread/resume", json!({})), ("turn/start", json!({}))];
        apply(&config, &list, &mut next);
        next
    }

    #[test]
    fn the_persons_settings_come_before_the_recommended_model() {
        assert_eq!(next(json!({})), [("thread/resume", json!({"model": "recommended"})), ("turn/start", json!({"model": "recommended", "effort": "low"}))]);
        assert_eq!(next(json!({"model": "other"}))[1].1, json!({"model": "other", "effort": "medium"}));
        assert_eq!(next(json!({"model": "own", "model_reasoning_effort": "high"}))[1].1, json!({"model": "own", "effort": "high"}));
        assert_eq!(next(json!({"model": "own"}))[1].1, json!({"model": "own"}), "a model Codex does not list keeps the effort unnamed");
    }

    #[test]
    fn an_effort_the_turn_names_stays() {
        let mut next = vec![("turn/start", json!({"effort": "high"}))];
        apply(&json!({"model": "own", "model_reasoning_effort": "low"}), &Value::Null, &mut next);
        assert_eq!(next, [("turn/start", json!({"model": "own", "effort": "high"}))]);
    }

    #[test]
    fn an_unanswered_question_names_nothing() {
        let mut next = vec![("turn/start", json!({}))];
        apply(&Value::Null, &Value::Null, &mut next);
        assert_eq!(next, [("turn/start", json!({}))]);
    }
}
