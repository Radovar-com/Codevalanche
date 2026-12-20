//! fake-engine — the hermetic synthetic backing engine for the EngineHost
//! conformance test. A real HTTP process speaking the OpenAI-compatible chat
//! wire, so `codevalanche-engine-host` is proven against a real socket, a real
//! process lifecycle and a real streaming body; only token generation is
//! synthetic.
//!
//! Args: --port N --model NAME [--token-count N] [--token-interval-ms N]
//!       [--ready-delay-ms N] [--spawn-announce-file PATH]
//!       [--fail-spawn-after-count N]
//! Routes:
//!   GET  /health              -> contract-shaped health document
//!   GET  /spawn-env           -> the CODEVALANCHE_MANAGED_ENGINE_* environment this
//!                                process ACTUALLY received at spawn, echoed as
//!                                JSON — the load-plan proof then compares what
//!                                the CHILD got against the TypeScript
//!                                contract's own projection, so it certifies
//!                                delivery rather than the host's intent
//!   POST /v1/chat/completions -> streaming SSE or buffered JSON
//!   POST /api/chat            -> same chat handler on the codevalanche-native path
//! Behaviors:
//!   prompt containing "CRASH_MID_STREAM" -> process exit(3) with no goodbye
//!   frame (halfway through a stream; before responding when buffered) — the
//!   host must DETECT the death, not infer it.
//!   prompt containing "SLOW_REPLY_MS_<n>" -> the buffered (non-stream) reply
//!   is delayed by n real milliseconds of wall time before it is written. This
//!   is the scheduling tests' clock: a request provably occupies its engine
//!   for at least n ms, so overlap and serialization are measurable facts.
//!   prompt containing "PREFILL_DELAY_MS_<n>" -> the STREAMED reply's headers
//!   go out immediately and then nothing is written for n ms. This is
//!   llama-server's prefill silence, the gap that trips a client's SSE idle
//!   timeout, and it is a different failure from a slow buffered reply.
//!   prompt containing "REASONING_TOKENS_<n>" -> n `reasoning_content`-only
//!   deltas, at the token interval, before any content. A thinking model's
//!   real shape, and the case where the upstream is BUSY while the client
//!   still hears nothing.
//!   --ready-delay-ms sleeps BEFORE binding the socket, so a host that skips
//!   its readiness gate is observably early: nothing answers during the delay.
//!   --spawn-announce-file appends a marker at PROCESS START — before the ready
//!   delay, before the bind — so even a spawned-then-immediately-killed child
//!   leaves evidence. The ABSENCE of the marker is therefore proof that no
//!   spawn ever happened, which is exactly what the load-plan refusal controls
//!   assert; appending (not overwriting) means M slots leave M lines.

use std::io::Write;
use std::time::Duration;

/// The prompt-token count this engine reports. A fixed number rather than a
/// measurement because this engine does not tokenize anything — and a distinctive
/// one, so a relay that substitutes its own idea of prompt size is caught by the
/// value rather than by its absence.
const FAKE_PROMPT_TOKENS: usize = 7;

/// The two millisecond figures this engine "measured", in llama-server's own
/// `timings` vocabulary. Distinctive constants for the same reason as the
/// prompt-token count: a relay that substitutes its own wall clock is then
/// caught by the VALUE rather than only by an absence.
/// The two counts this engine reports when it refuses an over-long prompt
/// (`EXCEED_CONTEXT_SIZE` in the body). Distinctive, so a relay that invents
/// or drops them is caught by the VALUE.
const FAKE_OVERFLOW_PROMPT_TOKENS: usize = 12_345;
const FAKE_OVERFLOW_CONTEXT: usize = 8_192;

/// The text the `SPLIT_UNICODE_CRLF` drill streams: a diacritic, an emoji and
/// a currency sign, i.e. two-, three- and four-byte code points.
const FAKE_SPLIT_UNICODE_DELTA: &str = "Știință 🧠 €";

const FAKE_PROMPT_MS: &str = "31.5";
const FAKE_PREDICTED_MS: &str = "640.25";

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|candidate| candidate == name)
        .and_then(|index| args.get(index + 1).cloned())
}

