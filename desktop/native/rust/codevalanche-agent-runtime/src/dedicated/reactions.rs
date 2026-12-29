//! The app's reaction tool for OpenCode. It starts the servers of its own
//! configuration, so the run's server is named there; it holds
//! `codevalanche_react` and nothing else. What cannot be configured is left
//! out: the turn then runs without the tool.
use crate::{actors::acp_connection::MCP_SERVER_NAME as SERVER, provider_routes::env::Env};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const CONTENT: &str = "OPENCODE_CONFIG_CONTENT";

/// OpenCode reads its configuration from the run's environment. Its own rule
/// lets this one tool run without a question (it names it `<server>_<tool>`).
pub(crate) fn opencode(environment: &Env, server: &Value) -> Option<BTreeMap<String, String>> {
    let mut content: Value = serde_json::from_str(environment.get(CONTENT)?).ok()?;
    let mut command = vec![server["command"].clone()];
    command.extend(server["args"].as_array().into_iter().flatten().cloned());
    content["mcp"][SERVER] = json!({"type": "local", "command": command, "environment": server["env"], "enabled": true});
    content["permission"][format!("{SERVER}_codevalanche_react")] = json!("allow");
    Some([(CONTENT.to_owned(), content.to_string())].into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(token: &str) -> Value {
        json!({"command": "C:/app/bridge.exe", "args": ["--stdio"], "env": {"CODEVALANCHE_PERMISSION_URL": "http://127.0.0.1:1", "CODEVALANCHE_PERMISSION_TOKEN": token}})
    }

    #[test]
    fn opencode_gets_one_server_and_still_asks_about_its_own_tools() {
        let environment = Env::from([(CONTENT.to_owned(), json!({"enabled_providers":["openai"],"plugin":[],"permission":{"*":"ask"}}).to_string())]);
        let overlay = opencode(&environment, &server("t")).unwrap();
        let content: Value = serde_json::from_str(&overlay[CONTENT]).unwrap();
        assert_eq!(content["mcp"]["codevalanche_peer"], json!({"type":"local","command":["C:/app/bridge.exe","--stdio"],"environment":server("t")["env"],"enabled":true}));
        assert_eq!(content["permission"], json!({"*":"ask","codevalanche_peer_codevalanche_react":"allow"}));
        // OpenCode follows the last rule that fits.
        assert!(overlay[CONTENT].find("\"*\"").unwrap() < overlay[CONTENT].find("codevalanche_react").unwrap());
        assert_eq!(content["enabled_providers"], json!(["openai"]));
        assert_eq!(opencode(&Env::new(), &server("t")), None);
    }
}
