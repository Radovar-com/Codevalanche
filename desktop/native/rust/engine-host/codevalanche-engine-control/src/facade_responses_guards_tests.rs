// Repair and captured-corpus guards for the Responses facade, kept beside
// `facade_responses_tests.rs` so the product file stays under its size ceiling.
use super::*;

mod local_facade_repair_guards {
    use super::*;

    #[test]
    fn history_arguments_preserve_object_bytes_and_wrap_every_non_object_byte() {
        for raw in ["{ \"value\" : \"Ș 🧠\" }", "\n{}\t"] {
            assert_eq!(history_tool_arguments(raw), raw);
        }
        for raw in ["{\"cut\":", "plain 🧠", "[1,2]", "null", "7", "\"string\""] {
            let wrapped: Value = serde_json::from_str(&history_tool_arguments(raw)).unwrap();
            assert_eq!(wrapped["arguments"], raw);
        }
        for raw in ["", " \t\r\n"] { assert_eq!(history_tool_arguments(raw), "{}"); }
    }

    #[test]
    fn text_part_boundaries_preserve_existing_newlines_and_empty_parts() {
        for (parts, expected) in [
            (vec!["app.ts", "Workspace", ""], "app.ts\nWorkspace"),
            (vec!["one\n", "two"], "one\ntwo"),
            (vec!["one", "\ntwo"], "one\ntwo"),
            (vec!["", "Ș 🧠", ""], "Ș 🧠"),
        ] {
            let content = json!(parts.into_iter().map(|text| json!({"type":"input_text","text":text})).collect::<Vec<_>>());
            assert_eq!(flatten_input_content(&content).unwrap(), expected);
        }
    }

    #[test]
    fn known_parameters_travel_without_effort_remapping_or_invented_defaults() {
        for effort in ["none", "minimal", "low", "xhigh"] {
            let body = json!({"model":"m","input":"hello","reasoning":{"effort":effort},"parallel_tool_calls":false,
                "text":{"format":{"type":"json_schema","name":"fixture","schema":{"type":"object"},"strict":true}}});
            let translated = translate_responses_request(&body).unwrap();
            assert_eq!(translated["reasoning_effort"], effort);
            assert_eq!(translated["parallel_tool_calls"], false);
            assert_eq!(translated["response_format"]["json_schema"], json!({"name":"fixture","schema":{"type":"object"},"strict":true}));
        }
        let translated = translate_responses_request(&json!({"model":"m","input":"hello"})).unwrap();
        assert!(translated.get("reasoning_effort").is_none());
        assert!(translated.get("parallel_tool_calls").is_none());
        assert!(translate_responses_request(&json!({"model":"m","input":"hello","text":{"format":7}})).is_err());
    }

    #[test]
    fn g5_serialized_history_keeps_reasoning_calls_and_system_order() {
        let translated = translate_responses_request(&json!({"model":"m","instructions":"BASE",
            "input":[{"type":"message","role":"developer","content":"skills"},
                {"type":"message","role":"user","content":"task"},
                {"type":"reasoning","summary":[{"type":"summary_text","text":"plan 🧠"}]},
                {"type":"message","role":"assistant","content":"visible"},
                {"type":"function_call","call_id":"one","name":"read","arguments":"{\"cut\":"},
                {"type":"function_call","call_id":"two","name":"read","arguments":"{}"},
                {"type":"function_call_output","call_id":"one","output":"result one"},
                {"type":"function_call_output","call_id":"two","output":"result two"}]})).unwrap();
        let messages = translated["messages"].as_array().unwrap();
        assert_eq!(messages[0]["content"], "BASE\n\nskills");
        assert_eq!(messages.iter().filter(|message| message["role"] == "system").count(), 1);
        assert_eq!(messages.iter().filter(|message| message["role"] == "assistant").count(), 1);
        assert_eq!(messages[2]["reasoning_content"], "plan 🧠");
        assert_eq!(messages[2]["content"], "visible");
        assert_eq!(messages[2]["tool_calls"].as_array().unwrap().len(), 2);
        let first: Value = serde_json::from_str(messages[2]["tool_calls"][0]["function"]["arguments"].as_str().unwrap()).unwrap();
        assert_eq!(first["arguments"], "{\"cut\":");
        assert_eq!(messages[3]["tool_call_id"], "one");
        assert_eq!(messages[4]["tool_call_id"], "two");
        let serialized = serde_json::to_string(&translated).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&serialized).unwrap(), translated);
    }
}

