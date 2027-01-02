
    use super::*;

    /// `CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS` is process-wide, so
    /// every test whose answer depends on it takes this lock. Cargo runs test
    /// functions on parallel threads; without it, one test setting the variable
    /// would change another test's result.
    static CONTEXT_ENV: Mutex<()> = Mutex::new(());

    /// Every process-wide variable a `CONTEXT_ENV` holder may set.
    const CONTEXT_ENV_VARS: &[&str] = &[
        "CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS",
        "CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH",
        "CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE",
        "CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE",
        "CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_PATH",
        "CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH",
        "CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR",
    ];

    /// Poison-tolerant: one failing env test must not turn every later env test
    /// into a `PoisonError` victim. A holder that panicked may have left its
    /// variables set, so the next holder starts from a clean baseline.
    pub(super) fn context_env_lock() -> std::sync::MutexGuard<'static, ()> {
        let guard = CONTEXT_ENV.lock().unwrap_or_else(|poisoned| {
            CONTEXT_ENV.clear_poison();
            poisoned.into_inner()
        });
        for name in CONTEXT_ENV_VARS {
            std::env::remove_var(name);
        }
        std::env::remove_var(LLAMA_SERVER_EXECUTABLE_ENV);
        guard
    }


    // --------------------------------------------- F-02 active-request leases

    /// A lease is a CLAIM, not a note: while it lives the ledger reports the
    /// work, and dropping it both releases the claim and stamps the completion
    /// moment the idle clock measures from.
    #[test]
    fn a_lease_counts_while_it_lives_and_stamps_completion_when_it_drops() {
        let leases = Arc::new(Leases::default());
        assert_eq!(leases.active(), 0);
        let before = leases.state.lock().expect("lease lock").last_activity;
        assert!(before.is_none(), "nothing has completed yet");

        let first = leases.acquire();
        let second = leases.acquire();
        assert_eq!(leases.active(), 2, "two requests hold the model");
        assert!(
            leases.state.lock().expect("lease lock").last_activity.is_none(),
            "taking a lease is not a completion",
        );

        drop(first);
        assert_eq!(leases.active(), 1);
        let after_first = leases
            .state
            .lock()
            .expect("lease lock")
            .last_activity
            .expect("a completion was stamped");
        std::thread::sleep(Duration::from_millis(5));
        drop(second);
        assert_eq!(leases.active(), 0);
        let after_second = leases
            .state
            .lock()
            .expect("lease lock")
            .last_activity
            .expect("a completion was stamped");
        assert!(after_second > after_first, "the clock moves with each completion");
    }

    /// The eviction question: a drain with a zero deadline is exactly what
    /// `stop_if_idle` asks, and it must fail while work is in flight and
    /// succeed the moment the work is done.
    #[test]
    fn a_zero_deadline_drain_refuses_while_work_is_in_flight() {
        let leases = Arc::new(Leases::default());
        let held = leases.acquire();
        let guard = DrainGuard { leases: &leases };
        assert!(
            !leases.begin_drain(Duration::from_millis(0)),
            "an idle eviction never happens while a request is running",
        );
        drop(guard);
        drop(held);

        let guard = DrainGuard { leases: &leases };
        assert!(leases.begin_drain(Duration::from_millis(0)), "an empty ledger drains at once");
        drop(guard);
    }

    /// The switch: it WAITS for the running turn instead of ending it, and it
    /// gives up (so the caller can refuse) rather than waiting forever.
    #[test]
    fn a_switch_waits_for_the_running_turn_and_gives_up_instead_of_killing_it() {
        let leases = Arc::new(Leases::default());
        let held = leases.acquire();
        let started = Instant::now();
        {
            let guard = DrainGuard { leases: &leases };
            assert!(
                !leases.begin_drain(Duration::from_millis(120)),
                "the deadline passed with the turn still running, so the switch is refused",
            );
            drop(guard);
        }
        assert!(started.elapsed() >= Duration::from_millis(100), "it really waited");
        assert_eq!(leases.active(), 1, "and the running turn was NOT ended");

        // A turn that finishes inside the deadline lets the switch through, and
        // the wait ends as soon as it does rather than at the deadline.
        let releasing = Arc::clone(&leases);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(60));
            drop(held);
            let _ = &releasing;
        });
        let started = Instant::now();
        let guard = DrainGuard { leases: &leases };
        assert!(leases.begin_drain(Duration::from_secs(10)), "the drain completed");
        assert!(started.elapsed() < Duration::from_secs(5), "it woke on the release, not the deadline");
        drop(guard);
    }

    /// A request that arrives DURING a drain waits for it rather than being
    /// refused, so a switch can never be starved and no caller is turned away
    /// for asking at the wrong instant.
    #[test]
    fn a_request_arriving_during_a_switch_waits_instead_of_being_refused() {
        let leases = Arc::new(Leases::default());
        let guard = DrainGuard { leases: &leases };
        assert!(leases.begin_drain(Duration::from_millis(0)));

        let waiting = Arc::clone(&leases);
        let handle = std::thread::spawn(move || {
            let started = Instant::now();
            let lease = waiting.acquire();
            (started.elapsed(), lease)
        });
        std::thread::sleep(Duration::from_millis(80));
        assert_eq!(leases.active(), 0, "the door is shut while the switch runs");
        drop(guard);

        let (waited, lease) = handle.join().expect("the waiting request resumed");
        assert!(waited >= Duration::from_millis(50), "it waited for the switch: {waited:?}");
        assert_eq!(leases.active(), 1, "and then took its claim");
        drop(lease);
    }

    /// A supervisor holding no model hands out no target - and no leaked claim.
    #[test]
    fn a_stopped_supervisor_leaks_no_claim_and_publishes_the_real_count() {
        let supervisor = RuntimeSupervisor::new();
        assert!(supervisor.chat_lease("model-a").is_none(), "nothing is loaded");
        assert_eq!(supervisor.leases.active(), 0, "the refused claim was released");
        let snapshot = supervisor.snapshot(1);
        assert_eq!(snapshot["activeRequests"], json!(0));

        // The published figure is the ledger, not a constant.
        let held = supervisor.leases.acquire();
        assert_eq!(supervisor.snapshot(1)["activeRequests"], json!(1));
        drop(held);
        assert_eq!(supervisor.snapshot(1)["activeRequests"], json!(0));
    }

    #[test]
    fn a_switch_between_target_check_and_lease_cannot_bind_the_wrong_model() {
        let supervisor = Arc::new(RuntimeSupervisor::new());
        {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
            inner.token = Some("synthetic-token".to_string());
        }
        let guard = DrainGuard { leases: &supervisor.leases };
        assert!(supervisor.leases.begin_drain(Duration::from_millis(0)));
        let (observed, checked) = std::sync::mpsc::channel();
        let waiting = Arc::clone(&supervisor);
        let request = std::thread::spawn(move || {
            assert_eq!(waiting.chat_target().unwrap().2, "model-a");
            observed.send(()).unwrap();
            waiting.chat_lease("model-a").map(|(_, _, tag, _lease)| tag)
        });
        checked.recv().unwrap();
        supervisor.inner.lock().unwrap().tag = Some("model-b".to_string());
        drop(guard);
        assert_eq!(request.join().unwrap(), None, "a prompt for A must not receive B's runtime after waiting through its switch");
        assert_eq!(supervisor.leases.active(), 0, "a refused request must release its lease");
    }

    #[test]
    fn the_switch_drain_deadline_is_configurable_and_defaults_to_three_minutes() {
        // The default is a real wait, never zero.
        assert_eq!(DEFAULT_SWITCH_DRAIN, Duration::from_secs(180));
        assert!(switch_drain_deadline() > Duration::from_secs(0) || {
            // A value set in this process's environment wins; that is the point.
            read_env("CODEVALANCHE_MANAGED_ENGINE_SWITCH_DRAIN_SECONDS").is_some()
        });
    }


    #[test]
    fn openai_chat_body_translates_to_codevalanche_native_by_name() {
        let body = serde_json::json!({
            "model": "qwen2.5-coder:0.5b",
            "messages": [{ "role": "user", "content": "hi" }],
            "stream": true,
            "temperature": 0.2,
            "max_tokens": 128,
            "tool_choice": "auto",
            "tools": [{"type":"function","function":{"name":"spawn_agent","parameters":{"type":"object"}}}],
        });
        let native = translate_openai_chat_body_to_codevalanche_native(&body);
        assert_eq!(native.get("model").and_then(Value::as_str), Some("qwen2.5-coder:0.5b"));
        assert!(native.get("messages").is_some());
        assert_eq!(native.get("stream").and_then(Value::as_bool), Some(true));
        let options = native.get("options").and_then(Value::as_object).expect("options");
        assert_eq!(options.get("temperature").and_then(Value::as_f64), Some(0.2));
        assert_eq!(options.get("num_predict").and_then(Value::as_i64), Some(128));
        assert_eq!(native["tool_choice"], "auto");
        assert_eq!(native["tools"],body["tools"]);
        assert!(native.get("max_tokens").is_none());
    }

    #[test]
    fn forwarding_preserves_the_original_long_message_and_tool_buffers() {
        let body = serde_json::json!({
            "messages": [{"role":"developer","content":"a".repeat(256 * 1024)}],
            "tools": [{"description":"b".repeat(64 * 1024)}],
        });
        let content = body["messages"][0]["content"].as_str().unwrap().as_ptr();
        let tool = body["tools"][0]["description"].as_str().unwrap().as_ptr();
        let forward = llama_facade_forward_body(body, true);
        assert_eq!(forward["messages"][0]["content"].as_str().unwrap().as_ptr(), content);
        assert_eq!(forward["tools"][0]["description"].as_str().unwrap().as_ptr(), tool);
        assert_eq!(forward["messages"][0]["role"], "system");
        assert_eq!(forward["cache_prompt"], true);
    }

    #[test]
    fn llama_chat_body_normalizes_openai_developer_role_for_qwen_templates() {
        let body = serde_json::json!({
            "model": "qwen3.8:27b",
            "messages": [
                { "role": "developer", "content": "Follow the coding policy." },
                { "role": "user", "content": "Reply OK." },
            ],
        });
        let normalized = normalize_llama_chat_body(body);
        assert_eq!(
            normalized["messages"][0]["role"].as_str(),
            Some("system"),
        );
        assert_eq!(
            normalized["messages"][0]["content"].as_str(),
            Some("Follow the coding policy."),
        );
        assert_eq!(normalized["messages"][1]["role"].as_str(), Some("user"));
    }

    #[test]
    fn openai_chat_body_without_sampling_knobs_carries_no_options() {
        let body = serde_json::json!({
            "model": "m",
            "messages": [],
        });
        let native = translate_openai_chat_body_to_codevalanche_native(&body);
        assert!(native.get("options").is_none());
        assert!(native.get("stream").is_none());
    }

    /// The host is TOLD where to write a dead backing engine's last words.
    ///
    /// It cannot work this out itself — it is handed a model path and a plan,
    /// never the profile — so the side that knows the profile says it, from
    /// `engine_root` rather than from anything inherited. Without this the tail
    /// still reaches the refusal but no file is ever written, which is how the
    /// log looked like a feature that did not work.
    #[test]
    fn the_engine_host_is_given_a_backing_log_path_under_the_engine_root() {
        let _guard = context_env_lock();
        let root = std::env::temp_dir().join(format!(
            "laneP-backing-log-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let store_root = root.join("codevalanche-models");
        let engine_root = root.join("codevalanche-engine");
        std::fs::create_dir_all(&store_root).expect("store root");
        std::fs::create_dir_all(&engine_root).expect("engine root");

        std::env::set_var("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE", "engine-host");
        // The generic backing branch: this drill is about the environment the
        // host is handed, not about llama admission.
        std::env::set_var("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE", "fake-engine");

        let entry = CatalogEntry {
            id: "fixture".into(),
            tag: "fixture:1b".into(),
            label: "Fixture".into(),
            repo: "fixture/repo".into(),
            file: "fixture.gguf".into(),
            quant: "Q4_K_M".into(),
            size_bytes: 1,
            sha256: "a".repeat(64),
            download_url: String::new(),
            architecture_runnable: true,
            model_id: "fixture".into(),
            chat_template: None,
            extra_parts: Vec::new(),
        };
        let prepared = prepare_launch(&entry, &store_root, &engine_root, 11_599)
            .expect("the generic backing branch prepares a launch");

        let expected = engine_root.join("logs").join(BACKING_LOG_FILE_NAME);
        let carried = prepared
            .command
            .get_envs()
            .find(|(name, _)| *name == std::ffi::OsStr::new(BACKING_LOG_PATH_ENV))
            .and_then(|(_, value)| value)
            .map(std::path::PathBuf::from);
        assert_eq!(
            carried.as_deref(),
            Some(expected.as_path()),
            "the host is handed the log path under the engine root",
        );
        assert!(
            expected.parent().expect("logs directory").is_dir(),
            "and the directory it names exists before the host is started",
        );
        // The variable this control plane was started with is never forwarded:
        // the path is derived, not inherited.
        assert!(
            carried.expect("path").starts_with(&engine_root),
            "the path is under the profile this control plane owns",
        );

        std::env::remove_var("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE");
        std::env::remove_var("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The containment guarantee, measured: a long-running child assigned to
    /// the job dies when the job handle drops — no kill() is ever sent to the
    /// child itself, so the only thing that can end it is KILL_ON_JOB_CLOSE.
    /// `cmd /c ping` puts a grandchild in play too: the job kills the TREE,
    /// which is the orphaned-llama-server incident class this closes.
    #[cfg(windows)]
    #[test]
    fn dropping_the_job_handle_kills_the_contained_child_tree() {
        let mut command = Command::new("cmd");
        command.args(["/C", "ping -n 30 127.0.0.1 >NUL"]);
        let (mut child,job) = codevalanche_engine_control::contained_spawn::spawn(&command).expect("owned spawn");
        // Still alive once contained: assignment itself must not disturb it.
        std::thread::sleep(Duration::from_millis(200));
        assert!(child.try_wait().expect("try_wait").is_none(), "child alive inside the job");

        drop(job);

        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if child.try_wait().expect("try_wait").is_some() {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "child survived the job-handle drop; KILL_ON_JOB_CLOSE did not hold"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }


    #[test]
    fn streaming_bodies_gain_the_usage_optin_and_buffered_bodies_do_not() {
        let mut streamed = json!({ "model": "m", "messages": [], "stream": true });
        inject_stream_usage_optin(&mut streamed);
        assert_eq!(streamed["stream_options"], json!({ "include_usage": true }));

        // A caller-provided stream_options is never overwritten.
        let mut owned = json!({ "stream": true, "stream_options": { "include_usage": false } });
        inject_stream_usage_optin(&mut owned);
        assert_eq!(owned["stream_options"], json!({ "include_usage": false }));

        let mut buffered = json!({ "model": "m", "messages": [], "stream": false });
        inject_stream_usage_optin(&mut buffered);
        assert!(buffered.get("stream_options").is_none());
    }

    // ------------------------------------------- RC-5 telemetry pass-through

    /// The four names the telemetry consumer reads, and nothing else. A field
    /// the engine did not report stays absent; no timings at all means no
    /// extension, never a zeroed one.
    #[test]
    fn llama_timings_become_the_usage_extension_under_the_exact_agreed_names() {
        let timings = json!({
            "prompt_n": 7,
            "prompt_ms": 123.5,
            "predicted_n": 20,
            "predicted_ms": 456.25,
            "predicted_per_second": 43.8,
        });
        let extension =
            codevalanche_usage_extension(Some(&timings)).expect("measured timings translate");
        assert_eq!(extension["promptTokens"], json!(7.0));
        assert_eq!(extension["promptMs"], json!(123.5));
        assert_eq!(extension["predictedTokens"], json!(20.0));
        assert_eq!(extension["predictedMs"], json!(456.25));
        // Only the agreed four travel: a derived rate is the consumer's job.
        assert_eq!(extension.as_object().expect("object").len(), 4);

        // Partial reports stay partial.
        let partial = json!({ "predicted_n": 3, "predicted_ms": 9.0 });
        let extension = codevalanche_usage_extension(Some(&partial)).expect("partial translates");
        assert!(extension.get("promptTokens").is_none());
        assert_eq!(extension["predictedTokens"], json!(3.0));

        // Nothing measured, nothing published.
        assert!(codevalanche_usage_extension(None).is_none());
        assert!(codevalanche_usage_extension(Some(&json!({}))).is_none());
        assert!(codevalanche_usage_extension(Some(&json!("fast"))).is_none());
        assert!(codevalanche_usage_extension(Some(&json!({ "prompt_ms": "soon" }))).is_none());
    }

    #[test]
    fn the_usage_extension_lands_beside_the_counts_and_creates_no_false_counts() {
        let mut document = json!({
            "usage": { "prompt_tokens": 7, "completion_tokens": 20 },
        });
        attach_usage_extension(&mut document, Some(&json!({ "predicted_n": 20 })));
        assert_eq!(document["usage"]["prompt_tokens"], json!(7));
        assert_eq!(document["usage"]["codevalanche"]["predictedTokens"], json!(20.0));

        // A document with no usage object gains a CONTAINER only - never a count.
        let mut bare = json!({ "choices": [] });
        attach_usage_extension(&mut bare, Some(&json!({ "predicted_ms": 5.0 })));
        assert_eq!(bare["usage"]["codevalanche"]["predictedMs"], json!(5.0));
        assert!(bare["usage"].get("prompt_tokens").is_none());

        // Nothing measured leaves the document byte-identical.
        let mut untouched = json!({ "choices": [] });
        attach_usage_extension(&mut untouched, None);
        assert_eq!(untouched, json!({ "choices": [] }));
    }

    fn sse_event_payload(event: &str) -> String {
        crate::stream_sse::event_data_payload(event).0
    }

    fn decorate_openai_stream_event(event: &str, separator: &str) -> String {
        decorate_parsed_event(event, separator, serde_json::from_str(&sse_event_payload(event)).ok())
    }

    #[test]
    fn split_usage_and_timing_frames_report_one_turn_without_stale_hits() {
        let runtime = RuntimeSupervisor::new();
        let telemetry = Arc::clone(&runtime.inner.lock().unwrap().telemetry);
        let mut stream = ChatStreamState::default();
        stream.observe(&json!({"timings":{"prompt_per_second":122.34,"predicted_per_second":47.62}}));
        stream.observe(&json!({"usage":{"prompt_tokens":6994,"prompt_tokens_details":{"cached_tokens":4563}}}));
        assert_eq!(telemetry.lock().unwrap().last_prompt_tokens, None);
        stream.publish(&runtime);
        runtime.record_prompt_edits(1, 2);
        {
            let t = telemetry.lock().unwrap();
            assert_eq!(t.last_prompt_tokens, Some(6994));
            assert_eq!(t.last_cached_tokens, Some(4563));
            assert_eq!(t.kv_cache_hit_percent, Some(65));
            assert_eq!(t.last_prompt_tok_per_sec, Some(122.3));
            assert_eq!(t.last_gen_tok_per_sec, Some(47.6));
        }
        runtime.record_engine_turn(Some(&json!({"prompt_tokens":10})), None);
        {
            let t = telemetry.lock().unwrap();
            assert_eq!(t.last_cached_tokens, None);
            assert_eq!(t.kv_cache_hit_percent, None);
            assert_eq!(t.last_gen_tok_per_sec, None);
            assert_eq!(t.prefix_stabilizer_restores, 1);
            assert_eq!(t.compacted_tool_outputs, 2);
        }
        let usage = json!({"prompt_tokens":u64::MAX,"prompt_tokens_details":{"cached_tokens":u64::MAX}});
        runtime.record_engine_turn(Some(&usage), None);
        assert_eq!(telemetry.lock().unwrap().kv_cache_hit_percent, Some(100));
    }

    #[test]
    fn one_decoded_chunk_drives_refusals_and_verbatim_relays() {
        let parsed = json!({"choices":[{"delta":{"content":"ă","reasoning_content":"î"}}]});
        assert!(stream_failure(&parsed).is_none());
        assert_eq!(decorate_parsed_event("original", "\r\n\r\n", Some(parsed)), "original\r\n\r\n");
        let failure = stream_failure(&json!({"error":{"code":"busy","message":"wait","retryable":true},
            "retryAfterMs":42,"detail":"queue"})).unwrap();
        assert_eq!(failure.message, "wait: queue");
        assert!(failure.retryable);
        assert_eq!(failure.retry_after_ms, Some(42));
    }

    /// The OpenAI streaming relay stays byte-verbatim for every frame it has
    /// nothing to add to, and rebuilds ONLY the timings frame.
    #[test]
    fn the_openai_relay_decorates_only_the_timings_frame() {
        let plain = "data: {\"choices\":[{\"delta\":{\"content\":\"tok\"}}]}";
        assert_eq!(decorate_openai_stream_event(plain, "\n\n"), format!("{plain}\n\n"));
        assert_eq!(decorate_openai_stream_event("data: [DONE]", "\n\n"), "data: [DONE]\n\n");
        assert_eq!(decorate_openai_stream_event(": keep-alive", "\n\n"), ": keep-alive\n\n");
        assert_eq!(decorate_openai_stream_event("data: not json", "\n\n"), "data: not json\n\n");
        // A CRLF frame is relayed as a CRLF frame, not normalised to LF.
        assert_eq!(
            decorate_openai_stream_event(plain, "\r\n\r\n"),
            format!("{plain}\r\n\r\n"),
        );

        let measured = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":20,\"total_tokens\":27},\"timings\":{\"prompt_n\":7,\"prompt_ms\":10.5,\"predicted_n\":20,\"predicted_ms\":200.0}}";
        let decorated = decorate_openai_stream_event(measured, "\n\n");
        assert!(decorated.ends_with("\n\n"));
        let payload = sse_event_payload(decorated.trim_end());
        let parsed: Value = serde_json::from_str(&payload).expect("decorated frame is JSON");
        assert_eq!(parsed["usage"]["prompt_tokens"], json!(7));
        assert_eq!(parsed["usage"]["total_tokens"], json!(27));
        assert_eq!(parsed["usage"]["codevalanche"]["promptTokens"], json!(7.0));
        assert_eq!(parsed["usage"]["codevalanche"]["promptMs"], json!(10.5));
        assert_eq!(parsed["usage"]["codevalanche"]["predictedTokens"], json!(20.0));
        assert_eq!(parsed["usage"]["codevalanche"]["predictedMs"], json!(200.0));
        // The engine's own timings block is not stripped from the frame.
        assert_eq!(parsed["timings"]["predicted_n"], json!(20));
    }

    #[test]
    fn the_shared_stream_parse_captures_timings_beside_usage() {
        let event = parse_openai_stream_payload(
            "{\"choices\":[],\"usage\":{\"completion_tokens\":20},\"timings\":{\"predicted_n\":20,\"predicted_ms\":100.0}}",
        )
        .expect("final chunk parses");
        assert_eq!(
            event.timings.as_ref().and_then(|t| t.get("predicted_ms")).and_then(Value::as_f64),
            Some(100.0),
        );
        let plain = parse_openai_stream_payload("{\"choices\":[{\"delta\":{\"content\":\"a\"}}]}")
            .expect("content chunk parses");
        assert!(plain.timings.is_none());
    }

    #[test]
    fn openai_stream_payload_parse_reads_tools_usage_and_finish() {
        let event = parse_openai_stream_payload(
            "{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"get_weather\",\"arguments\":\"{\\\"ci\"}}]},\"finish_reason\":null}]}",
        )
        .expect("tool delta parses");
        assert_eq!(event.tool_deltas.len(), 1);
        assert_eq!(event.tool_deltas[0].id.as_deref(), Some("call_1"));
        assert_eq!(event.tool_deltas[0].name.as_deref(), Some("get_weather"));
        assert_eq!(event.tool_deltas[0].arguments_fragment.as_deref(), Some("{\"ci"));
        assert!(event.finish_reason.is_none(), "a null finish_reason is not a finish");

        let finish = parse_openai_stream_payload(
            "{\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}",
        )
        .expect("finish parses");
        assert_eq!(finish.finish_reason.as_deref(), Some("tool_calls"));
        assert_eq!(finish.usage.as_ref().and_then(|usage| usage.get("total_tokens")).and_then(Value::as_u64), Some(3));

        assert!(parse_openai_stream_payload("[DONE]").expect("goodbye parses").done);
        assert!(parse_openai_stream_payload("").is_none());
        assert!(parse_openai_stream_payload("not json").is_none());
    }


    // ================================================================ D1 (14.1)
    //
    // Runtime reproductions of the two mechanisms section 14 pinned, driven
    // against THIS supervisor with a fake child process the test spawns
    // itself. The handshake budget is a parameter here so a case that must
    // prove the deadline is real costs milliseconds instead of 120 s.

    /// A batch script written to the temp directory and run as `cmd /C <path>`.
    ///
    /// A real child process is the point: the defect is about a live child that
    /// holds stdout open without writing a line, which no in-process model of
    /// the code can exhibit. `cmd /C <path>` rather than an inline command line
    /// keeps the script free of the quoting rules Rust's argument escaping and
    /// cmd's own parser disagree about.
    #[cfg(windows)]
    struct FakeChildScript {
        path: PathBuf,
    }

    #[cfg(windows)]
    impl FakeChildScript {
        fn new(name: &str, lines: &[&str]) -> Self {
            static NEXT: Mutex<u32> = Mutex::new(0);
            let serial = {
                let mut next = NEXT.lock().expect("script serial");
                *next += 1;
                *next
            };
            let directory = std::env::temp_dir()
                .join(format!("codevalanche-engine-control-tests-{}", std::process::id()));
            std::fs::create_dir_all(&directory).expect("test script directory");
            let path = directory.join(format!("{name}-{serial}.cmd"));
            std::fs::write(&path, format!("{}\r\n", lines.join("\r\n"))).expect("write test script");
            Self { path }
        }

        fn command(&self) -> Command {
            let mut command = Command::new("cmd");
            command.arg("/C").arg(&self.path);
            command
        }
    }

    #[cfg(windows)]
    impl Drop for FakeChildScript {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }

    /// A supervisor whose polite `/shutdown` can never leave this test: port 1
    /// is never listening, so a stop refuses instantly instead of knocking on a
    /// real engine that may be running on this machine.
    fn test_supervisor() -> Arc<RuntimeSupervisor> {
        let supervisor = Arc::new(RuntimeSupervisor::new());
        supervisor.inner.lock().expect("runtime lock").host_port = 1;
        supervisor
    }

    #[test]
    fn applied_context_is_visible_only_for_the_ready_runtime_and_cleared_on_stop() {
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.tag = Some("qwen3.8:27b".to_owned());
            inner.applied_context = Some(AppliedModelContext {
                observation: None,
                context_window_tokens: 32768,
                kv_cache_type: "f16".to_owned(),
            });
            inner.phase = Phase::Starting;
        }
        assert_eq!(supervisor.snapshot(1)["contextWindowTokens"], Value::Null);
        supervisor.inner.lock().unwrap().phase = Phase::Ready;
        assert_eq!(supervisor.snapshot(1)["contextWindowTokens"], json!(32768));
        assert_eq!(supervisor.snapshot(1)["kvCacheType"], json!("f16"));
        assert_eq!(supervisor.loaded_context_for("qwen3.8:27b"), Some((32768, "f16".to_owned())));
        assert_eq!(supervisor.loaded_context_for("another-model"), None);
        // A later memory estimate or catalogue setting is not read here.
        assert_eq!(supervisor.snapshot(2)["contextWindowTokens"], json!(32768));
        supervisor.stop();
        assert_eq!(supervisor.snapshot(2)["contextWindowTokens"], Value::Null);
        assert_eq!(supervisor.loaded_context_for("qwen3.8:27b"), None);
        assert!(supervisor.inner.lock().unwrap().applied_context.is_none());
    }

    #[test]
    fn interrupted_state_never_publishes_a_partial_ready_window() {
        let supervisor = test_supervisor();
        let interrupted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.phase = Phase::Ready;
            inner.tag = Some("fixture".into());
            inner.token = Some("stale".into());
            inner.planning_inputs = Some("stale".into());
            inner.applied_context = Some(AppliedModelContext {
                observation: None,
                context_window_tokens: 65536,
                kv_cache_type: "q8_0".into(),
            });
            panic!("interrupted load");
        }));
        assert!(interrupted.is_err() && supervisor.inner.is_poisoned());
        assert_eq!(supervisor.loaded_context_for("fixture"), None);
        assert!(!supervisor.inner.is_poisoned());
        assert!(supervisor.chat_target().is_none());
        let status = supervisor.snapshot(1);
        assert_eq!(status["status"], "error");
        assert_eq!(status["modelGeneration"], 1);
        assert_eq!(status["error"]["code"], "codevalanche_engine_runtime_interrupted");
        supervisor.stop();
        assert_eq!(supervisor.snapshot(1)["status"], "installed_stopped");
    }

    #[cfg(windows)]
    #[test]
    fn exited_host_with_interrupted_stderr_still_reports_the_exit_and_last_line() {
        let supervisor = test_supervisor();
        let script = FakeChildScript::new("exit-tail", &["@echo off", "exit /b 3"]);
        let (mut child, job) = codevalanche_engine_control::contained_spawn::spawn(&script.command()).unwrap();
        assert_eq!(child.wait().unwrap().code(), Some(3));
        let stderr = {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.child = Some(child);
            inner.job = Some(job);
            inner.phase = Phase::Ready;
            Arc::clone(&inner.stderr_tail)
        };
        assert!(std::panic::catch_unwind(|| {
            let mut tail = stderr.lock().unwrap();
            tail.push("last complete line".into());
            panic!("interrupted reader");
        }).is_err());
        assert!(stderr.is_poisoned());
        let status = supervisor.snapshot(1);
        assert_eq!(status["error"]["code"], "codevalanche_engine_host_exited");
        assert!(status["error"]["message"].as_str().unwrap().contains("last complete line"));
        let inner = supervisor.inner.lock().unwrap();
        assert!(inner.child.is_none() && inner.job.is_none());
    }

    #[test]
    fn loaded_window_lookup_does_not_wait_for_telemetry() {
        let supervisor = test_supervisor();
        let telemetry = {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.phase = Phase::Ready;
            inner.tag = Some("fixture".into());
            inner.applied_context = Some(AppliedModelContext {
                observation: None,
                context_window_tokens: 131072,
                kv_cache_type: "q4_0".into(),
            });
            Arc::clone(&inner.telemetry)
        };
        let _busy = telemetry.lock().unwrap();
        let result = call_within(Duration::from_secs(2), move || {
            supervisor.loaded_context_for("fixture")
        });
        assert_eq!(result, Some(Some((131072, "q4_0".into()))));
    }

    #[test]
    fn one_request_keeps_its_window_and_reads_fresh_preferences_on_the_next_turn() {
        let entry = r16_deepseek();
        let runtime = test_supervisor();
        let path = std::env::temp_dir().join(format!("turn-settings-{}.json", std::process::id()));
        let _env = configured_environment::enter(Arc::new(std::collections::BTreeMap::from([(
            "CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH".into(),
            path.to_string_lossy().into_owned(),
        )])));
        {
            let mut inner = runtime.inner.lock().unwrap();
            inner.phase = Phase::Ready;
            inner.tag = Some(entry.tag.clone());
            inner.applied_context = Some(AppliedModelContext {
                observation: None,
                context_window_tokens: 65536,
                kv_cache_type: "q8_0".into(),
            });
            inner.execution_receipt = Some(json!({
                "artifactSha256": entry.sha256,
                "observed":{"thinkingSwitch":{"source":"native_template_renderer_v1","supported":true}}
            }));
        }
        let key = format!("{}@sha256:{}", entry.model_id, entry.sha256);
        for (profile, thinking, limit) in [("turbo", false, 512), ("deep", true, 4096)] {
            std::fs::write(&path, json!({
                "format": crate::RUNTIME_SETTINGS_FORMAT,
                "settings": {"defaultContextTokens":131072, "speedProfile":profile},
                "responseTokenCaps": { (key.clone()): limit },
                "modelThinkingModes": { (key.clone()): thinking }
            }).to_string()).unwrap();
            let mut body = json!({});
            let settings = crate::local_response_guard::prepare_request(&runtime, &entry, &mut body).unwrap();
            assert_eq!(settings.window, Some(65536));
            assert_eq!(settings.speed_profile, profile);
            assert_eq!(body["max_tokens"], limit);
            assert_eq!(body["chat_template_kwargs"]["enable_thinking"], thinking);
        }
        let mut other = entry.clone();
        other.sha256 = "0".repeat(64);
        assert_eq!(runtime.request_context(&other), (Some(65536), None));
        other.tag.push_str("-other");
        assert_eq!(runtime.request_context(&other), (None, None));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn measure_ready_window_queries() {
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.phase = Phase::Ready;
            inner.tag = Some("fixture".into());
            inner.applied_context = Some(AppliedModelContext {
                observation: None,
                context_window_tokens: 131072,
                kv_cache_type: "q4_0".into(),
            });
        }
        let start = Instant::now();
        for _ in 0..1000 {
            let found = supervisor.loaded_context_for(std::hint::black_box("fixture"));
            assert_eq!(found.as_ref().map(|p| p.0), Some(131072));
            assert_eq!(found.as_ref().map(|p| p.1.as_str()), Some("q4_0"));
        }
        // Timing is informational. Identity and invalidation are deterministic.
        println!("1000 ready-window queries: {:?}", start.elapsed());
        assert_eq!(supervisor.loaded_context_for("other"), None);
        supervisor.stop();
        assert_eq!(supervisor.loaded_context_for("fixture"), None);
    }

    /// Run `work` on its own thread and give up waiting after `budget`.
    /// `None` means the call was still blocked - which is exactly the
    /// observation 14.1 is about, so it must be a value the test can assert on
    /// rather than a hang.
    fn call_within<T: Send + 'static>(
        budget: Duration,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Option<T> {
        let (done, waiting) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = done.send(work());
        });
        waiting.recv_timeout(budget).ok()
    }

    /// Starts `script` on its own thread and returns once the start has taken
    /// the runtime lock and is about to spawn - the instant from which Status
    /// and Stop must stay answerable.
    #[cfg(windows)]
    fn start_fake_child(
        supervisor: &Arc<RuntimeSupervisor>,
        tag: &'static str,
        script: &FakeChildScript,
        handshake_deadline: Duration,
    ) -> std::thread::JoinHandle<Result<(), RuntimeRefusal>> {
        let command = script.command();
        let starting = Arc::clone(supervisor);
        let (spawning, about_to_spawn) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            starting.start_prepared(tag, tag, handshake_deadline, move |_host_port| {
                spawning.send(()).expect("start signalled");
                Ok(PreparedStart { command, artifact_lease: None, runtime_lease: None, consumed_planning_inputs: None, applied_context: None })
            })
        });
        about_to_spawn
            .recv_timeout(Duration::from_secs(10))
            .expect("the start reached its launch preparation");
        // The child itself still has to be spawned and contained; this is the
        // only wait in the case and it bounds nothing the assertions depend on.
        std::thread::sleep(Duration::from_millis(150));
        handle
    }

    #[cfg(windows)]
    #[test]
    fn slow_preparation_does_not_lock_status_or_stop_or_spawn_after_stop() {
        let supervisor = test_supervisor();
        let starting = Arc::clone(&supervisor);
        let (entered, waiting) = std::sync::mpsc::channel();
        let (release, resume) = std::sync::mpsc::channel();
        let start = std::thread::spawn(move || {
            starting.start_prepared("model-a", "model-a", Duration::from_secs(3), move |_| {
                entered.send(()).unwrap();
                let _ = resume.recv_timeout(Duration::from_secs(3));
                Ok(PreparedStart {
                    command: std::process::Command::new("this-child-must-never-be-spawned.exe"),
                    artifact_lease: None, runtime_lease: None, applied_context: None, consumed_planning_inputs: None,
                })
            })
        });
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        let observing = Arc::clone(&supervisor);
        let status = call_within(Duration::from_millis(500), move || observing.snapshot(7));
        let stopping = Arc::clone(&supervisor);
        let stopped = call_within(Duration::from_millis(500), move || stopping.stop_model("model-a"));
        release.send(()).unwrap();
        let outcome = start.join().unwrap();
        assert!(status.is_some(), "Status waited for launch preparation");
        assert_eq!(status.unwrap()["status"], json!("starting"));
        assert!(stopped.is_some(), "Stop waited for launch preparation");
        assert!(stopped.unwrap().is_ok());
        assert_eq!(outcome.unwrap_err().code, "codevalanche_engine_start_cancelled");
        assert!(supervisor.inner.lock().unwrap().child.is_none());
    }

    /// 14.1, first half: a live child that never writes a line must not be able
    /// to hold the observational lock. Status has to say Starting and Stop has
    /// to end the load, both while the handshake is still outstanding.
    #[cfg(windows)]
    #[test]
    fn a_silent_child_must_not_lock_out_status_and_stop() {
        let script = FakeChildScript::new("silent", &["@echo off", "ping -n 6 127.0.0.1 >NUL"]);
        let supervisor = test_supervisor();
        let start = start_fake_child(&supervisor, "model-a", &script, Duration::from_secs(30));

        let observing = Arc::clone(&supervisor);
        let status = call_within(Duration::from_secs(2), move || observing.snapshot(7))
            .expect("Status must answer while the model is still loading");
        assert_eq!(status["status"], json!("starting"), "the load is in progress, and that is what Status must say");
        assert_eq!(status["tag"], json!("model-a"));
        assert_eq!(status["modelReady"], json!(false));

        let stopping = Arc::clone(&supervisor);
        let stopped = call_within(Duration::from_secs(3), move || stopping.stop_model("model-a"))
            .expect("Stop must not wait for a startup line that may never come");
        assert!(stopped.is_ok(), "the model being stopped is the one that is loading");

        let outcome = start.join().expect("start thread");
        assert!(outcome.is_err(), "a cancelled load does not report success");
        let inner = supervisor.inner.lock().expect("runtime lock");
        assert!(inner.child.is_none(), "the owned child was closed with the job");
        assert!(matches!(inner.phase, Phase::Stopped), "an explicit Stop leaves a CONFIRMED stop");
    }

    /// 14.1, second half: the deadline has to be real. A child that stays alive
    /// and silent must be given up on inside the budget, its job closed, and
    /// the outcome reported as a timeout - which is NOT the same fact as
    /// "the process stopped".
    #[cfg(windows)]
    #[test]
    fn the_handshake_deadline_expires_against_a_live_silent_child() {
        let script = FakeChildScript::new("silent-deadline", &["@echo off", "ping -n 8 127.0.0.1 >NUL"]);
        let supervisor = test_supervisor();
        let start = start_fake_child(&supervisor, "model-a", &script, Duration::from_millis(400));

        let refusal = call_within(Duration::from_secs(3), move || start.join().expect("start thread"))
            .expect("the handshake budget must expire even with no output at all")
            .expect_err("a start that never handshook is not a success");
        assert_eq!(refusal.code, "codevalanche_engine_host_handshake_timeout");

        let snapshot = supervisor.snapshot(7);
        assert_eq!(snapshot["status"], json!("error"), "a timeout is reported as a timeout");
        assert_eq!(snapshot["error"]["code"], json!("codevalanche_engine_host_handshake_timeout"));
        assert!(supervisor.inner.lock().expect("runtime lock").child.is_none(), "the timed-out child was terminated, not abandoned");
    }

    /// 14.1, third half: a startup line that lands after Stop must not bring
    /// the model back. The operation that Stop ended is over.
    #[cfg(windows)]
    #[test]
    fn a_startup_line_after_stop_cannot_publish_ready() {
        let script = FakeChildScript::new(
            "late-handshake",
            &["@echo off", "ping -n 5 127.0.0.1 >NUL", "echo {\"authToken\":\"late-token\"}"],
        );
        let supervisor = test_supervisor();
        let start = start_fake_child(&supervisor, "model-a", &script, Duration::from_secs(30));

        let stopping = Arc::clone(&supervisor);
        call_within(Duration::from_millis(1_500), move || stopping.stop())
            .expect("Stop must be effective while the handshake is still outstanding");

        let outcome = start.join().expect("start thread");
        assert!(outcome.is_err(), "a load that was stopped did not succeed");
        // Well past the moment the fake child would have printed its line.
        std::thread::sleep(Duration::from_secs(4));
        let snapshot = supervisor.snapshot(7);
        assert_eq!(snapshot["status"], json!("installed_stopped"), "a late startup line must not resurrect a stopped model");
        assert_eq!(snapshot["modelReady"], json!(false));
        assert_eq!(snapshot["tag"], Value::Null);
        assert_eq!(snapshot["readyAt"], Value::Null);
    }

    /// A child that dies before its startup line is a failure with a REASON -
    /// its own stderr - reported quickly rather than waited out.
    #[cfg(windows)]
    #[test]
    fn a_child_that_exits_before_its_startup_line_fails_with_its_stderr() {
        let script = FakeChildScript::new(
            "premature-exit",
            &["@echo off", "echo the fake host could not bind 1>&2", "exit /b 3"],
        );
        let supervisor = test_supervisor();
        let start = start_fake_child(&supervisor, "model-a", &script, Duration::from_secs(30));

        let refusal = call_within(Duration::from_secs(3), move || start.join().expect("start thread"))
            .expect("a dead child is noticed without waiting out the handshake budget")
            .expect_err("a child that exited did not start the model");
        assert_eq!(refusal.code, "codevalanche_engine_host_not_ready");
        assert!(
            refusal.message.contains("startup line"),
            "the refusal names what was missing: {}",
            refusal.message,
        );
        let snapshot = supervisor.snapshot(7);
        assert_eq!(snapshot["status"], json!("error"));
        assert_eq!(snapshot["modelReady"], json!(false));
    }

    /// COR-W (5 Dec 2026): Maintainer's Qwen4 load ended with llama-server's
    /// "unknown pre-tokenizer type: 'qwen4'" and the run said only that the
    /// engine could not start. The refusal now carries that reason.
    #[cfg(windows)]
    #[test]
    fn cor_w_a_load_refused_for_an_unknown_architecture_says_so() {
        let script = FakeChildScript::new(
            "unknown-pretokenizer",
            &[
                "@echo off",
                "echo 0.00.638.874 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4' 1>&2",
                "echo 0.00.639.806 E srv  llama_server: exiting due to model loading error 1>&2",
                "exit /b 1",
            ],
        );
        let supervisor = test_supervisor();
        let start = start_fake_child(&supervisor, "model-a", &script, Duration::from_secs(30));
        let refusal = call_within(Duration::from_secs(5), move || start.join().expect("start thread"))
            .expect("a dead child is noticed quickly")
            .expect_err("the model did not load");
        assert_eq!(refusal.code, "local_engine_model_architecture_unsupported");
        assert_eq!(
            refusal.message,
            "This version of the local engine can't run this model's architecture (qwen4). Choose another model, or wait for a Codevalanche update that supports it."
        );
        let snapshot = supervisor.snapshot(7);
        assert_eq!(snapshot["status"], json!("error"));
    }

    /// Two requesters asking for the SAME model share one load: the second
    /// waits at the switch gate and finds the model already held rather than
    /// spawning a second child. One of them giving up afterwards leaves the
    /// other's model exactly where it was.
    #[cfg(windows)]
    #[test]
    fn two_requesters_share_one_load_and_one_giving_up_leaves_it_ready() {
        let counter = std::env::temp_dir().join(format!(
            "codevalanche-engine-control-launches-{}.txt",
            std::process::id(),
        ));
        let _ = std::fs::remove_file(&counter);
        let script = FakeChildScript::new(
            "shared-load",
            &[
                "@echo off",
                &format!("echo launch>>\"{}\"", counter.display()),
                // A managed host with an applied plan must hand over its observed
                // startup receipt; the observed slot equals the accepted one.
                "echo {\"authToken\":\"shared-token\",\"executionReceipt\":{\"planId\":\"plan-shared\",\"accepted\":{\"contextPerSlot\":32768},\"observed\":{\"contextPerSlot\":32768}}}",
                "ping -n 10 127.0.0.1 >NUL",
            ],
        );
        let supervisor = test_supervisor();

        let mut requesters = Vec::new();
        for _ in 0..2 {
            let command = script.command();
            let requesting = Arc::clone(&supervisor);
            requesters.push(std::thread::spawn(move || {
                requesting.start_prepared("model-a", "model-a", Duration::from_secs(30), move |_host_port| {
                    Ok(PreparedStart { command, artifact_lease: None, runtime_lease: None, consumed_planning_inputs: None,
                        applied_context: Some(AppliedModelContext { observation: None, context_window_tokens: 32768, kv_cache_type: "f16".to_owned() }) })
                })
            }));
        }
        for requester in requesters {
            requester.join().expect("requester thread").expect("both requesters get the model");
        }

        let launches = std::fs::read_to_string(&counter).unwrap_or_default();
        assert_eq!(
            launches.lines().filter(|line| !line.trim().is_empty()).count(),
            1,
            "two requesters for one model must share ONE child, not spawn two",
        );

        // One requester gives up: it releases its claim and asks for nothing else.
        let (_, _, _, abandoned) = supervisor.chat_lease("model-a").expect("the loaded model answers");
        drop(abandoned);
        // The other still has the same ready model.
        let (_, _, tag, kept) = supervisor.chat_lease("model-a").expect("the other requester keeps the model");
        assert_eq!(tag, "model-a");
        assert_eq!(supervisor.snapshot(7)["status"], json!("ready"));
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], json!(32768));
        drop(kept);

        supervisor.stop();
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], Value::Null);
        let _ = std::fs::remove_file(&counter);
    }

    // ============================================================ D10 (round 2)

    /// A managed host whose startup line carries an execution receipt with the
    /// given plan id and observed window, then stays alive.
    #[cfg(windows)]
    fn receipt_script(name: &str, plan: char, window: u64) -> FakeChildScript {
        let plan_id = plan.to_string().repeat(64);
        FakeChildScript::new(
            name,
            &[
                "@echo off",
                &format!("echo {{\"authToken\":\"{name}-token\",\"executionReceipt\":{{\"planId\":\"{plan_id}\",\"accepted\":{{\"contextPerSlot\":{window}}},\"observed\":{{\"contextPerSlot\":{window}}}}}}}"),
                "ping -n 30 127.0.0.1 >NUL",
            ],
        )
    }

    #[cfg(windows)]
    fn load(supervisor: &RuntimeSupervisor, tag: &str, script: &FakeChildScript, window: u64) -> Result<(), RuntimeRefusal> {
        let command = script.command();
        supervisor.start_prepared(tag, tag, Duration::from_secs(30), move |_| {
            Ok(PreparedStart { command, artifact_lease: None, runtime_lease: None, consumed_planning_inputs: None,
                applied_context: Some(AppliedModelContext { observation: None, context_window_tokens: window, kv_cache_type: "f16".to_owned() }) })
        })
    }

    #[cfg(windows)]
    #[test]
    fn observed_capacity_must_be_positive_and_match_the_accepted_window() {
        let supervisor = test_supervisor();
        let zero = receipt_script("zero-capacity", 'a', 0);
        let mismatch = FakeChildScript::new("wrong-capacity", &[
            "@echo off",
            r#"echo {"authToken":"fixture","executionReceipt":{"accepted":{"contextPerSlot":8192},"observed":{"contextPerSlot":4096}}}"#,
            "ping -n 30 127.0.0.1 >NUL",
        ]);
        for script in [&zero, &mismatch] {
            let refusal = load(&supervisor, "fixture", script, 8192).unwrap_err();
            assert_eq!(refusal.code, "execution_receipt_invalid");
            assert_eq!(supervisor.loaded_context_for("fixture"), None);
        }
        let accepted = receipt_script("changed-capacity", 'b', 4096);
        load(&supervisor, "fixture", &accepted, 8192).unwrap();
        assert_eq!(supervisor.loaded_context_for("fixture"), Some((4096, "f16".into())));
        supervisor.stop();
    }

    #[cfg(windows)]
    fn observed_binding(supervisor: &RuntimeSupervisor) -> String {
        let snapshot = supervisor.snapshot(7);
        json!({"engineGeneration":7,"modelGeneration":snapshot["modelGeneration"],"planVersion":snapshot["planVersion"],
            "contextWindowTokens":snapshot["contextWindowTokens"]}).to_string()
    }

    /// D10: the idle TTL fires between two requests of one run (a long tool run
    /// or an approval wait). The next request reloads the model and continues,
    /// because the reload produced the plan and window the run observed.
    #[cfg(windows)]
    #[test]
    fn an_idle_eviction_between_two_requests_of_a_run_reloads_and_continues() {
        let supervisor = test_supervisor();
        let script = receipt_script("d10-idle", 'a', 32768);
        load(&supervisor, "model-a", &script, 32768).expect("first load");
        let header = observed_binding(&supervisor);
        let first_generation = supervisor.snapshot(7)["modelGeneration"].as_u64().unwrap();
        let (_, _, tag, lease) = supervisor
            .chat_lease_bound_with("model-a", 7, &header, || panic!("the current instance needs no reload"))
            .expect("the first request is admitted");
        assert_eq!(tag, "model-a");
        drop(lease);

        assert!(supervisor.stop_if_idle(Duration::ZERO), "the idle TTL evicted the model");
        assert_eq!(supervisor.snapshot(7)["modelReady"], json!(false));

        let (_, _, tag, lease) = supervisor
            .chat_lease_bound_with("model-a", 7, &header, || load(&supervisor, "model-a", &script, 32768))
            .expect("the second request reloads and continues");
        assert_eq!(tag, "model-a");
        assert_eq!(supervisor.leases.active(), 1);
        assert!(supervisor.snapshot(7)["modelGeneration"].as_u64().unwrap() > first_generation, "it is a new load");
        drop(lease);
        assert_eq!(supervisor.leases.active(), 0);
        supervisor.stop();
    }

    /// D10: another conversation switches the engine to its own model while this
    /// run is between requests. The run's next request waits for that switch,
    /// then switches back and continues with the same plan and window.
    #[cfg(windows)]
    #[test]
    fn another_conversations_switch_is_waited_out_and_the_run_reloads_its_model() {
        let supervisor = test_supervisor();
        let script_a = receipt_script("d10-switch-a", 'a', 32768);
        load(&supervisor, "model-a", &script_a, 32768).expect("model a");
        let header = observed_binding(&supervisor);

        // Conversation B's switch: its host answers only after ~2 s.
        let slow_b = FakeChildScript::new(
            "d10-switch-b",
            &["@echo off", "ping -n 3 127.0.0.1 >NUL",
              "echo {\"authToken\":\"b-token\",\"executionReceipt\":{\"planId\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"accepted\":{\"contextPerSlot\":8192},\"observed\":{\"contextPerSlot\":8192}}}",
              "ping -n 30 127.0.0.1 >NUL"],
        );
        let switching = Arc::clone(&supervisor);
        let command_b = slow_b.command();
        let switch = std::thread::spawn(move || {
            switching.start_prepared("model-b", "model-b", Duration::from_secs(30), move |_| {
                Ok(PreparedStart { command: command_b, artifact_lease: None, runtime_lease: None, consumed_planning_inputs: None,
                    applied_context: Some(AppliedModelContext { observation: None, context_window_tokens: 8192, kv_cache_type: "f16".to_owned() }) })
            })
        });
        std::thread::sleep(Duration::from_millis(300));
        let entered = Instant::now();
        let (_, _, tag, lease) = supervisor
            .chat_lease_bound_with("model-a", 7, &header, || load(&supervisor, "model-a", &script_a, 32768))
            .expect("the run continues on its own model");
        switch.join().expect("switch thread").expect("conversation B's switch completed");
        assert!(entered.elapsed() >= Duration::from_millis(500), "it waited for the switch: {:?}", entered.elapsed());
        assert_eq!(tag, "model-a");
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], json!(32768));
        drop(lease);
        assert_eq!(supervisor.leases.active(), 0);
        supervisor.stop();
    }

    /// D10: a reload that yields a different window is a real capacity change.
    /// The run is refused with the typed code, never handed a smaller context.
    #[cfg(windows)]
    #[test]
    fn a_real_capacity_change_on_reload_is_refused_typed() {
        let supervisor = test_supervisor();
        let large = receipt_script("d10-large", 'a', 32768);
        load(&supervisor, "model-a", &large, 32768).expect("first load");
        let header = observed_binding(&supervisor);
        supervisor.stop();
        let small = receipt_script("d10-small", 'c', 16384);
        let refused = supervisor
            .chat_lease_bound_with("model-a", 7, &header, || load(&supervisor, "model-a", &small, 16384))
            .err()
            .expect("a smaller window is refused");
        assert_eq!(refused.code, "local_engine_instance_changed");
        assert_eq!(supervisor.leases.active(), 0, "no claim leaks on the refusal");
        supervisor.stop();
    }

    /// A managed host whose receipt states its whole capacity, launched with
    /// `layers` GPU layers (D10 x Q2).
    #[cfg(windows)]
    fn capacity_script(name: &str, plan: char, window: u64, layers: u64, kv: &str) -> FakeChildScript {
        let accepted = format!("{{\"contextPerSlot\":{window},\"kvCacheType\":\"{kv}\",\"batchSize\":512,\"gpuLayers\":{layers},\"device\":\"Vulkan0\"}}");
        let receipt = format!(
            "{{\"planId\":\"{}\",\"artifactSha256\":\"{}\",\"runtimeDescriptorSha256\":\"{}\",\"templateSha256\":null,\"planned\":{accepted},\"accepted\":{accepted},\"observed\":{{\"contextPerSlot\":{window}}}}}",
            plan.to_string().repeat(64), "1".repeat(64), "2".repeat(64));
        FakeChildScript::new(name, &["@echo off", &format!("echo {{\"authToken\":\"{name}-token\",\"executionReceipt\":{receipt}}}"), "ping -n 30 127.0.0.1 >NUL"])
    }

    /// D10 x Q2: on a busier card the reload steps the GPU layers down, so the
    /// receipt's planId (the published planVersion) moves while the window and
    /// every other capacity fact stay. The run continues on the reload. A
    /// reload with a different window, or another KV format, is refused typed.
    #[cfg(windows)]
    #[test]
    fn a_reload_with_fewer_gpu_layers_at_the_same_window_continues_and_a_new_capacity_is_refused() {
        let supervisor = test_supervisor();
        let full = capacity_script("q2-full", 'a', 32768, 48, "q8_0");
        load(&supervisor, "model-a", &full, 32768).expect("first load");
        let header = observed_binding(&supervisor);
        assert!(supervisor.stop_if_idle(Duration::ZERO), "evicted between two requests of the run");

        let stepped = capacity_script("q2-stepped", 'd', 32768, 30, "q8_0");
        let (_, _, tag, lease) = supervisor
            .chat_lease_bound_with("model-a", 7, &header, || load(&supervisor, "model-a", &stepped, 32768))
            .expect("fewer GPU layers at the same window is the same instance for the run");
        assert_eq!(tag, "model-a");
        assert_eq!(supervisor.snapshot(7)["planVersion"], json!("d".repeat(64)), "the plan moved with the placement");
        drop(lease);
        supervisor.stop();

        for (name, plan, window, kv) in [("q2-narrower", 'e', 16384, "q8_0"), ("q2-other-kv", 'f', 32768, "f16")] {
            let changed = capacity_script(name, plan, window, 48, kv);
            let refused = supervisor
                .chat_lease_bound_with("model-a", 7, &header, || load(&supervisor, "model-a", &changed, window))
                .err()
                .expect("a capacity change is refused");
            assert_eq!(refused.code, "local_engine_instance_changed", "{name}");
            assert_eq!(supervisor.leases.active(), 0, "no claim leaks on the refusal");
            supervisor.stop();
        }
    }

    // ============================================ replan at the next run start

    /// A start that records `inputs` as the planning inputs of the load it
    /// begins, through the same seam production uses. `prepare` is only
    /// reached when a load actually runs.
    #[cfg(windows)]
    fn load_planned(
        supervisor: &RuntimeSupervisor,
        script: &FakeChildScript,
        window: u64,
        inputs: &str,
        replan: bool,
    ) -> Result<StartResult, RuntimeRefusal> {
        let command = script.command();
        supervisor.start_prepared_with("model-a", "model-a", Duration::from_secs(30), Some(inputs.to_owned()), replan, move |_, _| {
            Ok(PreparedStart { command, artifact_lease: None, runtime_lease: None, consumed_planning_inputs: Some(inputs.to_owned()),
                applied_context: Some(AppliedModelContext { observation: None, context_window_tokens: window, kv_cache_type: "f16".to_owned() }) })
        })
    }

    #[cfg(windows)]
    fn model_generation(supervisor: &RuntimeSupervisor) -> u64 {
        supervisor.snapshot(7)["modelGeneration"].as_u64().expect("a model generation")
    }

    /// (a) A run-start whose planning inputs match the held load's is the warm
    /// path: nothing is prepared, nothing is spawned, the window stays.
    #[cfg(windows)]
    #[test]
    fn a_replanning_start_with_unchanged_inputs_keeps_the_held_model() {
        let supervisor = test_supervisor();
        let script = receipt_script("replan-same", 'a', 32768);
        assert_eq!(load_planned(&supervisor, &script, 32768, "model-a|sha|Some(32768)", true).unwrap(), StartResult::Loaded);
        let generation = model_generation(&supervisor);

        let outcome = supervisor.start_prepared_with("model-a", "model-a", Duration::from_secs(30),
            Some("model-a|sha|Some(32768)".to_owned()), true, |_, _| panic!("unchanged inputs must not prepare a launch"));
        assert_eq!(outcome.unwrap(), StartResult::AlreadyLoaded);
        assert_eq!(model_generation(&supervisor), generation, "no respawn");
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], json!(32768));
        supervisor.stop();
    }

    /// (b) The user changed Default context while the model was loaded: the
    /// next run-start replans it, and the new load records the new inputs.
    #[cfg(windows)]
    #[test]
    fn a_replanning_start_with_changed_inputs_reloads_with_the_new_inputs() {
        let supervisor = test_supervisor();
        let large = receipt_script("replan-old", 'a', 32768);
        load_planned(&supervisor, &large, 32768, "model-a|sha|Some(32768)", false).expect("first load");
        let generation = model_generation(&supervisor);

        let small = receipt_script("replan-new", 'b', 16384);
        let outcome = load_planned(&supervisor, &small, 16384, "model-a|sha|Some(16384)", true);
        assert_eq!(outcome.unwrap(), StartResult::Loaded);
        assert!(model_generation(&supervisor) > generation, "a new load");
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], json!(16384), "the new window is what a run now reads");
        assert_eq!(
            supervisor.inner.lock().unwrap().planning_inputs.as_deref(),
            Some("model-a|sha|Some(16384)"),
            "the reload records what it was planned from",
        );
        // The replan is not repeated by the next run-start.
        let again = supervisor.start_prepared_with("model-a", "model-a", Duration::from_secs(30),
            Some("model-a|sha|Some(16384)".to_owned()), true, |_, _| panic!("already replanned"));
        assert_eq!(again.unwrap(), StartResult::AlreadyLoaded);
        supervisor.stop();
    }

    /// (c) The plain start — every prompt door and a bound request's reload —
    /// keeps the held model whatever changed: a run in flight must never have
    /// its window replanned under it.
    #[cfg(windows)]
    #[test]
    fn a_plain_start_keeps_the_fast_path_when_inputs_changed() {
        let supervisor = test_supervisor();
        let script = receipt_script("replan-plain", 'a', 32768);
        load_planned(&supervisor, &script, 32768, "model-a|sha|Some(32768)", false).expect("first load");
        let generation = model_generation(&supervisor);

        let outcome = supervisor.start_prepared_with("model-a", "model-a", Duration::from_secs(30),
            Some("model-a|sha|Some(16384)".to_owned()), false, |_, _| panic!("a plain start never replans"));
        assert_eq!(outcome.unwrap(), StartResult::AlreadyLoaded);
        assert_eq!(model_generation(&supervisor), generation);
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], json!(32768));
        // A bound request's reload rides the plain start too, so the run it
        // belongs to is admitted against its own window.
        let header = observed_binding(&supervisor);
        let (_, _, _, lease) = supervisor
            .chat_lease_bound_with("model-a", 7, &header, || panic!("the current instance needs no reload"))
            .expect("the run continues on the window it observed");
        drop(lease);
        supervisor.stop();
    }

    /// (d) A run-start that finds the model answering someone's request does
    /// NOT wait the switch deadline out and does not stop anything: it keeps
    /// the held window for now, leaves the door open for that request's turn,
    /// and the replan happens at the next run-start that finds the model idle.
    #[cfg(windows)]
    #[test]
    fn an_active_lease_defers_the_replan_without_waiting_or_stopping() {
        let supervisor = test_supervisor();
        let large = receipt_script("replan-busy-old", 'a', 32768);
        load_planned(&supervisor, &large, 32768, "model-a|sha|Some(32768)", false).expect("first load");
        let generation = model_generation(&supervisor);
        let (_, _, _, busy) = supervisor.chat_lease("model-a").expect("a request is in flight");

        let small = receipt_script("replan-busy-new", 'b', 16384);
        let started = Instant::now();
        let outcome = load_planned(&supervisor, &small, 16384, "model-a|sha|Some(16384)", true);
        assert_eq!(outcome.unwrap(), StartResult::ReplanDeferred);
        assert!(started.elapsed() < Duration::from_secs(2), "it did not wait out the drain: {:?}", started.elapsed());
        assert_eq!(model_generation(&supervisor), generation, "nothing was stopped or reloaded");
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], json!(32768));
        assert!(!supervisor.leases.state.lock().unwrap().draining, "the door is open again");
        let other = call_within(Duration::from_secs(1), {
            let supervisor = Arc::clone(&supervisor);
            move || supervisor.chat_lease("model-a").map(|(_, _, _, lease)| lease)
        }).expect("a new request is not held up by the deferred replan").expect("still served");
        drop(other);

        drop(busy);
        let outcome = load_planned(&supervisor, &small, 16384, "model-a|sha|Some(16384)", true);
        assert_eq!(outcome.unwrap(), StartResult::Loaded, "an idle model is replanned");
        assert_eq!(supervisor.snapshot(7)["contextWindowTokens"], json!(16384));
        supervisor.stop();
    }

    /// The status door's hint reads the same comparison, and only for the
    /// model that is loaded and ready.
    #[test]
    fn planning_inputs_current_compares_the_held_load_with_the_current_setting() {
        let _guard = context_env_lock();
        let supervisor = test_supervisor();
        let entry = r16_deepseek();
        assert_eq!(supervisor.planning_inputs_current(&entry), None, "nothing is loaded");
        std::env::set_var("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS", "32768");
        let held = planning_key(&entry);
        {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.tag = Some(entry.tag.clone());
            inner.phase = Phase::Ready;
            inner.planning_inputs = Some(held.clone());
        }
        assert_eq!(supervisor.planning_inputs_current(&entry), Some(true));
        std::env::set_var("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS", "16384");
        assert_ne!(planning_key(&entry), held, "the user's Default context is a planning input");
        assert_eq!(supervisor.planning_inputs_current(&entry), Some(false));
        supervisor.inner.lock().unwrap().phase = Phase::Starting;
        assert_eq!(supervisor.planning_inputs_current(&entry), None, "a load in progress is not judged");
        std::env::remove_var("CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS");
    }

    // ================================================================ D1 (14.2)

    /// 14.2: the idle observation is taken BEFORE the exclusive switch right.
    /// By the time the ticker holds it, the model it looked at may be gone and
    /// a different one loaded in its place. Unloading then is an eviction of a
    /// model nobody observed as idle.
    #[test]
    fn an_idle_observation_about_the_old_model_must_not_unload_its_replacement() {
        let ttl = Duration::from_millis(25);
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().expect("runtime lock");
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
        }
        supervisor.leases.touch();
        std::thread::sleep(Duration::from_millis(60));

        // The gate is taken FIRST, so the ticker cannot reach the unload until
        // the switch this test performs has happened. Nothing in the ticker's
        // first observation depends on when it runs: A is idle throughout.
        let gate = supervisor.switch_gate.lock().expect("switch gate");
        let ticking = Arc::clone(&supervisor);
        let (entered, has_entered) = std::sync::mpsc::channel();
        let ticker = std::thread::spawn(move || {
            entered.send(()).expect("ticker signalled");
            let evicted = ticking.stop_if_idle(ttl);
            (evicted, Instant::now())
        });
        has_entered.recv_timeout(Duration::from_secs(5)).expect("the idle ticker started");
        std::thread::sleep(Duration::from_millis(100));

        // Model B wins the switch and is the model that is now loaded.
        supervisor.inner.lock().expect("runtime lock").tag = Some("model-b".to_string());
        let released = Instant::now();
        drop(gate);

        let (evicted, returned_at) = ticker.join().expect("ticker thread");
        assert!(
            returned_at >= released,
            "the ticker never reached the switch gate, so the interleaving under test was not exercised",
        );
        assert!(!evicted, "an observation about model A must not unload model B");
        let inner = supervisor.inner.lock().expect("runtime lock");
        assert_eq!(inner.tag.as_deref(), Some("model-b"), "the newly loaded model is still held");
        assert!(matches!(inner.phase, Phase::Ready));
    }

    /// The same stale observation, invalidated by a request that FINISHED
    /// between the age check and the unload rather than by a new model.
    #[test]
    fn an_idle_observation_must_not_survive_a_request_that_just_finished() {
        let ttl = Duration::from_millis(25);
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().expect("runtime lock");
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
        }
        supervisor.leases.touch();
        std::thread::sleep(Duration::from_millis(60));

        let gate = supervisor.switch_gate.lock().expect("switch gate");
        let ticking = Arc::clone(&supervisor);
        let (entered, has_entered) = std::sync::mpsc::channel();
        let ticker = std::thread::spawn(move || {
            entered.send(()).expect("ticker signalled");
            let evicted = ticking.stop_if_idle(ttl);
            (evicted, Instant::now())
        });
        has_entered.recv_timeout(Duration::from_secs(5)).expect("the idle ticker started");
        std::thread::sleep(Duration::from_millis(100));

        // A request arrives and finishes while the ticker waits for the gate.
        drop(supervisor.leases.acquire());
        let released = Instant::now();
        drop(gate);

        let (evicted, returned_at) = ticker.join().expect("ticker thread");
        assert!(
            returned_at >= released,
            "the ticker never reached the switch gate, so the interleaving under test was not exercised",
        );
        assert!(!evicted, "a request that just finished is not an idle model");
        assert!(matches!(supervisor.inner.lock().expect("runtime lock").phase, Phase::Ready));
    }

    /// The other outcome, which the repair must keep: a model that really has
    /// been idle for the whole TTL is still unloaded.
    #[test]
    fn a_model_that_is_really_idle_is_still_unloaded() {
        let ttl = Duration::from_millis(25);
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().expect("runtime lock");
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
        }
        supervisor.leases.touch();
        std::thread::sleep(Duration::from_millis(60));

        assert!(supervisor.stop_if_idle(ttl), "an idle model is evicted");
        let inner = supervisor.inner.lock().expect("runtime lock");
        assert!(matches!(inner.phase, Phase::Stopped));
        assert_eq!(inner.tag, None);
    }

    /// And the protection that was already there stays: a model with a live
    /// claim on it is never idle, whatever the clock says.
    #[test]
    fn a_leased_model_is_never_idle() {
        let ttl = Duration::from_millis(25);
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().expect("runtime lock");
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
        }
        supervisor.leases.touch();
        std::thread::sleep(Duration::from_millis(60));
        let held = supervisor.leases.acquire();
        assert!(!supervisor.stop_if_idle(ttl), "work in flight is not idleness");
        drop(held);
        assert!(matches!(supervisor.inner.lock().expect("runtime lock").phase, Phase::Ready));
    }


    /// The case the tag alone cannot catch: the SAME model stopped and loaded
    /// again between the observation and the unload. It is a different resident
    /// model with a different operation, and it has not been idle at all.
    ///
    /// Deterministic by construction: the two halves of the decision are called
    /// directly, with the reload in between, so there is no schedule to win.
    #[test]
    fn a_reload_of_the_same_tag_is_not_the_model_the_ticker_observed() {
        let ttl = Duration::from_millis(25);
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().expect("runtime lock");
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
        }
        supervisor.leases.touch();
        std::thread::sleep(Duration::from_millis(60));

        let observation = supervisor
            .idle_observation(ttl)
            .expect("the model that is loaded now looks idle");
        {
            // Stopped and loaded again under the same tag, while the ticker was
            // queueing for the gate. The idle clock is deliberately NOT touched,
            // so identity is the only thing that can save this model.
            let mut inner = supervisor.inner.lock().expect("runtime lock");
            stop_locked(&mut inner);
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
        }

        assert!(
            !supervisor.evict_if_still_idle(ttl, observation),
            "the model that is loaded now is not the one that was observed as idle",
        );
        let inner = supervisor.inner.lock().expect("runtime lock");
        assert!(matches!(inner.phase, Phase::Ready));
        assert_eq!(inner.tag.as_deref(), Some("model-a"));
    }

    /// And the observation that is still true is still acted on, with the same
    /// two halves called the same way.
    #[test]
    fn an_idle_observation_that_is_still_true_unloads_the_model() {
        let ttl = Duration::from_millis(25);
        let supervisor = test_supervisor();
        {
            let mut inner = supervisor.inner.lock().expect("runtime lock");
            inner.phase = Phase::Ready;
            inner.tag = Some("model-a".to_string());
        }
        supervisor.leases.touch();
        std::thread::sleep(Duration::from_millis(60));

        let observation = supervisor.idle_observation(ttl).expect("the model looks idle");
        assert!(
            supervisor.evict_if_still_idle(ttl, observation),
            "nothing changed, so the eviction goes ahead",
        );
        assert!(matches!(supervisor.inner.lock().expect("runtime lock").phase, Phase::Stopped));
}

    // ------------------------------------------- M4: the envelope door

    /// One damage a refusal test does to an otherwise complete payload.
    type PayloadDamage = Box<dyn Fn(&mut Value)>;

    // ------------------------------------------------------------- M8.3b

    /// The engine host's own busy answer is read back whole: its status, its
    /// typed name and the delay it measured. Before this, every one of these
    /// became `502 upstream_error` with the name and the delay discarded.
    #[test]
    fn a_busy_engine_host_is_read_back_as_the_typed_refusal_it_sent() {
        let queue_full = read_retryable_refusal_body(
            429,
            r#"{"error":"slot_queue_full","done":true,"retryable":true,"retryAfterMs":250}"#,
        )
        .expect("the host's own retryable envelope is recognised");
        assert_eq!(queue_full.status, 429);
        assert_eq!(queue_full.code, "slot_queue_full");
        assert_eq!(queue_full.retry_after_ms, 250);
        assert!(
            queue_full.message().contains("slot_queue_full")
                && queue_full.message().contains("250"),
            "the sentence states what the host said: {}",
            queue_full.message(),
        );

        let wait_timeout = read_retryable_refusal_body(
            503,
            r#"{"error":"slot_wait_timeout","done":true,"retryable":true,"retryAfterMs":250}"#,
        )
        .expect("the 120 s wait timeout is the same envelope");
        assert_eq!(wait_timeout.status, 503);
        assert_eq!(wait_timeout.code, "slot_wait_timeout");

        // A typed name this build has never seen is still carried through by
        // NAME rather than being flattened into an anonymous failure.
        let unknown = read_retryable_refusal_body(
            503,
            r#"{"error":"some_future_name","done":true,"retryable":true,"retryAfterMs":4000}"#,
        )
        .expect("an unknown but conforming envelope is still typed");
        assert_eq!(unknown.code, "some_future_name");
        assert!(
            unknown.message().contains("some_future_name"),
            "no cause is invented for a name this build does not know: {}",
            unknown.message(),
        );
    }

    /// Everything that is NOT the host's retryable envelope keeps the anonymous
    /// 502. A permanent refusal must never be relabelled as "try again".
    #[test]
    fn only_the_hosts_own_retryable_envelope_is_recognised() {
        for (status, body, why) in [
            (
                503,
                r#"{"error":"codevalanche_llama_server_executable_missing","done":true,"retryable":false,"retryAfterMs":null}"#,
                "retryable:false is a permanent refusal",
            ),
            (
                429,
                r#"{"error":"slot_queue_full","done":true,"retryable":true,"retryAfterMs":0}"#,
                "retryable:true REQUIRES a positive delay by the host's contract",
            ),
            (
                429,
                r#"{"error":"","done":true,"retryable":true,"retryAfterMs":250}"#,
                "an empty typed name is not a name",
            ),
            (
                503,
                r#"{"done":true,"retryable":true,"retryAfterMs":250}"#,
                "no typed name at all",
            ),
            (502, "not json", "a body that is not a document"),
            (
                400,
                r#"{"error":"context_window_exceeded","requestedTokens":9,"effectiveTokens":8}"#,
                "the permanent window refusal keeps its own door",
            ),
        ] {
            assert!(
                read_retryable_refusal_body(status, body).is_none(),
                "{why}: {body}",
            );
        }

        // A transport failure has no upstream answer behind it at all.
        assert!(
            read_retryable_refusal(&UpstreamFailure::transport("socket closed".into())).is_none(),
            "a transport failure cannot have declared itself retryable",
        );
    }

    /// `Retry-After` has no sub-second spelling, so the host's milliseconds are
    /// rounded UP — never to zero, which would mean "retry immediately into the
    /// same busy engine".
    #[test]
    fn the_retry_after_header_value_never_rounds_a_real_delay_down_to_zero() {
        let seconds = |ms: u64| {
            RetryableRefusal { status: 429, code: "slot_queue_full".into(), retry_after_ms: ms }
                .retry_after_seconds()
        };
        assert_eq!(seconds(1), 1);
        assert_eq!(seconds(250), 1, "the host's own 250 ms");
        assert_eq!(seconds(1_000), 1);
        assert_eq!(seconds(1_001), 2);
        assert_eq!(seconds(120_000), 120);
    }

    // ------------------------------------- R16 / H-L10B-08: chat template binding

    /// SHA-256 of llama.cpp b10453 `models/templates/llama-cpp-deepseek-r1.jinja`.
    const R16_TEMPLATE_PIN: &str = "0d11fd8d7cf3f212733d73dfe09ead89a14a18816661dc30ea1fb3147428fba1";
    const R16_TEMPLATE_DIR_ENV: &str = "CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR";

    /// `desktop/chat-templates`, four levels above this crate's manifest.
    fn r16_vendored_template_dir() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(4)
            .expect("desktop/ above the engine-control crate")
            .join("chat-templates")
    }

    /// A DeepSeek install in a scratch store: a tiny planable `qwen2` GGUF at the catalog
    /// path and the store receipt the transfer lane writes, whose `sha256` is
    /// the digest of the bytes it verified.
    fn r16_install(
        store_root: &std::path::Path,
        entry: &CatalogEntry,
        receipt_sha256: &str,
    ) {
        let dir = crate::transfer::final_model_dir(store_root, entry);
        std::fs::create_dir_all(&dir).expect("model dir");
        std::fs::write(dir.join(&entry.file), tiny_tensor_gguf(4096)).expect("artifact");
        let receipt = json!({
            "tag": entry.tag, "modelId": entry.model_id, "label": entry.label, "repo": entry.repo,
            "file": entry.file, "quant": entry.quant, "sizeBytes": entry.size_bytes,
            "downloadedAt": "2026-10-04T00:00:00.000Z", "sha256": receipt_sha256,
        });
        std::fs::write(dir.join("model.json"), receipt.to_string()).expect("receipt");
    }

    /// A minimal `qwen2` GGUF the v2 planner accepts: a real tensor directory
    /// (four 8-element F32 tensors), one block, and the given trained window.
    pub(super) fn tiny_tensor_gguf(context_length: u32) -> Vec<u8> {
        let string = |b: &mut Vec<u8>, s: &str| {
            b.extend((s.len() as u64).to_le_bytes());
            b.extend(s.as_bytes());
        };
        let mut b = b"GGUF".to_vec();
        b.extend(3u32.to_le_bytes());
        b.extend(4u64.to_le_bytes());
        b.extend(8u64.to_le_bytes());
        string(&mut b, "general.architecture");
        b.extend(8u32.to_le_bytes());
        string(&mut b, "qwen2");
        for (k, n) in [("block_count", 1u32), ("context_length", context_length), ("embedding_length", 8),
            ("attention.head_count", 1), ("attention.head_count_kv", 1), ("attention.key_length", 8), ("attention.value_length", 8)] {
            string(&mut b, &format!("qwen2.{k}"));
            b.extend(4u32.to_le_bytes());
            b.extend(n.to_le_bytes());
        }
        for (i, name) in ["token_embd.weight", "output.weight", "output_norm.weight", "blk.0.attn_k.weight"].iter().enumerate() {
            string(&mut b, name);
            b.extend(1u32.to_le_bytes());
            b.extend(8u64.to_le_bytes());
            b.extend(0u32.to_le_bytes());
            b.extend((i as u64 * 32).to_le_bytes());
        }
        b.resize(b.len().div_ceil(32) * 32 + 128, 0);
        b
    }

    /// The llama-mode environment `prepare_launch` reads, set and cleared under
    /// `CONTEXT_ENV` by the caller. The runtime is a TEST runtime pack: the
    /// shipped descriptor with an attested fake entrypoint, so the planner and
    /// verifier see the production runtime identity (feature `test-runtime-pack`).
    fn r16_set_launch_env(template_dir: Option<&std::path::Path>) {
        std::env::remove_var("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE");
        std::env::remove_var("CODEVALANCHE_ENGINE_CONTROL_AUTOTUNE_PATH");
        std::env::set_var("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE", "engine-host");
        let pack_root = std::env::temp_dir().join(format!("r16-pack-{}", std::process::id()));
        let (activation, exe) = codevalanche_engine_control::runtime_pack_lease::test_pack::write(&pack_root, "llama-server.exe", b"synthetic llama-server")
            .expect("test runtime pack");
        std::env::set_var("CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH", activation);
        std::env::set_var(LLAMA_SERVER_EXECUTABLE_ENV, exe);
        match template_dir {
            Some(dir) => std::env::set_var(R16_TEMPLATE_DIR_ENV, dir),
            None => std::env::remove_var(R16_TEMPLATE_DIR_ENV),
        }
    }

    fn r16_clear_launch_env() {
        std::env::remove_var("CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH");
        std::env::remove_var("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE");
        std::env::remove_var(LLAMA_SERVER_EXECUTABLE_ENV);
        std::env::remove_var(R16_TEMPLATE_DIR_ENV);
    }

    fn r16_scratch(label: &str) -> (std::path::PathBuf, std::path::PathBuf, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "r16-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        ));
        let store_root = root.join("codevalanche-models");
        let engine_root = root.join("codevalanche-engine");
        std::fs::create_dir_all(&store_root).expect("store root");
        std::fs::create_dir_all(&engine_root).expect("engine root");
        (root, store_root, engine_root)
    }

    #[cfg(windows)]
    fn r16_args(prepared: &PreparedStart) -> Vec<String> {
        prepared.command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect()
    }

    #[cfg(windows)]
    fn r16_pair(args: &[String], flag: &str) -> Option<String> {
        args.iter().position(|arg| arg == flag).and_then(|at| args.get(at + 1)).cloned()
    }

    fn r16_deepseek() -> CatalogEntry {
        let catalog = crate::catalog::load_catalog().expect("the baked catalog parses");
        crate::catalog::find_by_tag(&catalog, "deepseek-r1:14b").expect("DeepSeek is catalogued").clone()
    }

    /// The exact artifact gets the template; other bytes under the same tag and
    /// the same catalog path (a superseded install) get nothing.
    // Admission below requires the Windows immutable-read lease authority.
    #[cfg(windows)]
    #[test]
    fn the_deepseek_artifact_launches_with_its_pinned_template_and_other_bytes_do_not() {
        let _guard = context_env_lock();
        let mut entry = r16_deepseek();
        assert_eq!(entry.sha256, "0b319bd0572f2730bfe11cc751defe82045fad5085b4e60591ac2cd2d9633181");
        // The template binds to the artifact's DIGEST (catalog pin vs the
        // receipt's verified sha256). The size is the tiny planning fixture's,
        // so the start reaches the end of preparation without 9 GB on disk;
        // nothing is hashed before the host's own admission.
        entry.size_bytes = tiny_tensor_gguf(4096).len() as u64;
        let template_dir = r16_vendored_template_dir();
        r16_set_launch_env(Some(&template_dir));

        let (root, store_root, engine_root) = r16_scratch("bound");
        r16_install(&store_root, &entry, &entry.sha256);
        let prepared = prepare_launch(&entry, &store_root, &engine_root, 11_599);
        let (exact, other) = match prepared {
            Ok(prepared) => {
                let exact = r16_args(&prepared);
                drop(prepared);
                r16_install(&store_root, &entry, &"c".repeat(64));
                let other = prepare_launch(&entry, &store_root, &engine_root, 11_599).map(|p| r16_args(&p));
                (Ok(exact), other)
            }
            Err(refusal) => (Err(refusal), Err(RuntimeRefusal { http_status: 0, code: "", message: String::new() })),
        };
        r16_clear_launch_env();
        let _ = std::fs::remove_dir_all(&root);

        let exact = exact.unwrap_or_else(|refusal| panic!("{}: {}", refusal.code, refusal.message));
        assert_eq!(
            r16_pair(&exact, "--llama-server-chat-template").as_deref(),
            Some(template_dir.join("llama-cpp-deepseek-r1.jinja").to_str().unwrap()),
            "{exact:?}",
        );
        assert_eq!(r16_pair(&exact, "--llama-server-chat-template-sha256").as_deref(), Some(R16_TEMPLATE_PIN));
        let other = other.unwrap_or_else(|refusal| panic!("{}: {}", refusal.code, refusal.message));
        assert_eq!(r16_pair(&other, "--llama-server-chat-template"), None, "{other:?}");
        assert_eq!(r16_pair(&other, "--llama-server-chat-template-sha256"), None);
    }

    /// No directory, an empty directory, or a tampered copy: the start is
    /// refused TYPED before any host is spawned, never launched blind.
    #[test]
    fn a_missing_or_corrupt_deepseek_template_refuses_the_start_typed() {
        let _guard = context_env_lock();
        let entry = r16_deepseek();
        let (root, store_root, engine_root) = r16_scratch("integrity");
        r16_install(&store_root, &entry, &entry.sha256);
        let empty = root.join("empty-templates");
        std::fs::create_dir_all(&empty).unwrap();
        let tampered = root.join("tampered-templates");
        std::fs::create_dir_all(&tampered).unwrap();
        let mut bytes = std::fs::read(r16_vendored_template_dir().join("llama-cpp-deepseek-r1.jinja")).unwrap_or_default();
        bytes.extend(b"{{ messages }}\n");
        std::fs::write(tampered.join("llama-cpp-deepseek-r1.jinja"), bytes).unwrap();

        let mut outcomes = Vec::new();
        for dir in [None, Some(empty.as_path()), Some(tampered.as_path())] {
            r16_set_launch_env(dir);
            outcomes.push(prepare_launch(&entry, &store_root, &engine_root, 11_599).map(|_| ()));
        }
        r16_clear_launch_env();
        let _ = std::fs::remove_dir_all(&root);

        let codes: Vec<_> = outcomes
            .iter()
            .map(|outcome| outcome.as_ref().err().map(|refusal| (refusal.http_status, refusal.code)))
            .collect();
        assert_eq!(
            codes,
            vec![
                Some((503, "codevalanche_chat_template_unavailable")),
                Some((422, "codevalanche_chat_template_integrity_refused")),
                Some((422, "codevalanche_chat_template_integrity_refused")),
            ],
        );
        let corrupt = outcomes[2].as_ref().err().unwrap();
        assert!(corrupt.message.contains("chat template") && corrupt.message.contains(R16_TEMPLATE_PIN), "{}", corrupt.message);
    }
    #[cfg(windows)]
    #[test]
    fn a_round_between_requests_defers_replanning_until_the_round_releases() {
        let supervisor = test_supervisor();
        let old = receipt_script("round-old", 'a', 32768);
        load_planned(&supervisor, &old, 32768, "old", false).unwrap();
        let generation = model_generation(&supervisor);
        let round = supervisor.chat_lease("model-a").unwrap().3.into_round().unwrap();
        let request = supervisor.chat_lease("model-a").unwrap().3;
        drop(request); // The run is now between two HTTP requests.
        assert_eq!(supervisor.snapshot(7)["activeRequests"], 0);
        assert_eq!(supervisor.snapshot(7)["activeRounds"], 1);
        assert!(!supervisor.stop_if_idle(Duration::ZERO));
        let new = receipt_script("round-new", 'b', 16384);
        assert_eq!(load_planned(&supervisor, &new, 16384, "new", true).unwrap(), StartResult::ReplanDeferred);
        assert_eq!(model_generation(&supervisor), generation);
        drop(supervisor.chat_lease("model-a").unwrap().3);
        drop(round);
        assert_eq!(supervisor.snapshot(7)["activeRounds"], 0);
        assert_eq!(load_planned(&supervisor, &new, 16384, "new", true).unwrap(), StartResult::Loaded);
        supervisor.stop();
    }

    // Admission below requires the Windows immutable-read lease authority.


    #[test]
    fn per_model_contract_guard_runs_before_common_prepare_side_effects() {
        let _guard = context_env_lock();
        let (root, store, engine) = r16_scratch("settings-guard");
        let entry = r16_deepseek();
        let path = root.join("settings.json");
        let key = format!("{}@sha256:{}", entry.model_id, entry.sha256);
        std::fs::write(&path,json!({"format":"codevalanche-local-ai-runtime-settings/v1","settings":{"loadGuardrails":"off"},
            "modelSettings":{key:{"binding":{"modelId":entry.model_id,"artifactSha256":entry.sha256},"settings":{"parallelRequests":2}}}}).to_string()).unwrap();
        std::env::set_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH", &path);
        let result = prepare_launch(&entry, &store, &engine, 11599);
        let files = std::fs::read_dir(&engine).unwrap().count();
        std::env::remove_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH");
        let refusal = result.err().expect("unsupported explicit sequence count must refuse");
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(refusal.code, "codevalanche_local_model_guardrail_refused", "{}", refusal.message);
        assert_eq!(files,0);
    }

    #[cfg(windows)]
    #[test]
    fn per_model_contract_invalid_replan_preserves_the_current_instance() {
        let _guard = context_env_lock();
        let (root, store, engine) = r16_scratch("settings-held");
        let mut entry = r16_deepseek(); entry.tag = "model-a".into();
        let supervisor = test_supervisor();
        let script = receipt_script("settings-held", 'a', 32768);
        load_planned(&supervisor, &script, 32768, "old", false).unwrap();
        let before = supervisor.snapshot(7);
        let key = format!("{}@sha256:{}", entry.model_id, entry.sha256);
        let path = root.join("settings.json");
        std::fs::write(&path,json!({"format":"codevalanche-local-ai-runtime-settings/v1","settings":{"loadGuardrails":"off"},
            "modelSettings":{key:{"binding":{"modelId":entry.model_id,"artifactSha256":entry.sha256},"settings":{"parallelRequests":2}}}}).to_string()).unwrap();
        std::env::set_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH", &path);
        let result = supervisor.start_replanning(&entry, &store, &engine);
        let continued = supervisor.start(&entry, &store, &engine);
        let after = supervisor.snapshot(7);
        supervisor.stop();
        std::env::remove_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH");
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(result.err().unwrap().code, "codevalanche_local_model_guardrail_refused");
        assert!(continued.is_ok(), "the already-bound run keeps its existing plan");
        assert_eq!(after["modelReady"], true, "an incompatible saved choice must not stop the current model");
        assert_eq!(after["modelGeneration"], before["modelGeneration"]);
        assert_eq!(after["contextWindowTokens"], before["contextWindowTokens"]);
    }

    #[cfg(windows)]
    #[test]
    fn l3_probe_settings_aba_does_not_claim_the_old_inputs_are_current() {
        let _guard = context_env_lock();
        let (root, _store, _engine) = r16_scratch("settings-aba-probe");
        let mut entry = r16_deepseek(); entry.tag = "model-a".into();
        let path = root.join("settings.json");
        let key = format!("{}@sha256:{}", entry.model_id, entry.sha256);
        let write = |context: u64| std::fs::write(&path, json!({
            "format":"codevalanche-local-ai-runtime-settings/v1","settings":{"loadGuardrails":"off"},
            "modelSettings":{key.clone():{"binding":{"modelId":entry.model_id,"artifactSha256":entry.sha256},
                "settings":{"contextTokens":context}}}
        }).to_string()).unwrap();
        std::env::set_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH", &path);
        write(32768);
        let before_prepare = planning_key(&entry);
        let supervisor = test_supervisor();
        let script = receipt_script("settings-aba-probe", 'b', 16384);
        let command = script.command();
        let mut actual_requested = None;
        supervisor.start_prepared_with(&entry.tag, &entry.label, Duration::from_secs(30), Some(before_prepare), true, |_, _| {
            write(16384); // A -> B between run-start key capture and real settings consumption.
            let inputs = capture_planning_inputs(&entry);
            inputs.validate().unwrap();
            actual_requested = inputs.context_tokens;
            write(32768); // Restore A before preparation returns; captured B must remain authoritative.
            Ok(PreparedStart { command, artifact_lease: None, runtime_lease: None, consumed_planning_inputs: Some(inputs.key),
                applied_context: Some(AppliedModelContext {observation: None,context_window_tokens:actual_requested.unwrap(),kv_cache_type:"f16".into()}) })
        }).unwrap();
        write(32768); // B -> A before the next status/replan check.
        let observed = supervisor.snapshot(7)["contextWindowTokens"].clone();
        let reported_current = supervisor.planning_inputs_current(&entry);
        let fresh_request = capture_planning_inputs(&entry).context_tokens;
        let generation = model_generation(&supervisor);
        let reload = receipt_script("settings-aba-reload", 'a', 32768);
        let command = reload.command();
        let reload_result = supervisor.start_prepared_with(&entry.tag, &entry.label, Duration::from_secs(30),
            Some(planning_key(&entry)), true, |_, _| {
                let inputs = capture_planning_inputs(&entry);
                let context = inputs.context_tokens.unwrap();
                Ok(PreparedStart { command, artifact_lease: None, runtime_lease: None, consumed_planning_inputs: Some(inputs.key),
                    applied_context: Some(AppliedModelContext {observation: None,context_window_tokens:context,kv_cache_type:"f16".into()}) })
            }).unwrap();
        let after_reload = supervisor.snapshot(7);
        let current_after_reload = supervisor.planning_inputs_current(&entry);
        let warm_result = supervisor.start_prepared_with(&entry.tag, &entry.label, Duration::from_secs(30),
            Some(planning_key(&entry)), true, |_, _| panic!("unchanged consumed inputs must keep the warm instance")).unwrap();
        supervisor.stop();
        std::env::remove_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH");
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(actual_requested,Some(16384));
        assert_eq!(observed,16384);
        assert_eq!(fresh_request,Some(32768));
        assert_eq!(reported_current,Some(false),"the load used B; restoring A must not make its pre-preparation key authoritative");
        assert_eq!(reload_result,StartResult::Loaded);
        assert_eq!(after_reload["contextWindowTokens"],32768);
        assert!(after_reload["modelGeneration"].as_u64().unwrap() > generation);
        assert_eq!(current_after_reload,Some(true));
        assert_eq!(warm_result,StartResult::AlreadyLoaded);
    }

    #[test]
    fn captured_planning_errors_do_not_become_automatic_when_the_file_changes() {
        let _guard = context_env_lock();
        let (root, _, _) = r16_scratch("captured-input-error");
        let path = root.join("settings.json");
        std::fs::write(&path,"invalid JSON").unwrap();
        std::env::set_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH", &path);
        let captured = capture_planning_inputs(&r16_deepseek());
        let unchanged = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path,json!({"format":"codevalanche-local-ai-runtime-settings/v1","settings":{}}).to_string()).unwrap();
        let fresh = capture_planning_inputs(&r16_deepseek());
        std::env::remove_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH");
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(unchanged,"invalid JSON");
        assert_eq!(captured.validate().unwrap_err().code,"codevalanche_local_model_guardrail_refused");
        assert!(fresh.validate().is_ok());
        assert!(fresh.context_tokens.is_none());
        assert_ne!(captured.key,fresh.key);
    }

    // Admission below requires the Windows immutable-read lease authority.
    #[cfg(windows)]
    #[test]
    fn preview_matches_the_real_launch_and_respects_the_current_guardrail() {
        let _guard = context_env_lock();
        let (root, store, engine) = r16_scratch("preview-launch");
        // Listing the devices is preparation here; its speed is not under test.
        crate::hardware::wait_for_device_lists([Duration::from_secs(300); 2]);
        let bytes = tiny_tensor_gguf(262144);
        let mut entry = r16_deepseek();
        entry.chat_template = None;
        entry.sha256 = codevalanche_sha256::sha256_hex(&bytes);
        entry.size_bytes = bytes.len() as u64;
        r16_install(&store, &entry, &entry.sha256);
        std::fs::write(crate::runtime_artifact_path(&store, &entry), bytes).unwrap();
        let path = root.join("settings.json");
        // The attested fixture advertises the same adapter the cold preview
        // sees. Copy the list as bytes; no driver-provided name is shell code.
        let list = root.join("devices.txt");
        let (activation, exe) = codevalanche_engine_control::runtime_pack_lease::test_pack::write(
            &root, "list-devices.cmd",
            b"@echo off\r\nif not \"%~1\"==\"--list-devices\" exit /b 2\r\ntype \"%CV_TEST_DEVICE_LIST%\"\r\n",
        ).unwrap();
        let _env = configured_environment::enter(Arc::new(std::collections::BTreeMap::from([
            ("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH".into(), path.to_string_lossy().into_owned()),
            ("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE".into(), "engine-host".into()),
            ("CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH".into(), activation.to_string_lossy().into_owned()),
            (LLAMA_SERVER_EXECUTABLE_ENV.into(), exe.to_string_lossy().into_owned()),
            ("CV_TEST_DEVICE_LIST".into(), list.to_string_lossy().into_owned()),
            ("SystemRoot".into(), std::env::var("SystemRoot").unwrap()),
        ])));
        let runtime = test_supervisor();
        let mut previews = vec![];
        let mut launches = vec![];
        let mut selected = vec![];
        for (window, speed, max_bytes) in [
            (131072, "balanced", None),
            (65536, "balanced", None),
            (65536, "turbo", None),
            (65536, "turbo", Some(1)),
        ] {
            std::fs::write(&path, json!({
                "format": crate::RUNTIME_SETTINGS_FORMAT,
                "settings": {"defaultContextTokens":window, "speedProfile":speed,
                    "loadGuardrails":"custom","customMaxModelBytes":max_bytes}
            }).to_string()).unwrap();
            // A stable path can expose a different device ID on every launch.
            let hw = crate::hardware::probe_system();
            let (name, mib) = hw.primary_gpu()
                .map(|gpu| (gpu.name.as_str(), gpu.vram_bytes.div_ceil(1024 * 1024)))
                .unwrap_or(("Unidentified test adapter", 1024));
            std::fs::write(&list, format!("Vulkan{}: {name} ({mib} MiB, 0 MiB free)\n", previews.len())).unwrap();
            let inventory = crate::store::ModelInventory::capture(&store);
            previews.push(crate::advertised_context::advertised_all(&runtime, &[&entry], &inventory).remove(0));
            launches.push(prepare_launch(&entry, &store, &engine, 11599).ok().map(|prepared| {
                let args = r16_args(&prepared);
                selected.push(r16_pair(&args, "--llama-server-device").unwrap_or_default());
                (r16_pair(&args, "--llama-server-context").unwrap().parse::<u64>().unwrap(),
                 r16_pair(&args, "--llama-server-cache-type-k").unwrap())
            }));
        }
        std::fs::remove_dir_all(root).unwrap();
        assert!(launches[..3].iter().all(Option::is_some));
        assert!(launches[3].is_none());
        assert_eq!(selected, ["Vulkan0", "Vulkan1", "Vulkan2"]);
        assert_eq!(previews, launches);
    }

    #[cfg(windows)]
    #[test]
    fn stop_interrupts_the_device_query_before_the_next_model_starts() {
        let _guard = context_env_lock();
        let (root, store, engine) = r16_scratch("stop-devices");
        let bytes = tiny_tensor_gguf(262144);
        let mut entry = r16_deepseek();
        entry.chat_template = None;
        entry.sha256 = codevalanche_sha256::sha256_hex(&bytes);
        entry.size_bytes = bytes.len() as u64;
        r16_install(&store, &entry, &entry.sha256);
        std::fs::write(crate::runtime_artifact_path(&store, &entry), bytes).unwrap();
        let settings = root.join("settings.json");
        std::fs::write(&settings, json!({"format": crate::RUNTIME_SETTINGS_FORMAT, "settings": {}}).to_string()).unwrap();
        let asked = root.join("asked.txt");
        let (activation, exe) = codevalanche_engine_control::runtime_pack_lease::test_pack::write(
            &root, "silent-devices.cmd",
            br#"@echo off
if not "%~1"=="--list-devices" exit /b 2
echo asked>>"%CV_TEST_ASKED%"
"%SystemRoot%\System32\ping.exe" -n 40 127.0.0.1 >NUL
"#,
        ).unwrap();
        let supervisor = test_supervisor();
        let starting = supervisor.clone();
        let marker = asked.clone();
        let tag = entry.tag.clone();
        let next = receipt_script("next-after-stop", 'a', 8192);
        let (running, finished) = std::sync::mpsc::channel::<()>();
        let start = std::thread::spawn(move || {
            let _running = running;
            let _env = configured_environment::enter(Arc::new(std::collections::BTreeMap::from([
                ("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH".into(), settings.to_string_lossy().into_owned()),
                ("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE".into(), "engine-host".into()),
                ("CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH".into(), activation.to_string_lossy().into_owned()),
                (LLAMA_SERVER_EXECUTABLE_ENV.into(), exe.to_string_lossy().into_owned()),
                ("CV_TEST_ASKED".into(), marker.to_string_lossy().into_owned()),
                ("SystemRoot".into(), std::env::var("SystemRoot").unwrap()),
            ])));
            starting.start(&entry, &store, &engine)
        });
        // Back off while looking for the child marker. An early return or
        // panic drops the sender and wakes the test immediately.
        let until = Instant::now() + Duration::from_secs(30);
        let mut backoff = Duration::from_millis(1);
        while !asked.exists() {
            let left = until.saturating_duration_since(Instant::now());
            assert!(
                !left.is_zero() && matches!(finished.recv_timeout(backoff.min(left)), Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
                "the device query never started"
            );
            backoff = (backoff * 2).min(Duration::from_millis(50));
        }
        let stopped = Instant::now();
        supervisor.stop_model(&tag).unwrap();
        let mut wait = None;
        let loaded = supervisor.start_prepared("next", "next", Duration::from_secs(30), |_| {
            wait = Some(stopped.elapsed());
            Ok(PreparedStart {
                command: next.command(), artifact_lease: None, runtime_lease: None, consumed_planning_inputs: None,
                applied_context: Some(AppliedModelContext { observation: None, context_window_tokens: 8192, kv_cache_type: "f16".into() }),
            })
        });
        let ready = supervisor.holds("next");
        supervisor.stop();
        let cancelled = start.join().unwrap();
        let queries = std::fs::read_to_string(&asked).unwrap().lines().count();
        std::fs::remove_dir_all(root).unwrap();
        loaded.unwrap();
        assert!(ready);
        assert_eq!(cancelled.unwrap_err().code, "codevalanche_engine_start_cancelled");
        let wait = wait.unwrap();
        eprintln!("Stop to next model preparation: {wait:?}, device queries: {queries}");
        assert!(wait < Duration::from_secs(2), "the previous device query held the switch for {wait:?}");
        assert_eq!(queries, 1, "no retry after Stop");
    }

    /// Through the real launch: the first list never comes, the second does. The
    /// card is used and the log says why the start took longer.
    #[cfg(windows)]
    #[test]
    fn a_launch_asks_again_for_a_late_device_list_and_says_so() {
        let _guard = context_env_lock();
        let hw = crate::hardware::probe_system();
        let Some(gpu) = hw.primary_gpu() else {
            eprintln!("this computer reports no graphics card; the second question is covered in hardware.rs");
            return;
        };
        let (root, store, engine) = r16_scratch("late-devices");
        let bytes = tiny_tensor_gguf(262144);
        let mut entry = r16_deepseek();
        entry.chat_template = None;
        entry.sha256 = codevalanche_sha256::sha256_hex(&bytes);
        entry.size_bytes = bytes.len() as u64;
        r16_install(&store, &entry, &entry.sha256);
        std::fs::write(crate::runtime_artifact_path(&store, &entry), bytes).unwrap();
        let settings = root.join("settings.json");
        std::fs::write(&settings, json!({"format": crate::RUNTIME_SETTINGS_FORMAT, "settings": {}}).to_string()).unwrap();
        let list = root.join("devices.txt");
        std::fs::write(&list, format!("Vulkan0: {} ({} MiB, 0 MiB free)\n", gpu.name, gpu.vram_bytes.div_ceil(1024 * 1024))).unwrap();
        let (activation, exe) = codevalanche_engine_control::runtime_pack_lease::test_pack::write(
            &root, "list-devices.cmd",
            b"@echo off\r\ntype \"%CV_TEST_DEVICE_LIST%\"\r\n",
        ).unwrap();
        let _env = configured_environment::enter(Arc::new(std::collections::BTreeMap::from([
            ("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH".into(), settings.to_string_lossy().into_owned()),
            ("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE".into(), "engine-host".into()),
            ("CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH".into(), activation.to_string_lossy().into_owned()),
            (LLAMA_SERVER_EXECUTABLE_ENV.into(), exe.to_string_lossy().into_owned()),
            ("CV_TEST_DEVICE_LIST".into(), list.to_string_lossy().into_owned()),
            ("SystemRoot".into(), std::env::var("SystemRoot").unwrap()),
        ])));
        // The first question has no time at all, so it is late on every machine.
        crate::hardware::wait_for_device_lists([Duration::ZERO, Duration::from_secs(300)]);
        let prepared = prepare_launch(&entry, &store, &engine, 11599);
        let log = std::fs::read_to_string(engine.join("logs").join(BACKING_LOG_FILE_NAME)).unwrap_or_default();
        let _ = std::fs::remove_dir_all(root);
        let args = r16_args(&prepared.unwrap_or_else(|refusal| panic!("refused: {refusal:?}; log: {log}")));
        assert_eq!(r16_pair(&args, "--llama-server-device").as_deref(), Some("Vulkan0"), "{log}");
        assert!(log.contains("did not list its graphics cards within 0ns"), "{log}");
    }

    #[test]
    fn absent_headers_retry_and_replacements_at_the_same_path_are_distinct() {
        let path = std::env::temp_dir().join(format!("cv-header-replace-{}.gguf", std::process::id()));
        for n in [8192, 32768] {
            let bytes = tiny_tensor_gguf(n);
            let digest = codevalanche_sha256::sha256_hex(&bytes);
            if n == 8192 { assert!(model_gguf_header(&path, &digest).is_none()); }
            std::fs::write(&path, bytes).unwrap();
            assert_eq!(model_gguf_header(&path, &digest).unwrap().context_length, Some(n.into()));
        }
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn consumed_input_identity_keeps_the_requested_context_when_the_model_caps_it() {
        let _guard = context_env_lock();
        let (root, store, engine) = r16_scratch("consumed-input-cap");
        let bytes = tiny_tensor_gguf(8192);
        let mut entry = r16_deepseek();
        entry.chat_template = None;
        entry.sha256 = codevalanche_sha256::sha256_hex(&bytes);
        entry.size_bytes = bytes.len() as u64;
        r16_install(&store, &entry, &entry.sha256);
        std::fs::write(crate::runtime_artifact_path(&store, &entry), bytes).unwrap();
        let path = root.join("settings.json");
        let key = format!("{}@sha256:{}", entry.model_id, entry.sha256);
        std::fs::write(&path,json!({"format":"codevalanche-local-ai-runtime-settings/v1","settings":{"loadGuardrails":"off"},
            "modelSettings":{key:{"binding":{"modelId":entry.model_id,"artifactSha256":entry.sha256},
                "settings":{"contextTokens":65536}}}}).to_string()).unwrap();
        std::env::set_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH", &path);
        r16_set_launch_env(None);
        let prepared = prepare_launch(&entry, &store, &engine, 11599).unwrap();
        let effective = prepared.applied_context.as_ref().unwrap().context_window_tokens;
        let consumed = prepared.consumed_planning_inputs.clone().unwrap();
        let current = planning_key(&entry);
        drop(prepared);
        r16_clear_launch_env();
        std::env::remove_var("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH");
        std::fs::remove_dir_all(root).unwrap();
        let identity:Value = serde_json::from_str(&consumed).unwrap();
        assert!(effective <= 8192, "the actual GGUF ceiling still applies");
        assert_eq!(identity["contextTokens"],65536);
        // The saved settings travel inside the capture's own key (a JSON string)
        // since 7ad69acd3; the user's choice, not the capped window, is recorded.
        let captured:Value = serde_json::from_str(identity["capturedSettingsKey"].as_str()
            .expect("the consumed identity names the settings capture it used")).unwrap();
        assert_eq!(captured["settings"]["contextTokens"],65536);
        assert_eq!(consumed,current,"a legitimate model/resource cap must not force perpetual replanning");
    }

    #[cfg(windows)]
    #[test]
    fn an_unknown_consumed_identity_never_reuses_the_early_start_key() {
        let _guard = context_env_lock();
        let mut entry = r16_deepseek(); entry.tag = "model-a".into();
        let supervisor = test_supervisor();
        let script = receipt_script("unknown-consumed-inputs", 'a', 32768);
        let command = script.command();
        supervisor.start_prepared_with(&entry.tag,&entry.label,Duration::from_secs(30),Some(planning_key(&entry)),false, |_, _| {
            Ok(PreparedStart {command,artifact_lease:None,runtime_lease:None,
                applied_context:Some(AppliedModelContext{observation:None,context_window_tokens:32768,kv_cache_type:"f16".into()}),
                consumed_planning_inputs:None})
        }).unwrap();
        let current = supervisor.planning_inputs_current(&entry);
        supervisor.stop();
        assert_eq!(current,None,"unknown consumed inputs cannot be certified by the tentative key");
    }

    // Admission below requires the Windows immutable-read lease authority.

    // Admission below requires the Windows immutable-read lease authority.

    #[cfg(unix)]
    #[test]
    fn astra89_a_dead_ready_child_is_not_reused_before_a_status_poll() {
        let supervisor = RuntimeSupervisor::new();
        let mut command = Command::new("sh");
        command.args(["-c", "exit 0"]);
        let (mut child, job) = codevalanche_engine_control::contained_spawn::spawn(&command).unwrap();
        child.wait().unwrap();
        {
            let mut inner = supervisor.inner.lock().unwrap();
            inner.phase = Phase::Ready;
            inner.tag = Some("expired".into());
            inner.child = Some(child);
            inner.job = Some(job);
        }
        let result = supervisor.start_prepared("expired", "Expired model", Duration::from_millis(50), |_| {
            Err(RuntimeRefusal { http_status: 503, code: "fixture_prepare_reached", message: "fresh preparation required".into() })
        });
        assert_eq!(result.unwrap_err().code, "fixture_prepare_reached");
        supervisor.stop();
    }

    #[test]
    fn prediction_idle_lease_refuses_busy_and_draining_without_waiting() {
        let leases = Arc::new(Leases::default());
        let foreground = leases.acquire();
        assert!(leases.try_acquire_idle().is_none());
        drop(foreground);
        let prediction = leases.try_acquire_idle().expect("idle admission");
        assert!(leases.try_acquire_idle().is_none());
        drop(prediction);
        leases.state.lock().unwrap().draining = true;
        assert!(leases.try_acquire_idle().is_none());
        leases.state.lock().unwrap().draining = false;
        assert!(leases.try_acquire_idle().is_some());
    }
