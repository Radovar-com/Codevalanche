//! Observe template controls through the loaded runtime's stateless renderer.
//! No model inference, prompt persistence, or capability guess from its name.
use super::*;
const MAX_RENDER_BYTES: u64 = 128 * 1024;

pub(super) fn compare_switch(mut render: impl FnMut(bool) -> Option<String>) -> Option<bool> {
    let disabled = render(false)?;
    let enabled = render(true)?;
    let repeated = render(false)?;
    (disabled == repeated).then_some(disabled != enabled)
}

fn render(agent: &ureq::Agent, port: u16, auth: &str, tools: bool, enabled: bool) -> Option<String> {
    let tool = json!({"type":"function","function":{"name":"codevalanche_probe",
        "description":"Read-only template probe; never executed.",
        "parameters":{"type":"object","properties":{},"additionalProperties":false}}});
    let mut body = json!({"messages":[{"role":"user","content":"Codevalanche template control probe."}],
        "add_generation_prompt":true,"chat_template_kwargs":{"enable_thinking":enabled}});
    if tools {
        body["tools"] = json!([tool]);
        body["messages"].as_array_mut()?.extend([
            json!({"role":"assistant","content":"","tool_calls":[{"id":"call_probe","type":"function",
                "function":{"name":"codevalanche_probe","arguments":"{}"}}]}),
            json!({"role":"tool","tool_call_id":"call_probe","content":"Template probe result."}),
        ]);
    }
    let response = agent.post(&format!("http://127.0.0.1:{port}/apply-template"))
        .set("Authorization", auth).set("Content-Type", "application/json")
        .send_string(&body.to_string()).ok()?;
    let mut bytes = Vec::new();
    response.into_reader().take(MAX_RENDER_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_RENDER_BYTES { return None; }
    let response: Value = serde_json::from_slice(&bytes).ok()?;
    response["prompt"].as_str().map(str::to_owned)
}

pub(super) fn observe(port: u16, auth: &str) -> Value {
    let started = Instant::now();
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_millis(500)).redirects(0).build();
    let supported = (|| {
        let plain = compare_switch(|enabled| render(&agent, port, auth, false, enabled))?;
        if !plain { return Some(false); }
        compare_switch(|enabled| render(&agent, port, auth, true, enabled))
    })();
    json!({"supported":supported,"source":"native_template_renderer_v1",
        "probeMs":started.elapsed().as_millis() as u64})
}
