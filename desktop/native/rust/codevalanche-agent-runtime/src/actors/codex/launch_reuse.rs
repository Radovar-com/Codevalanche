use super::{codex_delete_guard, CodexReuseKey, CodexRun, ThreadAction};
use serde_json::{json, Value};
use std::path::PathBuf;

impl CodexRun {
    /// The folders the person added to the project for this run. A `/compact`
    /// has no turn parameters: its folders are the thread's.
    pub fn added_folders(&self) -> Vec<PathBuf> {
        let (ThreadAction::Start(thread) | ThreadAction::Resume(thread) | ThreadAction::Fork(thread)) = &self.thread;
        let of = |params: &Value| params["runtimeWorkspaceRoots"].as_array().map(|roots| roots.iter().skip(1).filter_map(Value::as_str).map(PathBuf::from).collect());
        of(&self.turn).or_else(|| of(thread)).unwrap_or_default()
    }
    pub fn thread_params(&self) -> Value {
        match &self.thread {
            ThreadAction::Start(v) | ThreadAction::Resume(v) | ThreadAction::Fork(v) => v.clone(),
        }
    }
    pub fn reuse_key(&self) -> CodexReuseKey {
        let mut params = self.thread_params();
        if params["config"].is_object() {
            super::late_reactions::remove(&mut params);
        }
        let mut plugins = None;
        if let Some(params) = params.as_object_mut() {
            for field in [
                "threadId",
                "excludeTurns",
                "lastTurnId",
                "ephemeral",
                "model",
                "permissions",
                "approvalPolicy",
                "approvalsReviewer",
                "dynamicTools",
            ] {
                params.remove(field);
            }
            let had_config = params.contains_key("config");
            let mut config = params.remove("config").unwrap_or_else(|| json!({}));
            if let Some(fields) = config.as_object_mut() {
                // Only the private producer proof can normalize its exact
                // per-run MCP broker projection. Other configuration remains.
                plugins = self
                    .plugin
                    .as_ref()
                    .and_then(|plugin| plugin.codex_reuse_key(fields));
                // Generated elevated setup belongs to sandboxed turns; the
                // new native permission profile controls each turn's sandbox.
                if fields
                    .get("windows.sandbox")
                    .is_some_and(|value| value == "elevated")
                {
                    fields.remove("windows.sandbox");
                }
                if !fields.is_empty() {
                    params.insert("config".into(), config);
                }
            } else if had_config {
                params.insert("config".into(), config);
            }
        }
        CodexReuseKey {
            transport: serde_json::json!({"helper":self.helper,"args":self.args,"initialize":self.initialize,"threadConfig":params,"dynamicTools":self.startup.fork_fallback_tools,"deleteGuard":codex_delete_guard::workspace(self)}),
            plugins,
        }
    }
    pub fn resumed_thread(&self) -> Option<&str> {
        match &self.thread {
            ThreadAction::Resume(value) => value["threadId"].as_str().filter(|id| !id.is_empty()),
            _ => None,
        }
    }
}
