
    use super::*;

    #[test]
    fn request_translation_carries_system_tools_and_sampling() {
        let body = json!({
            "model": "qwen2.5:0.5b",
            "max_tokens": 512,
            "temperature": 0.2,
            "top_p": 0.9,
            "top_k": 40,
            "stop_sequences": ["END"],
            "system": [{ "type": "text", "text": "be brief" }],
            "messages": [
                { "role": "user", "content": "hi" },
            ],
            "tools": [{
                "name": "get_weather",
                "description": "weather lookup",
                "input_schema": { "type": "object", "properties": { "city": { "type": "string" } } },
            }],
            "tool_choice": { "type": "any" },
            "metadata": { "user_id": "ignored" },
        });
        let openai = translate_messages_request(&body).expect("translates");
        assert_eq!(openai["model"], json!("qwen2.5:0.5b"));
        let messages = openai["messages"].as_array().expect("messages");
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0], json!({ "role": "system", "content": "be brief" }));
        assert_eq!(messages[1], json!({ "role": "user", "content": "hi" }));
        assert_eq!(openai["tools"][0]["type"], json!("function"));
        assert_eq!(openai["tools"][0]["function"]["name"], json!("get_weather"));
        assert_eq!(
            openai["tools"][0]["function"]["parameters"]["properties"]["city"]["type"],
            json!("string"),
        );
        assert_eq!(openai["tool_choice"], json!("required"));
        assert_eq!(openai["max_tokens"], json!(512));
        assert_eq!(openai["temperature"], json!(0.2));
        assert_eq!(openai["top_p"], json!(0.9));
        assert_eq!(openai["top_k"], json!(40));
        assert_eq!(openai["stop"], json!(["END"]));
        assert!(openai.get("metadata").is_none());
    }

    #[test]
    fn tool_use_and_tool_result_round_trip_with_stable_ids() {
        let body = json!({
            "model": "m",
            "max_tokens": 16,
            "messages": [
                { "role": "user", "content": "weather in Oslo?" },
                { "role": "assistant", "content": [
                    { "type": "text", "text": "checking" },
                    { "type": "tool_use", "id": "toolu_abc123", "name": "get_weather", "input": { "city": "Oslo" } },
                ] },
                { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "toolu_abc123", "content": "12°C" },
                ] },
            ],
        });
        let openai = translate_messages_request(&body).expect("translates");
        let messages = openai["messages"].as_array().expect("messages");
        assert_eq!(messages.len(), 3);
        let assistant = &messages[1];
        assert_eq!(assistant["role"], json!("assistant"));
        assert_eq!(assistant["content"], json!("checking"));
        assert_eq!(assistant["tool_calls"][0]["id"], json!("toolu_abc123"));
        assert_eq!(assistant["tool_calls"][0]["function"]["name"], json!("get_weather"));
        assert_eq!(
            serde_json::from_str::<Value>(assistant["tool_calls"][0]["function"]["arguments"].as_str().unwrap())
                .unwrap(),
            json!({ "city": "Oslo" }),
        );
        let tool = &messages[2];
        assert_eq!(tool["role"], json!("tool"));
        assert_eq!(tool["tool_call_id"], json!("toolu_abc123"), "the incoming id IS the outgoing id");
        assert_eq!(tool["content"], json!("12°C"));
    }

    #[test]
    fn image_blocks_are_refused_by_name() {
        let body = json!({
            "model": "m",
            "max_tokens": 16,
            "messages": [{ "role": "user", "content": [
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "..." } },
            ] }],
        });
        let refusal = translate_messages_request(&body).expect_err("image refuses");
        assert!(refusal.contains("image"), "refusal names the block: {refusal}");
    }

    /// RC-5: the Messages document carries the engine's MEASURED timings as a
    /// usage extension under the names the telemetry consumer reads.
    /// 6 Dec 2026 (Neon, Qwen4 on 32K): a `length` stop that filled the loaded
    /// window is the Messages API's `model_context_window_exceeded`; one below
    /// it stays the caller's own `max_tokens` cap.
    #[test]
    fn a_length_stop_that_fills_the_window_is_a_context_window_stop() {
        let full = json!({
            "choices": [{ "message": { "role": "assistant", "content": "cut" }, "finish_reason": "length" }],
            "usage": { "prompt_tokens": 31431, "completion_tokens": 1337 },
        });
        let document = translate_messages_response_in_window("m:1b", &full, "msg_t", Some(32768));
        assert_eq!(document["stop_reason"], json!("model_context_window_exceeded"));
        let capped = json!({
            "choices": [{ "message": { "role": "assistant", "content": "cut" }, "finish_reason": "length" }],
            "usage": { "prompt_tokens": 1000, "completion_tokens": 512 },
        });
        let document = translate_messages_response_in_window("m:1b", &capped, "msg_t", Some(32768));
        assert_eq!(document["stop_reason"], json!("max_tokens"));
        assert_eq!(stop_reason_in_window(Some("length"), 31431, 1337, None), "max_tokens", "an unknown window keeps today's answer");
        assert_eq!(stop_reason_in_window(Some("length"), 31431, 1337, Some(32768)), "model_context_window_exceeded");
    }

    #[test]
    fn the_messages_document_passes_llama_timings_through_as_a_usage_extension() {
        let upstream = json!({
            "choices": [{ "message": { "role": "assistant", "content": "hi" } }],
            "usage": { "prompt_tokens": 7, "completion_tokens": 20 },
            "timings": {
                "prompt_n": 7,
                "prompt_ms": 31.5,
                "predicted_n": 20,
                "predicted_ms": 640.0,
            },
        });
        let document = translate_messages_response("m:1b", &upstream, "msg_t");
        assert_eq!(document["usage"]["input_tokens"], json!(7));
        assert_eq!(document["usage"]["output_tokens"], json!(20));
        assert_eq!(document["usage"]["codevalanche"]["promptTokens"], json!(7.0));
        assert_eq!(document["usage"]["codevalanche"]["promptMs"], json!(31.5));
        assert_eq!(document["usage"]["codevalanche"]["predictedTokens"], json!(20.0));
        assert_eq!(document["usage"]["codevalanche"]["predictedMs"], json!(640.0));

        // An engine that measured nothing publishes no extension.
        let bare = json!({
            "choices": [{ "message": { "role": "assistant", "content": "hi" } }],
            "usage": { "prompt_tokens": 1, "completion_tokens": 2 },
        });
        let document = translate_messages_response("m:1b", &bare, "msg_t");
        assert!(document["usage"].get("codevalanche").is_none());
    }

    #[test]
    fn response_translation_puts_thinking_first_and_maps_stop_reasons() {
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
                "finish_reason": "tool_calls",
            }],
            "usage": { "prompt_tokens": 7, "completion_tokens": 20, "total_tokens": 27 },
        });
        let document = translate_messages_response("m:1b", &upstream, "msg_test");
        assert_eq!(document["id"], json!("msg_test"));
        assert_eq!(document["model"], json!("m:1b"));
        let content = document["content"].as_array().expect("content");
        assert_eq!(content[0]["type"], json!("thinking"), "thinking block is FIRST");
        assert_eq!(content[0]["thinking"], json!("chain"));
        assert_eq!(content[1]["type"], json!("text"));
        assert_eq!(content[1]["text"], json!("answer"));
        assert_eq!(content[2]["type"], json!("tool_use"));
        assert_eq!(content[2]["id"], json!("call_9"), "tool id passes through verbatim");
        assert_eq!(content[2]["input"], json!({ "city": "Oslo" }));
        assert_eq!(document["stop_reason"], json!("tool_use"));
        assert_eq!(document["usage"], json!({ "input_tokens": 7, "output_tokens": 20 }));

        assert_eq!(map_stop_reason(Some("stop")), "end_turn");
        assert_eq!(map_stop_reason(Some("length")), "max_tokens");
        assert_eq!(map_stop_reason(Some("tool_calls")), "tool_use");
        assert_eq!(map_stop_reason(Some("anything_else")), "end_turn");
        assert_eq!(map_stop_reason(None), "end_turn");
    }

    #[test]
    fn count_tokens_estimate_is_deterministic_and_char_based() {
        let body = json!({
            "model": "m",
            "system": "abcd",
            "messages": [{ "role": "user", "content": "efgh" }],
        });
        // 8 chars -> ceil(8/4) = 2, and the same input always yields the same
        // estimate.
        assert_eq!(estimate_input_tokens(&body), 2);
        assert_eq!(estimate_input_tokens(&body), 2);
        // The floor is 1: an empty request still costs at least one token.
        assert_eq!(estimate_input_tokens(&json!({ "messages": [] })), 1);
    }

    #[test]
    fn in_array_system_turns_stay_in_place_as_user_reminders_to_preserve_kv_cache() {
        // Live finding 2026-12-07 (backing-engine.log): hoisting mid-conversation
        // `role:"system"` turns into `messages[0]` mutated the leading system
        // prompt by +35/+86 tokens and erased every llama-server context
        // checkpoint (forcing 2.5 min full re-prefills). Emitting them in place
        // as `<system-reminder>` user turns satisfies Qwen's chat template (no
        // `role:"system"` after `user`) while keeping `messages[0]` byte-stable.
        let body = serde_json::json!({
            "model": "qwen4:35b",
            "max_tokens": 16,
            "system": "Top-level system.",
            "messages": [
                { "role": "user", "content": "hello" },
                { "role": "system", "content": [{ "type": "text", "text": "In-array system." }] }
            ]
        });
        let translated = translate_messages_request(&body).expect("translates");
        let messages = translated["messages"].as_array().expect("messages");
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0], serde_json::json!({ "role": "system", "content": "Top-level system." }));
        assert_eq!(messages[1], serde_json::json!({ "role": "user", "content": "hello" }));
        assert_eq!(
            messages[2],
            serde_json::json!({ "role": "user", "content": "<system-reminder>\nIn-array system.\n</system-reminder>" })
        );
        assert!(
            messages[1..].iter().all(|m| m["role"] != "system"),
            "no system turn may remain after the leading system message"
        );
    }

    #[test]
    fn cached_system_prefix_stays_frozen_when_trailing_uncached_system_block_changes() {
        let turn1 = serde_json::json!({
            "model": "qwen4:35b",
            "max_tokens": 64,
            "system": [
                { "type": "text", "text": "Static 15K prompt.", "cache_control": { "type": "ephemeral" } },
                { "type": "text", "text": "Dynamic reminder v1 (+35 tokens)" }
            ],
            "messages": [
                { "role": "user", "content": "turn 1" },
                { "role": "assistant", "content": "ok", "tool_calls": [] }
            ]
        });
        let turn2 = serde_json::json!({
            "model": "qwen4:35b",
            "max_tokens": 64,
            "system": [
                { "type": "text", "text": "Static 15K prompt.", "cache_control": { "type": "ephemeral" } },
                { "type": "text", "text": "Dynamic reminder v2 (+86 tokens, changed!)" }
            ],
            "messages": [
                { "role": "user", "content": "turn 1" },
                { "role": "assistant", "content": "ok" },
                { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "t1", "content": "tool ok" }
                ] }
            ]
        });
        let out1 = translate_messages_request(&turn1).expect("turn1 translates");
        let mut out2 = translate_messages_request(&turn2).expect("turn2 translates");
        // Leading system message MUST be bit-for-bit identical across both turns!
        assert_eq!(out1["messages"][0], out2["messages"][0]);
        assert_eq!(out1["messages"][0]["content"], serde_json::json!("Static 15K prompt."));
        // Trailing dynamic block lands at the end as a <system-reminder>, preserving prefix.
        assert_eq!(
            out2["messages"].as_array().unwrap().last().unwrap()["content"],
            serde_json::json!("<system-reminder>\nDynamic reminder v2 (+86 tokens, changed!)\n</system-reminder>")
        );
        // Adaptive speed profile still recognizes the preceding role:"tool" as a tool continuation!
        apply_adaptive_speed_profile(&mut out2, "balanced");
        assert_eq!(out2["reasoning_budget_tokens"], serde_json::json!(768));
    }

    // ------------------------------------------------------------- M8.3b

    /// The same busy engine, in the Messages vocabulary Claude Code reads.
    /// `overloaded_error` is a word that client already understands as "come
    /// back"; the anonymous `api_error` it used to get is not.
    #[test]
    fn a_busy_engine_is_a_typed_retryable_refusal_on_the_messages_wire() {
        let queue_full = crate::runtime::read_retryable_refusal_body(
            429,
            r#"{"error":"slot_queue_full","done":true,"retryable":true,"retryAfterMs":250}"#,
        )
        .expect("the host's own envelope");
        let document = retryable_refusal_document(&queue_full);
        assert_eq!(document["type"], serde_json::json!("error"), "the Messages envelope shape");
        assert_eq!(document["error"]["code"], serde_json::json!("slot_queue_full"));
        assert_eq!(document["error"]["type"], serde_json::json!("rate_limit_error"));
        assert_eq!(document["error"]["retryAfterMs"], serde_json::json!(250));

        let wait_timeout = crate::runtime::read_retryable_refusal_body(
            503,
            r#"{"error":"slot_wait_timeout","done":true,"retryable":true,"retryAfterMs":250}"#,
        )
        .expect("the 120 s wait timeout");
        let document = retryable_refusal_document(&wait_timeout);
        assert_eq!(document["error"]["code"], serde_json::json!("slot_wait_timeout"));
        assert_eq!(
            document["error"]["type"],
            serde_json::json!("overloaded_error"),
            "a busy engine is overloaded, not a malformed request",
        );
    }

    #[test]
    fn count_tokens_uses_loaded_host_tokenize_endpoint_before_heuristic_fallback() {
        let server = tiny_http::Server::http("127.0.0.1:0").expect("bind mock host");
        let port = server.server_addr().to_ip().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(None::<(String, String, Value)>));
        let seen_thread = std::sync::Arc::clone(&seen);
        let handle = std::thread::spawn(move || {
            let mut req = server.recv().expect("receive tokenize");
            let auth = req
                .headers()
                .iter()
                .find(|h| h.field.equiv("Authorization"))
                .map(|h| h.value.as_str().to_string())
                .unwrap_or_default();
            let mut raw = String::new();
            req.as_reader().read_to_string(&mut raw).unwrap();
            let parsed: Value = serde_json::from_str(&raw).unwrap();
            *seen_thread.lock().unwrap() = Some((req.url().to_string(), auth, parsed));
            let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
            req.respond(tiny_http::Response::from_string(r#"{"input_tokens":4242}"#).with_header(header)).unwrap();
        });
        let body = serde_json::json!({
            "model": "ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
            "system": "sys",
            "messages": [{ "role": "user", "content": "hi" }],
            "tools": [{ "name": "Bash", "description": "run", "input_schema": { "type": "object" } }]
        });
        let counted = count_tokens_for_body(Some((port, "tok-123".to_string())), &body);
        assert_eq!(counted, 4242, "loaded model must use llama-server /tokenize, not chars/4");
        handle.join().unwrap();
        let (url, auth, forwarded) = seen.lock().unwrap().take().expect("host was called");
        assert_eq!(url, "/tokenize");
        assert_eq!(auth, "Bearer tok-123");
        assert_eq!(forwarded["messages"][0]["role"], "system");
        assert_eq!(forwarded["tools"][0]["type"], "function");
        assert_eq!(count_tokens_for_body(None, &body), estimate_input_tokens(&body));
    }

    #[test]
    fn adaptive_thinking_respects_the_saved_mode() {
        for (requested, saved, supported, expected) in [
            ("adaptive", Some(false), Some(true), false),
            ("adaptive", Some(true), Some(true), true),
            ("adaptive", None, Some(true), true),
            ("adaptive", Some(false), None, true),
            ("enabled", Some(false), Some(true), true),
            ("disabled", Some(true), Some(true), false),
        ] {
            let input = json!({
                "model": "fixture",
                "messages": [{"role":"user","content":"Hello"}],
                "thinking": {"type": requested}
            });
            let settings = json!({"modelThinkingModes":{"fixture@sha256:d":saved}});
            let mut out = translate_messages_request(&input).unwrap();
            crate::runtime::local_thinking::apply_document(
                &settings, "fixture", "d", supported, &mut out,
            ).expect("apply saved mode");
            apply_compaction_speed_caps(&input, &mut out);
            apply_adaptive_speed_profile(&mut out, "balanced");
            assert_eq!(out["chat_template_kwargs"]["enable_thinking"], json!(expected), "{requested} {saved:?}");
            if requested == "adaptive" && !expected {
                assert!(out.get("reasoning_budget_tokens").is_none());
            }
        }
    }

    #[test]
    fn translate_messages_request_forwards_anthropic_thinking_budget_and_disabled() {
        let enabled = serde_json::json!({
            "model": "ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
            "max_tokens": 4096,
            "thinking": { "type": "enabled", "budget_tokens": 2048 },
            "messages": [{ "role": "user", "content": "hi" }]
        });
        let out = translate_messages_request(&enabled).expect("translates enabled thinking");
        assert_eq!(out["reasoning_budget_tokens"], serde_json::json!(2048));
        assert_eq!(out["chat_template_kwargs"]["enable_thinking"], serde_json::json!(true));

        let disabled = serde_json::json!({
            "model": "ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
            "max_tokens": 4096,
            "thinking": { "type": "disabled" },
            "messages": [{ "role": "user", "content": "hi" }]
        });
        let out_off = translate_messages_request(&disabled).expect("translates disabled thinking");
        assert_eq!(out_off["reasoning_budget_tokens"], serde_json::json!(0));
        assert_eq!(out_off["chat_template_kwargs"]["enable_thinking"], serde_json::json!(false));
    }

    fn tool_turn(name: &str, input: Value, output: &str) -> Value {
        translate_messages_request(&json!({
            "model":"fixture:1b",
            "messages":[
                {"role":"assistant","content":[{"type":"tool_use","id":"toolu_01","name":name,"input":input}]},
                {"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_01","content":output}]}
            ],
        })).unwrap()
    }

    fn prepared(body: &mut Value, scope: Option<PrefixScope>, cache: &Mutex<ToolResultPrefixCache>) -> PendingToolResults {
        let bytes = body.to_string().len();
        prepare_tool_results(body["messages"].as_array_mut().unwrap(), scope, bytes, cache)
    }

    #[test]
    fn microcompact_prefix_stabilizer_restores_only_committed_matching_calls_in_an_authenticated_round() {
        let mut entry = crate::catalog::CatalogEntry {
            id:"fixture".into(), tag:"fixture:1b".into(), model_id:"creator-local:fixture".into(),
            label:"fixture".into(), repo:"synthetic".into(), file:"fixture.gguf".into(), quant:"fixture".into(),
            size_bytes:4, sha256:"a".repeat(64), download_url:String::new(), architecture_runnable:true,
            chat_template:None, extra_parts:Vec::new(),
        };
        let binding = json!({"engineGeneration":1,"modelGeneration":1,"planVersion":"b".repeat(64),"contextWindowTokens":131_072});
        let (runtime, round) = crate::runtime::fixture_ready_round(&entry, 4567, "test-host", &binding);
        let claim = || round.request_lease(Arc::new(std::sync::atomic::AtomicBool::new(false))).unwrap();
        let mut first = claim();
        let first_scope = prefix_scope(first.authenticated_round(), 1, &entry, Some(131_072));
        assert!(first_scope.is_some());
        let cache = Mutex::default();
        let read = |result: &str| tool_turn("Read", json!({"file_path":"a.rs"}), result);
        let text = "export const hello = 'world';\n".repeat(40);
        let mut body = read(&text);
        let pending = prepared(&mut body, first_scope, &cache);
        assert!(cache.lock().unwrap().entries.is_empty(), "arrival must not publish the result");
        first.commit_round_authority().unwrap();
        assert!(first.authenticated_round().is_none());
        pending.publish(&body, &cache);

        let next = claim();
        let authenticated = next.authenticated_round();
        let scope = prefix_scope(authenticated, 1, &entry, Some(131_072));
        let mut restored = read(MICROCOMPACT_SENTINEL);
        assert_eq!(prepared(&mut restored, scope, &cache).restored, 1);
        assert_eq!(restored["messages"][1]["content"], text);
        let other_round = format!("round_{}", "d".repeat(32));
        let unrelated = [
            prefix_scope(None, 1, &entry, Some(131_072)),
            prefix_scope(Some((&other_round, 0)), 1, &entry, Some(131_072)),
            prefix_scope(authenticated, 2, &entry, Some(131_072)),
            prefix_scope(authenticated, 1, &entry, None),
            prefix_scope(authenticated, 1, &entry, Some(0)),
            prefix_scope(authenticated, 1, &entry, Some(16_384)),
            prefix_scope(Some(("round_fallback", 0)), 1, &entry, Some(131_072)),
        ];
        for other in unrelated {
            let mut cleared = read(MICROCOMPACT_SENTINEL);
            assert_eq!(prepared(&mut cleared, other, &cache).restored, 0);
            assert_eq!(cleared["messages"][1]["content"], MICROCOMPACT_SENTINEL);
        }
        assert!(prefix_scope(None, 1, &entry, Some(131_072)).is_none());
        assert!(prefix_scope(authenticated, 1, &entry, None).is_none());
        assert!(prefix_scope(authenticated, 1, &entry, Some(0)).is_none());
        assert!(prefix_scope(Some(("round_fallback", 0)), 1, &entry, Some(131_072)).is_none());
        entry.sha256 = "e".repeat(64);
        let other = prefix_scope(authenticated, 1, &entry, Some(131_072));
        assert_eq!(prepared(&mut read(MICROCOMPACT_SENTINEL), other, &cache).restored, 0);
        entry.sha256 = "a".repeat(64);
        entry.model_id.push_str("-other");
        let other = prefix_scope(authenticated, 1, &entry, Some(131_072));
        assert_eq!(prepared(&mut read(MICROCOMPACT_SENTINEL), other, &cache).restored, 0);
        for mut changed in [
            tool_turn("Read", json!({"file_path":"b.rs"}), MICROCOMPACT_SENTINEL),
            tool_turn("Write", json!({"file_path":"a.rs"}), MICROCOMPACT_SENTINEL),
        ] {
            assert_eq!(prepared(&mut changed, scope, &cache).restored, 0);
        }
        runtime.stop();
        assert!(next.authenticated_round().is_none());
    }

    #[test]
    fn microcompact_rejects_missing_duplicate_unbounded_and_conflicting_calls() {
        let cache = Mutex::default();
        let scope = Some(PrefixScope { key:[1;32], window:131_072 });
        let result = |text| tool_turn("Read", json!({"file_path":"a.rs"}), text);
        let mut original = result("first");
        drop(prepared(&mut original, scope, &cache));
        assert!(cache.lock().unwrap().entries.is_empty(), "an aborted request publishes nothing");
        prepared(&mut original, scope, &cache).publish(&original, &cache);
        let mut orphan = result(MICROCOMPACT_SENTINEL);
        orphan["messages"].as_array_mut().unwrap().remove(0);
        let mut duplicate = result(MICROCOMPACT_SENTINEL);
        let repeated = duplicate["messages"][1].clone();
        duplicate["messages"].as_array_mut().unwrap().push(repeated);
        let mut duplicate_call = result(MICROCOMPACT_SENTINEL);
        let call = duplicate_call["messages"][0]["tool_calls"][0].clone();
        duplicate_call["messages"][0]["tool_calls"].as_array_mut().unwrap().push(call);
        let mut oversized = result("never cache");
        oversized["messages"][0]["tool_calls"][0]["id"] = json!("x".repeat(257));
        oversized["messages"][1]["tool_call_id"] = json!("x".repeat(257));
        for mut malformed in [orphan, duplicate, duplicate_call, oversized] {
            let pending = prepared(&mut malformed, scope, &cache);
            assert_eq!(pending.restored, 0);
            assert!(pending.remember.is_empty());
        }
        let mut different = result("second");
        prepared(&mut different, scope, &cache).publish(&different, &cache);
        assert_eq!(prepared(&mut result(MICROCOMPACT_SENTINEL), scope, &cache).restored, 0);
        assert_eq!(cache.lock().unwrap().total_bytes, 0);
    }

    #[test]
    fn microcompact_restoration_is_atomic_and_includes_request_overhead() {
        let cache = Mutex::default();
        let scope = Some(PrefixScope { key:[2;32], window:32_768 });
        let pair = |content: &str| json!({"messages":[
            {"role":"assistant","tool_calls":[
                {"id":"a","type":"function","function":{"name":"Read","arguments":"{}"}},
                {"id":"b","type":"function","function":{"name":"Read","arguments":"{}"}}
            ]},
            {"role":"tool","tool_call_id":"a","content":content},
            {"role":"tool","tool_call_id":"b","content":content}
        ]});
        let mut original = pair(&"x".repeat(4400));
        prepared(&mut original, scope, &cache).publish(&original, &cache);
        let mut restored = pair(MICROCOMPACT_SENTINEL);
        assert_eq!(prepared(&mut restored, scope, &cache).restored, 2);
        let mut heavy = pair(MICROCOMPACT_SENTINEL);
        heavy["tools"] = json!([{"description":"z".repeat(7000)}]);
        let before = heavy.clone();
        assert_eq!(prepared(&mut heavy, scope, &cache).restored, 0);
        assert_eq!(heavy, before);
        let mut missing = pair(MICROCOMPACT_SENTINEL);
        missing["messages"][0]["tool_calls"][1]["function"]["arguments"] = json!("{\"other\":1}");
        let before = missing.clone();
        assert_eq!(prepared(&mut missing, scope, &cache).restored, 0);
        assert_eq!(missing, before);
    }

    #[test]
    fn microcompact_limits_number_and_size_of_entries() {
        let mut cache = ToolResultPrefixCache::default();
        for n in 0..MAX_PREFIX_ENTRIES + 2 {
            cache.insert(fingerprint(&[&n.to_le_bytes()]), "x");
        }
        assert_eq!(cache.entries.len(), MAX_PREFIX_ENTRIES);
        assert_eq!(cache.order.len(), MAX_PREFIX_ENTRIES);
        assert_eq!(cache.total_bytes, MAX_PREFIX_ENTRIES);
        assert!(!cache.entries.contains_key(&fingerprint(&[&0usize.to_le_bytes()])));
        cache.insert([0;32], &"x".repeat(TOOL_PREFIX_CACHE_MAX_ENTRY_BYTES + 1));
        assert!(cache.entries[&[0;32]].is_none());
        let large = "z".repeat(TOOL_PREFIX_CACHE_MAX_ENTRY_BYTES);
        for n in 1..=100 {
            cache.insert([n;32], &large);
        }
        assert_eq!(cache.total_bytes, TOOL_PREFIX_CACHE_MAX_BYTES);
        assert_eq!(cache.entries.len(), TOOL_PREFIX_CACHE_MAX_BYTES / TOOL_PREFIX_CACHE_MAX_ENTRY_BYTES);
    }

    #[test]
    fn a_text_only_summary_keeps_twelve_reads_inside_the_loaded_window() {
        let header = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.";
        let rules = "- Do NOT use Read, Bash, Grep or any other tool.\n- Return a <summary> block.";
        let task = "Your task is to create a detailed summary of the conversation so far, preserving decisions.";
        // Synthetic occupancy in the same four-byte units as the facade estimate.
        let mut turns = vec![json!({"role":"user","content":"Compare the twelve chapters."})];
        let files = (0..12).map(|i| format!("chapter-{i:02}: {}", "data".repeat(2045)))
            .collect::<Vec<_>>();
        let tools = (0..40).map(|i| json!({"name":if i == 0 {"Read".to_owned()} else {format!("Example{i}")},
            "description":"documentation ".repeat(72),"input_schema":{"type":"object"}})).collect::<Vec<_>>();
        for (i, body) in files.iter().enumerate() {
            assert_eq!(body.len(), 8192);
            let id = format!("read-{i}");
            turns.push(json!({"role":"assistant","content":[{"type":"tool_use","id":id,
                "name":"Read","input":{"file_path":format!("chapter-{i}.txt")}}]}));
            turns.push(json!({"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":body}]}));
        }
        let mut request = json!({"model":"fixture","max_tokens":4096,
            "system":"role ".repeat(3200),"messages":turns,"tools":tools,"tool_choice":{"type":"auto"}});
        let mut ordinary = translate_messages_request(&request).unwrap();
        prepare_summary_request(&request, &mut ordinary, Some(32_768));
        assert_eq!(ordinary["tools"].as_array().unwrap().len(), 40);
        request["messages"].as_array_mut().unwrap().push(json!({"role":"user",
            "content":format!("{header}\n\n{rules}\n\n{task}")}));
        let sent = request.clone();
        let original = translate_messages_request(&request).unwrap();
        let cost = |value: &Value| serde_json::to_vec(value).unwrap().len().div_ceil(4) as u64
            + value["max_tokens"].as_u64().unwrap();
        assert!(cost(&original) > 32_768);
        let mut out = original.clone();
        prepare_summary_request(&request, &mut out, Some(32_768));
        apply_adaptive_speed_profile(&mut out, "balanced");
        assert_eq!(out["max_tokens"], 1536);
        assert_eq!(out["reasoning_budget_tokens"], 0);
        assert_eq!(out["messages"], original["messages"]);
        assert_eq!(request, sent);
        let reads = out["messages"].as_array().unwrap().iter().filter(|m| m["role"] == "tool")
            .map(|m| m["content"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(reads, files);
        assert!(cost(&out) <= 32_768, "summary with all twelve reads requires {} units", cost(&out));
        assert!(out.get("tools").is_none() && out.get("tool_choice").is_none());
        for window in [Some(65_536), None] {
            let mut large = original.clone();
            prepare_summary_request(&request, &mut large, window);
            assert_eq!(large["tools"], original["tools"]);
        }
        request["tool_choice"] = json!({"type":"any"});
        let mut required = translate_messages_request(&request).unwrap();
        prepare_summary_request(&request, &mut required, Some(32_768));
        assert_eq!(required["tools"], original["tools"]);
        assert_eq!(required["tool_choice"], "required");
    }

    #[test]
    fn prefaced_summary_uses_compaction_budget() {
        let header = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.";
        let rules = "- Do NOT use Read, Bash, Grep or any other tool.\n- Return a <summary> block.";
        let task = "Your task is to create a detailed summary of the conversation so far, preserving decisions.";
        for separator in ["\n\n", "\r\n\r\n"] {
            let text = format!("{header}{separator}{rules}{separator}{task}");
            let request = json!({"model":"fixture","max_tokens":16384,
                "messages":[{"role":"user","content":[{"type":"text","text":text}]}]});
            let mut out = translate_messages_request(&request).unwrap();
            apply_compaction_speed_caps(&request, &mut out);
            apply_adaptive_speed_profile(&mut out, "balanced");
            assert_eq!(out["max_tokens"], 1536);
            assert_eq!(out["reasoning_budget_tokens"], 0);
            assert_eq!(out["chat_template_kwargs"]["enable_thinking"], false);
        }
        for text in [
            format!("{header}\n\nTranslate this example:\n\n{task}"),
            format!("{header}\n\n{rules}\n\n> {task}"),
            format!("{header}\n\n{rules}\n\n{}\n\n{task}", "x".repeat(2200)),
        ] {
            let mut out = json!({"max_tokens":8192});
            apply_compaction_speed_caps(&json!({"messages":[{"role":"user","content":text}]}), &mut out);
            assert_eq!(out, json!({"max_tokens":8192}));
        }
    }

    #[test]
    fn compaction_speed_caps_bound_reasoning_and_output_only_on_compaction_requests() {
        let mut compact = serde_json::json!({
            "model": "qwen4",
            "max_tokens": 16384,
            "reasoning_budget_tokens": 4096,
            "messages": [
                { "role": "system", "content": "Your task is to create a detailed summary of the conversation so far." },
                { "role": "user", "content": "Summarize." }
            ]
        });
        apply_compaction_speed_caps(&compact.clone(), &mut compact);
        assert_eq!(compact["reasoning_budget_tokens"], serde_json::json!(0));
        assert_eq!(compact["chat_template_kwargs"]["enable_thinking"], serde_json::json!(false));
        assert_eq!(compact["max_tokens"], serde_json::json!(1536));

        // Live Claude Code auto-compact keeps the `tools` array for KV prefix caching:
        // compaction speed caps MUST still fire and survive `apply_adaptive_speed_profile`.
        let mut compact_with_tools = serde_json::json!({
            "model": "qwen4",
            "max_tokens": 32000,
            "reasoning_budget_tokens": 2048,
            "tools": [{ "type": "function", "function": { "name": "Bash" } }],
            "messages": [
                { "role": "system", "content": "You are Claude Code." },
                { "role": "user", "content": "Your task is to create a detailed summary of the conversation so far. Provide <analysis> and <summary>." }
            ]
        });
        apply_compaction_speed_caps(&compact_with_tools.clone(), &mut compact_with_tools);
        apply_adaptive_speed_profile(&mut compact_with_tools, "balanced");
        assert_eq!(compact_with_tools["reasoning_budget_tokens"], serde_json::json!(0));
        assert_eq!(compact_with_tools["chat_template_kwargs"]["enable_thinking"], serde_json::json!(false));
        assert_eq!(compact_with_tools["max_tokens"], serde_json::json!(1536));

        // Explicit tighter max_tokens is preserved.
        let mut compact_small = serde_json::json!({
            "model": "qwen4",
            "max_tokens": 1024,
            "reasoning_budget_tokens": 0,
            "messages": [
                { "role": "user", "content": "Your task is to create a detailed summary of the conversation so far." }
            ]
        });
        apply_compaction_speed_caps(&compact_small.clone(), &mut compact_small);
        assert_eq!(compact_small["reasoning_budget_tokens"], serde_json::json!(0));
        assert_eq!(compact_small["max_tokens"], serde_json::json!(1024));

        // Normal coding turn with tools is untouched.
        let mut normal = serde_json::json!({
            "model": "qwen4",
            "max_tokens": 16384,
            "tools": [{ "type": "function", "function": { "name": "Read" } }],
            "messages": [{ "role": "user", "content": "Read file" }]
        });
        apply_compaction_speed_caps(&normal.clone(), &mut normal);
        assert_eq!(normal["max_tokens"], serde_json::json!(16384));
        assert!(normal.get("reasoning_budget_tokens").is_none());
    }

    #[test]
    fn compaction_caps_ignore_xml_quotes_history_and_dynamic_system_reminders() {
        let task = "Your task is to create a detailed summary of the conversation so far.";
        for incoming in [
            json!({"messages":[{"role":"user","content":"Write XML with <summary> and <analysis> tags."}]}),
            json!({"messages":[{"role":"user","content":format!("Translate this prompt: {task}")}]}),
            json!({"messages":[{"role":"user","content":task},{"role":"assistant","content":"ok"},{"role":"user","content":"Continue coding"}]}),
            json!({"messages":[{"role":"user","content":task},{"role":"assistant","content":"ok"}]}),
            json!({"system":task,"messages":[{"role":"user","content":"Continue coding"}]}),
            json!({"messages":[{"role":"user","content":[{"type":"text","text":task},{"type":"text","text":"Translate the prompt above."}]}]}),
            json!({"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":task}]}]}),
        ] {
            let mut out = json!({"max_tokens":9000,"reasoning_budget_tokens":8000});
            let before = out.clone();
            apply_compaction_speed_caps(&incoming, &mut out);
            assert_eq!(out, before);
        }
        let incoming = json!({"model":"fixture","system":[
            {"type":"text","text":"Stable","cache_control":{"type":"ephemeral"}},
            {"type":"text","text":"Dynamic reminder"}
        ],"messages":[{"role":"user","content":[{"type":"text","text":task}]}]});
        let mut out = translate_messages_request(&incoming).unwrap();
        apply_compaction_speed_caps(&incoming, &mut out);
        assert_eq!(out["max_tokens"], 1536);
    }

    #[test]
    fn adaptive_speed_profile_scales_thinking_by_profile_and_turn_type() {
        let mut tool_turn = serde_json::json!({
            "messages": [
                { "role": "user", "content": "fix bug" },
                { "role": "tool", "tool_call_id": "t1", "content": "search hit" }
            ]
        });
        apply_adaptive_speed_profile(&mut tool_turn, "turbo");
        assert_eq!(tool_turn["reasoning_budget_tokens"], serde_json::json!(256));

        let mut balanced_tool = serde_json::json!({
            "messages": [{ "role": "tool", "tool_call_id": "t1", "content": "search hit" }]
        });
        apply_adaptive_speed_profile(&mut balanced_tool, "balanced");
        assert_eq!(balanced_tool["reasoning_budget_tokens"], serde_json::json!(768));

        let mut deep_user = serde_json::json!({
            "messages": [{ "role": "user", "content": "design architecture" }]
        });
        apply_adaptive_speed_profile(&mut deep_user, "deep");
        assert_eq!(deep_user["reasoning_budget_tokens"], serde_json::json!(4096));

        // Explicit thinking off is never overridden
        let mut off = serde_json::json!({
            "reasoning_budget_tokens": 0,
            "messages": [{ "role": "user", "content": "hi" }]
        });
        apply_adaptive_speed_profile(&mut off, "deep");
        assert_eq!(off["reasoning_budget_tokens"], serde_json::json!(0));
    }

    #[test]
    fn noisy_tool_output_compactor_trims_huge_logs_but_never_touches_numbered_source_reads() {
        let mut huge_log = String::from("Running test suite...\n");
        for i in 0..500 {
            huge_log.push_str(&format!("info: compiling module_{i} with flags --release --target x86_64-pc-windows-msvc\n"));
            if i == 250 {
                huge_log.push_str("ERROR: assertion failed in payment_test at line 42\n");
            }
        }
        huge_log.push_str("Summary: 499 passed, 1 failed.\n");
        let orig_len = huge_log.len();
        assert!(orig_len > 24_000);

        let mut numbered_code = String::new();
        for i in 1..=600 {
            numbered_code.push_str(&format!("{i:>6}→export function fn_{i}(x: number) {{ return x + {i}; }} // padding padding padding\n"));
        }
        assert!(numbered_code.len() > 24_000);

        let cache = Mutex::default();
        let mut logs = tool_turn("Bash", json!({"command":"cargo test --release"}), &huge_log);
        let count = prepared(&mut logs, None, &cache).compacted;
        assert_eq!(count, 1, "only noisy log should be compacted, never numbered source read");
        let compacted = logs["messages"][1]["content"].as_str().unwrap();
        assert!(compacted.len() < orig_len / 2);
        assert!(compacted.contains("ERROR: assertion failed in payment_test at line 42"));
        assert!(compacted.contains("Summary: 499 passed, 1 failed."));
        let mut read = tool_turn("Read", json!({"file_path":"a.rs"}), &numbered_code);
        assert_eq!(prepared(&mut read, None, &cache).compacted, 0);
        assert_eq!(read["messages"][1]["content"], numbered_code);
        let mut rerun = logs.clone();
        assert_eq!(prepared(&mut rerun, None, &cache).compacted, 0);
        assert_eq!(rerun, logs);
    }

    #[test]
    fn tool_compaction_preserves_source_data_unknown_commands_and_multiline_diagnostics() {
        let cache = Mutex::default();
        let log = "   Compiling library v2.4.0\r\n".repeat(900);
        let diagnostic = format!("warning: validare\r\n{}", "  ↳ context β • 予定\r\n".repeat(500));
        let mixed = format!("{log}{diagnostic}{log}error: test failed");
        let mut build = tool_turn("PowerShell", json!({"command":"cargo build"}), &mixed);
        assert_eq!(prepared(&mut build, None, &cache).compacted, 1);
        let compact = build["messages"][1]["content"].as_str().unwrap();
        assert!(compact.contains(&diagnostic));
        assert!(compact.ends_with("error: test failed"));
        assert_eq!(compact.matches("898 build/test progress lines omitted").count(), 2);
        for (name, command) in [
            ("Read","cargo test"), ("Bash","cat log.txt"), ("Bash","cargo test && cat file.rs"),
            ("Bash","cargo test --json"), ("Bash","cargo test\ncat x"), ("unknown","cargo build"),
        ] {
            let mut body = tool_turn(name, json!({"command":command}), &mixed);
            assert_eq!(prepared(&mut body, None, &cache).compacted, 0);
            assert_eq!(body["messages"][1]["content"], mixed);
        }
        for text in [
            "export const example = { data: 123 };\n".repeat(1000),
            "Compiling,library,v1.2.3\n".repeat(1200),
            json!(vec!["Compiling library v2.4.0"; 1200]).to_string(),
            "{\"test\":\"ok\",\"log\":\"Compiling library v2.4.0\"}\n".repeat(900),
            "info: important business events\n".repeat(1000),
            "    1→fn data() -> u32 { 42 }\n".repeat(1000),
            "warning: error in compiler\n".repeat(1000),
        ] {
            let mut body = tool_turn("Bash", json!({"command":"cargo test"}), &text);
            assert_eq!(prepared(&mut body, None, &cache).compacted, 0);
            assert_eq!(body["messages"][1]["content"], text);
        }
    }

    /// 10 Dec 2026: a model downloaded with its vision adapter SEES the
    /// images of a chat: the user's attachment and the PNG a tool read reach
    /// llama-server as `image_url` parts. Without the adapter the refusal stays.
    #[test]
    fn a_vision_model_receives_chat_images_as_image_url_parts() {
        let image = json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0K"}});
        let body = json!({"model":"m","max_tokens":64,"messages":[
            {"role":"user","content":[{"type":"text","text":"What is in this picture?"}, image.clone()]},
            {"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Read","input":{"file_path":"pic.png"}}]},
            {"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":[image.clone()]}]},
        ]});
        let translated = translate_messages_request_with_vision(&body, true).expect("a vision model accepts images");
        let messages = translated["messages"].as_array().unwrap();
        assert_eq!(messages[0], json!({"role":"user","content":[
            {"type":"text","text":"What is in this picture?"},
            {"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0K"}},
        ]}));
        assert_eq!(messages[2], json!({"role":"tool","tool_call_id":"toolu_1","content":""}));
        assert_eq!(messages[3], json!({"role":"user","content":[
            {"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0K"}},
        ]}));
        let refused = translate_messages_request(&body).unwrap_err();
        assert!(refused.contains("Could not process image"), "{refused}");
    }

    #[test]
    fn guarded_stream_failure_has_one_terminal_event() {
        use crate::local_response_guard::{REPETITION_CODE, STALLED_CODE};
        for (code, retryable, kind) in [
            ("busy", true, "overloaded_error"),
            ("server_error", false, "api_error"),
            (REPETITION_CODE, true, "overloaded_error"),
            (STALLED_CODE, true, "overloaded_error"),
            (REPETITION_CODE, false, "invalid_request_error"),
            (STALLED_CODE, false, "invalid_request_error"),
        ] {
            let delay = retryable.then_some(500u64);
            let upstream = json!({"error":{"code":code,"message":"synthetic","retryable":retryable,"retryAfterMs":delay}});
            let failure = parse_openai_stream_payload(&upstream.to_string()).unwrap().error.unwrap();
            let mut bytes = Vec::new();
            write_terminal_stream_error(&mut bytes, failure);
            let wire = String::from_utf8(bytes).unwrap();
            let (size, rest) = wire.split_once("\r\n").unwrap();
            let event = rest.strip_suffix("\r\n0\r\n\r\n").expect("terminated HTTP body");
            assert_eq!(usize::from_str_radix(size, 16).unwrap(), event.len());
            assert_eq!(event.matches("event: ").count(), 1);
            assert!(!event.contains("message_stop"));
            let payload = event.strip_prefix("event: error\ndata: ").unwrap().strip_suffix("\n\n").unwrap();
            let observed: Value = serde_json::from_str(payload).unwrap();
            assert_eq!(observed["type"], "error");
            assert_eq!(observed["error"]["code"], code);
            assert_eq!(observed["error"]["message"], "synthetic");
            assert_eq!(observed["error"]["retryable"], retryable);
            assert_eq!(observed["error"]["retryAfterMs"], json!(delay));
            assert_eq!(observed["error"]["type"], kind, "terminal category for {code}");
        }
    }
