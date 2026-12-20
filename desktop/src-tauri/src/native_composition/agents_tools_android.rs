//! `android_device` in a native run: the Simulator pane's Android emulator,
//! offered to Codex as a dynamic tool and to Claude Code through the run's MCP
//! bridge, like the browser and preview families.
//!
//! The device is the conversation's own: the one the pane shows for it
//! (`native_route_android_device::service`). What the tool does with it is
//! `codevalanche_device_preview::android::agent`; here is the run's side:
//!
//! - offered while the pane's owner exists and the run's folder is a native
//!   mobile project, or this conversation's device runs or an agent used it;
//! - `install` and `launch` follow the run's own permission mode. A Claude
//!   Code call has already passed Claude Code's own permission prompt for an
//!   MCP tool (its ask / accept / bypass modes), so it is not asked twice. A
//!   Codex dynamic tool call never passes Codex's approvals, so it is asked on
//!   the run as a command card, which a full-access run answers by itself
//!   (`request_tool_approval`). A run on "ask" is asked, never stopped;
//! - every answer with a `result` is the device's own content (its screen, its
//!   logs) and reaches the model inside the untrusted-data envelope; a frame
//!   is an image part.
use super::agents_tools::ToolCall;
use codevalanche_agent_runtime::{runtime::RunScope, AgentContext};
use codevalanche_device_preview::android::{agent, deps::Cancel, service::Service};
use serde_json::{json, Value};
use std::sync::Arc;

pub use agent::TOOL;

/// `CODEVALANCHE_ANDROID_UNTRUSTED_DATA_SOURCE`.
pub const UNTRUSTED_SOURCE: &str = "this conversation's Android device (its screen, its logs and the apps running on it)";

fn service() -> Option<Arc<Service>> {
    crate::native_route_extensions::android_device::service()
}

/// Whether the run gets `android_device`.
pub fn offer(scope: &RunScope) -> bool {
    service().is_some_and(|service| offered_by(&service, scope))
}

pub(crate) fn offered_by(service: &Service, scope: &RunScope) -> bool {
    agent::offered(service, &scope.tenant_id, &scope.actor_id, &scope.workspace_id, &scope.conversation_id, &scope.workspace_root)
}

pub fn is_tool(name: &str) -> bool {
    name == TOOL
}

/// Who answers the approval for `install` / `launch`.
pub enum Approver<'a> {
    /// The harness asked the person already (Claude Code's MCP permission).
    Harness,
    /// Asked on the run (Codex): the card, then the person's answer.
    Run { ctx: &'a AgentContext, harness: &'a str },
}

impl Approver<'_> {
    fn approve(&self, run_id: &str, preview: &str, call: &ToolCall) -> bool {
        match self {
            Approver::Harness => true,
            Approver::Run { ctx, harness } => {
                use super::agents_tools_approvals::ToolApprovals as _;
                use codevalanche_agent_runtime::runtime::tool_approvals::ToolDecision;
                let asker = super::agents_tools_approvals::RuntimeApprovals { ctx: (*ctx).clone() };
                let approval_id = format!("native_android_{}", uuid::Uuid::new_v4());
                let root = call.workspace_root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
                let stopped = || (call.cancelled)() || super::agents_tools_approvals::run_stopped(run_id);
                asker
                    .ask(
                        run_id,
                        &approval_id,
                        "remote.execute",
                        json!({"harnessId": harness, "method": "android.device", "title": "Android", "commandPreview": preview, "cwd": root}),
                        &stopped,
                    )
                    .is_ok_and(|decision| decision != ToolDecision::Deny)
            }
        }
    }
}

/// One call: the tool's own refusals, then the device's answer `{ ok, result | error, message }`.
pub fn execute(scope: &RunScope, call: &ToolCall, approver: &Approver<'_>) -> Value {
    let Some(service) = service() else {
        return json!({"ok": false, "error": "android_tool_unavailable"});
    };
    execute_on(&service, scope, call, approver)
}

pub(crate) fn execute_on(service: &Arc<Service>, scope: &RunScope, call: &ToolCall, approver: &Approver<'_>) -> Value {
    if !offered_by(service, scope) {
        return json!({"ok": false, "error": "android_tool_unavailable"});
    }
    let parsed = match agent::parse(&call.arguments) {
        Ok(parsed) => parsed,
        Err(code) => return json!({"ok": false, "error": code}),
    };
    if call.run_id.is_empty() {
        return json!({"ok": false, "error": "android_tool_binding_missing"});
    }
    let cancel = Cancel::new();
    let cancelled = call.cancelled.clone();
    // The run's stop reaches a long start or a pending action.
    let watch = cancel.clone();
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let finished = done.clone();
    std::thread::spawn(move || {
        while !finished.load(std::sync::atomic::Ordering::SeqCst) {
            if cancelled() {
                watch.abort();
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    });
    let approve = |preview: &str| approver.approve(&call.run_id, preview, call);
    let answer = agent::execute(service, (&scope.tenant_id, &scope.actor_id, &scope.workspace_id, &scope.conversation_id), &parsed, &approve, &cancel);
    done.store(true, std::sync::atomic::Ordering::SeqCst);
    answer
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// The text part (the image replaced by a mark) and the frame, if any.
fn parts(result: &Value, id: &str) -> (String, Option<String>) {
    let image = result["result"]["image"].as_str().and_then(|url| url.strip_prefix("data:image/png;base64,")).map(str::to_owned);
    let mut shown = result.clone();
    if image.is_some() {
        shown["result"]["image"] = json!("[screenshot attached]");
    }
    let answer = serde_json::to_string(&shown).unwrap_or_default();
    let text = if truthy(result.get("result")) {
        super::agents_tools_preview::wrap_untrusted_data(UNTRUSTED_SOURCE, &answer, Some(id)).unwrap_or(answer)
    } else {
        answer
    };
    (text, image)
}

pub(crate) fn mcp_with_id(result: &Value, id: &str) -> Value {
    let (text, image) = parts(result, id);
    let mut content = vec![json!({"type": "text", "text": text})];
    if let Some(data) = image {
        content.push(json!({"type": "image", "mimeType": "image/png", "data": data}));
    }
    let mut out = json!({"content": content});
    if !truthy(result.get("ok")) {
        out["isError"] = json!(true);
    }
    out
}

pub(crate) fn codex_with_id(result: &Value, id: &str) -> Value {
    let (text, image) = parts(result, id);
    let mut items = vec![json!({"type": "inputText", "text": text})];
    if let Some(data) = image {
        items.push(json!({"type": "inputImage", "imageUrl": format!("data:image/png;base64,{data}")}));
    }
    json!({"success": result["ok"], "contentItems": items})
}

pub fn mcp(result: &Value) -> Value {
    mcp_with_id(result, &super::agents_tools_preview::untrusted_data_id())
}
pub fn codex(result: &Value) -> Value {
    codex_with_id(result, &super::agents_tools_preview::untrusted_data_id())
}

#[cfg(test)]
#[path = "agents_tools_android_tests.rs"]
mod tests;
