use super::ClaudeRun;
use serde_json::Value;
use std::path::PathBuf;

/// Private compatibility fingerprint of launch settings that cannot be reapplied
/// by a retained handoff. Native identity and credential/command leases are
/// checked independently by the run owner.
#[derive(Clone, PartialEq, Eq)]
pub struct ClaudeReuseKey(
    pub(super) Value,
    pub(super) Option<crate::runtime::plugin_launch::ClaudeHttpReuse>,
);

/// The plan is also part of ClaudeReuseKey. Apply its limit to the
/// validated child environment, never to the shared reservation.
pub(super) fn apply_tool_limit(
    options: &Value,
    model: &dyn crate::ports::ModelReservation,
    env: &mut std::collections::BTreeMap<String, String>,
) {
    if model.facts().choice.driver_id != crate::provider_routes::engine::DRIVER_ID
        || options["restrictedVoiceDialogue"] == true
    {
        return;
    }
    let Some(limit) = options["localToolOutputLimit"].as_u64() else { return };
    if let Some(current) = env.get_mut("CLAUDE_CODE_MAX_OUTPUT_TOKENS") {
        if current.parse::<u64>().is_ok_and(|reserved| limit < reserved) {
            *current = limit.to_string();
        }
    }
}

impl ClaudeRun {
    pub(super) fn resumes_session(&self) -> bool {
        self.launch_options["resume"] == true || self.launch_options["forkFrom"].is_object()
    }

    /// The folders the person added to the project for this run.
    pub fn added_folders(&self) -> Vec<PathBuf> {
        let args = self.launch_options["extraArgs"].as_array().map_or(&[][..], Vec::as_slice);
        args.windows(2).filter(|pair| pair[0] == "--add-dir").filter_map(|pair| pair[1].as_str()).map(PathBuf::from).collect()
    }
    pub fn reuse_key(&self) -> ClaudeReuseKey {
        let mut value = self.launch_options.clone();
        if let Some(object) = value.as_object_mut() {
            object.remove("resume");
            object.remove("mcpConfigPath");
            // A live MCP stdio process keeps its tools/list and cannot switch
            // catalogs when a lease is rerouted. Compare capability bits only,
            // never the private token, file name or listening address.
            if let Some(owner) = &self.mcp {
                use codevalanche_claude_permission_bridge::real_browser::{ENABLED, IMAGES};
                let flags = &owner.server()["env"];
                if flags[ENABLED] == "1" {
                    object.insert("codevalancheUserBrowserImages".into(), Value::Bool(flags[IMAGES] == "1"));
                }
            }
            // `fingerprintClaudeCliSessionLaunch`: a per-run `--mcp-config`
            // path is not compared; the plugin launch's summary is.
            if let Some(extra) = object.get_mut("extraArgs").and_then(Value::as_array_mut) {
                let mut masked = Vec::with_capacity(extra.len());
                let mut skip = false;
                for arg in extra.drain(..) {
                    if skip {
                        skip = false;
                        continue;
                    }
                    skip = arg == "--mcp-config";
                    masked.push(arg);
                }
                *extra = masked;
            }
            object.insert("plugin".into(), self.plugin.as_ref().map(|p| p.reuse.clone()).unwrap_or(Value::Null));
        }
        ClaudeReuseKey(value, self.plugin.as_ref().and_then(|plugin| plugin.claude_http.clone()))
    }
}
