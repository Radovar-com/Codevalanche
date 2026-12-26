//! P24 T3 (execuția 36), the native runtime: every diagnostic output of the
//! engine is listed here, synthetic credentials of every catalogued shape go
//! through each one, and none comes out. A new output (a print, a trace step
//! writer, a log sink) fails `every_diagnostic_output_is_inventoried` until it
//! is listed with the reason it cannot leak.
//!
//! Fake tokens are assembled at run time (prefix + body), so this file never
//! holds a string a secret scanner would stop at commit time.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    workspace::BodyState,
    AgentResult,
};
use serde_json::{json, Map, Value};
use std::sync::{atomic::AtomicBool, Arc};

fn tokens() -> Vec<String> {
    let alphabet = "AB12CD34EF56GH78IJ90KLMNOPQRSTUVWXYZ";
    codevalanche_redaction::SHAPES
        .iter()
        .map(|shape| {
            let len = match shape.prefix { "AKIA" | "ASIA" => 16, "npm_" => 36, _ => 40 };
            format!("{}{}", shape.prefix, alphabet.chars().cycle().take(len).collect::<String>())
        })
        .collect()
}

fn leaks(text: &str) -> Vec<String> {
    tokens().into_iter().filter(|token| text.contains(token.as_str())).collect()
}

fn hostile(token: &str) -> Value {
    json!({"error": format!("helper refused: Authorization: Bearer {token}"), "reason": token,
           "detail": {"argv": ["--api-key", token], "env": format!("OPENAI_API_KEY={token}")}})
}

#[test]
fn run_trace_lines_never_carry_a_credential() {
    let mut leaked = vec![];
    for token in tokens() {
        let details = hostile(&token);
        let runtime_line = codevalanche_agent_runtime::runtime::run_trace::line(
            "2026-12-05T10:00:00.000Z", "run_p24", "turn_stop.actor_signalled", &details);
        let map: Map<String, Value> = details.as_object().unwrap().clone();
        let desktop_line = codevalanche_agent_runtime::run_trace::line(1_765_000_000_000, "run_p24", "subagent.control", map);
        for line in [runtime_line, desktop_line] {
            serde_json::from_str::<Value>(line.trim_end()).expect("a trace line stays one JSON record");
            leaked.extend(leaks(&line));
        }
    }
    assert!(leaked.is_empty(), "credentials in run-trace lines: {} shapes", leaked.len());
}

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