/// Milliseconds requested by a `SLOW_REPLY_MS_<n>` directive in the prompt,
/// if any: the digits immediately following the marker.
fn slow_reply_ms(body: &str) -> Option<u64> {
    directive_ms(body, "SLOW_REPLY_MS_")
}

/// Milliseconds requested by a `PREFILL_DELAY_MS_<n>` directive: the STREAMING
/// gap llama-server really has between answering the HTTP request and emitting
/// its first token.
///
/// This is not the same shape as `SLOW_REPLY_MS_`, and the difference is the
/// whole point. llama-server's streaming handler installs a chunked content
/// provider, so the 200 and the headers reach the caller IMMEDIATELY and the
/// silence that follows is prefill — tens of seconds to minutes for a harness
/// prompt on a partially offloaded 27B model. A relay that only ever met a
/// slow BUFFERED reply has never seen the failure that silence causes
/// downstream, so the drill needs a knob that reproduces it exactly.
fn prefill_delay_ms(body: &str) -> Option<u64> {
    directive_ms(body, "PREFILL_DELAY_MS_")
}

/// How many `reasoning_content`-only deltas a `REASONING_TOKENS_<n>` directive
/// asks for before any content. A thinking model's real shape.
fn reasoning_tokens(body: &str) -> Option<u64> {
    directive_ms(body, "REASONING_TOKENS_")
}

