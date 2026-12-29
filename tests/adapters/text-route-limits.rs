//! What the text route sends and when it stops, for the cases no frozen exchange holds:
//! Stop in the middle of a refused request, delivery while the answer still runs,
//! a request over the limit, and the schema Gemini is given.
use super::*;

const OPENAI: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/openai-text-node.json"));
const FAMILY: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/chat-family-text-node.json"));
const GROK: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/grok-text-node.json"));
const ZAI: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/zai-text-node.json"));

type Answers = dyn Fn(usize) -> Result<(u16, Box<dyn std::io::Read + Send>), TransportError> + Send + Sync;
struct Scripted {
    bodies: Mutex<Vec<Value>>,
    answer: Box<Answers>,
}
impl HttpTransport for Scripted {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        unreachable!("the provider streams")
    }
    fn stream_cancellable(&self, request: HttpRequest, _: Cancellation) -> Result<HttpStreamResponse, TransportError> {
        let call = {
            let mut bodies = self.bodies.lock().unwrap();
            bodies.push(crate::json_compat::from_slice(&request.body).unwrap());
            bodies.len()
        };
        let (status, reader) = (self.answer)(call)?;
        Ok(HttpStreamResponse { status, headers: BTreeMap::new(), reader })
    }
}
fn body(text: String) -> Box<dyn std::io::Read + Send> {
    Box::new(std::io::Cursor::new(text.into_bytes()))
}
fn models(fixture: &str, answer: Box<Answers>) -> (TextModels, Arc<Scripted>) {
    let fixture: Value = serde_json::from_str(fixture).unwrap();
    let transport = Arc::new(Scripted { bodies: Mutex::new(Vec::new()), answer });
    let dir = std::env::temp_dir().join(format!("text-route-limits-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let context = Context::new(dir.join("profile"), Default::default(), 1_800_000_000_000, transport.clone(), Arc::new(NoCustody)).unwrap();
    (TextModels::new(context, authority(&fixture).0), transport)
}
fn id(fixture: &str, path: &str) -> Value {
    serde_json::from_str::<Value>(fixture).unwrap()["ids"].pointer(path).unwrap().clone()
}
fn sse(events: &[Value]) -> String {
    events.iter().map(|event| format!("data: {event}\n\n")).chain(["data: [DONE]\n\n".to_owned()]).collect()
}

#[test]
fn stop_while_openai_refuses_the_temperature_sends_no_second_request() {
    let refusal = json!({"error": {"code": "unsupported_value", "param": "temperature", "message": "Unsupported value: 'temperature'"}}).to_string();
    for effort in [None, Some("medium")] {
        for stop in [true, false] {
            let cancel = Cancellation::new();
            let (stopped, text) = (cancel.clone(), refusal.clone());
            let (models, transport) = models(OPENAI, Box::new(move |call| {
                if call > 1 {
                    let ok = json!({"id": "x", "output_text": "second", "choices": [{"index": 0, "message": {"role": "assistant", "content": "second"}}]});
                    return Ok((200, body(ok.to_string())));
                }
                let mut steps = std::collections::VecDeque::new();
                if stop {
                    steps.push_back(Step::Cancel(stopped.clone()));
                }
                steps.push_back(Step::Bytes(text.clone().into_bytes()));
                Ok((400, Box::new(Steps(steps))))
            }));
            let mut options = json!({"modelId": "openai:gpt-5.4", "prompt": "p", "connectionId": id(OPENAI, "/live")});
            if let Some(effort) = effort {
                options["reasoningEffort"] = json!(effort);
            }
            let result = models.invoke(&options, None, &cancel);
            let sent = transport.bodies.lock().unwrap().len();
            if stop {
                assert!(matches!(result, Err(RouteError::Text(TextError::Aborted))), "{effort:?}");
                assert_eq!(sent, 1, "{effort:?}");
            } else {
                assert_eq!((result.unwrap().text.as_str(), sent), ("second", 2), "{effort:?}");
            }
        }
    }
}

#[test]
fn openai_usage_on_another_choice_is_not_the_answers_usage() {
    let run = |index: usize| {
        let mut event = json!({"id": "c", "choices": [{"index": 0, "delta": {"content": "selected"}}, {"index": 1, "delta": {}}]});
        event["choices"][index]["usage"] = json!({"prompt_tokens": 101, "completion_tokens": 202, "total_tokens": 303});
        let (models, _) = models(OPENAI, Box::new(move |_| Ok((200, body(sse(std::slice::from_ref(&event)))))));
        let options = json!({"modelId": "openai:gpt-5", "prompt": "p", "connectionId": id(OPENAI, "/live")});
        models.invoke(&options, Some(&mut |_| {}), &Cancellation::new()).unwrap()
    };
    assert_eq!(run(0).usage["totalTokens"].as_f64(), Some(303.0));
    let other = run(1);
    assert_eq!(other.text, "selected");
    for field in ["inputTokens", "outputTokens", "totalTokens"] {
        assert_eq!(other.usage[field], Value::Null, "{field}");
    }
    assert_eq!(other.usage["source"], "unavailable");
}

#[test]
fn an_incomplete_openai_response_keeps_the_text_already_shown() {
    let events = [json!({"type": "response.output_text.delta", "delta": "partial"}), json!({"type": "response.incomplete", "message": "token limit"})];
    let (models, transport) = models(OPENAI, Box::new(move |_| Ok((200, body(sse(&events))))));
    let options = json!({"modelId": "openai:gpt-5.4", "prompt": "p", "reasoningEffort": "high", "connectionId": id(OPENAI, "/live")});
    let mut seen = Vec::new();
    let error = models.invoke(&options, Some(&mut |text: &str| seen.push(text.to_owned())), &Cancellation::new()).unwrap_err();
    assert!(matches!(error, RouteError::Text(TextError::Partial { ref partial_text, aborted: false, .. }) if partial_text == "partial"));
    assert_eq!((seen, transport.bodies.lock().unwrap().len()), (vec!["partial".to_owned()], 1));
}

#[test]
fn a_part_that_is_an_object_neither_loses_nor_becomes_text() {
    const ANTHROPIC: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/anthropic-text-node.json"));
    let run = |fixture: &'static str, model: &str, effort: Option<&str>, events: Vec<Value>| {
        let (models, _) = models(fixture, Box::new(move |_| Ok((200, body(sse(&events))))));
        let mut options = json!({"modelId": model, "prompt": "p", "maxOutputTokens": 64, "connectionId": id(fixture, "/live")});
        if let Some(effort) = effort {
            options["reasoningEffort"] = json!(effort);
        }
        models.invoke(&options, Some(&mut |_| {}), &Cancellation::new()).map(|answer| answer.text).map_err(|error| error.message())
    };
    let openai = |events| run(OPENAI, "openai:gpt-5.4", Some("high"), events);
    let delta = |text: Value| json!({"type": "response.output_text.delta", "delta": text});
    assert_eq!(openai(vec![delta(json!({"a": 1})), delta(json!("good")), json!({"type": "response.completed", "response": {}})]).unwrap(), "good");
    let anthropic = |events| run(ANTHROPIC, "anthropic:claude-opus-5", None, events);
    let part = |text: Value| json!({"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}});
    assert_eq!(anthropic(vec![part(json!({"a": 1})), part(json!("good")), json!({"type": "message_stop"})]).unwrap(), "good");
    let chat = json!({"id": "c", "choices": [null, {"delta": {"content": [null, {"text": {"a": 1}}, {"text": "good"}]}}]});
    assert_eq!(run(OPENAI, "openai:gpt-5", None, vec![chat]).unwrap(), "good");
}

#[test]
fn an_error_message_that_is_an_object_is_not_shown_as_text() {
    const ANTHROPIC: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/anthropic-text-node.json"));
    let run = |fixture: &'static str, model: &str, effort: Option<&str>, event: Value| {
        let (models, _) = models(fixture, Box::new(move |_| Ok((200, body(sse(std::slice::from_ref(&event)))))));
        let mut options = json!({"modelId": model, "prompt": "p", "maxOutputTokens": 64, "connectionId": id(fixture, "/live")});
        if let Some(effort) = effort {
            options["reasoningEffort"] = json!(effort);
        }
        models.invoke(&options, Some(&mut |_| {}), &Cancellation::new()).unwrap_err().message()
    };
    let error = |message: Value| json!({"type": "error", "error": {"message": message}});
    let responses = |event| run(OPENAI, "openai:gpt-5.4", Some("high"), event);
    assert_eq!(responses(error(json!({"a": 1}))), "OpenAI Responses stream failed: error");
    assert_eq!(responses(error(json!("busy"))), "OpenAI Responses stream failed: busy");
    assert_eq!(run(OPENAI, "openai:gpt-5", None, error(json!({"a": 1}))), "OpenAI stream failed: unknown provider error");
    assert_eq!(run(ANTHROPIC, "anthropic:claude-opus-5", None, error(json!({"a": 1}))), "Anthropic stream failed: unknown provider error");
}

#[test]
fn a_refused_call_shows_a_short_summary_without_keys_or_what_was_sent() {
    const ANTHROPIC: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/anthropic-text-node.json"));
    let (key, google) = (format!("sk-ant-api03-{}", "c".repeat(40)), format!("AIza{}", "A".repeat(35)));
    let shown = |fixture: &'static str, model: &str, answer: String| {
        let (models, _) = models(fixture, Box::new(move |_| Ok((400, body(answer.clone())))));
        let options = json!({"modelId": model, "prompt": "p", "maxOutputTokens": 64, "connectionId": id(fixture, "/live")});
        let message = models.invoke(&options, None, &Cancellation::new()).unwrap_err().message();
        message.split_once("failed with status 400: ").unwrap_or_else(|| panic!("{message}")).1.to_owned()
    };
    for (fixture, model) in [(ANTHROPIC, "anthropic:claude-opus-5"), (OPENAI, "openai:gpt-5")] {
        let refused = json!({"error": {"type": "invalid_request_error", "code": "insufficient_quota", "message": format!("You sent {key} and {}", "more words ".repeat(100))}, "request": {"prompt": "PROMPT-CANARY"}});
        let summary = shown(fixture, model, refused.to_string());
        assert!(summary.starts_with("type=invalid_request_error code=insufficient_quota message=You sent [redacted] and more words"), "{summary}");
        assert!(summary.chars().count() <= 301 && !summary.contains("PROMPT-CANARY"), "{summary}");
        let page = shown(fixture, model, format!("<html>{google} {}</html>", "x".repeat(5000)));
        assert!(page.starts_with("<html>") && page.chars().count() <= 301 && !page.contains(&google), "{page}");
        assert_eq!(shown(fixture, model, String::new()), "(no readable error body)");
    }
}

/// An answer that stays open: reading past its last piece fails the test, and letting go of it is
/// seen. After Stop it gives the error the transport's own reader gives.
struct Open {
    cancel: Cancellation,
    parts: std::collections::VecDeque<Vec<u8>>,
    released: Arc<std::sync::atomic::AtomicBool>,
}
impl std::io::Read for Open {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(std::io::ErrorKind::ConnectionAborted.into());
        }
        let part = self.parts.pop_front().expect("nothing is read after the answer ended");
        buffer[..part.len()].copy_from_slice(&part);
        Ok(part.len())
    }
}
impl Drop for Open {
    fn drop(&mut self) {
        self.released.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

#[test]
fn an_open_answer_is_let_go_at_its_end_at_a_broken_byte_and_at_stop() {
    let run = |parts: Vec<Vec<u8>>, stop: bool| {
        let released = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel = Cancellation::new();
        let (told, signal) = (released.clone(), cancel.clone());
        let (models, _) = models(OPENAI, Box::new(move |_| Ok((200, Box::new(Open { cancel: signal.clone(), parts: parts.clone().into(), released: told.clone() })))));
        let options = json!({"modelId": "openai:gpt-5", "prompt": "p", "connectionId": id(OPENAI, "/live")});
        let result = models.invoke(&options, Some(&mut |_| if stop { cancel.cancel() }), &cancel);
        assert!(released.load(std::sync::atomic::Ordering::SeqCst), "the connection is let go");
        result
    };
    let text = format!("data: {}\n\n", json!({"id": "c", "choices": [{"index": 0, "delta": {"content": "one"}}]})).into_bytes();
    assert_eq!(run(vec![text.clone(), b"data: [DONE]\n\n".to_vec()], false).unwrap().text, "one");
    assert_eq!(run(vec![b"data: \xff\n\n".to_vec()], false).unwrap_err().message(), "SSE stream contains invalid UTF-8.");
    assert!(matches!(run(vec![text], true), Err(RouteError::Text(TextError::Partial { partial_text, aborted: true, .. })) if partial_text == "one"));
}

#[test]
fn an_empty_part_of_a_family_answer_does_not_lose_the_rest() {
    for provider in ["moonshot", "meta", "deepseek"] {
        let options = json!({"modelId": id(FAMILY, &format!("/{provider}/model")), "prompt": "p", "connectionId": id(FAMILY, &format!("/{provider}/live"))});
        let wire = id(FAMILY, &format!("/{provider}/wire"));
        let parts = json!([null, {"type": "text", "text": "good"}]);
        let whole = json!({"id": "c", "model": wire, "choices": [{"index": 0, "message": {"content": parts}}]}).to_string();
        let (buffered, _) = models(FAMILY, Box::new(move |_| Ok((200, body(whole.clone())))));
        let answer = buffered.invoke(&options, None, &Cancellation::new());
        assert_eq!(answer.map(|answer| answer.text).map_err(|error| error.message()), Ok("good".to_owned()), "{provider}");
        let event = json!({"id": "c", "model": wire, "choices": [null, {"index": 0, "delta": {"content": parts}}]});
        let (streamed, _) = models(FAMILY, Box::new(move |_| Ok((200, body(sse(std::slice::from_ref(&event)))))));
        let answer = streamed.invoke(&options, Some(&mut |_| {}), &Cancellation::new());
        assert_eq!(answer.map(|answer| answer.text).map_err(|error| error.message()), Ok("good".to_owned()), "{provider}");
    }
}

/// Gives its second part only after the first one was shown.
struct AfterShown {
    parts: std::collections::VecDeque<String>,
    shown: Arc<Mutex<Vec<String>>>,
    read: usize,
}
impl std::io::Read for AfterShown {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let Some(part) = self.parts.pop_front() else { return Ok(0) };
        assert_eq!(self.shown.lock().unwrap().len(), self.read, "the text read so far was already shown");
        self.read += 1;
        buffer[..part.len()].copy_from_slice(part.as_bytes());
        Ok(part.len())
    }
}

#[test]
fn a_family_answer_is_shown_while_it_still_runs() {
    for provider in ["moonshot", "meta", "deepseek"] {
        let shown = Arc::new(Mutex::new(Vec::new()));
        let (wire, told) = (id(FAMILY, &format!("/{provider}/wire")), shown.clone());
        let (models, _) = models(FAMILY, Box::new(move |_| {
            let part = |text: &str| format!("data: {}\n\n", json!({"id": "c", "model": wire, "choices": [{"index": 0, "delta": {"content": text}}]}));
            Ok((200, Box::new(AfterShown { parts: [part("one"), part("two"), "data: [DONE]\n\n".into()].into(), shown: told.clone(), read: 0 })))
        }));
        let options = json!({"modelId": id(FAMILY, &format!("/{provider}/model")), "prompt": "p", "connectionId": id(FAMILY, &format!("/{provider}/live"))});
        let result = models.invoke(&options, Some(&mut |text: &str| shown.lock().unwrap().push(text.to_owned())), &Cancellation::new()).unwrap();
        assert_eq!(result.text, "onetwo", "{provider}");
        assert_eq!(*shown.lock().unwrap(), ["one", "two"], "{provider}");
    }
}

#[test]
fn private_reasoning_kept_on_a_turn_is_not_sent_back() {
    for provider in ["moonshot", "meta", "deepseek"] {
        let wire = id(FAMILY, &format!("/{provider}/wire"));
        let (models, transport) = models(FAMILY, Box::new(move |_| {
            Ok((200, body(json!({"id": "c", "model": wire, "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}}]}).to_string())))
        }));
        let options = json!({"modelId": id(FAMILY, &format!("/{provider}/model")), "connectionId": id(FAMILY, &format!("/{provider}/live")), "prompt": [
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": "answer", "reasoning_content": "PRIVATE", "reasoning": "PRIVATE"},
            {"role": "user", "content": "second"},
        ]});
        assert_eq!(models.invoke(&options, None, &Cancellation::new()).unwrap().text, "ok", "{provider}");
        let sent = transport.bodies.lock().unwrap()[0].clone();
        assert!(!sent.to_string().contains("PRIVATE"), "{provider}: {sent}");
        assert!(sent["messages"].as_array().unwrap().contains(&json!({"role": "assistant", "content": "answer"})), "{provider}: {sent}");
    }
}

#[test]
fn an_assistant_turn_of_spaces_is_sent_as_it_is_and_an_empty_one_is_refused() {
    for provider in ["moonshot", "meta", "deepseek"] {
        for (spaces, requests) in [("  \n ", 1), ("", 0)] {
            let wire = id(FAMILY, &format!("/{provider}/wire"));
            let (models, transport) = models(FAMILY, Box::new(move |_| {
                Ok((200, body(json!({"id": "c", "model": wire, "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}}]}).to_string())))
            }));
            let options = json!({"modelId": id(FAMILY, &format!("/{provider}/model")), "connectionId": id(FAMILY, &format!("/{provider}/live")), "prompt": [
                {"role": "user", "content": "first"}, {"role": "assistant", "content": spaces}, {"role": "user", "content": "second"},
            ]});
            assert_eq!(models.invoke(&options, None, &Cancellation::new()).is_ok(), requests == 1, "{provider}");
            let sent = transport.bodies.lock().unwrap();
            assert_eq!(sent.len(), requests, "{provider}");
            if requests == 1 {
                assert_eq!(sent[0]["messages"][1], json!({"role": "assistant", "content": spaces}), "{provider}");
            }
        }
    }
}

#[test]
fn a_zai_request_over_the_limit_is_refused_before_it_is_sent() {
    let (models, transport) = models(ZAI, Box::new(|_| Err(TransportError::Upstream)));
    let options = json!({"modelId": "zai:glm-5.2", "prompt": "x".repeat(4 * 1024 * 1024), "maxOutputTokens": 64, "connectionId": id(ZAI, "/live")});
    let error = models.invoke(&options, None, &Cancellation::new()).unwrap_err();
    let RouteError::Provider(failure) = &error else { panic!("{}", error.message()) };
    assert_eq!((failure.code, failure.failure_class, failure.retryable), ("zai_request_too_large", "schema_validation", false));
    assert!(!error.message().contains("synthetic"), "{}", error.message());
    assert!(transport.bodies.lock().unwrap().is_empty());
}

/// An answer whose time runs out after its first bytes.
struct OutOfTime(std::io::Cursor<Vec<u8>>);
impl std::io::Read for OutOfTime {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        match self.0.read(buffer)? {
            0 => Err(std::io::ErrorKind::TimedOut.into()),
            count => Ok(count),
        }
    }
}

#[test]
fn a_grok_answer_that_runs_out_of_time_is_a_timeout_and_not_a_wrong_answer() {
    let run = |sent: &'static str, observe: bool| {
        let (models, _) = models(GROK, Box::new(move |_| Ok((200, Box::new(OutOfTime(std::io::Cursor::new(sent.into())))))));
        let options = json!({"modelId": "grok:grok-4.5", "prompt": "p", "connectionId": id(GROK, "/live")});
        let mut observer = |_: &str| {};
        let sink: Option<&mut dyn FnMut(&str)> = if observe { Some(&mut observer) } else { None };
        models.invoke(&options, sink, &Cancellation::new()).unwrap_err()
    };
    for (sent, observe, message) in [
        ("{\"id\":", false, "grok_timeout: Responses JSON body deadline exceeded."),
        (": waiting\n\n", true, "grok_timeout: Responses SSE first-event/idle deadline exceeded."),
    ] {
        let error = run(sent, observe);
        assert_eq!(error.message(), message);
        let RouteError::Provider(failure) = &error else { panic!("{}", error.message()) };
        assert_eq!((failure.code, failure.failure_class, failure.retryable), ("grok_timeout", "network_timeout", true));
    }
    let shown = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"kept\"}\n\n";
    assert!(matches!(run(shown, true), RouteError::Text(TextError::Partial { partial_text, .. }) if partial_text == "kept"));
}

#[test]
fn a_zai_transport_failure_is_sent_once() {
    for failure in [TransportError::Timeout, TransportError::Upstream, TransportError::Busy] {
        let (models, transport) = models(ZAI, Box::new(move |_| Err(failure.clone())));
        let options = json!({"modelId": "zai:glm-5.2", "prompt": "p", "maxOutputTokens": 64, "connectionId": id(ZAI, "/live")});
        let error = models.invoke(&options, None, &Cancellation::new()).unwrap_err();
        let RouteError::Provider(failure) = &error else { panic!("{}", error.message()) };
        assert_eq!((failure.code, failure.retryable), ("zai_network_error", false));
        assert_eq!(transport.bodies.lock().unwrap().len(), 1);
    }
}

#[cfg(feature = "gemini")]
#[test]
fn gemini_is_given_only_the_schema_keywords_it_supports() {
    const GEMINI: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/gemini-text-node.json"));
    let union = json!({"oneOf": [
        {"type": "object", "properties": {"title": {"type": "string"}}},
        {"type": "object", "properties": {"count": {"type": "number"}}},
    ]});
    let wide = json!({
        "type": "object", "additionalProperties": false, "required": ["kind", "path"],
        "properties": {
            "kind": {"oneOf": [{"const": "create"}, {"const": "modify"}]},
            "path": {"type": "string", "pattern": "^app/", "minLength": 4, "maxLength": 120, "format": "uri-reference"},
            "optionalText": {"type": ["string", "null"], "default": null},
            "scores": {"type": "array", "minItems": 1, "maxItems": 3, "uniqueItems": true, "items": {"type": "number", "minimum": 0, "maximum": 1}},
        },
    });
    let narrowed = json!({
        "type": "object", "additionalProperties": false, "required": ["kind", "path"],
        "properties": {
            "kind": {"oneOf": [{"type": "string", "enum": ["create"]}, {"type": "string", "enum": ["modify"]}]},
            "path": {"type": "string", "format": "uri-reference"},
            "optionalText": {"type": "string", "nullable": true},
            "scores": {"type": "array", "minItems": 1, "maxItems": 3, "items": {"type": "number", "minimum": 0, "maximum": 1}},
        },
    });
    let connection = serde_json::from_str::<Value>(GEMINI).unwrap();
    let options = connection["exchanges"].as_array().unwrap().iter().map(|row| &row["options"]).find(|options| options["jsonSchema"].is_object()).unwrap().clone();
    for (given, expected) in [(wide, narrowed), (union.clone(), union)] {
        let (models, transport) = models(GEMINI, Box::new(|_| {
            Ok((200, body(json!({"candidates": [{"content": {"parts": [{"text": "{}"}]}, "finishReason": "STOP"}]}).to_string())))
        }));
        let mut options = options.clone();
        options["jsonSchema"]["schema"] = given;
        let _ = models.invoke(&options, None, &Cancellation::new());
        let sent = transport.bodies.lock().unwrap()[0].clone();
        let config = &sent["generationConfig"];
        let schema = if config["responseJsonSchema"].is_null() { &config["responseSchema"] } else { &config["responseJsonSchema"] };
        assert_eq!(schema, &expected);
    }
}
