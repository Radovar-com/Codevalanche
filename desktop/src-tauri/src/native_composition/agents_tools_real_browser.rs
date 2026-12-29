//! Connected browser tools. The desktop selects the profile and authorizes a
//! foreground turn. Neither the provider nor a repository gets those controls.
use super::{browser, connected, RunScope};
use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_agent_runtime::runtime::AdmissionRequest;
use codevalanche_claude_permission_bridge::host::{
    ensure_private_root, BridgeHost, BridgePlan, RunOptions,
};
use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
use connected::journal::SOURCE as DATA_SOURCE;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    io::Write,
    path::Path,
    sync::Mutex,
};

const FILE_LIMIT: usize = 4 * 1024 * 1024;
const IMAGE_LIMIT: usize = 2 * 1024 * 1024;

pub(in super::super) struct Grant(String);

// The provider can still ask for a previously advertised embedded-browser
// tool after Stop. Keep the choice until the *reservation* is released, even
// though the transport grant is revoked immediately.
static CONNECTED_RUNS: Mutex<BTreeMap<String, Option<BridgePlan>>> = Mutex::new(BTreeMap::new());
pub(super) fn selected(run: &str) -> bool {
    CONNECTED_RUNS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(run)
}

/// Requests from timers, other agents, projects and background activity are
/// ineligible even if the person just armed their own next message.
pub(in super::super) fn admit(request: &AdmissionRequest, run_id: &str) -> Option<Grant> {
    let scope = &request.scope;
    if !request.by_owner
        || run_id.is_empty()
        || scope.conversation_id.is_empty()
        || super::super::missions::is_coordinator(scope)
    {
        return None;
    }
    let mut runs = CONNECTED_RUNS.lock().unwrap_or_else(|e| e.into_inner());
    if runs.contains_key(run_id) || !crate::real_browser::available(scope, run_id) {
        return None;
    }
    runs.insert(run_id.to_owned(), None);
    Some(Grant(run_id.to_owned()))
}

pub(in super::super) fn finish(run: &str) {
    crate::real_browser::finish(run);
    let plan = CONNECTED_RUNS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(run)
        .and_then(Option::take);
    drop(plan);
}

/// Codex thread/resume and thread/fork accept MCP configuration but cannot
/// amend the thread's persisted dynamicTools. Keep the ephemeral MCP route
/// under the same reservation as the grant, including across provider retries.
pub(in super::super) fn configure_codex(
    env: &super::ToolEnv,
    scope: &RunScope,
    choice: &super::ModelChoice,
    local_images: Option<bool>,
    run_id: &str,
    config: &mut Value,
) -> Option<()> {
    if crate::playlist_mode::mission_fixture_active() || !selected(run_id) {
        return Some(());
    }
    let images = local_images.unwrap_or_else(|| {
        super::computer::model_sees_images(Some(&choice.driver_id), Some(&choice.model_id))
    });
    let profile = env.user_data.as_ref()?.to_str()?.to_owned();
    let base = ensure_private_root(&HashMap::from([(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        profile,
    )]))?;
    let executable = super::bridge_path().filter(|path| path.is_file())?;
    attach_codex(
        scope,
        run_id,
        images,
        RunOptions::new(base, executable, run_id),
        config,
    )
}

