//! `android_device`: the Android emulator offered to a native agent run
//! (Codex `dynamicTools`, the Claude Code MCP bridge). The shell wires it to
//! the run (who asks, which conversation, how the answer is projected); what
//! the tool does with a device lives here, beside the pane it shares the
//! device with, so it runs against the same fakes as the pane.
//!
//! Every call marks the device as reached by an agent (`Scope::note_agent`):
//! the Studio opens the Simulator pane and marks its button, as the Browser
//! opens when an agent uses it. When the SDK is not installed the tool says,
//! in words, that the person installs it once from that pane: it never
//! downloads Google's packages or accepts their licences.
use super::{
    contracts::{validate_action, Failure},
    deps::Cancel,
    service::{Scope, Service},
};
use serde_json::{json, Map, Value};
use std::{path::Path, sync::Arc};

pub const TOOL: &str = "android_device";

/// The tool's actions: the device's own (`contracts::ACTIONS`) plus the lifecycle.
pub const ACTIONS: &[&str] = &["start", "stop", "status", "screenshot", "tap", "swipe", "type", "key", "rotate", "install", "launch", "logs"];
const ARGUMENTS: &[&str] = &["action", "x", "y", "x2", "y2", "duration", "text", "key", "apk", "component", "url"];

pub const SDK_MISSING: &str = "The Android SDK is not installed on this computer yet. The Simulator pane is now open in Codevalanche: ask the person to install the Android device there once (it downloads Google's official packages after they accept Google's licences). This tool never downloads or accepts anything itself. Call action \"start\" again after they finish.";
const NOT_RUNNING: &str = "This conversation's Android device is not running. Call action \"start\" first.";
const DENIED: &str = "The person did not allow this action on the Android device.";

/// What a call asks for, checked before any device is touched.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub action: String,
    /// The device action's own input (`validate_action`), for the device actions.
    pub input: Value,
}

/// The tool's own refusals: an unknown key or action, or a device action
/// `validate_action` refuses. `Err` is the code the model reads.
pub fn parse(arguments: &Map<String, Value>) -> Result<Call, &'static str> {
    if arguments.keys().any(|key| !ARGUMENTS.contains(&key.as_str())) {
        return Err("android_tool_arguments_invalid");
    }
    let action = arguments.get("action").and_then(Value::as_str).filter(|action| ACTIONS.contains(action)).ok_or("android_tool_arguments_invalid")?;
    let input = Value::Object(arguments.clone());
    if !matches!(action, "start" | "stop" | "status") {
        validate_action(&input).map_err(|error| match error.code() {
            Some("apk") => "android_tool_apk_invalid",
            _ => "android_tool_arguments_invalid",
        })?;
    } else if arguments.len() > 1 {
        return Err("android_tool_arguments_invalid");
    }
    Ok(Call { action: action.to_owned(), input })
}

/// The command a person approves for an action that runs the project's code
/// on the device (`install`, `launch`); none for the others.
pub fn approval_preview(call: &Call) -> Option<String> {
    let text = |key: &str| call.input[key].as_str().unwrap_or("").to_owned();
    match call.action.as_str() {
        "install" => Some(format!("adb install -r {}", text("apk"))),
        "launch" if !text("url").is_empty() => Some(format!("adb shell am start -a android.intent.action.VIEW -d {}", text("url"))),
        "launch" => Some(format!("adb shell am start -n {}", text("component"))),
        _ => None,
    }
}

/// Whether a run in this folder and conversation is offered the tool: a native
/// mobile project, or a conversation whose device runs or an agent already used.
pub fn offered(service: &Service, tenant: &str, user: &str, workspace_id: &str, conversation_id: &str, root: &Path) -> bool {
    service.mobile_project(root) || service.in_use(tenant, user, workspace_id, conversation_id)
}

fn refused(code: &str, message: &str) -> Value {
    json!({"ok": false, "error": code, "message": message})
}

/// A device failure in words the model can act on.
fn failed(error: &Failure) -> Value {
    let code = error.code().unwrap_or("unavailable");
    let message = match code {
        "sdk_missing" => SDK_MISSING,
        "acceleration" => "This computer cannot run the Android emulator: hardware acceleration is off. On Windows the person must turn on \"Windows Hypervisor Platform\" in Windows Features and restart. Tell them; do not retry.",
        "space" => "There is not enough free disk space for the Android device. Tell the person; do not retry.",
        "busy" => "The Android device is busy (starting, installing or stopping). Wait a few seconds, then call action \"status\".",
        "unavailable" | "transport" | "crashed" => NOT_RUNNING,
        "apk" => "The APK must be an existing .apk file inside this project, given by its path relative to the project folder.",
        "input" => "Invalid device action: take a screenshot first and use coordinates inside it.",
        "boot" | "token" | "ports" => "The Android device did not finish starting. Call action \"start\" again once; if it fails again, tell the person.",
        _ => "The Android device could not do this.",
    };
    refused(code, message)
}

fn status_result(scope: &Scope) -> Value {
    let status: Value = serde_json::from_str(&scope.status().render()).unwrap_or(Value::Null);
    json!({
        "phase": status["phase"],
        "device": status["device"],
        "error": status["error"],
        "sdkInstalled": scope.sdk_ready(),
        "mobileProject": status["mobileProject"],
    })
}

/// One call on the conversation's device: `{ ok, result }` or `{ ok: false, error, message }`.
/// `approve` asks the person (or the run's own permission mode) for `install` and `launch`.
pub fn execute(service: &Arc<Service>, binding: (&str, &str, &str, &str), call: &Call, approve: &dyn Fn(&str) -> bool, cancel: &Cancel) -> Value {
    let (tenant, user, workspace_id, conversation_id) = binding;
    let scope = match service.scope(tenant, user, workspace_id, conversation_id) {
        Ok(scope) => scope,
        Err(error) => return failed(&error),
    };
    scope.note_agent();
    match call.action.as_str() {
        "status" => json!({"ok": true, "result": status_result(&scope)}),
        "start" => {
            if !scope.sdk_ready() {
                return refused("sdk_missing", SDK_MISSING);
            }
            match scope.start(true, None) {
                Ok(()) => json!({"ok": true, "result": status_result(&scope)}),
                Err(error) => failed(&error),
            }
        }
        "stop" => {
            scope.stop();
            json!({"ok": true, "result": status_result(&scope)})
        }
        _ => {
            if scope.phase() != "running" {
                return if scope.sdk_ready() { refused("unavailable", NOT_RUNNING) } else { refused("sdk_missing", SDK_MISSING) };
            }
            if let Some(preview) = approval_preview(call) {
                if !approve(&preview) {
                    return refused("denied", DENIED);
                }
            }
            let authorize = || cancel.check();
            match scope.action(&call.input, &authorize, Some(cancel), true) {
                Ok(result) => {
                    let mut result: Value = serde_json::from_str(&result.render()).unwrap_or(Value::Null);
                    // A frame is an image the model looks at, not text it reads.
                    if let Some(data) = result.get("dataBase64").and_then(Value::as_str).map(str::to_owned) {
                        result = json!({"width": result["width"], "height": result["height"], "image": format!("data:image/png;base64,{data}")});
                    }
                    json!({"ok": true, "result": result})
                }
                Err(error) => failed(&error),
            }
        }
    }
}

#[cfg(test)]
#[path = "agent_tests.rs"]
mod tests;