mod local_facade_corpus_guards {
    use super::*;

    #[test]
    fn g3_native_request_fields_have_an_explicit_transport_or_omission_reason() {
        let captured: Value = serde_json::from_str(include_str!("../tests/fixtures/codex-0.154.0-resumed-thread-responses-request.json")).unwrap();
        let forwarded = ["model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning",
            "text", "stream", "temperature", "top_p", "max_output_tokens"];
        let omitted = [
            ("store", "the loopback engine has no server-side response store"),
            ("include", "the engine has no encrypted-reasoning or cloud annotation representation"),
            ("prompt_cache_key", "the native harness owns this cache hint; the backing API has no matching field"),
            ("client_metadata", "harness diagnostics do not affect inference"),
            ("metadata", "harness diagnostics do not affect inference"),
        ];
        let pinned: Value = serde_json::from_str(include_str!("../../../../../../tests/fixtures/local-engine-facade/codex-0.156.1-field-census.json")).unwrap();
        let fields = captured.as_object().unwrap().keys().map(String::as_str)
            .chain(pinned["fields"].as_array().unwrap().iter().map(|field| field.as_str().unwrap()));
        for key in fields {
            assert!(forwarded.contains(&key) || omitted.iter().any(|(name, reason)| *name == key && !reason.is_empty()),
                "new captured harness field requires a transport decision: {key}");
        }
    }

    #[test]
    fn g5_captured_tool_histories_stay_serializable_and_keep_every_text_and_call_id() {
        let captures = [
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/codex_parallel-req0.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/codex_parallel-req1.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/codex_resumed-req0.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/codex_single-req0.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/codex_single-req1.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/codex_think_tool-req1.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/claude_parallel-req0.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/claude_parallel-req1.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/claude_single-req0.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/claude_single-req1.json"),
            include_str!("../../../../../../tests/fixtures/local-engine-facade/captured/claude_think_tool-req1.json"),
        ];
        // Reconstruct Responses history from synthetic backing-wire examples.
        for (capture_index, capture) in captures.iter().enumerate() {
            let captured: Value = serde_json::from_str(capture).unwrap();
            let source = captured["messages"].as_array().unwrap();
            let mut input = Vec::new();
            let mut call_ids = Vec::new();
            for message in source {
                if message["role"] == "tool" {
                    input.push(json!({"type":"function_call_output","call_id":message["tool_call_id"],"output":message["content"]}));
                    continue;
                }
                if let Some(reasoning) = message["reasoning_content"].as_str() {
                    input.push(json!({"type":"reasoning","summary":[{"type":"summary_text","text":reasoning}]}));
                }
                if message["role"] != "assistant" || message["content"].as_str().is_some_and(|text| !text.is_empty()) {
                    input.push(json!({"type":"message","role":message["role"],"content":message["content"]}));
                }
                for call in message["tool_calls"].as_array().into_iter().flatten() {
                    call_ids.push(call["id"].clone());
                    input.push(json!({"type":"function_call","call_id":call["id"],"name":call["function"]["name"],"arguments":call["function"]["arguments"]}));
                }
            }
            let translated = translate_responses_request(&json!({"model":"fixture","input":input})).unwrap();
            let messages = translated["messages"].as_array().unwrap();
            let combined = messages.iter().filter_map(|message| message["content"].as_str()).collect::<Vec<_>>().join("\n");
            for text in source.iter().filter_map(|message| message["content"].as_str()).filter(|text| !text.is_empty()) {
                assert!(combined.contains(text), "capture {capture_index} lost a text span");
            }
            let calls = messages.iter().flat_map(|message| message["tool_calls"].as_array().into_iter().flatten()).collect::<Vec<_>>();
            assert_eq!(calls.iter().map(|call| call["id"].clone()).collect::<Vec<_>>(), call_ids, "capture {capture_index}");
            for call in calls {
                assert!(serde_json::from_str::<Value>(call["function"]["arguments"].as_str().unwrap()).unwrap().is_object());
            }
            assert!(messages.iter().filter(|message| message["role"] == "system").count() <= 1);
            assert_eq!(serde_json::from_str::<Value>(&serde_json::to_string(&translated).unwrap()).unwrap(), translated);
        }
    }
}
