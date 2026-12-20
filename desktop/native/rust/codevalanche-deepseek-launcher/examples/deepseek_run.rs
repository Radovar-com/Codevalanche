//! Disposable protocol/live probe. Production callers own their own event loop.
use codevalanche_agent_control::stop::AnsweredAtStop;
use codevalanche_deepseek_launcher::{HostedHarness, LaunchInput, LaunchPlan};
use serde_json::{json, Value};
use std::{
    io::{self, Read},
    time::{Duration, Instant},
};

struct Turn {
    events: Vec<Value>,
    start: Instant,
    cancel_after: Option<Duration>,
    decisions: std::collections::VecDeque<String>,
    stop: AnsweredAtStop,
}
impl Turn {
    fn call(
        &mut self,
        host: &mut HostedHarness,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, (String, String)> {
        let id = host
            .request(method, params, timeout)
            .map_err(|error| (error.code, error.message))?;
        let began = Instant::now();
        loop {
            if self
                .cancel_after
                .is_some_and(|after| self.start.elapsed() >= after)
            {
                self.stop.abort(true, false);
                self.events
                    .extend(host.cancel().map_err(|error| (error.code, error.message))?);
                return Err((
                    "deepseek_harness_cancelled".into(),
                    "The run was stopped.".into(),
                ));
            }
            if timeout.is_some_and(|timeout| !timeout.is_zero() && began.elapsed() >= timeout) {
                return Err((
                    format!("deepseek_harness_rpc_timeout:{method}"),
                    "The handshake did not answer before its deadline.".into(),
                ));
            }
            let batch = host
                .poll(Duration::from_millis(20))
                .map_err(|error| (error.code, error.message))?;
            let mut result = None;
            for event in batch {
                if event["kind"] == "permission" {
                    if let Some(decision) = self.decisions.pop_front() {
                        host.decide(&event["id"], &decision)
                            .map_err(|error| (error.code, error.message))?;
                    }
                }
                if event["id"] == id {
                    if event["kind"] == "result" {
                        result = Some(Ok(event["result"].clone()));
                    }
                    if event["kind"] == "error" {
                        let code = event["code"].as_str().unwrap_or("deepseek_harness_failed");
                        let code = if timeout.is_some() && code.contains("deadline") {
                            format!("deepseek_harness_rpc_timeout:{method}")
                        } else {
                            code.into()
                        };
                        result = Some(Err((code, "The ACP request failed.".into())));
                    }
                }
                self.events.push(event);
            }
            if let Some(result) = result {
                return result;
            }
            if host.closure_confirmed() {
                return Err((
                    "deepseek_harness_child_exited".into(),
                    "The child closed before answering.".into(),
                ));
            }
        }
    }
}
fn run(input: Value) -> Value {
    let fail = |code: String, message: String| json!({"ok":false,"error":{"code":code,"message":message},"events":[],"closed":false});
    let launch: LaunchInput = match serde_json::from_value(input["launch"].clone()) {
        Ok(launch) => launch,
        Err(error) => return fail("deepseek_harness_input_invalid".into(), error.to_string()),
    };
    let plan = match LaunchPlan::build(launch) {
        Ok(plan) => plan,
        Err(error) => return fail(error.code, error.message),
    };
    let workspace = plan.workspace_root.to_string_lossy().into_owned();
    let model = plan.model_tag.clone();
    let selected = plan.selected_model_id.clone();
    let run_id = input["runId"].as_str();
    let mut host = match HostedHarness::spawn(plan, run_id) {
        Ok(host) => host,
        Err(error) => return fail(error.code, error.message),
    };
    let mut turn = Turn {
        events: vec![json!({"kind":"started"})],
        start: Instant::now(),
        cancel_after: input["cancelAfterMs"].as_u64().map(Duration::from_millis),
        decisions: input["decisions"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
        stop: AnsweredAtStop::watch(false),
    };
    let timeout = Duration::from_millis(input["handshakeTimeoutMs"].as_u64().unwrap_or(120_000));
    let answer = (|| -> Result<Value, (String, String)> {
        turn.call(&mut host,"initialize",json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false}}}),Some(timeout))?;
        let session = turn.call(
            &mut host,
            "session/new",
            json!({"cwd":workspace,"mcpServers":[]}),
            Some(timeout),
        )?;
        let session_id = session["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or((
                "deepseek_harness_session_failed".into(),
                "The harness did not open a session.".into(),
            ))?;
        let prompt = input["prompt"]
            .as_str()
            .filter(|prompt| !prompt.is_empty())
            .ok_or((
                "deepseek_harness_prompt_required".into(),
                "No model-facing prompt was supplied.".into(),
            ))?;
        let answer = turn.call(
            &mut host,
            "session/prompt",
            json!({"sessionId":session_id,"prompt":[{"type":"text","text":prompt}]}),
            None,
        )?;
        let text = codevalanche_deepseek_launcher::trim_js(host.assistant_text());
        if text.is_empty() {
            return Err((
                "deepseek_harness_empty_result".into(),
                "The harness produced no assistant text.".into(),
            ));
        }
        if answer["stopReason"] == "cancelled" {
            return Err((
                "deepseek_harness_cancelled".into(),
                "The harness cancelled the turn.".into(),
            ));
        }
        let output = json!({"worktreePath":workspace,"exitCode":0,
            "diffArtifact":{"artifactId":format!("deepseek-harness:{}",run_id.unwrap_or("run")),"format":"unified_diff","content":""},
            "evidenceCount":host.permission_count(),"assistantMessage":text,
            "capabilityManifest":{"format":"codevalanche.external_agent.capability_manifest.v1","providerId":"deepseek-harness",
                "modelId":model,"selectedModelId":selected,"executedModelId":model}});
        if input["cancelAfterAnswer"] == true {
            turn.stop.abort(true, true);
            turn.events
                .extend(host.cancel().map_err(|error| (error.code, error.message))?);
        }
        Ok(output)
    })();
    let closed_before_cleanup = host.closure_confirmed();
    let cleanup = host.close();
    let answer = match cleanup {
        Ok(events) => {
            turn.events.extend(events);
            answer
        }
        Err(error) => Err((error.code, error.message)),
    };
    turn.events
        .push(json!({"kind":"exited","code":if answer.is_ok(){0}else{1}}));
    match answer {
        Ok(output) => {
            json!({"ok":true,"output":output,"events":turn.events,"closed":host.closure_confirmed(),"closedBeforeCleanup":closed_before_cleanup,"answeredAtStop":turn.stop.answered_at_stop()})
        }
        Err((code, message)) => {
            json!({"ok":false,"error":{"code":code,"message":message},"events":turn.events,"closed":host.closure_confirmed(),"closedBeforeCleanup":closed_before_cleanup})
        }
    }
}
fn main() {
    let mut text = String::new();
    let result = io::stdin()
        .read_to_string(&mut text)
        .map_err(|error| error.to_string())
        .and_then(|_| serde_json::from_str(&text).map_err(|error| error.to_string()));
    println!(
        "{}",
        match result {
            Ok(input) => run(input),
            Err(error) =>
                json!({"ok":false,"error":{"code":"input","message":error},"events":[],"closed":false}),
        }
    );
}
