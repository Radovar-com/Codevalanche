//! Codex persists dynamic tools at thread creation. MCP configuration instead
//! belongs to start/resume/fork, so the browser can change without replacing
//! the user's conversation or writing a provider configuration file.
use super::{ENABLED, IMAGES};
use crate::{host::BridgePlan, BridgeSession};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

pub const SERVER: &str = "studio_user_browser";
pub const FLAG: &str = "--codevalanche-user-browser-config";

/// Use the same dotted thread keys as the desktop's private plugin broker.
/// Only the path goes over the wire, never the loopback token or environment.
pub fn configure(plan: &BridgePlan, config: &mut Value) -> Option<()> {
    let fields = config.as_object_mut()?;
    let prefix = format!("mcp_servers.{SERVER}.");
    if fields
        .keys()
        .any(|key| key.starts_with(&prefix) || key == &format!("mcp_servers.{SERVER}"))
        || fields
            .get("mcp_servers")
            .is_some_and(|servers| servers.get(SERVER).is_some())
        || plan.server["env"][ENABLED] != "1"
    {
        return None;
    }
    let file = plan.config_path().to_str()?;
    let command = plan.server["command"].as_str()?;
    for (field, value) in [
        ("enabled", json!(true)),
        ("command", json!(command)),
        ("args", json!([FLAG, file])),
        ("env_vars", json!([])),
        ("tool_timeout_sec", json!(240)),
    ] {
        fields.insert(format!("{prefix}{field}"), value);
    }
    Some(())
}

/// Parse only our run-owned private file and only the four browser fields.
/// In this mode neither the inherited environment nor a second server entry
/// can enable other tool families or replace the HTTP endpoint.
pub fn session(path: &Path) -> Option<BridgeSession> {
    if !path.is_absolute()
        || path.file_name()? != "mcp.json"
        || !path
            .parent()?
            .file_name()?
            .to_str()?
            .starts_with("codevalanche-claude-permission-run-")
    {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(16_385)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 16_384 {
        return None;
    }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let env = &value["mcpServers"][SERVER]["env"];
    let url = env["CODEVALANCHE_PERMISSION_URL"].as_str()?;
    let port = url
        .strip_prefix("http://127.0.0.1:")?
        .strip_suffix("/permission")?
        .parse::<u16>()
        .ok()?;
    let token = env["CODEVALANCHE_PERMISSION_TOKEN"].as_str()?;
    if port == 0
        || url != format!("http://127.0.0.1:{port}/permission")
        || token.len() != 36
        || !token.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
        || env[ENABLED] != "1"
    {
        return None;
    }
    let mut flags = HashMap::from([
        ("CODEVALANCHE_PERMISSION_URL".to_owned(), url.to_owned()),
        ("CODEVALANCHE_PERMISSION_TOKEN".to_owned(), token.to_owned()),
        (ENABLED.to_owned(), "1".to_owned()),
    ]);
    if env[IMAGES] == "1" {
        flags.insert(IMAGES.to_owned(), "1".into());
    }
    Some(BridgeSession::new(&flags))
}