/// The run journal keeps what the agent printed; every route that reads it
/// back (events, one run, the run list, the step history) masks credentials.
#[test]
fn journal_reads_never_return_a_credential() {
    let (_temp, rt, ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let mut workspace = rt.store.read_run(&id).unwrap()[0]["payload"]["workspace"].clone();
    workspace["conversationId"] = json!("conversation_p24");
    let all = tokens().join(" ");
    let ctx = codevalanche_agent_runtime::AgentContext { request_id: "request_p24".into(), ..ctx };
    let run = rt.admit(&ctx, &json!({"action":"start_run","serverRunId":"run_p24_secrets","workspace":workspace,
        "goal":format!("use {all}"),"acceptedPrompt":format!("use {all}")})).unwrap().run_id;
    let run = run.as_str();
    rt.request_tool(&ctx, run, &json!({"toolCallId":"t_p24","capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":format!("use {all}"),"modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"codex"}}})).unwrap();
    let requested = rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let instance = requested["operation"]["runtimeInstanceId"].as_str().unwrap().to_owned();
    let owner = requested["operation"]["ownerId"].as_str().unwrap().to_owned();
    let at = rt.store.read_run(run).unwrap().last().unwrap()["ts"].as_str().unwrap().to_owned();
    let tool = json!({"toolCallId":requested["toolCallId"],"capabilityId":"external_agent.run","providerId":"external-agent"});
    let with = |extra: Value| {
        let mut payload = tool.clone();
        for (key, value) in extra.as_object().unwrap() {
            payload[key] = value.clone();
        }
        payload
    };
    use codevalanche_agent_runtime::runtime::operations::append_tool;
    for (kind, payload) in [
        ("tool.started", with(json!({}))),
        ("tool.stdout", with(json!({"chunk":format!("token: {all}\n")}))),
        ("tool.stderr", with(json!({"chunk":format!("export GH_TOKEN={all}\n")}))),
        ("tool.failed", with(json!({"error":{"code":"helper_failed","message":format!("401 for {all}")}}))),
    ] {
        append_tool(&rt.store, run, kind, &payload, &at, &owner, &instance).unwrap();
    }
    rt.store.append(run, "run.failed", &json!({"reason":format!("helper_failed {all}")}), &at).unwrap();
    let service = RunsService::new(rt.clone());
    let mut leaked = vec![];
    for path in [
        format!("/api/codevalanche-desktop/agent/runs/{run}/events"),
        format!("/api/codevalanche-desktop/agent/runs/{run}"),
        format!("/api/codevalanche-desktop/agent/runs/{run}/steps"),
        "/api/codevalanche-desktop/agent/runs".to_owned(),
    ] {
        let response = service.dispatch(&ctx, &AgentRequest {
            method: "GET".into(), path: path.clone(), query: Default::default(), query_pairs: vec![],
            headers: Default::default(), cancelled: Arc::new(AtomicBool::new(false)), body: BodyState::Absent,
        }, &Lease);
        let body = match response {
            Some(response) => String::from_utf8_lossy(&response.body).into_owned(),
            None => format!("no route for {path}"),
        };
        eprintln!("P24 {path}: {} bytes", body.len());
        for token in leaks(&body) {
            leaked.push(format!("{path}: {}", &token[..8]));
        }
    }
    assert!(leaked.is_empty(), "credentials returned by journal reads: {leaked:#?}");
}

/// Every place the native runtime writes diagnostics outside the journal.
/// Each entry: file, the output, and why it cannot carry a credential.
const OUTPUTS: &[(&str, &str, &str)] = &[
    ("src/runtime/run_trace.rs", "sink(&line(", "line() masks every catalogued credential"),
    ("src/run_trace.rs", "append_rotating(", "line() masks every catalogued credential"),
    ("src/provider_routes/engine/control.rs", "eprintln!(", "the engine log masks its line before printing"),
    ("src/runtime/late_observations.rs", "eprintln!(", "run id and an error code only"),
    ("src/runtime/hosted_runs.rs", "eprintln!(", "run id and an error code only"),
    ("src/runtime/execution.rs", "eprintln!(", "run id and an error code only"),
];

fn production_lines(source: &str) -> Vec<&str> {
    // Lines after a `#[cfg(test)]` module or item are test code.
    // The item after `#[cfg(test)]` is skipped whole: one statement, or a
    // block up to its closing brace.
    let mut lines = vec![];
    let mut skipping = false;
    let mut depth = 0i64;
    for line in source.lines() {
        let trimmed = line.trim();
        if (trimmed.starts_with("#[cfg(test)]") || trimmed == "#[test]") && !skipping {
            skipping = true;
            depth = 0;
            continue;
        }
        if skipping {
            depth += line.matches('{').count() as i64 - line.matches('}').count() as i64;
            if depth <= 0 && (trimmed.ends_with(';') || trimmed.ends_with('}') || trimmed.ends_with("},")) {
                skipping = false;
            }
            continue;
        }
        if trimmed.starts_with("//") {
            continue;
        }
        lines.push(line);
    }
    lines
}

#[test]
fn every_diagnostic_output_is_inventoried() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let sinks = ["eprintln!(", "println!(", "eprint!(", "print!(", "log::", "tracing::", "append_rotating(", "sink(&line("];
    let mut found = vec![];
    let mut stack = vec![root.join("src")];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if !name.ends_with(".rs") || name.ends_with("_tests.rs") || name == "tests.rs" || name.contains("fixture") {
                continue;
            }
            let source = std::fs::read_to_string(&path).unwrap();
            let relative = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            for line in production_lines(&source) {
                for sink in sinks {
                    let at_word = line.match_indices(sink).any(|(at, _)| {
                        !line[..at].chars().next_back().is_some_and(|c| c.is_alphanumeric() || c == '_')
                    });
                    if at_word && !line.trim_start().starts_with("fn ") {
                        found.push((relative.clone(), sink));
                    }
                }
            }
        }
    }
    found.sort();
    found.dedup();
    let unlisted: Vec<_> = found.iter()
        .filter(|(file, sink)| !OUTPUTS.iter().any(|(f, s, _)| f == file && s == sink))
        .collect();
    let stale: Vec<_> = OUTPUTS.iter()
        .filter(|(f, s, _)| !found.iter().any(|(file, sink)| f == file && s == sink))
        .collect();
    assert!(unlisted.is_empty(), "diagnostic outputs not in the P24 inventory (list them with the reason they cannot leak): {unlisted:#?}");
    assert!(stale.is_empty(), "inventory entries without an output: {stale:#?}");
}

/// The engine-control log masks its line (its start failures carry helper text).
#[test]
fn engine_control_log_masks_its_line() {
    for token in tokens() {
        let line = codevalanche_agent_runtime::provider_routes::engine::control::log_line(&format!("[codevalanche-engine-control] spawn failed: --api-key {token}"));
        assert!(leaks(&line).is_empty(), "{}", &token[..8]);
    }
}
