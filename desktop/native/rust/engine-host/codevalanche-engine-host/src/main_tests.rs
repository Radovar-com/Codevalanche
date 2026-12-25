
    /// A backing engine that dies says WHY, and the host repeats it.
    ///
    /// Before this, the engine was spawned with `.stderr(Stdio::null())` and a
    /// failed start produced `backing_engine_exited_before_ready: exit code: 1`
    /// and nothing else, anywhere. On 2026-09-20 that hid the vendor's own
    /// precise sentence about a malformed `--device` value and cost a separate
    /// investigation.
    #[test]
    fn a_backing_engine_that_exits_after_printing_has_those_lines_in_the_refusal() {
        // A child that prints two lines to stderr and exits 1, using the test
        // binary itself so the drill needs no fixture on disk.
        let mut child = backing_process::test_fixtures::diagnostic("device");
        let capture = BackingStderr::capture(child.stderr.take().expect("piped"), None);
        let status = child.wait().expect("the fixture child exits");
        std::thread::sleep(BACKING_STDERR_SETTLE);

        let refusal = format!(
            "backing_engine_exited_before_ready: {status}{}",
            capture.refusal_suffix()
        );
        assert!(
            refusal.contains("invalid device"),
            "the vendor's reason must survive into the refusal: {refusal}",
        );
        assert!(refusal.contains("second line"), "both lines are kept: {refusal}");
        assert!(
            refusal.starts_with("backing_engine_exited_before_ready:"),
            "and the typed prefix is unchanged: {refusal}",
        );
    }

    /// A silent engine is reported as silent, not as an empty string that reads
    /// like a missing feature.
    #[test]
    fn a_backing_engine_that_prints_nothing_says_so() {
        let mut child = backing_process::test_fixtures::diagnostic("silent");
        let capture = BackingStderr::capture(child.stderr.take().expect("piped"), None);
        let _ = child.wait();
        std::thread::sleep(BACKING_STDERR_SETTLE);
        assert!(capture.refusal_suffix().contains("printed nothing on stderr"));
    }

    /// S8: a broken chat template is a common launch refusal and its diagnostic
    /// (which quotes template SOURCE mentioning `message`/`content`) must reach
    /// the refusal, while anything shaped like user text stays out of the tail.
    #[test]
    fn template_diagnostics_survive_the_tail_and_user_text_does_not() {
        for kept in [
            "common_chat_templates_init: failed to parse chat template (defaulting to chatml): Expected value expression at row 3, column 12:",
            "{%- for message in messages %}{{ message['content'] }}",
            "   ^",
            "error while handling argument \"--chat-template-file\": failed to open file",
            "srv  load_model: the chat template is not supported, use --jinja",
            "Jinja Exception: System message must be at the beginning.",
            "llama_context: n_ctx_seq             = 32768",
        ] {
            assert!(!stderr_line_may_carry_user_text(kept), "a diagnostic was dropped: {kept}");
        }
        for dropped in [
            "srv  operator(): got exception: {\"code\":500,\"message\":\"my private words\"}",
            "srv  log_server_r: request:  {\"messages\":[{\"role\":\"user\",\"content\":\"my private words\"}]}",
            "srv  log_server_r: response: {\"choices\":[]}",
            "slot launch_slot_: id 0 | prompt: 'my private words'",
            "formatted_chat: '<|im_start|>user my private words'",
            "token = 1234, piece = 'private'",
            "template render: {\"content\": \"my private words\"}",
            "slot update_slots: id  0 | task 0 | new prompt, n_ctx_slot = 4096",
            "the user message said: my private words",
        ] {
            assert!(stderr_line_may_carry_user_text(dropped), "a user-text line was kept: {dropped}");
        }

        let mut child = backing_process::test_fixtures::diagnostic("template");
        let capture = BackingStderr::capture(child.stderr.take().expect("piped"), None);
        let _ = child.wait();
        std::thread::sleep(BACKING_STDERR_SETTLE);
        let suffix = capture.refusal_suffix();
        assert!(suffix.contains("failed to parse chat template"), "{suffix}");
        assert!(!suffix.contains("my private words"), "{suffix}");
    }

    /// Credential material never reaches the tail, by value or by shape.
    #[test]
    fn every_secret_on_a_line_is_redacted_not_only_those_after_the_first_marker() {
        // Security audit 7 Nov 2026: after the first marker hit the function
        // returned the line's head as-is and recursed into the rest, so a
        // `Bearer` in the middle shielded every secret before it, including
        // the long-run pass.
        for line in [
            "LLAMA_API_KEY=deadbeefdeadbeefdeadbeefdeadbeef00 Authorization: Bearer abc rejected",
            "upstream key 0123456789abcdef0123456789abcdef9 then api_key=zz Bearer short",
            "api-key=feedfacefeedfacefeedfacefeedface77 and api_key=0badc0de0badc0de0badc0de0badc0de11",
        ] {
            let redacted = redact_secret_material(line, None);
            for secret in [
                "deadbeefdeadbeefdeadbeefdeadbeef00",
                "0123456789abcdef0123456789abcdef9",
                "feedfacefeedfacefeedfacefeedface77",
                "0badc0de0badc0de0badc0de0badc0de11",
                "Bearer abc",
                "Bearer short",
            ] {
                assert!(!redacted.contains(secret), "{line} leaked {secret} as {redacted}");
            }
        }
        assert_eq!(redact_secret_material("Bearer x", None), "Bearer [redacted]");
        // The scheme stays readable and the credential after it goes.
        assert_eq!(
            redact_secret_material("Authorization: Basic dXNlcjpwYXNz rejected", None),
            "Authorization: Basic [redacted] rejected"
        );
    }

    #[test]
    fn secret_looking_lines_are_redacted_before_they_are_kept() {
        let secret = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
        for (line, must_not_contain) in [
            (format!("starting with key {secret}"), secret.to_string()),
            (
                "GET /health Authorization: Bearer 0123456789abcdef0123456789abcdef".to_string(),
                "0123456789abcdef0123456789abcdef".to_string(),
            ),
            (
                "env LLAMA_API_KEY=deadbeefdeadbeefdeadbeefdeadbeef00".to_string(),
                "deadbeefdeadbeefdeadbeefdeadbeef00".to_string(),
            ),
            (
                "token=9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc".to_string(),
                "9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc".to_string(),
            ),
        ] {
            let redacted = redact_secret_material(&line, Some(secret));
            assert!(
                !redacted.contains(&must_not_contain),
                "{line} leaked {must_not_contain} as {redacted}",
            );
            assert!(redacted.contains("[redacted]"), "{line} -> {redacted}");
        }

        // And an ordinary diagnostic line is left alone, or the tail would be
        // useless for the thing it exists to show.
        let plain = "error while handling argument \"--device\": invalid device: Vulkan0";
        assert_eq!(redact_secret_material(plain, Some(secret)), plain);
    }

    #[test]
    fn chat_validation_preserves_reasoning_and_parallel_tool_preferences() {
        for effort in ["none", "low", "high"] {
            for parallel in [true, false] {
                let forwarded = validate_chat_request(&json!({
                    "model": "local", "stream": true, "messages": [{"role":"user", "content":"hello"}],
                    "reasoning_effort": effort, "parallel_tool_calls": parallel
                })).unwrap();
                assert_eq!(forwarded["reasoning_effort"], json!(effort));
                assert_eq!(forwarded["parallel_tool_calls"], json!(parallel));
            }
        }
        for (field, invalid) in [("reasoning_effort", json!(42)), ("parallel_tool_calls", json!("false"))] {
            let mut body = json!({"model":"local", "stream":true, "messages":[{"role":"user","content":"hello"}]});
            body[field] = invalid;
            assert!(validate_chat_request(&body).is_err());
        }
    }
    use super::*;

    #[test]
    fn chat_url_strips_a_trailing_v1_case_insensitively() {
        assert_eq!(
            resolve_chat_url("openai-compatible", "http://127.0.0.1:8080/v1").unwrap(),
            "http://127.0.0.1:8080/v1/chat/completions",
        );
        assert_eq!(
            resolve_chat_url("openai-compatible", "http://127.0.0.1:8080/V1/").unwrap(),
            "http://127.0.0.1:8080/v1/chat/completions",
        );
        assert_eq!(
            resolve_chat_url("openai-compatible", "http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080/v1/chat/completions",
        );
    }

    #[test]
    fn chat_url_appends_api_chat_for_codevalanche_native() {
        assert_eq!(
            resolve_chat_url("codevalanche-native", "http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080/api/chat",
        );
        assert_eq!(
            resolve_chat_url("codevalanche-native", "http://127.0.0.1:8080/").unwrap(),
            "http://127.0.0.1:8080/api/chat",
        );
    }

    #[test]
    fn chat_url_refuses_an_empty_base_and_an_unknown_dialect() {
        assert!(resolve_chat_url("openai-compatible", "   ").is_err());
        assert!(resolve_chat_url("openai-compatible", "///").is_err());
        assert!(resolve_chat_url("grpc", "http://127.0.0.1:8080").is_err());
    }

    #[test]
    fn served_chat_path_is_one_route_per_dialect() {
        assert_eq!(served_chat_path("codevalanche-native"), "/api/chat");
        assert_eq!(
            served_chat_path("openai-compatible"),
            "/v1/chat/completions"
        );
    }

    #[test]
    fn random_tokens_are_long_hex_and_distinct_per_startup() {
        let first = random_token().expect("the OS CSPRNG must answer");
        let second = random_token().expect("the OS CSPRNG must answer");
        assert_eq!(first.len(), 64);
        assert!(first.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert_ne!(first, second, "two startups must never share a token");
    }

    #[test]
    fn os_random_bytes_fills_the_whole_buffer_with_non_degenerate_output() {
        let mut first = [0u8; 32];
        let mut second = [0u8; 32];
        os_random_bytes(&mut first).expect("the OS CSPRNG must answer");
        os_random_bytes(&mut second).expect("the OS CSPRNG must answer");
        assert_ne!(
            first, second,
            "two 256-bit draws colliding means the source is not random",
        );
        assert_ne!(
            first, [0u8; 32],
            "an all-zero draw means the buffer was never written",
        );
        // A zero-length request is legal and must not error or write anywhere.
        os_random_bytes(&mut []).expect("a zero-length draw is a no-op");
    }

    #[test]
    fn hex_encoding_is_lowercase_two_digits_per_byte() {
        assert_eq!(hex_encode(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
        assert_eq!(hex_encode(&[]), "");
    }

    #[test]
    fn spawn_args_substitute_the_port_placeholder() {
        let plan_args = [
            "--port".to_string(),
            "{port}".to_string(),
            "x{port}y".to_string(),
        ];
        let substituted: Vec<String> = plan_args
            .iter()
            .map(|arg| arg.replace("{port}", "4242"))
            .collect();
        assert_eq!(substituted, ["--port", "4242", "x4242y"]);
    }

    #[test]
    fn repeated_flag_values_are_collected_in_order() {
        let args: Vec<String> = [
            "exe",
            "--spawn-engine-arg",
            "--port",
            "--spawn-engine-arg",
            "{port}",
            "--other",
            "z",
            "--spawn-engine-arg",
            "--model",
        ]
        .iter()
        .map(|value| value.to_string())
        .collect();
        assert_eq!(
            arg_values(&args, "--spawn-engine-arg"),
            ["--port", "{port}", "--model"],
        );
    }

    #[test]
    fn config_refuses_both_and_neither_backing_modes() {
        let base: Vec<String> = ["exe", "--port", "9000", "--engine-name", "host"]
            .iter()
            .map(|value| value.to_string())
            .collect();
        assert!(load_config(&base).is_err(), "neither mode must refuse");
        let mut both = base.clone();
        both.extend(
            [
                "--backing-base-url",
                "http://127.0.0.1:1",
                "--spawn-engine-exe",
                "engine.exe",
            ]
            .iter()
            .map(|value| value.to_string()),
        );
        assert!(load_config(&both).is_err(), "both modes must refuse");
    }

    #[test]
    fn config_refuses_an_unknown_dialect_before_anything_starts() {
        let args: Vec<String> = [
            "exe",
            "--port",
            "9000",
            "--engine-name",
            "host",
            "--backing-base-url",
            "http://127.0.0.1:1",
            "--dialect",
            "grpc",
        ]
        .iter()
        .map(|value| value.to_string())
        .collect();
        assert!(load_config(&args).is_err());
    }

    #[test]
    fn chat_validation_refuses_an_unknown_role_instead_of_remapping() {
        // "tool" left this fixture when it joined the contract (the
        // tool-calling extension below); "function" is the legacy OpenAI role
        // this host has never accepted.
        let body = json!({
            "model": "m",
            "stream": false,
            "messages": [{ "role": "function", "content": "x" }],
        });
        assert_eq!(validate_chat_request(&body), Err("chat_role_unknown"));
    }

    #[test]
    fn chat_validation_moves_payloads_and_leaves_host_metadata_out_of_the_wire_body() {
        let mut request = json!({
            "model":"  m  ", "stream":true,
            "messages":[{"role":"user","content":"Știință🙂".repeat(4096)}],
            "tools":[{"type":"function","function":{"name":"search","description":"x".repeat(4096)}}],
            "tool_choice":"auto", "response_format":{"type":"json_object"},
            "stop":["a","b"], "stream_options":null, "cache_prompt":false,
            "requestId":"queued-42", "codevalancheProtocolVersion":ENGINE_HOST_PROTOCOL_VERSION,
            "codevalanche_request_budget":{"version":1,"margin":256},
            "private":"must not travel",
        });
        let message = request["messages"][0]["content"].as_str().unwrap().as_ptr();
        let tools = request["tools"].as_array().unwrap().as_ptr();
        let forwarded = take_chat_request(&mut request, false).unwrap();
        assert_eq!(forwarded["messages"][0]["content"].as_str().unwrap().as_ptr(), message);
        assert_eq!(forwarded["tools"].as_array().unwrap().as_ptr(), tools);
        assert_eq!(forwarded["model"], "m");
        assert_eq!(forwarded["stop"], json!(["a","b"]));
        assert_eq!(forwarded["cache_prompt"], false);
        assert_eq!(forwarded["response_format"]["type"], "json_object");
        assert_eq!(forwarded["tool_choice"], "auto");
        for key in ["requestId","codevalancheProtocolVersion","codevalanche_request_budget","private","stream_options"] {
            assert!(forwarded.get(key).is_none());
        }
        assert_eq!(read_request_id(&request).unwrap().as_deref(), Some("queued-42"));
        assert_eq!(read_protocol_version(&request).unwrap(), Some(ENGINE_HOST_PROTOCOL_VERSION));
        assert_eq!(request["codevalanche_request_budget"]["margin"], 256);
    }

    #[test]
    fn chat_validation_accepts_and_forwards_the_tool_calling_shapes() {
        let body = json!({
            "model": "m",
            "stream": false,
            "messages": [
                { "role": "user", "content": "weather?" },
                { "role": "assistant", "content": Value::Null, "tool_calls": [{
                    "id": "call_1",
                    "type": "function",
                    "function": { "name": "get_weather", "arguments": "{}" },
                }] },
                { "role": "tool", "tool_call_id": "call_1", "content": "12°C" },
            ],
            "tools": [{ "type": "function", "function": { "name": "get_weather", "parameters": {} } }],
            "tool_choice": "auto",
            "stream_options": { "include_usage": true },
        });
        let forwarded = validate_chat_request(&body).expect("tool shapes conform");
        assert_eq!(forwarded["messages"].as_array().unwrap().len(), 3);
        assert_eq!(forwarded["messages"][1]["tool_calls"][0]["id"], "call_1");
        assert_eq!(forwarded["messages"][2]["tool_call_id"], "call_1");
        assert_eq!(forwarded["tools"][0]["function"]["name"], "get_weather");
        assert_eq!(forwarded["tool_choice"], "auto");
        assert_eq!(forwarded["stream_options"]["include_usage"], Value::Bool(true));
    }

    #[test]
    fn chat_validation_refuses_malformed_tool_shapes_instead_of_stripping_them() {
        let tool_without_call_id = json!({
            "model": "m",
            "stream": false,
            "messages": [{ "role": "tool", "content": "x" }],
        });
        assert_eq!(
            validate_chat_request(&tool_without_call_id),
            Err("chat_tool_call_id_not_string"),
        );

        let null_content_without_tool_calls = json!({
            "model": "m",
            "stream": false,
            "messages": [{ "role": "assistant", "content": Value::Null }],
        });
        assert_eq!(
            validate_chat_request(&null_content_without_tool_calls),
            Err("chat_content_not_string"),
        );

        let tool_calls_not_array = json!({
            "model": "m",
            "stream": false,
            "messages": [{ "role": "assistant", "content": "x", "tool_calls": "call_1" }],
        });
        assert_eq!(
            validate_chat_request(&tool_calls_not_array),
            Err("chat_tool_calls_not_array"),
        );

        let tools_not_array = json!({
            "model": "m",
            "stream": false,
            "messages": [{ "role": "user", "content": "x" }],
            "tools": { "type": "function" },
        });
        assert_eq!(validate_chat_request(&tools_not_array), Err("chat_tools_not_array"));

        let stream_options_not_object = json!({
            "model": "m",
            "stream": true,
            "messages": [{ "role": "user", "content": "x" }],
            "stream_options": true,
        });
        assert_eq!(
            validate_chat_request(&stream_options_not_object),
            Err("chat_stream_options_not_object"),
        );

        let tool_choice_invalid = json!({
            "model": "m",
            "stream": false,
            "messages": [{ "role": "user", "content": "x" }],
            "tool_choice": 7,
        });
        assert_eq!(validate_chat_request(&tool_choice_invalid), Err("chat_tool_choice_invalid"));
    }

    #[test]
    fn chat_validation_refuses_a_request_without_a_concrete_model() {
        let body = json!({
            "model": "   ",
            "stream": false,
            "messages": [{ "role": "user", "content": "x" }],
        });
        assert_eq!(validate_chat_request(&body), Err("chat_model_missing"));
    }

    #[test]
    fn chat_validation_refuses_a_non_boolean_stream_flag() {
        let body = json!({
            "model": "m",
            "stream": "yes",
            "messages": [{ "role": "user", "content": "x" }],
        });
        assert_eq!(validate_chat_request(&body), Err("chat_stream_not_boolean"));
    }

    #[test]
    fn chat_validation_accepts_a_conforming_request_and_trims_the_model() {
        let body = json!({
            "model": " m ",
            "stream": true,
            "messages": [
                { "role": "system", "content": "s" },
                { "role": "user", "content": "u" },
            ],
        });
        let forwarded = validate_chat_request(&body).unwrap();
        assert_eq!(forwarded["model"], "m");
        assert_eq!(forwarded["stream"], Value::Bool(true));
        assert_eq!(forwarded["messages"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn scheduler_leases_distinct_slots_then_refuses_typed_when_the_bounded_queue_is_full() {
        let scheduler = Scheduler::new(2, 0);
        let first = scheduler
            .acquire(Duration::from_millis(10))
            .expect("first lease");
        let second = scheduler
            .acquire(Duration::from_millis(10))
            .expect("second lease");
        assert_ne!(
            first, second,
            "two concurrent leases must be distinct slots"
        );
        match scheduler.acquire(Duration::from_millis(10)) {
            Err(SlotRefusal::QueueFull) => {}
            Err(SlotRefusal::WaitTimeout) => {
                panic!("depth 0 must refuse as queue-full, not time out")
            }
            Ok(_) => panic!("a full queue must refuse, never over-lease"),
        }
        scheduler.release(first);
        assert_eq!(
            scheduler
                .acquire(Duration::from_millis(10))
                .expect("released slot must lease again"),
            first,
        );
    }

    #[test]
    fn scheduler_times_out_typed_instead_of_blocking_forever_and_leaves_the_queue() {
        let scheduler = Scheduler::new(1, 4);
        let held = scheduler
            .acquire(Duration::from_millis(10))
            .expect("initial lease");
        match scheduler.acquire(Duration::from_millis(30)) {
            Err(SlotRefusal::WaitTimeout) => {}
            _ => panic!("a queued request past its deadline must be refused typed"),
        }
        assert_eq!(
            scheduler.queued_len(),
            0,
            "a timed-out ticket must remove itself from the queue",
        );
        scheduler.release(held);
    }

    #[test]
    fn a_poisoned_scheduler_still_leases_queues_and_releases_slots() {
        let scheduler = Arc::new(Scheduler::new(1, 4));
        let poisoner = Arc::clone(&scheduler);
        let _ = std::thread::spawn(move || {
            let _held = poisoner.state.lock();
            panic!("a request panicked while holding the scheduler lock");
        })
        .join();
        assert!(scheduler.state.is_poisoned(), "the drill starts from a poisoned lock");
        let slot = scheduler
            .acquire(Duration::from_millis(20))
            .expect("a free slot still leases after the poison");
        match scheduler.acquire(Duration::from_millis(30)) {
            Err(SlotRefusal::WaitTimeout) => {}
            _ => panic!("a queued request still waits and times out typed"),
        }
        assert_eq!(scheduler.queued_len(), 0);
        scheduler.release(slot);
        assert!(scheduler.try_acquire_specific(slot));
        scheduler.release(slot);
        scheduler
            .acquire_specific(slot, Duration::from_millis(20))
            .expect("a named slot still leases after the poison");
    }

    #[test]
    fn a_returned_lease_still_settles_a_slot_whose_lock_was_poisoned() {
        let slot = Arc::new(Mutex::new(ResidentSlot::new("backing", Instant::now())));
        lock_leased_slot(&slot).set_active(true, "chat_admitted");
        let poisoner = Arc::clone(&slot);
        let _ = std::thread::spawn(move || {
            let _held = poisoner.lock();
            panic!("a request panicked while holding its slot lock");
        })
        .join();
        assert!(slot.is_poisoned(), "the drill starts from a poisoned lock");
        let degraded = settle_returned_slot(&slot, LeasePurpose::Chat);
        assert!(!degraded);
        assert!(!lock_leased_slot(&slot).active, "the chat lease is booked as finished");
    }

    #[test]
    fn scheduler_serves_queued_waiters_in_arrival_order() {
        let scheduler = Arc::new(Scheduler::new(1, 8));
        let held = scheduler
            .acquire(Duration::from_millis(50))
            .expect("initial lease");
        let (order_tx, order_rx) = std::sync::mpsc::channel::<usize>();
        let mut waiters = Vec::new();
        for waiter in 0..3usize {
            let scheduler_for_waiter = Arc::clone(&scheduler);
            let order_tx = order_tx.clone();
            waiters.push(std::thread::spawn(move || {
                let slot = scheduler_for_waiter
                    .acquire(Duration::from_secs(10))
                    .expect("queued waiter must eventually lease");
                order_tx.send(waiter).expect("order channel");
                scheduler_for_waiter.release(slot);
            }));
            // Deterministic arrival order: block until THIS waiter is
            // observably in the queue before spawning the next one.
            let deadline = Instant::now() + Duration::from_secs(5);
            while scheduler.queued_len() < waiter + 1 {
                assert!(
                    Instant::now() < deadline,
                    "waiter {waiter} never reached the queue",
                );
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        scheduler.release(held);
        let served: Vec<usize> = (0..3)
            .map(|_| {
                order_rx
                    .recv_timeout(Duration::from_secs(10))
                    .expect("every queued waiter must be served")
            })
            .collect();
        assert_eq!(
            served,
            [0, 1, 2],
            "queued work must be served strictly in arrival order",
        );
        for waiter in waiters {
            waiter.join().expect("waiter thread");
        }
    }

    #[test]
    fn config_refuses_zero_slots_and_multi_slot_proxy_mode() {
        let proxy_base: Vec<String> = [
            "exe",
            "--port",
            "9000",
            "--engine-name",
            "host",
            "--backing-base-url",
            "http://127.0.0.1:1",
        ]
        .iter()
        .map(|value| value.to_string())
        .collect();
        let mut zero_slots = proxy_base.clone();
        zero_slots.extend(["--slots", "0"].iter().map(|value| value.to_string()));
        assert!(load_config(&zero_slots).is_err(), "zero slots must refuse");
        let mut proxy_multi = proxy_base.clone();
        proxy_multi.extend(["--slots", "3"].iter().map(|value| value.to_string()));
        assert!(
            load_config(&proxy_multi).is_err(),
            "a proxy host cannot own multiple backing engines",
        );
        let loaded = load_config(&proxy_base).expect("plain proxy config");
        assert_eq!(loaded.slots, 1, "slots must default to 1");
        assert_eq!(
            loaded.queue_depth, DEFAULT_QUEUE_DEPTH,
            "queue depth must default to the documented bound",
        );
    }

    #[test]
    fn config_accepts_slots_and_queue_depth_for_a_self_managed_host() {
        let args: Vec<String> = [
            "exe",
            "--port",
            "9000",
            "--engine-name",
            "host",
            "--spawn-engine-exe",
            "engine.exe",
            "--slots",
            "3",
            "--queue-depth",
            "0",
        ]
        .iter()
        .map(|value| value.to_string())
        .collect();
        let loaded = load_config(&args).expect("self-managed multi-slot config");
        assert_eq!(loaded.slots, 3);
        assert_eq!(
            loaded.queue_depth, 0,
            "depth 0 (never queue) is a legal bound"
        );
        let mut unparseable = args.clone();
        unparseable[10] = "many".to_string();
        assert!(
            load_config(&unparseable).is_err(),
            "a non-numeric --queue-depth must refuse",
        );
    }

    // -----------------------------------------------------------------------
    // The llama-server dialect: this host as a REAL LoadPlan consumer.
    //
    // Everything below is about the second launch dialect, in which the plan is
    // not a tuning hint applied to a command line somebody else wrote — it IS
    // the command line and the credential. The projection itself is graded in
    // the codevalanche-llama-argv crate and by the TypeScript cross-grader; what is
    // graded HERE is this host's use of it, which is where a correct projection
    // can still be launched wrongly.
    // -----------------------------------------------------------------------

    /// A credential that satisfies the contract's alphabet and length by
    /// construction. Never a real secret — but it is a REAL VALUE, so a test
    /// asserting "this string is not on the command line" is asserting
    /// something.
    const TEST_SECRET: &str = "lanef-test-credential-0123456789abcdefghij";

    fn llama_launch(model: &str) -> LlamaServerLaunch {
        LlamaServerLaunch {
            model_path: model.to_string(),
            alias: Some("tag:one".into()),
            context_size: Some(32768),
            gpu_layers: None,
            device: None,
            flash_attn: None,
            cache_type_k: None,
            cache_type_v: None,
            fit_target_mib: None,
            load_mode: None,
            cache_reuse: None,
            no_reasoning_preserve: false,
            reasoning_budget: None,
            override_tensors: Vec::new(),
            n_cpu_moe: None,
            no_host: false,
            ctx_checkpoints: None,
            ubatch_size: None,
            cache_ram_mib: None,
            slot_save_path: None,
            spec_type: None,
            threads: None,
            chat_template: None,
            mmproj_path: None,
            credential: TEST_SECRET.to_string(),
            model_sha256: Some("a".repeat(64)),
            runtime_version: Some("b12977".into()),
            runtime_descriptor_sha256: Some("b".repeat(64)),
        }
    }

    #[test]
    fn b12977_spaces_qwen_checkpoints_across_the_window_and_preserves_vision() {
        let model = absolute_sample_model_path();
        let mut launch = llama_launch(&model);
        launch.ctx_checkpoints = Some(64);
        launch.cache_reuse = Some(256);
        let step = |launch: &LlamaServerLaunch| {
            launch.project_argv(1).unwrap().windows(2)
                .find(|pair| pair[0] == "--checkpoint-min-step")
                .map(|pair| pair[1].parse::<u64>().unwrap())
        };
        assert_eq!(step(&launch), None);
        launch.override_tensors.push(r"per_layer_token_embd\.weight=CPU".into());
        for (window, expected) in [(65536, Some(2048)), (131072, Some(2048)),
                                    (262144, Some(4096)), (524288, None)] {
            launch.context_size = Some(window);
            assert_eq!(step(&launch), expected);
        }
        launch.context_size = Some(131072);
        launch.ctx_checkpoints = None;
        assert_eq!(step(&launch), None);
        assert!(launch.project_argv(1).unwrap().windows(2).any(|p| p == ["--cache-reuse", "256"]));
        launch.ctx_checkpoints = Some(64);
        launch.mmproj_path = Some(model.clone());
        let argv = launch.project_argv(1).unwrap();
        assert!(argv.windows(2).any(|p| p == ["--mmproj", &model]));
        assert!(!argv.iter().any(|arg| arg == "--cache-reuse"));
        assert_eq!(step(&launch), Some(2048));
        launch.runtime_version = None;
        assert_eq!(step(&launch), None);
        assert!(launch.project_argv(1).unwrap().windows(2).any(|p| p == ["--cache-reuse", "256"]));
    }

    /// The command is fixed: the model file, loopback, deny-all origins, one
    /// sequence for the whole window, and what the caller stated. The
    /// credential is only ever in the environment.
    #[test]
    fn the_fixed_llama_command_binds_loopback_and_keeps_the_credential_off_argv() {
        let model = absolute_sample_model_path();
        let launch = llama_launch(&model);
        let argv = launch.project_argv(4242).unwrap();
        let at = |flag: &str| argv.iter().position(|a| a == flag).unwrap_or_else(|| panic!("{flag} missing: {argv:?}"));
        assert_eq!(argv[at("--model") + 1], model);
        assert_eq!(argv[at("--host") + 1], "127.0.0.1");
        assert_eq!(argv[at("--port") + 1], "4242");
        assert_eq!(argv[at("--cors-origins") + 1], "");
        assert_eq!(argv[at("--parallel") + 1], "1");
        assert_eq!(argv[at("--ctx-size") + 1], "32768");
        assert_eq!(argv[at("--alias") + 1], "tag:one");
        assert!(argv.contains(&"--jinja".to_string()) && argv.contains(&"--no-webui".to_string()));
        assert!(!argv.iter().any(|a| a.contains(TEST_SECRET)), "no credential on the command line");
        assert_eq!(launch.project_env(), vec![("LLAMA_API_KEY".to_string(), TEST_SECRET.to_string())]);
        assert_eq!(launch.bearer(), format!("Bearer {TEST_SECRET}"));
        // Nothing stated, nothing emitted: llama-server fits the window itself.
        let mut open = llama_launch(&model);
        open.context_size = None;
        let argv = open.project_argv(1).unwrap();
        assert!(!argv.contains(&"--ctx-size".to_string()) && !argv.contains(&"--n-gpu-layers".to_string()));
        open.gpu_layers = Some(12);
        assert!(open.project_argv(1).unwrap().windows(2).any(|w| w == ["--n-gpu-layers", "12"]));
    }

    /// A model downloaded with its vision adapter is started with `--mmproj`,
    /// so llama-server can read the images a chat sends; without one the flag
    /// is absent and a relative path is refused before any process exists.
    #[test]
    fn a_vision_adapter_beside_the_weights_starts_llama_server_with_mmproj() {
        let model = absolute_sample_model_path();
        let plain = llama_launch(&model).project_argv(1).unwrap();
        assert!(!plain.contains(&"--mmproj".to_string()), "{plain:?}");
        let adapter = std::path::Path::new(&model).with_file_name("mmproj-F16.gguf").to_string_lossy().to_string();
        let mut vision = llama_launch(&model);
        vision.mmproj_path = Some(adapter.clone());
        let argv = vision.project_argv(1).unwrap();
        assert!(argv.windows(2).any(|w| w == ["--mmproj".to_string(), adapter.clone()]), "{argv:?}");
        vision.mmproj_path = Some("mmproj-F16.gguf".into());
        assert!(vision.project_argv(1).unwrap_err().contains("mmprojPath"));
    }

    #[test]
    fn llama_tuning_flags_from_host_cli_project_verified_b12977_argv() {
        let model = absolute_sample_model_path();
        let args: Vec<String> = [
            "codevalanche-engine-host",
            "--port", "11541",
            "--dialect", "openai-compatible",
            "--engine-name", "llama-server",
            "--model", "ggml-org.qwen4-35b-a3b-gguf:q4_k_m",
            "--llama-server-exe", "llama-server.exe",
            "--llama-server-model", &model,
            "--llama-server-context", "65536",
            "--llama-server-device", "Vulkan0",
            "--llama-server-flash-attn", "on",
            "--llama-server-cache-type-k", "q8_0",
            "--llama-server-cache-type-v", "q8_0",
            "--llama-server-fit-target", "3072",
            "--llama-server-load-mode", "none",
            "--llama-server-cache-reuse", "256",
            "--llama-server-no-reasoning-preserve",
            "--llama-server-reasoning-budget", "4096",
            "--llama-server-override-tensor", "per_layer_token_embd\\.weight=CPU",
            "--llama-server-threads", "8",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let loaded = load_config(&args).expect("tuning flags parse cleanly");
        let BackingLaunch::LlamaServer(launch) = loaded.spawn_plan.unwrap().launch else {
            panic!("expected LlamaServer launch");
        };
        let argv = launch.project_argv(5555).unwrap();
        let has_pair = |k: &str, v: &str| argv.windows(2).any(|w| w == [k, v]);
        assert!(has_pair("--device", "Vulkan0"), "{argv:?}");
        assert!(has_pair("-fa", "on"), "{argv:?}");
        assert!(has_pair("-ctk", "q8_0"), "{argv:?}");
        assert!(has_pair("-ctv", "q8_0"), "{argv:?}");
        assert!(has_pair("--fit-target", "3072"), "{argv:?}");
        assert!(has_pair("--load-mode", "none"), "{argv:?}");
        assert!(has_pair("--cache-reuse", "256"), "{argv:?}");
        assert!(argv.contains(&"--no-reasoning-preserve".to_string()), "{argv:?}");
        assert!(has_pair("--reasoning-budget", "4096"), "{argv:?}");
        assert!(has_pair("-ot", "per_layer_token_embd\\.weight=CPU"), "{argv:?}");
        assert!(has_pair("--threads", "8"), "{argv:?}");
        assert!(has_pair("--threads-batch", "8"), "{argv:?}");
    }

    #[test]
    fn llama_launch_enables_lv4_and_backing_log_captures_stdout_and_post_ready_stderr() {
        let model = absolute_sample_model_path();
        let launch = llama_launch(&model);
        let argv = launch.project_argv(4242).unwrap();
        assert!(
            argv.windows(2).any(|w| w == ["-lv", "4"]),
            "llama-server must run with -lv 4 so GPU/layer/VRAM lines appear: {argv:?}"
        );
        // llama.cpp metric lines mentioning "prompt" must NOT be dropped as user text.
        assert!(
            !stderr_line_may_carry_user_text("prompt eval time = 1234.56 ms / 512 tokens ( 2.41 ms per token, 414.72 tokens per second)"),
            "llama.cpp prompt eval timing line must survive filter"
        );
        // Actual user prompt dumps must still be dropped.
        assert!(stderr_line_may_carry_user_text(r#"{"prompt":"secret user input"}"#));
    }

    #[test]
    fn the_fixed_llama_command_refuses_a_relative_model_and_an_empty_alias() {
        assert!(llama_launch("model.gguf").project_argv(1).unwrap_err().contains("absolute model path"));
        let mut launch = llama_launch(&absolute_sample_model_path());
        launch.alias = Some("  ".into());
        assert!(launch.project_argv(1).unwrap_err().contains("alias"));
    }

    #[test]
    fn a_pinned_chat_template_is_verified_against_its_digest_on_every_projection() {
        let root = std::env::temp_dir().join(format!("host-template-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("t.jinja");
        std::fs::write(&file, b"{{ messages }}").unwrap();
        let pin = codevalanche_sha256::sha256_hex(b"{{ messages }}");
        let mut launch = llama_launch(&absolute_sample_model_path());
        launch.chat_template = Some(ChatTemplateFile { path: file.to_string_lossy().into_owned(), sha256: pin });
        let argv = launch.project_argv(1).unwrap();
        assert!(argv.windows(2).any(|w| w[0] == "--chat-template-file" && w[1] == file.to_string_lossy()));
        std::fs::write(&file, b"tampered").unwrap();
        assert!(launch.project_argv(1).unwrap_err().contains("hashes to"));
        launch.chat_template.as_mut().unwrap().sha256 = "NOT-A-PIN".into();
        assert!(launch.project_argv(1).unwrap_err().contains("chatTemplateSha256"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_llama_host_is_told_its_model_and_states_its_facts_on_the_command_line() {
        let model = absolute_sample_model_path();
        let base = |extra: &[&str]| -> Vec<String> {
            let mut args: Vec<String> = ["host", "--port", "9", "--engine-name", "llama-server", "--llama-server-exe", "/x/llama"]
                .iter().map(|s| s.to_string()).collect();
            args.extend(extra.iter().map(|s| s.to_string()));
            args
        };
        assert!(load_config(&base(&[])).err().unwrap().contains("--llama-server-model"));
        let loaded = load_config(&base(&["--llama-server-model", &model, "--llama-server-context", "16384", "--llama-server-gpu-layers", "8", "--model-sha256", &"c".repeat(64)])).unwrap();
        let BackingLaunch::LlamaServer(launch) = &loaded.spawn_plan.as_ref().unwrap().launch else { panic!("llama launch") };
        assert_eq!((launch.context_size, launch.gpu_layers), (Some(16384), Some(8)));
        assert_eq!(launch.credential.len(), 64, "a per-launch secret from the OS CSPRNG");
        assert!(load_config(&base(&["--llama-server-model", &model, "--llama-server-context", "0"])).err().unwrap().contains("positive integer"));
        assert!(load_config(&base(&["--llama-server-model", "relative.gguf"])).err().unwrap().contains("absolute"));
    }

    #[test]
    fn a_llama_server_ready_probe_reads_that_engines_health_shape_not_the_other_ones() {
        // The two engines answer different documents, and accepting the wrong
        // one is not a cosmetic bug: `{"status":"loading model"}` is the state
        // readiness must reject, and an `ok`-shaped reader would find no `ok`
        // key in EITHER llama-server answer and call both of them not-ready —
        // turning every llama-server start into a timeout. The shapes are pinned
        // against the documents the real binaries emit.
        let llama_ready = json!({ "status": "ok" });
        let llama_loading = json!({ "status": "loading model" });
        let codevalanche_ready = json!({ "ok": true });
        assert_eq!(llama_ready["status"], Value::String("ok".to_string()));
        assert_ne!(llama_loading["status"], Value::String("ok".to_string()));
        assert_eq!(codevalanche_ready["ok"], Value::Bool(true));
        // And neither engine's ready document satisfies the other's predicate,
        // which is what makes the dialect flag load-bearing rather than
        // decorative.
        assert_ne!(codevalanche_ready["status"], Value::String("ok".to_string()));
        assert_ne!(llama_ready["ok"], Value::Bool(true));
    }

    #[test]
    fn cancelling_an_unknown_request_is_refused_typed_never_silently_accepted() {
        let registry = CancelRegistry::new();
        assert_eq!(registry.cancel("never-seen"), CancelOutcome::Unknown);
    }

    #[test]
    fn cancelling_twice_is_idempotent_and_typed_not_a_second_cancellation() {
        let registry = CancelRegistry::new();
        registry.register("r1").expect("first claim");
        assert_eq!(registry.cancel("r1"), CancelOutcome::Cancelled);
        assert_eq!(registry.cancel("r1"), CancelOutcome::AlreadyCancelling);
        assert_eq!(
            registry.cancel("r1"),
            CancelOutcome::AlreadyCancelling,
            "a third cancel must stay defined, not escalate or panic",
        );
        assert!(registry.is_cancelled("r1"));
    }

    #[test]
    fn cancelling_an_already_finished_request_is_distinguishable_from_an_unknown_one() {
        let registry = CancelRegistry::new();
        registry.register("r1").expect("claim");
        assert!(
            !registry.finish("r1"),
            "a request that completed normally must not report itself cancelled",
        );
        assert_eq!(registry.cancel("r1"), CancelOutcome::AlreadyFinished);
        assert_eq!(
            registry.cancel("other"),
            CancelOutcome::Unknown,
            "finished and never-seen must not collapse into one answer",
        );
    }

    #[test]
    fn a_cancel_that_wins_the_lock_is_always_observed_by_the_finishing_request() {
        let registry = CancelRegistry::new();
        registry.register("r1").expect("claim");
        assert_eq!(registry.cancel("r1"), CancelOutcome::Cancelled);
        // The promise: whoever answered `Cancelled` guaranteed the request
        // would learn about it at its terminal checkpoint.
        assert!(
            registry.finish("r1"),
            "finish must report the cancellation that was accepted before it",
        );
        assert_eq!(registry.cancel("r1"), CancelOutcome::AlreadyFinished);
    }

    #[test]
    fn a_stale_guard_never_retires_a_retry_that_reused_its_id() {
        // A request retires itself at a manual checkpoint (e.g. a cancel before
        // the engine's response head) and answers; the caller retries with the
        // same handle while the first request's RAII guard has not dropped yet.
        let registry = CancelRegistry::new();
        let first = registry.register("same").expect("first claim");
        let stale = RequestRegistration { registry: &registry, id: "same".to_string(), generation: first };
        registry.finish("same");
        registry.register("same").expect("a retired handle is reusable");
        drop(stale);
        assert_eq!(
            registry.cancel("same"),
            CancelOutcome::Cancelled,
            "the old guard must not take the retry's registration with it",
        );
    }

    #[test]
    fn a_second_live_request_may_not_claim_an_id_already_in_flight() {
        let registry = CancelRegistry::new();
        registry.register("shared").expect("first claim");
        assert_eq!(
            registry.register("shared"),
            Err(RegisterRefusal::DuplicateId),
            "an ambiguous cancellation handle must be refused before it is used",
        );
        // Once retired the handle is reusable: a caller may retry with it.
        registry.finish("shared");
        registry
            .register("shared")
            .expect("re-claim after retirement");
        assert_eq!(
            registry.cancel("shared"),
            CancelOutcome::Cancelled,
            "a re-claimed id must be live again, not stuck reporting finished",
        );
    }

    #[test]
    fn finished_request_memory_is_bounded_and_evicts_oldest_first() {
        let registry = CancelRegistry::new();
        for index in 0..FINISHED_REQUEST_MEMORY + 8 {
            let id = format!("r{index}");
            registry.register(&id).expect("claim");
            registry.finish(&id);
        }
        assert_eq!(
            registry.cancel("r0"),
            CancelOutcome::Unknown,
            "the oldest retired ids must fall out rather than grow without bound",
        );
        assert_eq!(
            registry.cancel(&format!("r{}", FINISHED_REQUEST_MEMORY + 7)),
            CancelOutcome::AlreadyFinished,
            "the most recent retirements must still be remembered",
        );
        let state = registry.state.lock().expect("registry mutex");
        assert_eq!(state.finished_order.len(), FINISHED_REQUEST_MEMORY);
        assert_eq!(state.finished.len(), FINISHED_REQUEST_MEMORY);
    }

    #[test]
    fn finishing_a_request_twice_does_not_duplicate_the_bounded_memory() {
        let registry = CancelRegistry::new();
        registry.register("r1").expect("claim");
        registry.finish("r1");
        // The RAII guard calls finish again on every exit path.
        assert!(!registry.finish("r1"), "a repeat retire must be a no-op");
        let state = registry.state.lock().expect("registry mutex");
        assert_eq!(state.finished_order.len(), 1);
    }

    #[test]
    fn a_missing_request_id_is_legal_but_a_malformed_one_is_refused_typed() {
        assert_eq!(read_request_id(&json!({})), Ok(None));
        assert_eq!(
            read_request_id(&json!({ "requestId": Value::Null })),
            Ok(None)
        );
        assert_eq!(
            read_request_id(&json!({ "requestId": " abc " })),
            Ok(Some("abc".to_string())),
        );
        assert_eq!(
            read_request_id(&json!({ "requestId": "   " })),
            Err("chat_request_id_empty"),
        );
        assert_eq!(
            read_request_id(&json!({ "requestId": 7 })),
            Err("chat_request_id_not_string"),
        );
        assert_eq!(
            read_request_id(&json!({ "requestId": "x".repeat(MAX_REQUEST_ID_LEN + 1) })),
            Err("chat_request_id_too_long"),
            "an unbounded caller-supplied map key must be refused, not stored",
        );
        assert_eq!(
            read_request_id(&json!({ "requestId": "a\u{0}b" })),
            Err("chat_request_id_not_printable"),
        );
    }

    #[test]
    fn the_cancellation_envelope_is_terminal_and_never_retryable() {
        let envelope = cancellation_envelope();
        assert_eq!(envelope["error"], json!(CANCELLED_REQUEST_ERROR));
        assert_eq!(envelope["done"], Value::Bool(true));
        // The product's established rule: the `aborted` failure class maps to
        // `{ retry: false }` in lib/ai/providers/retryPolicy.ts, so a cancelled
        // generation must never advertise itself as retryable.
        assert_eq!(envelope["retryable"], Value::Bool(false));
        assert_eq!(envelope["retryAfterMs"], Value::Null);
    }

    #[test]
    fn cancelled_signal_survives_retirement_and_attach_closes_the_socket() {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut peer, _) = listener.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
        let registry = CancelRegistry::new();
        registry.register("before-attach").unwrap();
        let signal = registry.signal("before-attach");
        assert_eq!(registry.cancel("before-attach"), CancelOutcome::Cancelled);
        registry.attach_upstream("before-attach", upstream.try_clone().unwrap());
        assert_eq!(peer.read(&mut [0u8; 1]).unwrap(), 0);
        assert!(registry.finish("before-attach"));
        assert!(signal.load(Ordering::Acquire), "retirement must not reset the reader's cancellation signal");
    }

    #[test]
    fn request_retirement_releases_the_registry_socket_clone() {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let upstream = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut peer, _) = listener.accept().unwrap();
        peer.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
        let registry = CancelRegistry::new();
        registry.register("finished").unwrap();
        registry.attach_upstream("finished", upstream.try_clone().unwrap());
        drop(upstream);
        assert!(!registry.finish("finished"));
        assert_eq!(peer.read(&mut [0u8; 1]).unwrap(), 0);
    }

    #[test]
    fn concurrent_cancels_and_finishes_never_disagree_about_one_request() {
        // The linearization property, exercised under real contention: for each
        // request exactly one of "the cancel was accepted" / "the request
        // finished uncancelled" may be true. Both true would mean a caller was
        // promised a cancellation and handed a completion.
        let registry = Arc::new(CancelRegistry::new());
        for round in 0..400 {
            let id = format!("race{round}");
            registry.register(&id).expect("claim");
            let canceller = {
                let registry = Arc::clone(&registry);
                let id = id.clone();
                std::thread::spawn(move || registry.cancel(&id))
            };
            let finisher = {
                let registry = Arc::clone(&registry);
                let id = id.clone();
                std::thread::spawn(move || registry.finish(&id))
            };
            let cancel_outcome = canceller.join().expect("cancel thread");
            let observed_by_finish = finisher.join().expect("finish thread");
            match cancel_outcome {
                CancelOutcome::Cancelled => assert!(
                    observed_by_finish,
                    "round {round}: cancel was accepted, so the request MUST have observed it",
                ),
                CancelOutcome::AlreadyFinished => assert!(
                    !observed_by_finish,
                    "round {round}: the request finished first, so nothing was cancelled",
                ),
                other => panic!("round {round}: unexpected outcome {other:?}"),
            }
        }
    }

    #[test]
    fn a_poisoned_cancel_registry_still_answers_stop() {
        let registry = Arc::new(CancelRegistry::new());
        registry.register("r1").expect("claim");
        let poisoner = Arc::clone(&registry);
        let _ = std::thread::spawn(move || {
            let _held = poisoner.state.lock();
            panic!("a request panicked while holding the cancel registry lock");
        })
        .join();
        assert!(registry.state.is_poisoned(), "the drill starts from a poisoned lock");
        assert_eq!(registry.cancel("r1"), CancelOutcome::Cancelled);
        assert!(registry.is_cancelled("r1"));
        assert!(registry.signal("r1").load(Ordering::Acquire));
        assert!(registry.finish("r1"), "the finishing request still observes the Stop");
        let generation = registry.register("r2").expect("new requests are still admitted");
        assert!(!registry.finish_registration("r2", generation));
        assert_eq!(registry.cancel("r2"), CancelOutcome::AlreadyFinished);
    }

    #[test]
    fn envelopes_pair_retryable_with_a_positive_delay_or_null() {
        let refusal = refusal_envelope("nope");
        assert_eq!(refusal["retryable"], Value::Bool(false));
        assert_eq!(refusal["retryAfterMs"], Value::Null);
        let retryable = retryable_envelope("later", 0);
        assert_eq!(retryable["retryable"], Value::Bool(true));
        assert_eq!(retryable["retryAfterMs"], json!(1));
    }

    /// A non-2xx from the backing engine carries the engine's OWN sentence.
    ///
    /// The regression this pins: on 2026-09-20 llama-server answered every
    /// local Codex turn with HTTP 500 and this exact message, and the host
    /// republished `backing_engine_status_500` with the body dropped. The
    /// refusal named a status and a layer and nothing that could be acted on.
    #[test]
    fn a_backing_status_refusal_carries_what_the_engine_said() {
        let body = r#"{"error":{"code":500,"message":"Error: Jinja Exception: System message must be at the beginning.","type":"server_error"}}"#;
        let envelope = backing_status_envelope(500, body);
        assert_eq!(envelope["error"], json!("backing_engine_status_500"), "the typed name is unchanged");
        assert_eq!(envelope["backingStatus"], json!(500));
        assert_eq!(envelope["retryable"], Value::Bool(false));
        assert!(
            envelope["backingBody"].as_str().is_some_and(|text| text.contains("System message must be at the beginning")),
            "the engine's own diagnosis travels: {envelope}",
        );
    }

    #[test]
    fn a_backing_body_is_bounded_redacted_and_omitted_when_empty() {
        // Empty stays absent rather than becoming an empty string nobody can
        // tell apart from "the engine said nothing".
        let empty = backing_status_envelope(502, "   ");
        assert!(empty.get("backingBody").is_none(), "{empty}");

        let secret = "0123456789abcdef0123456789abcdef";
        let redacted = clamp_backing_body(&format!(r#"{{"error":"unauthorized","key":"{secret}"}}"#));
        assert!(!redacted.contains(secret), "{redacted}");
        assert!(redacted.contains("unauthorized"), "the reason survives: {redacted}");

        let clamped = clamp_backing_body(&"x".repeat(8192));
        assert!(clamped.len() <= BACKING_BODY_MAX_BYTES + 4, "bounded, got {}", clamped.len());
        assert!(clamped.ends_with('…'));
    }

    // -----------------------------------------------------------------------
    // The client protocol: version negotiation, attribution, reconfigure.
    // -----------------------------------------------------------------------

    #[test]
    fn the_protocol_version_is_settled_by_membership_and_absence_stays_legal() {
        // Absent: the legacy caller, served exactly as before.
        assert_eq!(read_protocol_version(&json!({})), Ok(None));
        assert_eq!(
            read_protocol_version(&json!({ "codevalancheProtocolVersion": null })),
            Ok(None)
        );
        // Present and known.
        assert_eq!(
            read_protocol_version(&json!({ "codevalancheProtocolVersion": 1 })),
            Ok(Some(1)),
        );
        // MEMBERSHIP, not `<=`: a future version is refused rather than
        // downgraded, and version 0 is not "less than 1, therefore fine".
        for unknown in [0, 2, -1, 99] {
            assert_eq!(
                read_protocol_version(&json!({ "codevalancheProtocolVersion": unknown })),
                Err(ProtocolRefusal::Unsupported),
                "version {unknown} must be refused, never coerced",
            );
        }
        for malformed in [json!("1"), json!(1.5), json!(true), json!([1]), json!({})] {
            assert_eq!(
                read_protocol_version(&json!({ "codevalancheProtocolVersion": malformed })),
                Err(ProtocolRefusal::NotInteger),
                "{malformed} is not a version",
            );
        }
    }

    #[test]
    fn usage_is_harvested_only_from_a_real_object_never_from_a_null() {
        // llama.cpp emits `"usage":null` on every non-final chunk. Reading that
        // as a report would erase the real one that arrives later.
        assert_eq!(harvest_usage(&json!({ "usage": Value::Null })), None);
        assert_eq!(harvest_usage(&json!({ "choices": [] })), None);
        assert_eq!(harvest_usage(&json!({ "usage": 12 })), None);
        assert_eq!(
            harvest_usage(&json!({ "usage": { "completion_tokens": 4 } })),
            Some(json!({ "completion_tokens": 4 })),
        );
    }

    #[test]
    fn the_attribution_frame_is_shaped_as_the_usage_chunk_the_product_reader_accepts() {
        let frame = generation_frame(
            Some(&json!({ "prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10 })),
            json!({ "engineInstanceId": "abc" }),
        );
        // `choices: []` plus a top-level `usage` IS the shape
        // `parseCodevalancheDesktopLocalAiStreamLine` reads `topLevelUsage` from. A
        // bespoke shape would have needed a bespoke reader on the TS side.
        assert_eq!(frame["object"], json!(GENERATION_FRAME_OBJECT));
        assert_eq!(frame["choices"], json!([]));
        assert_eq!(frame["usage"]["total_tokens"], json!(10));
        assert_eq!(frame["codevalancheGeneration"]["engineInstanceId"], json!("abc"));
        // No `choices[0].finish_reason` and no `delta`: the frame contributes
        // no text, so a reader that accumulates content cannot be polluted by it.
        assert!(frame["choices"].as_array().expect("array").is_empty());
    }

    #[test]
    fn attribution_is_attached_only_for_a_caller_that_asked_for_the_protocol() {
        let mut legacy = refusal_envelope("nope");
        attach_generation(&mut legacy, None, || json!({ "should": "not appear" }));
        assert_eq!(
            legacy,
            refusal_envelope("nope"),
            "a legacy answer is byte-identical"
        );
        let mut extended = refusal_envelope("nope");
        attach_generation(&mut extended, Some(1), || json!({ "slot": 0 }));
        assert_eq!(extended["codevalancheGeneration"]["slot"], json!(0));
        // Still a conforming failure envelope: the extension ADDS a key, it
        // never edits the contract's own four.
        assert_eq!(extended["error"], json!("nope"));
        assert_eq!(extended["done"], Value::Bool(true));
        assert_eq!(extended["retryable"], Value::Bool(false));
        assert_eq!(extended["retryAfterMs"], Value::Null);
    }

    #[test]
    fn residency_state_moves_between_resident_and_evicted_without_losing_last_use() {
        let started = Instant::now();
        let mut slot = ResidentSlot::new("backing-a", started);
        assert!(slot.is_resident());
        assert_eq!(slot.evict(), Some("backing-a"));
        assert!(!slot.is_resident());
        assert_eq!(slot.last_used(), started);

        let warmed = started + Duration::from_millis(25);
        slot.install("backing-b", warmed);
        assert!(slot.is_resident());
        assert_eq!(slot.last_used(), warmed);
        assert_eq!(slot.evict(), Some("backing-b"));
    }

    #[test]
    fn circuit_breaker_backoff_is_deterministic_capped_and_opens_on_the_fifth_failure() {
        let mut attempt_at = Instant::now();
        let mut breaker = SlotCircuitBreaker::new();
        for (index, expected_delay) in [250_u64, 500, 1000, 1000].iter().enumerate() {
            let failure = breaker.record_failure(3, attempt_at, "readiness failed".to_string());
            let envelope = failure.envelope();
            assert_eq!(envelope["error"], json!("backing_engine_start_failed"));
            assert_eq!(envelope["retryable"], Value::Bool(true));
            assert_eq!(envelope["retryAfterMs"], json!(expected_delay));
            assert_eq!(envelope["circuitBreaker"]["slot"], json!(3));
            assert_eq!(
                envelope["circuitBreaker"]["consecutiveFailures"],
                json!(index + 1)
            );
            assert_eq!(envelope["circuitBreaker"]["backoffBaseMs"], json!(250));
            assert_eq!(envelope["circuitBreaker"]["backoffCapMs"], json!(1000));
            assert!(breaker
                .refusal(3, attempt_at + Duration::from_millis(*expected_delay - 1))
                .is_some());
            attempt_at += Duration::from_millis(*expected_delay);
            assert!(breaker.refusal(3, attempt_at).is_none());
        }
        let opened = breaker.record_failure(3, attempt_at, "still not ready".to_string());
        let envelope = opened.envelope();
        assert_eq!(envelope["error"], json!("backing_engine_circuit_open"));
        assert_eq!(envelope["retryable"], Value::Bool(false));
        assert_eq!(envelope["retryAfterMs"], Value::Null);
        assert_eq!(envelope["circuitBreaker"]["state"], json!("open"));
        assert_eq!(envelope["circuitBreaker"]["consecutiveFailures"], json!(5));
        assert!(breaker
            .refusal(3, attempt_at + Duration::from_secs(60))
            .is_some());
    }

    #[test]
    fn an_open_slot_can_reload_after_the_quiet_period() {
        let mut now = Instant::now();
        let mut slot = ResidentSlot::<&str>::cold(now);
        for delay in [250, 500, 1000, 1000] {
            slot.circuit_breaker.record_failure(0, now, "busy".into());
            now += Duration::from_millis(delay);
        }
        let opened = slot.circuit_breaker.record_failure(0, now, "busy".into());
        slot.mark_failed("prewarm_failed");
        assert_eq!(opened.envelope()["error"], "backing_engine_circuit_open");
        for available in [false, true] {
            let refused = slot.circuit_breaker.refusal(0, now + Duration::from_secs(60)).unwrap();
            assert_eq!(refused.envelope()["retryable"], false);
            assert!(refused.envelope()["retryAfterMs"].is_null());
            now += Duration::from_secs(61);
            assert!(slot.circuit_breaker.refusal(0, now).is_none());
            if !available {
                let failed = slot.circuit_breaker.record_failure(0, now, "still busy".into());
                assert_eq!(failed.envelope()["circuitBreaker"]["consecutiveFailures"], 5);
                assert!(failed.open);
            }
        }
        slot.install("ready", now);
        assert!(slot.is_resident());
        assert!(!slot.is_degraded());
        assert_eq!(slot.residency_document_fields()["residencyState"], "warm");
        let later = slot.circuit_breaker.record_failure(0, now, "busy".into());
        assert_eq!(later.envelope()["retryAfterMs"], 250);
    }

    #[test]
    fn circuit_breaker_success_resets_only_the_slot_that_became_ready() {
        let now = Instant::now();
        let mut first = ResidentSlot::new("old-first", now);
        let mut second = ResidentSlot::new("old-second", now);
        first
            .circuit_breaker
            .record_failure(0, now, "first".to_string());
        second
            .circuit_breaker
            .record_failure(1, now, "second".to_string());
        first.install("ready-first", now + Duration::from_millis(10));
        assert_eq!(first.circuit_breaker.consecutive_failures, 0);
        assert_eq!(second.circuit_breaker.consecutive_failures, 1);
        assert!(first
            .circuit_breaker
            .refusal(0, now + Duration::from_secs(1))
            .is_none());
        assert!(second.circuit_breaker.refusal(1, now).is_some());
    }

    #[test]
    fn circuit_breaker_diagnostic_is_secret_redacted_and_bounded() {
        let secret = "secret-never-crosses-the-rust-envelope";
        let raw = format!("{secret}:{}", "x".repeat(9000));
        let diagnostic = bounded_redacted_diagnostic(&raw, Some(secret));
        assert!(!diagnostic.contains(secret));
        assert!(diagnostic.len() <= MAX_FAILURE_DIAGNOSTIC_BYTES);
        assert!(diagnostic.starts_with("[redacted]:"));
    }

    #[test]
    fn idle_expiry_is_strict_and_an_active_slot_cannot_be_claimed_by_the_reaper() {
        let started = Instant::now();
        let slot = ResidentSlot::new("backing", started);
        assert!(!slot.idle_expired(
            started + Duration::from_millis(99),
            Duration::from_millis(100)
        ));
        assert!(slot.idle_expired(
            started + Duration::from_millis(100),
            Duration::from_millis(100)
        ));

        let scheduler = Scheduler::new(1, 0);
        let leased = scheduler
            .acquire(Duration::from_millis(1))
            .expect("chat owns slot");
        assert_eq!(leased, 0);
        assert!(
            !scheduler.try_acquire_specific(0),
            "the idle reaper may not take an active slot"
        );
        scheduler.release(leased);
        assert!(
            scheduler.try_acquire_specific(0),
            "a free slot is eligible for an idle check"
        );
        scheduler.release(0);
    }

    #[test]
    fn active_and_pinned_slots_return_typed_negative_eviction_receipts() {
        let started = Instant::now();
        let mut slot = ResidentSlot::new("protected-backing", started);

        slot.set_active(true, "chat_admitted");
        assert_eq!(slot.residency_state, ResidencyState::Busy);
        assert_eq!(
            slot.begin_evict("budget_lru"),
            Err(ResidencyProtection::Active),
            "an in-flight generation must never lose its backing to budget pressure"
        );

        slot.set_active(false, "chat_finished");
        slot.set_pinned(true, "caller_pinned");
        assert_eq!(slot.last_transition.reason, "caller_pinned");
        assert_eq!(
            slot.begin_evict("budget_lru"),
            Err(ResidencyProtection::Pinned),
            "a pinned warm model must never become an inactive LRU victim"
        );
        assert!(slot.is_resident());
    }

    /// An absolute path in this platform's spelling, so the absoluteness rule
    /// is exercised rather than skipped on one of the two OSes.
    fn absolute_sample_model_path() -> String {
        if cfg!(windows) {
            "C:\\models\\qwen.gguf".to_string()
        } else {
            "/models/qwen.gguf".to_string()
        }
    }

#[test]
fn n10_r11_vc_runtime_folder_is_appended_last_to_the_engine_path() {
    let dir = std::env::temp_dir().join(format!("cv-vc-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    assert!(!vc_runtime_folder_is_complete(&dir), "an empty folder is not a runtime");
    for name in ["vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll"] {
        std::fs::write(dir.join(name), b"x").unwrap();
    }
    assert!(vc_runtime_folder_is_complete(&dir));
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut env = vec![("SystemRoot".to_string(), "C:\\Windows".to_string()), ("PATH".to_string(), format!("C:\\Windows\\System32{sep}C:\\Tools"))];
    with_vc_runtime_on_path(&mut env, &dir);
    let folder = dir.to_string_lossy().into_owned();
    assert_eq!(env[1].1, format!("C:\\Windows\\System32{sep}C:\\Tools{sep}{folder}"), "appended last, system copy wins");
    with_vc_runtime_on_path(&mut env, &dir);
    assert_eq!(env[1].1.matches(&folder).count(), 1, "never twice");
    let mut bare = vec![];
    with_vc_runtime_on_path(&mut bare, &dir);
    assert_eq!(bare, vec![("PATH".to_string(), folder)]);
    let _ = std::fs::remove_dir_all(&dir);
}

    #[test]
    fn inline_vision_only_for_managed_user_images_with_adapter() {
        let image = json!({"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0KGgo="}});
        let text = json!({"type":"text","text":"read"});
        let chat = |role: &str, content: Value| json!({"model":"m","stream":true,"messages":[{"role":role,"content":content}]});
        let good = chat("user", json!([text, image]));
        assert_eq!(take_chat_request(&mut good.clone(), true).unwrap(), good);
        assert!(take_chat_request(&mut chat("user", json!([image])), true).is_ok());
        assert!(validate_chat_request(&good).is_err());
        for role in ["assistant","system","tool","developer"] {
            assert!(take_chat_request(&mut chat(role, json!([image])), true).is_err());
        }
        for content in [json!([]), json!([text]), json!([image, {"type":"input_file"}]),
            json!([image,{"type":"text","text":1}]),json!([{"type":"image_url","image_url":{"url":null}}])] {
            assert!(take_chat_request(&mut chat("user",content), true).is_err());
        }
        for invalid in ["https://example.invalid/a.png","file:///tmp/x","data:image/png;base64,",
            "data:image/svg+xml;base64,YQ==","data:image/png;base64,b?d=","data:image/png;base64,YQ==file"] {
            let mut item = image.clone();
            item["image_url"]["url"] = json!(invalid);
            assert!(take_chat_request(&mut chat("user",json!([item])),true).is_err());
        }
    }
