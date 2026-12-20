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
    pub fn lease(&self) -> &BridgeLease {
        &self.lease
    }
}
