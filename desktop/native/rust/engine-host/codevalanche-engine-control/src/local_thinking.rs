//! Exact-artifact thinking preferences, applied before the host counts tokens.
use super::RuntimeRefusal;
use serde_json::{json, Value};

fn refusal(code: &'static str, message: &str) -> RuntimeRefusal {
    RuntimeRefusal { http_status: 400, code, message: message.into() }
}

pub(crate) fn apply_document(document: &Value, model_id: &str, digest: &str, supported: Option<bool>, body: &mut Value) -> Result<(), RuntimeRefusal> {
    let Some(raw) = document.get("modelThinkingModes") else { return Ok(()); };
    // An unreadable preference is shown in Settings; the answer runs as Automatic.
    let Some(modes) = raw.as_object() else { return Ok(()); };
    let key = format!("{model_id}@sha256:{digest}");
    let Some(value) = modes.get(&key).filter(|value| !value.is_null()) else { return Ok(()); };
    let Some(enabled) = value.as_bool() else { return Ok(()); };
    // A saved mode is a preference, never a reason to refuse an answer: a
    // runtime that cannot verify the switch answers as Automatic, and an
    // explicit choice carried by the request itself wins over the saved one.
    if supported != Some(true) {
        return Ok(());
    }
    let record = body.as_object_mut().ok_or_else(|| refusal("local_thinking_request_invalid", "The chat request must be an object."))?;
    // Native `none` is an explicit mode switch. Other effort levels do not
    // enable thinking and may coexist with the saved boolean mode.
    if record.get("reasoning_effort").and_then(Value::as_str) == Some("none") {
        return Ok(());
    }
    if !record.contains_key("chat_template_kwargs") || record["chat_template_kwargs"].is_null() {
        record.insert("chat_template_kwargs".into(), json!({}));
    }
    let kwargs = record.get_mut("chat_template_kwargs").and_then(Value::as_object_mut)
        .ok_or_else(|| refusal("local_thinking_request_invalid", "chat_template_kwargs must be an object."))?;
    if kwargs.get("enable_thinking").is_some_and(Value::is_boolean) {
        return Ok(());
    }
    kwargs.insert("enable_thinking".into(), json!(enabled));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(enabled: bool) -> Value {
        json!({"modelThinkingModes": {"m@sha256:d": enabled}})
    }

    #[test]
    fn a_saved_mode_reaches_the_template_when_the_switch_is_verified() {
        let mut body = json!({"messages": []});
        apply_document(&saved(false), "m", "d", Some(true), &mut body).expect("applied");
        assert_eq!(body["chat_template_kwargs"]["enable_thinking"], json!(false));
    }

    #[test]
    fn an_unverified_switch_answers_as_automatic_instead_of_refusing() {
        for supported in [None, Some(false)] {
            let mut body = json!({"messages": []});
            apply_document(&saved(false), "m", "d", supported, &mut body).expect("never refused");
            assert_eq!(body, json!({"messages": []}));
        }
    }

    #[test]
    fn the_request_own_choice_wins_over_the_saved_mode() {
        let mut explicit = json!({"chat_template_kwargs": {"enable_thinking": true}});
        apply_document(&saved(false), "m", "d", Some(true), &mut explicit).expect("never refused");
        assert_eq!(explicit["chat_template_kwargs"]["enable_thinking"], json!(true));
        let mut none = json!({"reasoning_effort": "none"});
        apply_document(&saved(true), "m", "d", Some(true), &mut none).expect("never refused");
        assert_eq!(none, json!({"reasoning_effort": "none"}));
    }

    #[test]
    fn automatic_leaves_the_request_untouched() {
        let mut body = json!({"messages": []});
        apply_document(&json!({"modelThinkingModes": {}}), "m", "d", Some(true), &mut body).expect("applied");
        apply_document(&json!({}), "m", "d", Some(true), &mut body).expect("applied");
        apply_document(&json!({"modelThinkingModes": "broken"}), "m", "d", Some(true), &mut body).expect("never refused");
        apply_document(&json!({"modelThinkingModes": {"m@sha256:d": "on"}}), "m", "d", Some(true), &mut body).expect("never refused");
        assert_eq!(body, json!({"messages": []}));
    }
}
