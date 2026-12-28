//! The reaction tool for a stored thread. Codex fixes a thread's own tools when
//! it starts, so one older than `codevalanche_react` never gets it: opening it
//! again takes no `dynamicTools`. It does take a server, and this one holds
//! that one tool. Codex tells the model only the server's name, which
//! therefore says what it is for.
use serde_json::{json, Value};

pub const SERVER: &str = "emoji_reaction_to_message";

fn key(field: &str) -> String {
    format!("mcp_servers.{SERVER}.{field}")
}
fn is_ours(name: &str) -> bool {
    name.strip_prefix("mcp_servers.").and_then(|rest| rest.strip_prefix(SERVER)).is_some_and(|rest| rest.starts_with('.'))
}
/// Adds `server` (`command`, `args`, `env`) to a `thread/resume` or `thread/fork`.
pub fn add(params: &mut Value, server: &Value) {
    if !params["config"].is_object() {
        params["config"] = json!({});
    }
    for field in ["command", "args", "env"] {
        if !server[field].is_null() {
            params["config"][key(field)] = server[field].clone();
        }
    }
    params["config"][key("default_tools_approval_mode")] = json!("approve");
}
/// Takes it out again: a thread that starts has the tool itself, and a kept
/// CLI is the same CLI whichever run's server it was opened with.
pub fn remove(params: &mut Value) {
    let Some(config) = params["config"].as_object_mut() else { return };
    config.retain(|name, _| !is_ours(name));
    if config.is_empty() {
        if let Some(params) = params.as_object_mut() {
            params.remove("config");
        }
    }
}
/// Whether this run offers the reaction tool, on its own or inside a group.
pub fn offered(tools: &[Value]) -> bool {
    let is_it = |tool: &Value| tool["name"] == "codevalanche_react";
    tools.iter().any(|tool| is_it(tool) || tool["tools"].as_array().is_some_and(|group| group.iter().any(is_it)))
}