fn directive_ms(body: &str, marker: &str) -> Option<u64> {
    let start = body.find(marker)? + marker.len();
    let digits: String = body[start..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    digits.parse().ok()
}

/// LLAMA-SERVER MODE. When spawned with llama-server's argv (`--jinja` is
/// present: the host's fixed llama command always passes it), this process takes
/// llama-server's place in a managed llama launch, so the host's REAL
/// readiness, credential and receipt doors run against it:
///   - `/health` answers llama's `{"status":"ok"}`;
///   - `/props` answers the window it was launched with (`--ctx-size`, else a
///     fitted default), which the host publishes as the observed capacity;
///   - with `LLAMA_API_KEY` set, everything but `/health` demands
///     `Authorization: Bearer <key>` and answers 401 otherwise.
fn json_response(body: String) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
        .expect("static header");
    tiny_http::Response::from_string(body).with_header(header)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let port: u16 = arg_value(&args, "--port")
        .expect("--port required")
        .parse()
        .expect("port must be numeric");
    let model = arg_value(&args, "--model").expect("--model required");
    let token_count: usize = arg_value(&args, "--token-count")
        .map(|value| value.parse().expect("token-count numeric"))
        .unwrap_or(20);
    let token_interval = Duration::from_millis(
        arg_value(&args, "--token-interval-ms")
            .map(|value| value.parse().expect("token-interval numeric"))
            .unwrap_or(10),
    );

    let spawn_announce_path = arg_value(&args, "--spawn-announce-file");
    // Opt-in native-harness drill: synthesize real tool calls, never inference.
    let codex_subagent_probe_log = arg_value(&args, "--codex-subagent-probe-log");
    let native_request_probe_log = arg_value(&args, "--native-request-probe-log");
    let native_permission_probe = args.iter().any(|arg| arg == "--native-permission-probe");
    let mut permission_probe_sent = false;
    let mut probe_spawned = false;
    if let Some(path) = &spawn_announce_path {
        // FIRST observable act, before the ready delay and before the bind: any
        // spawn of this process leaves the marker, so a missing marker proves
        // no spawn happened at all. Appended so a multi-slot host leaves one
        // line per slot and the count is itself checkable.
        let mut marker = codevalanche_fs_journal::atomic::open_append(std::path::Path::new(path))
            .expect("spawn announce file must be openable");
        writeln!(marker, "SPAWNED {}", std::process::id())
            .expect("spawn announce file must be writable");
    }

    if let Some(limit) = arg_value(&args, "--fail-spawn-after-count") {
        let limit: usize = limit.parse().expect("fail-spawn-after-count numeric");
        let path = spawn_announce_path
            .as_ref()
            .expect("fail-spawn-after-count requires spawn-announce-file");
        let spawn_count = std::fs::read_to_string(path)
            .expect("spawn announce file must stay readable")
            .lines()
            .filter(|line| line.starts_with("SPAWNED "))
            .count();
        if spawn_count > limit {
            std::process::exit(9);
        }
    }

    let ready_delay = Duration::from_millis(
        arg_value(&args, "--ready-delay-ms")
            .map(|value| value.parse().expect("ready-delay numeric"))
            .unwrap_or(0),
    );
    if !ready_delay.is_zero() {
        // Deliberately BEFORE the bind: an engine that is not ready yet has no
        // socket, so only a real health answer can prove readiness.
        std::thread::sleep(ready_delay);
    }

    let llama_mode = args.iter().any(|arg| arg == "--jinja");
    let llama_context = arg_value(&args, "--ctx-size").and_then(|value| value.parse::<u64>().ok()).unwrap_or(8192);
    let llama_api_key = std::env::var("LLAMA_API_KEY").ok().filter(|key| !key.is_empty());

    let server = tiny_http::Server::http(("127.0.0.1", port)).expect("bind failed");
    // Readiness is observable, not declared: the socket is bound before this line.
    println!("READY {port}");
    let _ = std::io::stdout().flush();

    // Opt-in endurance fixture: liveness may remain healthy while generation
    // is blocked, as it does with a separate health worker in a real engine.
    let requests: Box<dyn Iterator<Item = tiny_http::Request> + '_> =
        if args.iter().any(|arg| arg == "--health-while-busy") {
            let (sender, receiver) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                for request in server.incoming_requests() {
                    if request.url() == "/health" {
                        let body = if llama_mode { "{\"status\":\"ok\"}".into() }
                            else { format!("{{\"ok\":true,\"pid\":{},\"port\":{port},\"engineName\":\"fake-engine\"}}", std::process::id()) };
                        let _ = request.respond(json_response(body));
                    } else if sender.send(request).is_err() { break; }
                }
            });
            Box::new(receiver.into_iter())
        } else {
            Box::new(server.incoming_requests())
        };
    for mut request in requests {
        let url = request.url().to_string();
        if llama_mode && url == "/health" {
            let _ = request.respond(json_response("{\"status\":\"ok\"}".to_string()));
            continue;
        }
        if let Some(key) = llama_api_key.as_deref().filter(|_| llama_mode) {
            let expected = format!("Bearer {key}");
            let authorized = request.headers().iter().any(|header| {
                header.field.equiv("Authorization") && header.value.as_str() == expected
            });
            if !authorized {
                let _ = request.respond(json_response(
                    "{\"error\":{\"code\":401,\"message\":\"Invalid API Key\",\"type\":\"authentication_error\"}}".to_string(),
                ).with_status_code(401));
                continue;
            }
        }
        if url == "/health" {
            let body = format!(
                "{{\"ok\":true,\"pid\":{},\"port\":{port},\"engineName\":\"fake-engine\"}}",
                std::process::id(),
            );
            let _ = request.respond(json_response(body));
            continue;
        }
        if llama_mode && url == "/props" {
            let _ = request.respond(json_response(format!(
                "{{\"default_generation_settings\":{{\"n_ctx\":{llama_context}}}}}"
            )));
            continue;
        }
        if url == "/spawn-env" {
            // Echo of the tuning environment this process ACTUALLY received.
            // Deliberately a PREFIX dump, not the known key names: if the host
            // projects a wrong, misspelled or extra CODEVALANCHE_MANAGED_ENGINE_*
            // name it shows up here and fails the equality against the
            // TypeScript projection. A whitelist echo would silently hide
            // exactly the mistake this route exists to catch.
            let mut entries: Vec<(String, String)> = std::env::vars()
                .filter(|(key, _)| key.starts_with("CODEVALANCHE_MANAGED_ENGINE_"))
                .collect();
            entries.sort();
            let mut env_object = serde_json::Map::new();
            for (key, value) in entries {
                env_object.insert(key, serde_json::Value::String(value));
            }
            let _ = request.respond(json_response(
                serde_json::Value::Object(env_object).to_string(),
            ));
            continue;
        }
        if url == "/env-leak-probe" {
            // Names ONLY, never values, and only of variables that are NOT part
            // of the tuning dialect. `/spawn-env` above is deliberately scoped
            // to the CODEVALANCHE_MANAGED_ENGINE_ prefix, which is exactly why it
            // could not see that the host was ALSO handing this process the
            // whole parent environment: it compared the keys it cared about and
            // never asserted the absence of the rest.
            //
            // Emitting names without values keeps a real credential out of test
            // output even when the leak is present -- the point is that the
            // variable arrived at all.
            let mut leaked: Vec<String> = std::env::vars()
                .map(|(key, _)| key)
                .filter(|key| !key.starts_with("CODEVALANCHE_MANAGED_ENGINE_"))
                .collect();
            leaked.sort();
            let payload = serde_json::json!({
                "nonDialectVariableNames": leaked,
                "totalVariableCount": std::env::vars().count(),
            });
            let _ = request.respond(json_response(payload.to_string()));
            continue;
        }
        if url != "/v1/chat/completions" && url != "/api/chat" {
            let _ = request.respond(tiny_http::Response::empty(404));
            continue;
        }
        let mut body = String::new();
        if request.as_reader().read_to_string(&mut body).is_err() {
            let _ = request.respond(tiny_http::Response::empty(400));
            continue;
        }
        if let Some(path) = &codex_subagent_probe_log {
            let parsed: serde_json::Value = serde_json::from_str(&body).expect("probe request JSON");
            let tools = parsed["tools"].as_array().cloned().unwrap_or_default();
            let tool_names: Vec<_> = tools.iter().filter_map(|tool| tool["function"]["name"].as_str()).collect();
            let child = (0..3).find(|index| parsed["messages"].as_array().into_iter().flatten().any(|message|
                message["role"] == "user" && message["content"].to_string().contains(&format!("CODEVALANCHE_CHILD_PROBE_{index}"))));
            let mut log = codevalanche_fs_journal::atomic::open_append(std::path::Path::new(path)).expect("probe log");
            writeln!(log, "{}", serde_json::json!({"model":parsed["model"],"tools":tool_names,"child":child})).unwrap();
            if !probe_spawned && child.is_none() && tool_names.contains(&"multi_agent_v1__spawn_agent") {
                probe_spawned = true;
                let calls: Vec<_> = (0..3).map(|index| serde_json::json!({
                    "index":index,"id":format!("call_local_child_{index}"),"type":"function",
                    "function":{"name":"multi_agent_v1__spawn_agent","arguments":serde_json::json!({
                        "message":format!("CODEVALANCHE_CHILD_PROBE_{index}. Reply briefly. Do not use tools."),
                        "fork_context":false
                    }).to_string()}
                })).collect();
                let delta = serde_json::json!({"choices":[{"delta":{"tool_calls":calls},"finish_reason":"tool_calls"}]});
                let mut writer = request.into_writer();
                let _ = write!(writer,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {delta}\n\ndata: [DONE]\n\n").and_then(|_| writer.flush());
                continue;
            }
        }
        if let Some(path) = &native_request_probe_log {
            // Explicit fixture-only observation; no authentication headers.
            let parsed: serde_json::Value = serde_json::from_str(&body).expect("probe request JSON");
            let mut log = codevalanche_fs_journal::atomic::open_append(std::path::Path::new(path)).expect("probe log");
            writeln!(log, "{}", serde_json::json!({"model":parsed["model"],"messages":parsed["messages"]})).unwrap();
        }
        if native_permission_probe && !permission_probe_sent && body.contains("\"stream\":true") && body.contains("CV_NATIVE_PERMISSION_PROBE") {
            permission_probe_sent = true;
            let delta = serde_json::json!({"choices":[{"delta":{"tool_calls":[{
                "index":0,"id":"call_native_permission","type":"function",
                "function":{"name":"Write","arguments":"{\"file_path\":\"denied-native-probe.txt\",\"content\":\"NATIVE_PERMISSION_PROBE\"}"}
            }]},"finish_reason":"tool_calls"}]});
            let mut writer = request.into_writer();
            let _ = write!(writer,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {delta}\n\ndata: [DONE]\n\n").and_then(|_| writer.flush());
            continue;
        }
        // F-5: llama-server's OWN typed refusal for a prompt longer than the
        // loaded window, byte-shaped as it emits it (400 +
        // `exceed_context_size_error` + the two counts). Answered before the
        // stream/buffered split because llama refuses BEFORE inference, so
        // there is no partial answer on either path.
        if let Some(delay_ms) = directive_ms(&body, "HEADER_REFUSAL_DELAY_MS_") {
            std::thread::sleep(Duration::from_millis(delay_ms));
        }
        if body.contains("TEMPLATE_JINJA_REFUSAL") {
            let _ = request.respond(json_response(
                serde_json::json!({"error":{"code":500,"message":"Jinja Exception: incompatible tool history","type":"server_error"}}).to_string()
            ).with_status_code(500));
            continue;
        }
        if body.contains("NON_TEMPLATE_OOM_REFUSAL") {
            let _ = request.respond(json_response(
                serde_json::json!({"error":{"code":500,"message":"out of memory","type":"server_error"}}).to_string()
            ).with_status_code(500));
            continue;
        }
        if body.contains("EXCEED_CONTEXT_SIZE") {
            let reply = format!(
                "{{\"error\":{{\"code\":400,\"message\":\"the request exceeds the available context size. \
                 try increasing the context size or enable context shift\",\
                 \"type\":\"exceed_context_size_error\",\
                 \"n_prompt_tokens\":{FAKE_OVERFLOW_PROMPT_TOKENS},\"n_ctx\":{FAKE_OVERFLOW_CONTEXT}}}}}",
            );
            let _ = request.respond(json_response(reply).with_status_code(400));
            continue;
        }
        let wants_stream = body.contains("\"stream\":true");
        let crash = body.contains("CRASH_MID_STREAM");
        // The OpenAI-compatible opt-in for token accounting. Honoured here
        // rather than always-on precisely so the host's attribution proof can
        // discriminate: a host that never asks for usage must be observable as
        // producing `usageSource: "absent"`, and it cannot be if the engine
        // volunteers the numbers regardless.
        let include_usage = body.contains("\"include_usage\":true");
        // The counts this engine "measured". Synthetic, like its tokens — but
        // DERIVED from the run (one completion token per emitted token) so a
        // relay that invents or drops numbers is visible as a mismatch rather
        // than agreeing with a constant by luck.
        let usage_object = format!(
            "{{\"prompt_tokens\":{},\"completion_tokens\":{token_count},\"total_tokens\":{}}}",
            FAKE_PROMPT_TOKENS,
            FAKE_PROMPT_TOKENS + token_count,
        );
        // llama-server reports what it MEASURED beside the counts, in its
        // `timings` block. Mirrored here so the control plane's telemetry
        // pass-through can be proven against a real socket and a real stream.
        let timings_object = format!(
            "{{\"prompt_n\":{},\"prompt_ms\":{FAKE_PROMPT_MS},\"predicted_n\":{token_count},\"predicted_ms\":{FAKE_PREDICTED_MS}}}",
            FAKE_PROMPT_TOKENS,
        );

        if !wants_stream {
            if crash {
                std::process::exit(3);
            }
            if let Some(delay_ms) = slow_reply_ms(&body) {
                // Real wall time, not a fake timestamp: the engine is BUSY for
                // this long, which is what the scheduler tests measure.
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
            let content = "tok ".repeat(token_count);
            // A buffered OpenAI-compatible reply carries `usage` unconditionally
            // — there is no `stream_options` on a non-streamed call, and every
            // real engine in this catalog reports it.
            let reply = format!(
                "{{\"choices\":[{{\"message\":{{\"role\":\"assistant\",\"content\":\"{}\"}}}}],\
                 \"usage\":{usage_object},\"timings\":{timings_object}}}",
                content.trim_end(),
            );
            let _ = request.respond(json_response(reply));
            continue;
        }

        // Streaming: hand-rolled SSE over the raw response writer.
        let mut writer = request.into_writer();
        let header = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
        if writer.write_all(header).is_err() {
            continue;
        }
        if body.contains("ERROR_FRAME_THEN_DONE") {
            let _ = writer.write_all(b"data: {\"error\":{\"code\":500,\"message\":\"decode failed: out of memory\",\"type\":\"server_error\"}}\n\ndata: [DONE]\n\n")
                .and_then(|_| writer.flush());
            continue;
        }
        // Mandate 14.3's adversarial transport, on a real socket: CRLF event
        // framing and ONE WRITE PER BYTE, so a read boundary lands inside a
        // multi-byte code point. A bridge that converts each read on its own,
        // or that only knows the LF-LF boundary, cannot deliver this intact.
        if body.contains("SPLIT_UNICODE_CRLF") {
            let delta = format!(
                "data: {{\"choices\":[{{\"delta\":{{\"content\":\"{FAKE_SPLIT_UNICODE_DELTA}\"}}}}]}}\r\n\r\n",
            );
            let finish = "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\r\n\r\n";
            let stream = format!("{delta}{delta}{finish}data: [DONE]\r\n\r\n");
            for byte in stream.as_bytes() {
                if writer
                    .write_all(std::slice::from_ref(byte))
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            continue;
        }
        // Prefill: the silence a real engine leaves between admitting the
        // request and its first token.
        //
        // One SSE COMMENT goes out first, and it is not decoration. llama-server
        // is reached directly, so its headers land on the facade's socket the
        // moment the task is queued; the hermetic lane reaches this process
        // THROUGH codevalanche-engine-host, which does not forward a response
        // until bytes exist to forward. Without this byte the gap would land on
        // the facade's pre-header wait — a path that already had a keep-alive —
        // instead of on the post-header read loop, which is the path the
        // 2026-09-13 turn actually died on. The comment carries no data, so the
        // SSE decoder above it sees nothing at all.
        if let Some(delay_ms) = prefill_delay_ms(&body) {
            if writer.write_all(b": prefill\n\n").and_then(|_| writer.flush()).is_err() {
                continue;
            }
            std::thread::sleep(Duration::from_millis(delay_ms));
        }
        // A REASONING-ONLY stretch, which is what a thinking model really does
        // before it says anything: `reasoning_content` deltas and no content.
        // They are bytes on the upstream socket, so a facade that keeps its
        // heartbeat on UPSTREAM silence stays quiet through them — and the
        // Responses wire carries no reasoning event, so the client hears
        // nothing at all for as long as the model thinks.
        let mut reasoning_aborted = false;
        for index in 0..reasoning_tokens(&body).unwrap_or(0) {
            std::thread::sleep(token_interval);
            let chunk = format!(
                "data: {{\"choices\":[{{\"delta\":{{\"content\":\"\",\"reasoning_content\":\"think{index} \"}}}}]}}\n\n"
            );
            if writer.write_all(chunk.as_bytes()).and_then(|_| writer.flush()).is_err() {
                reasoning_aborted = true;
                break;
            }
        }
        if reasoning_aborted {
            continue;
        }
        let mut aborted = false;
        for index in 0..token_count {
            if crash && index == token_count / 2 {
                // Mid-stream death: no goodbye frame, no flush.
                std::process::exit(3);
            }
            std::thread::sleep(token_interval);
            let chunk = format!(
                "data: {{\"choices\":[{{\"delta\":{{\"content\":\"tok{index} \"}}}}]}}\n\n"
            );
            if writer
                .write_all(chunk.as_bytes())
                .and_then(|_| writer.flush())
                .is_err()
            {
                eprintln!("ABORT {model}");
                aborted = true;
                break;
            }
        }
        if !aborted {
            if include_usage {
                // The `stream_options.include_usage` frame, in its standard
                // shape: an empty `choices` array with the run's counts, sent
                // immediately before the goodbye. A cancelled stream never
                // reaches here, which is the point — a run that was interrupted
                // has no engine-reported total.
                let usage_chunk = format!(
                    "data: {{\"choices\":[],\"usage\":{usage_object},\"timings\":{timings_object}}}\n\n"
                );
                let _ = writer
                    .write_all(usage_chunk.as_bytes())
                    .and_then(|_| writer.flush());
            }
            let _ = writer
                .write_all(b"data: [DONE]\n\n")
                .and_then(|_| writer.flush());
        }
    }
}
