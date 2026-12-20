
    use super::*;

    #[test]
    fn string_input_and_instructions_become_chat_messages() {
        let body = json!({
            "model": "qwen2.5:0.5b",
            "instructions": "be terse",
            "input": "hello",
            "temperature": 0.1,
            "top_p": 0.9,
            "max_output_tokens": 64,
            "store": false,
        });
        let openai = translate_responses_request(&body).expect("translates");
        assert_eq!(openai["model"], json!("qwen2.5:0.5b"));
        let messages = openai["messages"].as_array().expect("messages");
        assert_eq!(messages[0], json!({ "role": "system", "content": "be terse" }));
        assert_eq!(messages[1], json!({ "role": "user", "content": "hello" }));
        assert_eq!(openai["max_tokens"], json!(64));
        assert_eq!(openai["temperature"], json!(0.1));
        assert_eq!(openai["top_p"], json!(0.9));
        assert!(openai.get("store").is_none(), "store is accepted and ignored");
    }

    #[test]
    fn input_items_round_trip_function_call_ids_verbatim() {
        let body = json!({
            "model": "m",
            "input": [
                { "type": "message", "role": "user", "content": [
                    { "type": "input_text", "text": "weather in Oslo?" },
                ] },
                { "type": "function_call", "call_id": "call_77", "name": "get_weather", "arguments": "{\"city\":\"Oslo\"}" },
                { "type": "function_call_output", "call_id": "call_77", "output": "12°C" },
                { "type": "reasoning", "id": "rs_1", "summary": [] },
            ],
        });
        let openai = translate_responses_request(&body).expect("translates");
        let messages = openai["messages"].as_array().expect("messages");
        assert_eq!(messages.len(), 3, "the reasoning item is skipped, not refused");
        assert_eq!(messages[0]["role"], json!("user"));
        assert_eq!(messages[0]["content"], json!("weather in Oslo?"));
        assert_eq!(messages[1]["role"], json!("assistant"));
        assert_eq!(messages[1]["tool_calls"][0]["id"], json!("call_77"), "call_id IS the tool id");
        assert_eq!(messages[1]["tool_calls"][0]["function"]["name"], json!("get_weather"));
        assert_eq!(messages[2]["role"], json!("tool"));
        assert_eq!(messages[2]["tool_call_id"], json!("call_77"));
        assert_eq!(messages[2]["content"], json!("12°C"));
    }

    #[test]
    fn previous_response_id_is_refused_as_stateless() {
        let body = json!({ "model": "m", "input": "x", "previous_response_id": "resp_1" });
        let refusal = translate_responses_request(&body).expect_err("statefulness refused");
        assert_eq!(refusal.code, "previous_response_not_supported");
    }

    #[test]
    fn responses_tools_are_flat_and_translate_to_nested_chat_tools() {
        let body = json!({
            "model": "m",
            "input": "x",
            "tools": [{
                "type": "function",
                "name": "get_weather",
                "description": "weather lookup",
                "parameters": { "type": "object" },
            }],
            "tool_choice": { "type": "function", "name": "get_weather" },
        });
        let openai = translate_responses_request(&body).expect("translates");
        assert_eq!(openai["tools"][0]["function"]["name"], json!("get_weather"));
        assert_eq!(openai["tools"][0]["function"]["parameters"], json!({ "type": "object" }));
        assert_eq!(
            openai["tool_choice"],
            json!({ "type": "function", "function": { "name": "get_weather" } }),
        );

        // Hosted tool declarations are DROPPED (live Codex finding
        // 2026-08-18), so the request stays executable with its function
        // tools; a malformed type-less entry still refuses.
        let hosted = json!({ "model": "m", "input": "x", "tools": [
            { "type": "web_search" },
            { "type": "namespace", "name": "browser" },
            { "type": "function", "name": "get_weather", "parameters": { "type": "object" } },
        ] });
        let translated = translate_responses_request(&hosted).expect("hosted declarations dropped");
        assert_eq!(translated["tools"].as_array().expect("tools").len(), 1);
        assert_eq!(translated["tools"][0]["function"]["name"], "get_weather");
        let malformed = json!({ "model": "m", "input": "x", "tools": [{ "name": "no-type" }] });
        let refusal = translate_responses_request(&malformed).expect_err("malformed tool refused");
        assert_eq!(refusal.code, "unsupported_tool_type");
    }

    #[test]
    fn native_subagent_namespaces_survive_declaration_call_and_history() {
        let body = json!({"model":"m","input":[
            {"type":"function_call","call_id":"c1","namespace":"multi_agent_v1","name":"spawn_agent","arguments":"{}"},
            {"type":"function_call_output","call_id":"c1","output":"child-id"}
        ],"tools":[{"type":"namespace","name":"multi_agent_v1","tools":[
            {"type":"function","name":"spawn_agent","parameters":{"type":"object"}}
        ]}]});
        let translated = translate_responses_request(&body).unwrap();
        assert_eq!(translated["tools"][0]["function"]["name"], "multi_agent_v1__spawn_agent");
        assert_eq!(translated["messages"][0]["tool_calls"][0]["function"]["name"], "multi_agent_v1__spawn_agent");
        assert_eq!(translated["messages"][1]["tool_call_id"], "c1");
        let namespaces = tool_namespaces(&body);
        let upstream = json!({"choices":[{"message":{"tool_calls":[{
            "id":"c2","function":{"name":"multi_agent_v1__spawn_agent","arguments":"{}"}
        }]}}]});
        let mut document = build_responses_document("m", &upstream, "r1", 1, None);
        restore_tool_namespaces(&mut document,&namespaces);
        assert_eq!(document["output"][0]["name"], "spawn_agent");
        assert_eq!(document["output"][0]["namespace"], "multi_agent_v1");
        assert_eq!(document["output"][0]["call_id"], "c2");

        let mut bytes = Vec::new();
        let mut emitter = Emitter { client: &mut bytes, sequence_number:0, namespaces:&namespaces, managed_terminal: false, last_client_write: std::time::Instant::now() };
        emitter.emit("response.output_item.done",json!({"item":{
            "type":"function_call","name":"multi_agent_v1__spawn_agent","call_id":"c3","arguments":"{}"
        }})).unwrap();
        let stream = String::from_utf8(bytes).unwrap();
        assert!(stream.contains("\"namespace\":\"multi_agent_v1\""));
        assert!(stream.contains("\"name\":\"spawn_agent\""));
        assert!(stream.contains("\"call_id\":\"c3\""));

        let mut colliding = body.clone();
        colliding["tools"].as_array_mut().unwrap().push(json!({"type":"function","name":"multi_agent_v1__spawn_agent"}));
        assert_eq!(translate_responses_request(&colliding).unwrap_err().code,"invalid_tools");
    }

    #[test]
    fn non_text_content_parts_are_refused_by_name() {
        let body = json!({
            "model": "m",
            "input": [{ "type": "message", "role": "user", "content": [
                { "type": "input_image", "image_url": "data:image/png;base64,..." },
            ] }],
        });
        let refusal = translate_responses_request(&body).expect_err("image refused");
        assert!(refusal.message.contains("input_image"), "{}", refusal.message);
    }

    /// RC-5: the Responses document carries the same measured extension.
    #[test]
    fn the_responses_document_passes_llama_timings_through_as_a_usage_extension() {
        let upstream = json!({
            "choices": [{ "message": { "role": "assistant", "content": "hi" } }],
            "usage": { "prompt_tokens": 7, "completion_tokens": 20, "total_tokens": 27 },
            "timings": {
                "prompt_n": 7,
                "prompt_ms": 31.5,
                "predicted_n": 20,
                "predicted_ms": 640.0,
            },
        });
        let document = build_responses_document("m:1b", &upstream, "resp_t", 0, None);
        assert_eq!(document["usage"]["total_tokens"], json!(27));
        assert_eq!(document["usage"]["codevalanche"]["promptTokens"], json!(7.0));
        assert_eq!(document["usage"]["codevalanche"]["promptMs"], json!(31.5));
        assert_eq!(document["usage"]["codevalanche"]["predictedTokens"], json!(20.0));
        assert_eq!(document["usage"]["codevalanche"]["predictedMs"], json!(640.0));

        let bare = json!({ "choices": [{ "message": { "role": "assistant", "content": "hi" } }] });
        let document = build_responses_document("m:1b", &bare, "resp_t", 0, None);
        assert!(document["usage"].get("codevalanche").is_none());
    }

    #[test]
    fn responses_document_carries_usage_reasoning_and_incomplete_details() {
        let upstream = json!({
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": "answer",
                    "reasoning_content": "chain",
                    "tool_calls": [{
                        "id": "call_9",
                        "type": "function",
                        "function": { "name": "get_weather", "arguments": "{\"city\":\"Oslo\"}" },
                    }],
                },
                "finish_reason": "length",
            }],
            "usage": { "prompt_tokens": 7, "completion_tokens": 20, "total_tokens": 27 },
        });
        let document = build_responses_document("m:1b", &upstream, "resp_test", 1_760_000_000, None);
        assert_eq!(document["id"], json!("resp_test"));
        assert_eq!(document["object"], json!("response"));
        assert_eq!(document["created_at"], json!(1_760_000_000u64));
        assert_eq!(document["model"], json!("m:1b"));
        let output = document["output"].as_array().expect("output");
        assert_eq!(output[0]["type"], json!("reasoning"), "reasoning is its own item, never output_text");
        assert_eq!(output[0]["summary"][0]["text"], json!("chain"));
        assert_eq!(output[1]["type"], json!("message"));
        assert_eq!(output[1]["content"][0]["type"], json!("output_text"));
        assert_eq!(output[1]["content"][0]["text"], json!("answer"));
        assert!(
            !output[1]["content"][0]["text"].as_str().unwrap().contains("chain"),
            "reasoning stays out of output_text",
        );
        assert_eq!(output[2]["type"], json!("function_call"));
        assert_eq!(output[2]["call_id"], json!("call_9"), "call_id passes through verbatim");
        assert_eq!(
            document["usage"],
            json!({ "input_tokens": 7, "output_tokens": 20, "total_tokens": 27 }),
        );
        assert_eq!(document["incomplete_details"], json!({ "reason": "max_output_tokens" }));

        let stopped = json!({
            "choices": [{ "message": { "role": "assistant", "content": "x" }, "finish_reason": "stop" }],
        });
        let document = build_responses_document("m:1b", &stopped, "resp_2", 0, None);
        assert_eq!(document["incomplete_details"], Value::Null);
        assert_eq!(document["usage"]["total_tokens"], json!(0));
    }

    // ------------------------------------------- a length stop that filled the window

    /// The owner's two runs of 14 Oct 2026, as the facade journal recorded
    /// them: each `length` stop's prompt + generated tokens are exactly the
    /// 32768-token window the model was loaded with.
    const GEMMA_FILLED: (u64, u64) = (16_693, 16_075);
    const QWEN_FILLED: (u64, u64) = (30_025, 2_743);
    const LOADED_WINDOW: u64 = 32_768;

    fn length_stop(prompt_tokens: u64, completion_tokens: u64) -> Value {
        json!({
            "choices": [{
                "message": { "role": "assistant", "content": "Wrote 7 of 30 files; next is src/eig" },
                "finish_reason": "length",
            }],
            "usage": {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": prompt_tokens + completion_tokens,
            },
        })
    }

    fn assert_filled_window_failure(document: &Value, prompt_tokens: u64, completion_tokens: u64) {
        assert_eq!(document["status"], json!("failed"), "{document}");
        // Exactly Codex's typed spelling: any other code on `response.failed`
        // is a stream error Codex retries into the same full window.
        assert_eq!(document["error"]["code"], json!("context_length_exceeded"));
        assert_eq!(document["error"]["source_code"], json!("context_window_exceeded"));
        assert_eq!(document["error"]["effectiveContextTokens"], json!(LOADED_WINDOW));
        assert_eq!(document["error"]["promptTokens"], json!(prompt_tokens));
        assert_eq!(document["error"]["completionTokens"], json!(completion_tokens));
        assert_eq!(
            document["error"]["message"],
            json!(format!(
                "context_window_exceeded: the model filled its 32768-token context window while answering ({prompt_tokens} prompt + {completion_tokens} generated tokens)."
            )),
        );
        assert_eq!(document["incomplete_details"], Value::Null, "not a max_output_tokens cap");
        assert_eq!(document["usage"]["input_tokens"], json!(prompt_tokens));
        assert_eq!(document["usage"]["output_tokens"], json!(completion_tokens));
    }

    #[test]
    fn a_buffered_length_stop_that_fills_the_loaded_window_is_a_failed_document() {
        for (prompt_tokens, completion_tokens) in [GEMMA_FILLED, QWEN_FILLED] {
            let document = build_responses_document(
                "gemma4:26b-a4b",
                &length_stop(prompt_tokens, completion_tokens),
                "resp_filled",
                0,
                Some(LOADED_WINDOW),
            );
            assert_filled_window_failure(&document, prompt_tokens, completion_tokens);
            // What the model wrote is kept as it wrote it: no item retracted,
            // no text invented.
            let output = document["output"].as_array().expect("output");
            assert_eq!(output.len(), 1);
            assert_eq!(output[0]["content"][0]["text"], json!("Wrote 7 of 30 files; next is src/eig"));
        }
    }

    #[test]
    fn a_buffered_length_stop_below_the_window_stays_completed_with_incomplete_details() {
        // A caller's own `max_output_tokens` cap: the window had room left.
        let document = build_responses_document("m:1b", &length_stop(16_693, 64), "resp_cap", 0, Some(LOADED_WINDOW));
        assert_eq!(document["status"], json!("completed"));
        assert_eq!(document["incomplete_details"], json!({ "reason": "max_output_tokens" }));
        assert!(document.get("error").is_none(), "{document}");
    }

    #[test]
    fn a_buffered_length_stop_against_an_unknown_window_keeps_the_completed_answer() {
        let (prompt_tokens, completion_tokens) = GEMMA_FILLED;
        let document =
            build_responses_document("m:1b", &length_stop(prompt_tokens, completion_tokens), "resp_unknown", 0, None);
        assert_eq!(document["status"], json!("completed"));
        assert_eq!(document["incomplete_details"], json!({ "reason": "max_output_tokens" }));
        assert!(document.get("error").is_none(), "{document}");
    }

    #[test]
    fn only_a_length_stop_with_measured_counts_at_the_window_is_a_filled_window() {
        let (prompt_tokens, completion_tokens) = GEMMA_FILLED;
        assert_eq!(
            context_window_filled(Some("length"), prompt_tokens, completion_tokens, Some(LOADED_WINDOW)),
            Some(ContextWindowFilled { context_window_tokens: LOADED_WINDOW, prompt_tokens, completion_tokens }),
        );
        // A count past the window is a fill as well.
        assert!(context_window_filled(Some("length"), 30_000, 2_769, Some(LOADED_WINDOW)).is_some());
        // One token short of the window is a cap, not a fill.
        assert_eq!(context_window_filled(Some("length"), 16_693, 16_074, Some(LOADED_WINDOW)), None);
        // A natural stop or a tool call at the window is an answer the model finished.
        assert_eq!(context_window_filled(Some("stop"), prompt_tokens, completion_tokens, Some(LOADED_WINDOW)), None);
        assert_eq!(context_window_filled(Some("tool_calls"), prompt_tokens, completion_tokens, Some(LOADED_WINDOW)), None);
        assert_eq!(context_window_filled(None, prompt_tokens, completion_tokens, Some(LOADED_WINDOW)), None);
        // No window, a zero window, or no counts: nothing is known, nothing changes.
        assert_eq!(context_window_filled(Some("length"), prompt_tokens, completion_tokens, None), None);
        assert_eq!(context_window_filled(Some("length"), prompt_tokens, completion_tokens, Some(0)), None);
        assert_eq!(context_window_filled(Some("length"), 0, 0, Some(LOADED_WINDOW)), None);
    }

    #[test]
    fn a_streamed_length_stop_that_fills_the_loaded_window_closes_as_response_failed() {
        let streamed = vec![json!({
            "type": "message", "id": "msg_1", "role": "assistant", "status": "completed",
            "content": [{ "type": "output_text", "text": "Wrote 7 of 30 files", "annotations": [] }],
        })];
        for (prompt_tokens, completion_tokens) in [GEMMA_FILLED, QWEN_FILLED] {
            let usage = json!({ "prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens });
            let terminal = stream_terminal_document(
                "resp_s", 7, "qwen3.8:27b", streamed.clone(), Some("length"), Some(&usage), None, Some(LOADED_WINDOW),
            );
            assert_eq!(terminal.event, "response.failed");
            assert_eq!(
                terminal.filled,
                Some(ContextWindowFilled { context_window_tokens: LOADED_WINDOW, prompt_tokens, completion_tokens }),
            );
            assert_filled_window_failure(&terminal.document, prompt_tokens, completion_tokens);
            assert_eq!(terminal.document["id"], json!("resp_s"));
            assert_eq!(terminal.document["output"], json!(streamed), "the streamed items stay as they were streamed");
        }
    }

    #[test]
    fn a_streamed_length_stop_below_or_without_a_window_still_completes() {
        let usage = json!({ "prompt_tokens": 16_693, "completion_tokens": 64 });
        let capped = stream_terminal_document("r", 0, "m", Vec::new(), Some("length"), Some(&usage), None, Some(LOADED_WINDOW));
        assert_eq!(capped.event, "response.completed");
        assert_eq!(capped.filled, None);
        assert_eq!(capped.document["status"], json!("completed"));
        assert_eq!(capped.document["incomplete_details"], json!({ "reason": "max_output_tokens" }));
        assert!(capped.document.get("error").is_none());

        let full = json!({ "prompt_tokens": 16_693, "completion_tokens": 16_075 });
        let unknown = stream_terminal_document("r", 0, "m", Vec::new(), Some("length"), Some(&full), None, None);
        assert_eq!(unknown.event, "response.completed");
        assert_eq!(unknown.document["incomplete_details"], json!({ "reason": "max_output_tokens" }));

        let finished = stream_terminal_document("r", 0, "m", Vec::new(), Some("stop"), Some(&full), None, Some(LOADED_WINDOW));
        assert_eq!(finished.event, "response.completed");
        assert_eq!(finished.document["incomplete_details"], Value::Null);
    }

    /// On the wire: the item the model was writing when the window filled is
    /// closed with its `.done` events FIRST, and only then does the stream end
    /// on `response.failed` — a client keeps every word it was shown.
    #[test]
    fn the_filled_stream_publishes_its_open_item_before_the_failed_event() {
        let namespaces = ToolNamespaces::new();
        let mut bytes = Vec::new();
        let mut emitter = Emitter {
            client: &mut bytes,
            sequence_number: 0,
            namespaces: &namespaces,
            managed_terminal: false, last_client_write: std::time::Instant::now(),
        };
        let mut open = OpenItem::None;
        let mut next_output_index = 0;
        let mut finished_items = Vec::new();
        ensure_message_item(&mut emitter, &mut open, &mut next_output_index, &mut finished_items).unwrap();
        if let OpenItem::Message { text, .. } = &mut open {
            text.push_str("next is src/eig");
        }
        close_open_item(&mut emitter, &mut open, &mut finished_items).unwrap();
        let usage = json!({ "prompt_tokens": 16_693, "completion_tokens": 16_075 });
        let terminal = stream_terminal_document(
            "resp_w", 0, "gemma4:26b-a4b", finished_items, Some("length"), Some(&usage), None, Some(LOADED_WINDOW),
        );
        emitter.emit(terminal.event, json!({ "response": terminal.document })).unwrap();
        emitter.terminate().unwrap();
        let wire = String::from_utf8(bytes).unwrap();
        let item_done = wire.find("event: response.output_item.done").expect("the open item is closed");
        let failed = wire.find("event: response.failed").expect("the turn ends failed");
        assert!(item_done < failed, "{wire}");
        assert!(!wire.contains("event: response.completed"), "{wire}");
        assert!(!wire.contains("event: response.incomplete"), "Codex retries response.incomplete: {wire}");
        let data = wire[failed..].lines().nth(1).and_then(|line| line.strip_prefix("data: ")).expect("data line");
        let event: Value = serde_json::from_str(data).unwrap();
        assert_eq!(event["type"], json!("response.failed"));
        assert_eq!(event["response"]["status"], json!("failed"));
        assert_eq!(event["response"]["error"]["code"], json!("context_length_exceeded"));
        assert_eq!(event["response"]["output"][0]["content"][0]["text"], json!("next is src/eig"));
    }

    /// A TOOL TURN WITHOUT AN ID IS REFUSED HERE, NOT ONE LAYER DOWN.
    ///
    /// `unwrap_or(Value::Null)` used to send `"tool_call_id": null` upstream,
    /// where `validate_chat_request` answers `chat_tool_call_id_not_string` in
    /// single-digit milliseconds — and the facade reported that as an anonymous
    /// `upstream_error` 502, naming neither the field nor the item.
    #[test]
    fn a_tool_turn_without_a_call_id_is_a_typed_request_refusal() {
        for (label, item) in [
            ("output with no call_id", json!({ "type": "function_call_output", "output": "ok" })),
            (
                "output with a null call_id",
                json!({ "type": "function_call_output", "call_id": null, "output": "ok" }),
            ),
            (
                "output with an empty call_id",
                json!({ "type": "function_call_output", "call_id": "", "output": "ok" }),
            ),
            (
                "call with no call_id",
                json!({ "type": "function_call", "name": "shell", "arguments": "{}" }),
            ),
        ] {
            let refusal = translate_responses_request(&json!({
                "model": "m:1b",
                "input": [item],
            }))
            .expect_err(label);
            assert_eq!(refusal.code, "invalid_input", "{label}");
            assert!(
                refusal.message.contains("call_id"),
                "{label}: the refusal names the field: {}",
                refusal.message,
            );
        }
    }

    /// And a complete tool round-trip still converts, with the id carried
    /// verbatim into both shapes the engine host validates.
    #[test]
    fn a_complete_tool_round_trip_keeps_the_call_id_on_both_turns() {
        let converted = translate_responses_request(&json!({
            "model": "m:1b",
            "input": [
                { "type": "message", "role": "user", "content": "run it" },
                { "type": "function_call", "call_id": "call_7", "name": "shell", "arguments": "{}" },
                { "type": "function_call_output", "call_id": "call_7", "output": "done" },
            ],
        }))
        .expect("a complete round trip converts");
        let messages = converted["messages"].as_array().expect("messages");
        let assistant = messages.iter().find(|m| m["role"] == "assistant").expect("assistant");
        assert_eq!(assistant["tool_calls"][0]["id"], json!("call_7"));
        let tool = messages.iter().find(|m| m["role"] == "tool").expect("tool");
        assert_eq!(tool["tool_call_id"], json!("call_7"));
        // Both shapes must satisfy the engine host's own rules: a string
        // content on the tool turn, and a string id on each.
        assert!(tool["content"].is_string());
        assert!(assistant["content"].is_string());
    }

    /// AN UPSTREAM REFUSAL SAYS WHAT UPSTREAM SAID.
    ///
    /// Measured 2026-09-20 on the installed build: four `/v1/responses` turns
    /// from Codex died in 6-7 ms each, and the whole record was
    /// `errorCode: "upstream_error"`. The engine had answered with a status and
    /// a body explaining itself; the facade dropped both, so the reason a
    /// 24-tool request could not be served had to be reproduced by hand.
    #[test]
    fn an_upstream_refusal_carries_the_status_and_body_into_the_message() {
        let failure = crate::runtime::UpstreamFailure {
            status: Some(400),
            body: r#"{"error":{"code":500,"message":"Value is not callable: null at row 40, column 75:\n{%- for tool in tools %}","type":"server_error"}}"#.to_string(),
            detail: "openai chat upstream: status code 400".to_string(),
        };
        let described = crate::runtime::describe_upstream_refusal(&failure);
        assert!(described.contains("upstream HTTP 400"), "{described}");
        assert!(
            described.contains("Value is not callable"),
            "the engine's own sentence survives: {described}",
        );
        assert!(
            described.starts_with("openai chat upstream: status code 400"),
            "and the transport detail still leads: {described}",
        );

        // A transport failure has no status and no body, and must not grow a
        // parenthetical that implies one.
        let transport = crate::runtime::UpstreamFailure::transport("socket closed".into());
        assert_eq!(crate::runtime::describe_upstream_refusal(&transport), "socket closed");

        // An answer with no body says so rather than printing an empty pair of
        // parentheses.
        let empty = crate::runtime::UpstreamFailure {
            status: Some(503),
            body: String::new(),
            detail: "openai chat upstream: status code 503".to_string(),
        };
        assert!(crate::runtime::describe_upstream_refusal(&empty).contains("empty body"));
    }

    /// The excerpt is bounded and redacted before it is written anywhere.
    #[test]
    fn the_upstream_excerpt_is_bounded_and_strips_credential_shaped_runs() {
        let secret = "0123456789abcdef0123456789abcdef";
        let redacted = crate::facade_log::clamp_upstream_body(&format!(
            r#"{{"error":"unauthorized","key":"{secret}"}}"#
        ));
        assert!(!redacted.contains(secret), "{redacted}");
        assert!(redacted.contains("unauthorized"), "the reason survives: {redacted}");

        let long = "x".repeat(4096);
        let clamped = crate::facade_log::clamp_upstream_body(&long);
        assert!(clamped.len() <= 2048 + 4, "bounded to 2 KiB, got {}", clamped.len());
        assert!(clamped.ends_with('…'));

        // A short, ordinary error document is left exactly as it is.
        let plain = r#"{"error":{"message":"invalid tool schema"}}"#;
        assert_eq!(crate::facade_log::clamp_upstream_body(plain), plain);
    }

    // ------------------------------------------------------------- M8.3b

    /// A busy engine is answered with the host's OWN status and typed name.
    /// Before this, the two-requester case reached Codex as an anonymous
    /// `502 upstream_error` — after up to 120 s of waiting — with nothing in it
    /// a person or a retry loop could act on.
    #[test]
    fn a_busy_engine_is_a_typed_retryable_refusal_on_the_responses_wire() {
        let queue_full = crate::runtime::read_retryable_refusal_body(
            429,
            r#"{"error":"slot_queue_full","done":true,"retryable":true,"retryAfterMs":250}"#,
        )
        .expect("the host's own envelope");
        let document = retryable_refusal_document(&queue_full);
        assert_eq!(document["error"]["code"], json!("slot_queue_full"), "the host's name, verbatim");
        assert_eq!(document["error"]["type"], json!("rate_limit_error"), "429 is a rate limit");
        assert_eq!(document["error"]["retryAfterMs"], json!(250), "the delay the host measured");
        assert!(
            document["error"]["message"].as_str().is_some_and(|text| text.contains("busy")),
            "the sentence says what happened: {document}",
        );

        let wait_timeout = crate::runtime::read_retryable_refusal_body(
            503,
            r#"{"error":"slot_wait_timeout","done":true,"retryable":true,"retryAfterMs":250}"#,
        )
        .expect("the 120 s wait timeout");
        let document = retryable_refusal_document(&wait_timeout);
        assert_eq!(document["error"]["code"], json!("slot_wait_timeout"));
        assert_eq!(document["error"]["type"], json!("server_error"), "503 is not a rate limit");
    }

    // ---------------------------------- a resumed thread's developer items

    /// Synthetic resumed thread with a second developer item after a tool call.
    const CAPTURED_RESUMED_THREAD_REQUEST: &str =
        include_str!("../tests/fixtures/codex-0.154.0-resumed-thread-responses-request.json");

    #[test]
    fn the_leading_run_of_developer_items_is_still_the_system_channel() {
        let body = json!({
            "model": "qwen3.8:27b",
            "instructions": "be terse",
            "input": [
                { "type": "message", "role": "developer", "content": [{ "type": "input_text", "text": "skills" }] },
                { "type": "message", "role": "system", "content": "more setup" },
                { "type": "message", "role": "user", "content": "go" },
            ],
        });
        let messages = translate_responses_request(&body).expect("translates")["messages"].clone();
        let roles: Vec<&str> =
            messages.as_array().unwrap().iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(
            roles,
            vec!["system", "user"],
            "instructions plus an unbroken leading run keep the system channel",
        );
        assert_eq!(messages[0]["content"], json!("be terse\n\nskills\n\nmore setup"));
    }

    /// The defect, stated as the engine states it.
    ///
    /// Qwen3.8-27B's template merges the LEADING run of system/developer
    /// messages and then `raise_exception('System message must be at the
    /// beginning.')` for any later one, which llama-server answers as HTTP 500
    /// — before a single token is read. Reproduced against llama.cpp b10453 and
    /// the shipped weights: 500 in 7 ms for `[system, user, system]`, 200 for
    /// `[system, user, user]`.
    #[test]
    fn a_developer_item_after_the_conversation_is_carried_as_user_verbatim() {
        let body = json!({
            "model": "qwen3.8:27b",
            "instructions": "be terse",
            "input": [
                { "type": "message", "role": "developer", "content": [{ "type": "input_text", "text": "skills v1" }] },
                { "type": "message", "role": "user", "content": "go" },
                { "type": "message", "role": "developer", "content": [{ "type": "input_text", "text": "skills v2" }] },
                { "type": "message", "role": "user", "content": "again" },
            ],
        });
        let translated = translate_responses_request(&body).expect("translates");
        let messages = translated["messages"].as_array().expect("messages").clone();
        let roles: Vec<&str> = messages.iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, vec!["system", "user", "user", "user"]);
        assert_eq!(
            messages[2]["content"], json!("skills v2"),
            "the text is carried verbatim, in place — only the role the engine cannot render changed",
        );
        assert!(
            messages.iter().skip(2).all(|m| m["role"] != json!("system")),
            "no system turn may follow the conversation: {translated}",
        );
    }

    /// An assistant or tool turn ALSO ends the leading run — a `developer` item
    /// after a replayed tool result is exactly the case the captured request
    /// carries, and it must not be readmitted to the system channel.
    #[test]
    fn a_tool_turn_ends_the_leading_system_run_too() {
        let body = json!({
            "model": "qwen3.8:27b",
            "input": [
                { "type": "message", "role": "developer", "content": "setup" },
                { "type": "function_call", "call_id": "c1", "name": "exec_command", "arguments": "{}" },
                { "type": "function_call_output", "call_id": "c1", "output": "ok" },
                { "type": "message", "role": "developer", "content": "refreshed setup" },
            ],
        });
        let translated = translate_responses_request(&body).expect("translates");
        let messages = translated["messages"].as_array().expect("messages");
        assert_eq!(messages[0]["role"], json!("system"));
        assert_eq!(messages[1]["role"], json!("assistant"));
        assert_eq!(messages[2]["role"], json!("tool"));
        assert_eq!(messages[3]["role"], json!("user"), "the refreshed setup cannot be a system turn here");
        assert_eq!(messages[3]["content"], json!("refreshed setup"));
    }

    #[test]
    fn the_captured_codex_turn_translates_into_a_body_the_engine_can_render() {
        let body: Value =
            serde_json::from_str(CAPTURED_RESUMED_THREAD_REQUEST).expect("the capture parses");
        // Include nested tools and the hosted web search in the count.
        assert_eq!(crate::facade_log::count_responses_tools(&body), 24);
        let developers = body["input"]
            .as_array()
            .expect("input")
            .iter()
            .filter(|item| item["role"] == json!("developer"))
            .count();
        assert_eq!(developers, 2, "a resumed thread re-states its developer context");

        let translated = translate_responses_request(&body).expect("translates");
        let messages = translated["messages"].as_array().expect("messages");
        let first_non_system = messages
            .iter()
            .position(|message| message["role"] != json!("system"))
            .expect("the conversation starts somewhere");
        assert!(
            messages.iter().skip(first_non_system).all(|message| message["role"] != json!("system")),
            "the engine's template refuses a system turn after index {first_non_system}",
        );
        // The second developer item is still in the prompt, in its own place,
        // with its text intact — honoured, not dropped.
        assert!(
            messages.iter().skip(first_non_system).any(|message| {
                message["role"] == json!("user")
                    && message["content"]
                        .as_str()
                        .is_some_and(|text| text.contains("<skills_instructions>"))
            }),
            "the re-stated developer context must survive the translation",
        );
        // And every tool the harness offered is still offered.
        assert_eq!(translated["tools"].as_array().expect("tools").len(), 23,
            "24 counted tools minus the hosted `web_search`, which has no local executor");
    }

    #[test]
    fn a_refused_request_is_kept_bounded_and_redacted() {
        let secret = "0123456789abcdef0123456789abcdef";
        let body = json!({ "model": "qwen3.8:27b", "messages": [], "key": secret });
        let payload = crate::facade_log::refused_request_payload(&body);
        assert!(!payload.contains(secret), "{payload}");
        assert!(payload.contains("qwen3.8:27b"), "the request is still readable: {payload}");

        let huge = json!({ "model": "m", "messages": [{ "role": "user", "content": "x".repeat(200_000) }] });
        let payload = crate::facade_log::refused_request_payload(&huge);
        assert!(payload.len() <= 64 * 1024 + 4, "bounded to 64 KiB, got {}", payload.len());
        assert!(payload.ends_with('…'));
    }

    /// Codex's freeform `apply_patch`, as Codex 0.156.1 declares it when the
    /// catalog says `apply_patch_tool_type: "freeform"`.
    fn apply_patch_tool() -> Value {
        json!({ "type": "custom", "name": "apply_patch", "description": "Edit files with a patch.",
            "format": { "type": "grammar", "syntax": "lark", "definition": "start: begin_patch hunk+ end_patch" } })
    }

    #[test]
    fn a_custom_tool_becomes_a_one_string_chat_function_with_its_grammar() {
        let body = json!({ "model": "m", "input": "x", "tools": [apply_patch_tool(),
            { "type": "function", "name": "shell", "parameters": { "type": "object" } }],
            "tool_choice": { "type": "custom", "name": "apply_patch" } });
        let translated = translate_responses_request(&body).unwrap();
        let tools = translated["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0]["type"], "function");
        assert_eq!(tools[0]["function"]["name"], "apply_patch");
        assert_eq!(tools[0]["function"]["parameters"], json!({"type":"object","properties":{"input":{"type":"string"}},
            "required":["input"],"additionalProperties":false}));
        let description = tools[0]["function"]["description"].as_str().unwrap();
        assert!(description.starts_with("Edit files with a patch."), "{description}");
        assert!(description.contains("`input`"), "{description}");
        assert!(description.contains("lark grammar"), "{description}");
        assert!(description.contains("start: begin_patch hunk+ end_patch"), "{description}");
        assert_eq!(translated["tool_choice"], json!({ "type": "function", "function": { "name": "apply_patch" } }));
        let names = tool_namespaces(&body);
        assert!(names.is_custom("apply_patch"));
        assert!(!names.is_custom("shell"));
    }

    #[test]
    fn a_buffered_call_to_a_custom_tool_is_a_custom_tool_call_with_its_input() {
        let patch = "*** Begin Patch\n*** Add File: a.txt\n+Ș 🧠\n*** End Patch";
        let names = tool_namespaces(&json!({ "tools": [apply_patch_tool()] }));
        for (arguments, expected) in [
            (json!({ "input": patch }).to_string(), patch),
            // Not JSON, or JSON without a string `input`: the raw arguments.
            (patch.to_string(), patch),
            ("{\"patch\":1}".to_string(), "{\"patch\":1}"),
        ] {
            let upstream = json!({ "choices": [{ "finish_reason": "tool_calls", "message": { "tool_calls": [
                { "id": "call_p", "function": { "name": "apply_patch", "arguments": arguments } },
                { "id": "call_s", "function": { "name": "shell", "arguments": "{}" } },
            ] } }] });
            let mut document = build_responses_document("m", &upstream, "r", 1, None);
            custom_tool_calls(&mut document, &names);
            let output = document["output"].as_array().unwrap();
            assert_eq!(output[0]["type"], "custom_tool_call");
            assert_eq!(output[0]["call_id"], "call_p");
            assert_eq!(output[0]["name"], "apply_patch");
            assert_eq!(output[0]["input"], expected);
            assert_eq!(output[0]["status"], "completed");
            assert!(output[0].get("arguments").is_none());
            assert_eq!(output[1]["type"], "function_call", "other tools are untouched");
            assert!(is_tool_call_item(&output[0]));
            assert_eq!(tool_call_payload(&output[0]), Some(expected));
        }
    }

    #[test]
    fn a_custom_tool_round_trip_reaches_the_engine_as_one_tool_turn() {
        let patch = "*** Begin Patch\n*** Delete File: old.txt\n*** End Patch";
        let translated = translate_responses_request(&json!({ "model": "m", "tools": [apply_patch_tool()], "input": [
            { "type": "message", "role": "user", "content": "edit" },
            { "type": "function_call", "call_id": "c1", "name": "shell", "arguments": "{}" },
            { "type": "custom_tool_call", "call_id": "c2", "name": "apply_patch", "input": patch, "status": "completed" },
            { "type": "function_call_output", "call_id": "c1", "output": "ok" },
            { "type": "custom_tool_call_output", "call_id": "c2", "output": [{ "type": "input_text", "text": "Success" }] },
        ] })).unwrap();
        let messages = translated["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 4);
        let calls = messages[1]["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2, "adjacent calls share one assistant turn");
        assert_eq!(calls[1]["id"], "c2");
        assert_eq!(calls[1]["type"], "function");
        assert_eq!(calls[1]["function"]["name"], "apply_patch");
        let arguments: Value = serde_json::from_str(calls[1]["function"]["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(arguments, json!({ "input": patch }));
        assert_eq!(messages[3]["role"], "tool");
        assert_eq!(messages[3]["tool_call_id"], "c2");
        assert!(messages[3]["content"].as_str().unwrap().contains("Success"));
        let missing = translate_responses_request(&json!({ "model": "m", "input": [
            { "type": "custom_tool_call_output", "output": "x" }] })).unwrap_err();
        assert_eq!(missing.code, "invalid_input");
        assert!(missing.message.contains("custom_tool_call_output"));
    }

    #[test]
    fn a_streamed_custom_tool_call_opens_and_closes_without_function_argument_events() {
        let names = tool_namespaces(&json!({ "tools": [apply_patch_tool()] }));
        let patch = "*** Begin Patch\n*** End Patch";
        let arguments = json!({ "input": patch }).to_string();
        for managed in [false, true] {
            let mut bytes = Vec::new();
            let mut emitter = Emitter { client: &mut bytes, sequence_number: 0, namespaces: &names,
                managed_terminal: managed, last_client_write: std::time::Instant::now() };
            let mut open = OpenItem::None;
            let mut next_output_index = 0;
            let mut finished_items = Vec::new();
            ensure_function_item(&mut emitter, &mut open, &mut next_output_index, &mut finished_items, 0,
                Some("call_p"), Some("apply_patch")).unwrap();
            if let OpenItem::FunctionCall { arguments: buffer, .. } = &mut open { buffer.push_str(&arguments); }
            close_open_item(&mut emitter, &mut open, &mut finished_items).unwrap();
            if managed { terminal::release_tools(&mut emitter, &mut finished_items, false).unwrap(); }
            let wire = String::from_utf8(bytes).unwrap();
            assert!(!wire.contains("function_call_arguments"), "{wire}");
            let added = wire.find("event: response.output_item.added").expect("added");
            let input_done = wire.find("event: response.custom_tool_call_input.done").expect("input done");
            let done = wire.find("event: response.output_item.done").expect("done");
            assert!(added < input_done && input_done < done, "{wire}");
            assert!(wire[added..input_done].contains("\"type\":\"custom_tool_call\""), "{wire}");
            assert!(wire[added..input_done].contains("\"input\":\"\""), "{wire}");
            assert_eq!(finished_items.len(), 1);
            assert_eq!(finished_items[0]["type"], "custom_tool_call");
            assert_eq!(finished_items[0]["call_id"], "call_p");
            assert_eq!(finished_items[0]["input"], patch);
            assert_eq!(finished_items[0]["status"], "completed");
            let data = wire[done..].lines().nth(1).and_then(|line| line.strip_prefix("data: ")).unwrap();
            let event: Value = serde_json::from_str(data).unwrap();
            assert_eq!(event["item"]["input"], patch);
        }
    }

    #[test]
    fn custom_input_delta_is_decoded_utf8_and_released_once_at_a_safe_terminal() {
        let names = tool_namespaces(&json!({"tools":[apply_patch_tool()]}));
        let patch = "*** Begin Patch\n+șir 🧠 \\\"citat\\\"\n*** End Patch";
        for managed in [false, true] {
            let mut bytes = Vec::new();
            let mut emitter = Emitter { client: &mut bytes, sequence_number: 0, namespaces: &names,
                managed_terminal: managed, last_client_write: std::time::Instant::now() };
            let mut open = OpenItem::None;
            let mut next = 0;
            let mut items = Vec::new();
            ensure_function_item(&mut emitter, &mut open, &mut next, &mut items, 0, Some("call_p"), Some("apply_patch")).unwrap();
            if let OpenItem::FunctionCall { arguments, .. } = &mut open {
                arguments.push_str(&json!({"input":patch}).to_string());
            }
            close_open_item(&mut emitter, &mut open, &mut items).unwrap();
            if managed { terminal::release_tools(&mut emitter, &mut items, false).unwrap(); }
            let wire = String::from_utf8(bytes).unwrap();
            let deltas: Vec<Value> = wire.lines().filter_map(|s| s.strip_prefix("data: "))
                .map(|s| serde_json::from_str::<Value>(s).unwrap())
                .filter(|v| v["type"] == "response.custom_tool_call_input.delta").collect();
            assert_eq!(deltas.len(), 1, "{wire}");
            assert_eq!(deltas[0]["delta"], patch);
            assert_eq!(deltas[0]["item_id"], items[0]["id"]);
            assert_eq!(deltas[0]["output_index"], 0);
            assert!(wire.find("custom_tool_call_input.delta").unwrap() < wire.find("custom_tool_call_input.done").unwrap());
            assert!(!wire.contains("function_call_arguments"));
        }
    }

    #[test]
    fn a_cut_custom_call_releases_neither_delta_nor_done() {
        let names = tool_namespaces(&json!({"tools":[apply_patch_tool()]}));
        let mut bytes = Vec::new();
        let mut emitter = Emitter { client: &mut bytes, sequence_number: 0, namespaces: &names,
            managed_terminal: true, last_client_write: std::time::Instant::now() };
        let mut items = vec![json!({"type":"custom_tool_call","id":"ctc","call_id":"call_p","input":"partial","status":"in_progress"})];
        terminal::release_tools(&mut emitter, &mut items, true).unwrap();
        assert!(bytes.is_empty());
        assert_eq!(items[0]["status"], "incomplete");
    }

    #[test]
    fn explicit_template_controls_survive_responses_projection_without_inventing_defaults() {
        let body = json!({"model":"m","input":"text","chat_template_kwargs":{"enable_thinking":false},
            "reasoning_budget_tokens":42,"reasoning_budget_message":"Finish reasoning."});
        let projected = translate_responses_request(&body).unwrap();
        for field in ["chat_template_kwargs", "reasoning_budget_tokens", "reasoning_budget_message"] {
            assert_eq!(projected[field], body[field], "{field}");
        }
        for (field, value) in [("chat_template_kwargs",json!(false)),
            ("chat_template_kwargs",json!({"enable_thinking":"false"})),
            ("reasoning_budget_tokens",json!(-2)), ("reasoning_budget_message",json!([]))] {
            let mut invalid = json!({"model":"m","input":"text"}); invalid[field] = value;
            assert!(translate_responses_request(&invalid).is_err(), "{field}");
        }
        let default = translate_responses_request(&json!({"model":"m","input":"text"})).unwrap();
        assert!(default.get("chat_template_kwargs").is_none());
        assert!(default.get("reasoning_budget_tokens").is_none());
    }

    /// 10 Dec 2026: Codex attachments (`input_image`) and `view_image` tool
    /// output reach a vision model as `image_url` parts; a text model still
    /// refuses them by name.
    #[test]
    fn a_vision_model_receives_codex_images_as_image_url_parts() {
        let body = json!({"model":"m","input":[
            {"type":"message","role":"user","content":[
                {"type":"input_text","text":"Describe it"},
                {"type":"input_image","image_url":"data:image/png;base64,iVBORw0K","detail":"auto"},
            ]},
            {"type":"function_call","call_id":"call_1","name":"view_image","arguments":"{}"},
            {"type":"function_call_output","call_id":"call_1","output":[
                {"type":"input_image","image_url":"data:image/png;base64,iVBORw0K"},
            ]},
        ]});
        let translated = translate_responses_request_with_vision(&body, true).unwrap_or_else(|e| panic!("{}", e.message));
        let messages = translated["messages"].as_array().unwrap();
        assert_eq!(messages[0], json!({"role":"user","content":[
            {"type":"text","text":"Describe it"},
            {"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0K"}},
        ]}));
        assert_eq!(messages[2]["role"], "tool");
        assert_eq!(messages[2]["content"], "");
        assert_eq!(messages[3], json!({"role":"user","content":[
            {"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0K"}},
        ]}));
        let refused = translate_responses_request(&body).err().expect("a text model refuses images");
        assert!(refused.message.contains("input_image"), "{}", refused.message);
    }
