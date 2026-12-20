//! `readOpenAiChatCompletionsStream` as the cloud provider drives it: the
//! shared chat-completions reader, with the provider's payload inspection and
//! its model assertion in the two places the reference calls them.
use super::{endpoint::js_trim, sse, Abort, Failure};
use serde_json::Value;
use std::io::Read;

/// What a provider adds to the shared chat-completions reader: how it inspects a
/// frame, which model it accepts and what it does with reasoning text. The cloud
/// provider and the chat-completions families (`text_models::chat_family`) both
/// read their streams through [`read`] with their own.
pub(crate) trait Frames {
    /// `inspectPayload`: called with every frame before its id, model and text are read.
    fn inspect(&mut self, payload: &Value) -> Result<(), Failure>;
    /// `assertTerminalModel`: a frame named a model, or (`None`) the stream is ending and named none.
    fn model(&mut self, reported: Option<&str>) -> Result<(), Failure>;
    /// `observeReasoning`: `reasoning_content` of a choice, never part of the answer.
    fn reasoning(&mut self, _text: &str) {}
}

/// `readUsage`: the usage row from the request id and the usage object the stream reported.
pub(crate) type UsageReader<'a> = &'a dyn Fn(Option<&str>, Option<&Value>) -> Result<Value, Failure>;

/// JS truthiness of a JSON value.
pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}
pub(crate) fn object(value: Option<&Value>) -> &serde_json::Map<String, Value> {
    static EMPTY: std::sync::OnceLock<serde_json::Map<String, Value>> = std::sync::OnceLock::new();
    match value {
        Some(Value::Object(map)) => map,
        _ => EMPTY.get_or_init(serde_json::Map::new),
    }
}

/// The part of a choice's delta that is answer text.
fn content(delta: Option<&Value>) -> Result<String, Failure> {
    match object(delta).get("content") {
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Array(parts)) => {
            let mut joined = String::new();
            for part in parts {
                // `part.text` on null is a TypeError in the reference.
                if part.is_null() {
                    return Err(Failure::Other);
                }
                if let Some(Value::String(text)) = object(Some(part)).get("text") {
                    joined.push_str(text);
                }
            }
            Ok(joined)
        }
        _ => Ok(String::new()),
    }
}

/// What the reader returns: the answer text and the usage row.
pub(crate) struct Streamed {
    pub text: String,
    pub usage: Value,
}

/// `on_delta` is the provider's observer: it checks the lease, extends the
/// answer and publishes what the secret boundary lets through.
pub(crate) fn read(
    mut body: Box<dyn Read + Send>,
    abort: &Abort,
    state: &mut dyn Frames,
    usage: UsageReader<'_>,
    on_delta: &mut dyn FnMut(&str) -> Result<(), Failure>,
) -> Result<Streamed, Failure> {
    let mut text = String::new();
    let mut request_id: Option<String> = None;
    let mut terminal_model: Option<String> = None;
    let mut top_usage: Option<Value> = None;
    let mut choice_usage: Option<Value> = None;
    let mut completed = false;

    let outcome: Result<(), Failure> = (|| {
        let check = || if abort.aborted() { Err(Failure::Other) } else { Ok(()) };
        let mut parser = sse::Parser::new();
        let mut buffer = vec![0u8; 16 * 1024];
        let mut handle = |item: sse::Item| -> Result<(), Failure> {
            let data = match item {
                sse::Item::Done => {
                    completed = true;
                    return Ok(());
                }
                sse::Item::Event(data) | sse::Item::Named { data, .. } => data,
            };
            let payload: Value = serde_json::from_str(&data).map_err(|_| Failure::Other)?;
            // `payload.error` on null is a TypeError; a truthy error is a failed stream.
            if payload.is_null() || truthy(object(Some(&payload)).get("error")) {
                return Err(Failure::Other);
            }
            state.inspect(&payload)?;
            let row = object(Some(&payload));
            if let Some(Value::String(id)) = row.get("id") {
                if !js_trim(id).is_empty() {
                    request_id = Some(id.clone());
                }
            }
            if let Some(Value::String(model)) = row.get("model") {
                if !js_trim(model).is_empty() && terminal_model.as_deref() != Some(model.as_str()) {
                    terminal_model = Some(model.clone());
                    state.model(Some(model))?;
                }
            }
            if truthy(row.get("usage")) {
                top_usage = row.get("usage").cloned();
            }
            // `payload.choices?.[0]?.usage`, then `for (const choice of payload.choices ?? [])`: a string
            // is iterated by character (none has a delta), anything else that is not a list is a TypeError.
            let choices: &[Value] = match row.get("choices") {
                None | Some(Value::Null) | Some(Value::String(_)) => &[],
                Some(Value::Array(items)) => items.as_slice(),
                Some(other) => {
                    if let Some(first) = object(Some(other)).get("0") {
                        if truthy(object(Some(first)).get("usage")) {
                            choice_usage = object(Some(first)).get("usage").cloned();
                        }
                    }
                    return Err(Failure::Other);
                }
            };
            if let Some(first) = choices.first() {
                if truthy(object(Some(first)).get("usage")) {
                    choice_usage = object(Some(first)).get("usage").cloned();
                }
            }
            for choice in choices {
                if choice.is_null() {
                    return Err(Failure::Other);
                }
                // `readOpenAiStreamReasoning`: the delta's, else the message's; text only.
                let (delta_reasoning, message_reasoning) = (object(object(Some(choice)).get("delta")).get("reasoning_content"), object(object(Some(choice)).get("message")).get("reasoning_content"));
                let reasoning = match (delta_reasoning, message_reasoning) {
                    (Some(Value::String(text)), _) | (_, Some(Value::String(text))) => text.as_str(),
                    _ => "",
                };
                if !reasoning.is_empty() {
                    state.reasoning(reasoning);
                }
                let delta = content(object(Some(choice)).get("delta"))?;
                if delta.is_empty() {
                    continue;
                }
                text.push_str(&delta);
                on_delta(&delta)?;
            }
            Ok(())
        };
        check()?;
        loop {
            let read = body.read(&mut buffer).map_err(|_| Failure::Other);
            check()?;
            let count = read?;
            if count == 0 {
                break;
            }
            for item in parser.push(&buffer[..count]).map_err(|_| Failure::Other)? {
                check()?;
                handle(item)?;
            }
            if parser.is_done() {
                return Ok(());
            }
        }
        for item in parser.finish().map_err(|_| Failure::Other)? {
            check()?;
            handle(item)?;
        }
        Ok(())
    })();

    let envelope = |request_id: &Option<String>, top: &Option<Value>, choice: &Option<Value>| usage(request_id.as_deref(), top.as_ref().or(choice.as_ref()));
    let failure = match outcome {
        Ok(()) if completed => None,
        Ok(()) => Some(Failure::Other),
        Err(failure) => Some(failure),
    };
    if let Some(failure) = failure {
        // Identity is checked before partial output is packaged: a stream that
        // named another model is a substitution and its text is not handed back.
        state.model(terminal_model.as_deref())?;
        // The usage is read before the partial text is weighed: a reader that cannot read it replaces the failure.
        let row = envelope(&request_id, &top_usage, &choice_usage)?;
        if text.is_empty() {
            return Err(failure);
        }
        return Err(Failure::Partial { text, usage: Some(row), aborted: abort.aborted() });
    }
    state.model(terminal_model.as_deref())?;
    Ok(Streamed { text, usage: envelope(&request_id, &top_usage, &choice_usage)? })
}