fn attach_codex(
    scope: &RunScope,
    run_id: &str,
    images: bool,
    options: RunOptions,
    config: &mut Value,
) -> Option<()> {
    let mut options = options.enable(connected::ENABLED);
    if images {
        options = options.enable(connected::IMAGES);
    }
    options.server_name = connected::codex::SERVER.into();
    let offer = super::Offer {
        user_browser: Some(images),
        ..Default::default()
    };
    let handler = super::mcp_handler(
        super::ToolEnv::default(),
        None,
        scope.clone(),
        run_id.into(),
        offer,
        None,
    );
    let plan = BridgeHost::reserve().ok()?.prepare(options, handler).ok()?;
    let previous = {
        let mut runs = CONNECTED_RUNS.lock().unwrap_or_else(|e| e.into_inner());
        let slot = runs.get_mut(run_id)?;
        if !crate::real_browser::owns(&scope.workspace_id, &scope.conversation_id, run_id) {
            return None;
        }
        connected::codex::configure(&plan, config)?;
        slot.replace(plan)
    };
    drop(previous);
    Some(())
}
impl Grant {
    pub(in super::super) fn stop(&self) {
        finish(&self.0);
    }
}
impl Drop for Grant {
    fn drop(&mut self) {
        self.stop();
        CONNECTED_RUNS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

/// The answer to a call for a browser this run may not use: the embedded one
/// while the person's own was chosen, or their own once access ended.
pub(super) fn other_browser(scope: &RunScope, run_id: &str, tool: &str) -> Option<Value> {
    if !selected(run_id) {
        return None;
    }
    let owns = crate::real_browser::owns(&scope.workspace_id, &scope.conversation_id, run_id);
    if !super::family("browser", tool) && (owns || !connected::offered(tool, true)) {
        return None;
    }
    Some(codex(&json!({
        "ok": false, "error": if owns {
            "The user chose their connected browser for this turn. Use studio_user_browser MCP tools starting with browser_status."
        } else {
            "Browser unavailable for this turn. Do not retry or switch browsers. Only the user can reconnect it."
        }
    })))
}

fn failed(code: &str) -> Value {
    json!({"ok":false,"error":code})
}

/// A bounded snapshot avoids passing a local path to Chromium, or opening it
/// again after the user confirmed a different file.
struct Upload(Vec<u8>);
impl Write for Upload {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if data.len() > FILE_LIMIT - self.0.len() {
            return Err(std::io::Error::other("upload_too_large"));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn upload(root: &Path, args: &Value) -> Option<Value> {
    let path = codevalanche_projects::files::tree::readable(args["path"].as_str()?).ok()?;
    // The editor permits .env.example to be read locally. Do not export it.
    if path.to_lowercase().split('/').any(|p| {
        p.starts_with(".env")
            || p.starts_with("id_rsa")
            || p.starts_with("id_ed25519")
            || p.starts_with("id_ecdsa")
            || p.starts_with("id_dsa")
            || p.contains("private_key")
            || p.contains("private-key")
            || matches!(
                p,
                "auth.json" | "token.json" | "tokens.json" | "keys" | ".keys" | ".secrets"
            )
            || [
                ".ppk", ".der", ".gpg", ".asc", ".kdbx", ".ovpn", ".pkcs12", ".pkcs8",
            ]
            .iter()
            .any(|suffix| p.ends_with(suffix))
    }) {
        return None;
    }
    let inside = ContainedFs::open(FsGrant::new(root, GrantMode::ReadOnly).ok()?);
    let source = inside.resolve(&path, Access::Read).ok()?;
    let meta = std::fs::symlink_metadata(source).ok()?;
    if !meta.is_file() || meta.len() > FILE_LIMIT as u64 {
        return None;
    }
    let mut buffer = Upload(Vec::new());
    inside.copy_to(&path, &mut buffer).ok()?;
    if buffer
        .0
        .windows(12)
        .any(|s| s == b"PRIVATE KEY-" || s == b"ssh-ed25519 ")
    {
        return None;
    }
    let name = Path::new(&path).file_name()?.to_str()?;
    Some(json!({"ref":args["ref"], "name":name, "dataBase64":STANDARD.encode(buffer.0)}))
}

pub(super) fn execute(
    scope: &RunScope,
    run: &str,
    name: &str,
    args: &Value,
    images: bool,
    cancelled: &dyn Fn() -> bool,
) -> Value {
    let Some(action) = connected::action(name, args, images) else {
        if name == "browser_user_fill_form" && connected::review_too_large(args) {
            return failed("review_too_large");
        }
        return failed("browser_tool_arguments_invalid");
    };
    if cancelled() || !crate::real_browser::owns(&scope.workspace_id, &scope.conversation_id, run) {
        return failed("browser_not_authorized");
    }
    let args = if action == "upload_file" {
        let Some(mut file) = upload(&scope.workspace_root, args) else {
            return failed("browser_upload_refused");
        };
        for key in ["tabId", "frameId"] {
            if let Some(value) = args.get(key) {
                file[key] = value.clone();
            }
        }
        file
    } else {
        args.clone()
    };
    let answer = crate::real_browser::request(
        &scope.workspace_id,
        &scope.conversation_id,
        run,
        action,
        args,
        cancelled,
    );
    normalize(action, answer)
}

pub(crate) fn valid_image(image: &Value) -> bool {
    image["dataBase64"].as_str().is_some_and(|s| {
        s.len() <= IMAGE_LIMIT
            && STANDARD
                .decode(s)
                .is_ok_and(|bytes| match image["mimeType"].as_str() {
                    Some("image/jpeg") => {
                        bytes.starts_with(&[0xff, 0xd8, 0xff]) && bytes.ends_with(&[0xff, 0xd9])
                    }
                    Some("image/png") => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                    _ => false,
                })
    })
}

fn manual_step(answer: &Value) -> bool {
    answer["ok"] == true
        && answer["result"]["manualStepCompleted"] == true
        && answer["result"]["readAgain"] == true
}

fn normalize(action: &str, mut answer: Value) -> Value {
    if !answer["ok"].is_boolean() {
        return failed("browser_invalid_response");
    }
    if answer["ok"] != true {
        let error = answer["error"]
            .as_str()
            .filter(|s| s.len() <= 512)
            .unwrap_or("browser_error");
        return failed(error);
    }
    let image = answer["result"]
        .as_object_mut()
        .and_then(|o| o.remove("screenshot"));
    if action == "screenshot" && !manual_step(&answer) {
        let Some(image) = image else {
            return failed("browser_image_missing");
        };
        if !valid_image(&image) {
            return failed("browser_image_invalid");
        }
        answer["screenshot"] = image;
    }
    if answer["result"].to_string().len() > 1024 * 1024 {
        return failed("browser_result_too_large");
    }
    answer
}

pub(super) fn mcp(answer: &Value) -> Value {
    let mut text = answer.clone();
    if let Some(o) = text.as_object_mut() {
        o.remove("screenshot");
    }
    // Even an exception can contain site-supplied text. Mark all responses.
    let wrapped = browser::wrap_source(
        &text.to_string(),
        &format!("{:016x}", rand::random::<u64>()),
        DATA_SOURCE,
    );
    let mut content = Vec::new();
    if manual_step(answer) {
        content.push(json!({"type":"text", "text":"The user completed a manual browser step. The requested action was not repeated. Read the current page with browser_user_read_page before continuing. Do not retry the previous action."}));
    } else if answer["error"] == "review_too_large" {
        content.push(json!({"type":"text", "text":"The confirmation would exceed 64,000 characters, including field labels and destinations. Nothing was changed. Request fewer fields per confirmation without truncating values."}));
    }
    content.push(json!({"type":"text","text":wrapped}));
    if answer["ok"] == true && answer["screenshot"].is_object() {
        let image = &answer["screenshot"];
        content
            .push(json!({"type":"image","mimeType":image["mimeType"],"data":image["dataBase64"]}));
    }
    let mut result = json!({"content":content});
    if answer["ok"] != true {
        result["isError"] = json!(true);
    }
    result
}
pub(super) fn codex(answer: &Value) -> Value {
    browser::codex_from(answer, mcp(answer))
}
#[cfg(test)]
#[path = "agents_tools_real_browser_tests.rs"]
mod tests;
