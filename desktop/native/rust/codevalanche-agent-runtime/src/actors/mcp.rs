//! Native MCP owner; the callback must call FN2 service primitives directly.
use codevalanche_claude_permission_bridge::host::{
    BridgeHost, BridgeLease, BridgePlan, RunOptions, ToolHandler,
};
use std::io;
pub struct McpOwner {
    plan: BridgePlan,
    lease: BridgeLease,
}
impl McpOwner {
    pub fn prepare(options: RunOptions, callback: ToolHandler) -> io::Result<Self> {
        let plan = BridgeHost::reserve()?.prepare(options, callback)?;
        let lease = plan.lease();
        Ok(Self { plan, lease })
    }
    pub fn config_path(&self) -> &std::path::Path {
        self.plan.config_path()
    }
    /// The stdio server definition (`command`, `args`, `env`) a client that takes
    /// its MCP servers over the wire is given.
    pub fn server(&self) -> &serde_json::Value {
        &self.plan.server
    }
    pub fn hold(&self) {
        self.lease.hold();
    }
    pub fn route_to(&self, next: Option<&McpOwner>) {
        self.lease.route(next.map(|owner| &owner.plan));
    }
    /// A CLI kept between turns calls the server it was opened with (`first`):
    /// from here its calls answer for the turn that owns `next`. The server of
    /// the turn before, in `current`, is let go.
    pub fn hand_over(first: Option<&McpOwner>, current: &mut Option<McpOwner>, next: Option<McpOwner>) {
        if let Some(first) = first {
            first.route_to(next.as_ref());
        }
        *current = next;
    }
    pub fn lease(&self) -> &BridgeLease {
        &self.lease
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::sync::Arc;

    fn owner(root: &std::path::Path, run: &'static str) -> McpOwner {
        let options = RunOptions::new(root, "tools-server".into(), run).enable("CODEVALANCHE_REACTION_TOOL_ENABLED");
        McpOwner::prepare(options, Arc::new(move |_, _| Ok(json!({"content":[{"type":"text","text":run}]})))).unwrap()
    }
    fn answers_for(owner: &McpOwner) -> Value {
        let env = &owner.server()["env"];
        let body = json!({"kind":"reactions","callId":"1","tool":"codevalanche_react","arguments":{"emoji":"like"}});
        codevalanche_claude_permission_bridge::post(env["CODEVALANCHE_PERMISSION_URL"].as_str().unwrap(), env["CODEVALANCHE_PERMISSION_TOKEN"].as_str().unwrap(), &body)
            .unwrap()["content"][0]["text"].clone()
    }

    /// The emoji goes under the message of the turn that chose it, not under
    /// the one the kept CLI was started for.
    #[test]
    fn a_kept_cli_answers_for_the_turn_that_took_it() {
        let root = tempfile::tempdir().unwrap();
        let first = owner(root.path(), "run-1");
        let mut current = None;
        assert_eq!(answers_for(&first), "run-1");
        for run in ["run-2", "run-3"] {
            McpOwner::hand_over(Some(&first), &mut current, Some(owner(root.path(), run)));
            assert_eq!(answers_for(&first), run);
        }
        McpOwner::hand_over(Some(&first), &mut current, None);
        assert_ne!(answers_for(&first), "run-3", "a turn that is over takes no more calls");
    }

    #[test]
    fn pis_extension_lives_as_long_as_its_run() {
        let root = tempfile::tempdir().unwrap();
        let owner = owner(root.path(), "run-1");
        let args = crate::pi::reactions::extension_args(&owner).unwrap();
        assert_eq!(args[0], "-e");
        let file = std::path::PathBuf::from(&args[1]);
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("codevalanche_react") && !text.contains("__CONFIG__") && !text.contains("codevalanche_suggest_task"));
        drop(owner);
        assert!(!file.exists());
    }
}
