//! L4b: Computer Use in native runs, as the incumbent's
//! `codevalancheDesktopComputerUseTools.ts` (the offer, what a model can see,
//! the request each tool sends, the answer the model reads),
//! `codevalancheDesktopComputerUseConversationApproval.ts` (the app and
//! risky-action questions asked in the run's conversation) and the run
//! lifecycle the providers drive (`computerUseRunLifecycle`).
//!
//! One owner of the app rules: when FN-3's runtime, FN-7 and FN-2 are all
//! native in this process, FN-7's Computer Use runtime is bound
//! (`fn7::live_collaborators`, one per profile: `fn7_host::live_computer_use`)
//! and the host executable is taken out of the sidecar's environment, so
//! Node never builds its own runtime (`claim_at_boot`). The settings route,
//! the Picture-in-Picture surface, the Activity card and the runs then all
//! reach that one runtime.
use super::agents_owners_computer::{registry, NativeSessionInput};
use super::agents_tools_approvals::ToolApprovals;
use codevalanche_agent_runtime::{ports::ModelChoice, runtime::tool_approvals::ToolDecision};
use codevalanche_desktop_domain_api::computer_use::{self as cu, protocol as wire};
use codevalanche_projects::fs::json_stringify;
use serde_json::{json, Map, Value};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};

/// `CODEVALANCHE_COMPUTER_USE_UNTRUSTED_DATA_SOURCE`.
pub const UNTRUSTED_SOURCE: &str = "the application windows Computer Use observes (application names, window titles and accessibility text; the screenshot is window content too)";
/// `COMPUTER_USE_FOREIGN_RESPONSE_TYPES`.
const FOREIGN: &[&str] = &["apps", "windows", "session_started", "observation", "action_completed"];
/// `CODEVALANCHE_COMPUTER_USE_APPROVAL_METHOD`, `..._RISKY_ACTION_METHOD`.
pub const APP_METHOD: &str = "computer_use.app_access";
pub const RISKY_METHOD: &str = "computer_use.risky_action";

static OWNED: AtomicBool = AtomicBool::new(false);
static PROFILE: OnceLock<PathBuf> = OnceLock::new();

/// Whether this process takes Computer Use from Node: FN-3's runtime is
/// composed (the runs are native), FN-7 is native (its runtime and route),
/// FN-2 serves the settings it reads its switch from and Node would have had
/// a host (on Windows and macOS FN-7 runs that host in process). Then the host
/// executable leaves the sidecar's environment: Node's
/// `resolveCodevalancheDesktopComputerUseRuntimeConfig` finds none and never
/// builds a second owner of the app rules.
pub fn claim_at_boot(values: &mut BTreeMap<String, String>) -> bool {
    let fn7 = values.get(super::fn7::FLAG).map(String::as_str) == Some("1");
    let fn2 = crate::proxy::http_ingress::enabled(
        values.get(crate::native_route_extensions::ai_connections::FLAG).map(String::as_str),
    );
    let profile = values
        .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .map(|dir| PathBuf::from(dir.trim()))
        .filter(|dir| dir.is_absolute());
    // Node's `hostAvailable`: the host it would have run, resolved (and,
    // packaged, verified) exactly as `resolveCodevalancheDesktopComputerUseRuntimeConfig`.
    let cwd = std::env::current_dir().unwrap_or_default();
    let host = super::agents_owners_computer::resolve_host(values, &cwd, cfg!(windows)).is_some();
    let (true, true, true, Some(profile)) = (fn7, fn2, host, profile) else {
        return false;
    };
    let _ = PROFILE.set(profile);
    OWNED.store(true, Ordering::Release);
    values.remove(super::agents_owners_computer::HOST_ENV);
    true
}
pub fn owned() -> bool {
    OWNED.load(Ordering::Acquire)
}
/// The one runtime, while a route table holds it.
pub fn runtime() -> Option<Arc<cu::ComputerUseRuntime>> {
    if !owned() {
        return None;
    }
    crate::fn7_host::live_computer_use(PROFILE.get()?)
}
/// What FN-7 binds its runtime with, only while this process owns it.
pub fn ports() -> Option<crate::fn7_host::ComputerUsePorts> {
    owned().then(|| crate::fn7_host::ComputerUsePorts { activity: Arc::new(Activity), journal: Arc::new(LogJournal) })
}

/// `createComputerUseRunLog`'s sink: the app log, categories and outcomes only.
struct LogJournal;
impl cu::RunJournal for LogJournal {
    fn record(&self, run_id: &str, event: &str, fields: BTreeMap<String, String>) {
        let mut details: Map<String, Value> = fields.into_iter().map(|(k, v)| (k, json!(v))).collect();
        details.insert("runId".into(), json!(run_id));
        crate::logging::info(event, Some(Value::Object(details)));
    }
}

/// `projectComputerUseWorkspaceActivity` onto the workspace session registry
/// the Activity card reads.
struct Activity;
fn tier(tier: wire::ControlTier) -> &'static str {
    match tier {
        wire::ControlTier::Full => "full",
        wire::ControlTier::ViewOnly => "view_only",
        wire::ControlTier::ClickOnly => "click_only",
        wire::ControlTier::Denied => "denied",
    }
}
fn error_code(code: wire::ComputerUseErrorCode) -> String {
    serde_json::to_value(code).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}
impl cu::WorkspaceActivity for Activity {
    fn record(&self, record: cu::ActivityRecord) {
        let session = record.session_id.clone().unwrap_or_else(|| format!("pending-{}", record.run_id));
        let failure = record.failure.map(error_code);
        let pending = record.pending_decision.as_ref().map(|question| {
            (if question.risky_action.is_some() { "risky_action" } else { "app_access" }, question.nonce.clone())
        });
        let _ = registry().record_native(NativeSessionInput {
            workspace_id: &record.workspace_id,
            session_id: &session,
            status: &record.status,
            app_id: record.app_id.as_deref().unwrap_or("unknown-app"),
            app_display_name: record.app_display_name.as_deref().unwrap_or("Application approval"),
            control_tier: record.control_tier.map(tier).unwrap_or("full"),
            target_id: record.target_id.as_deref(),
            target_title: record.target_title.as_deref(),
            action: None,
            // A native run always carries its conversation approver.
            pending_decision: pending.as_ref().map(|(kind, nonce)| (*kind, nonce.as_str(), true)),
            failure: failure.as_deref(),
            now_ms: super::agents_owners_computer::now_ms(),
        });
    }
    fn settle(&self, workspace_id: &str, nonce: &str, decision: cu::ApprovalDecision) -> cu::Result<()> {
        let decision = match decision {
            cu::ApprovalDecision::AllowOnce => codevalanche_agent_runtime::workspace::ports::ComputerDecision::AllowOnce,
            cu::ApprovalDecision::AllowAlways => codevalanche_agent_runtime::workspace::ports::ComputerDecision::AllowAlways,
            cu::ApprovalDecision::Deny => codevalanche_agent_runtime::workspace::ports::ComputerDecision::Deny,
        };
        registry()
            .settle(workspace_id, nonce, decision, super::agents_owners_computer::now_ms())
            .map(|_| ())
            .map_err(|code| cu::error(wire::ComputerUseErrorCode::Interrupted, code))
    }
}

/// `codevalancheComputerUseModelSeesImages`: fail closed, by model family.
pub fn model_sees_images(driver_id: Option<&str>, model_id: Option<&str>) -> bool {
    let driver = js_trim(driver_id.unwrap_or("")).to_lowercase();
    let model = js_trim(model_id.unwrap_or("")).to_lowercase();
    let names_vision = names_vision(&model) || qwen_vl(&model);
    match driver.as_str() {
        "anthropic-cli" | "anthropic" | "gemini" => true,
        "codex" | "openai" => {
            if model.is_empty() {
                return true;
            }
            let old = ["gpt-3.5", "text-", "davinci", "babbage", "o1-mini", "o3-mini", "gpt-oss"].iter().any(|p| model.starts_with(p));
            !(old || ["embedding", "whisper", "tts", "audio"].iter().any(|w| model.contains(w)))
        }
        "grok" => names_vision || (model.contains("grok-4") && !model.contains("code")),
        "meta" => names_vision || model.contains("llama-4"),
        "zai" | "zai-plan" => names_vision || glm_vision(&model),
        "moonshot" | "lmstudio" | "openai-compatible-local" => names_vision,
        _ => false,
    }
}
/// `/(?:^|[-_./:])(?:vl|vision|llava|pixtral|moondream|minicpm-v|internvl)(?:$|[-_./:\d])/u`.
fn names_vision(model: &str) -> bool {
    const WORDS: &[&str] = &["vl", "vision", "llava", "pixtral", "moondream", "minicpm-v", "internvl"];
    let bytes = model.as_bytes();
    let boundary = |b: u8| matches!(b, b'-' | b'_' | b'.' | b'/' | b':');
    (0..=bytes.len()).any(|at| {
        (at == 0 || boundary(bytes[at - 1]))
            && WORDS.iter().any(|word| {
                model[at..].starts_with(word)
                    && bytes.get(at + word.len()).is_none_or(|b| boundary(*b) || b.is_ascii_digit())
            })
    })
}
/// `/qwen[\d.]*-?vl/u`.
fn qwen_vl(model: &str) -> bool {
    model.match_indices("qwen").any(|(at, _)| {
        let rest = model[at + 4..].trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
        rest.strip_prefix('-').unwrap_or(rest).starts_with("vl")
    })
}
/// `/glm-[\d.]+v/u`.
fn glm_vision(model: &str) -> bool {
    model.match_indices("glm-").any(|(at, _)| {
        let rest = &model[at + 4..];
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.').len();
        digits > 0 && rest[digits..].starts_with('v')
    })
}

/// `resolveCodevalancheComputerUseToolOffer` (no first-party computer tool is
/// ever reported by the harnesses Codevalanche runs): `(offered, reason)`.
pub fn resolve_offer(host_available: bool, feature_enabled: bool, sees_images: bool) -> (bool, &'static str) {
    if !host_available {
        (false, "host_unavailable")
    } else if !feature_enabled {
        (false, "switched_off")
    } else if !sees_images {
        (false, "model_cannot_see_images")
    } else {
        (true, "offered")
    }
}
/// Whether this run is offered the tools (`CU-1`): the runtime is here,
/// Computer Use is switched on and the run's model reads screenshots.
pub fn offered(choice: Option<&ModelChoice>) -> bool {
    offered_with_images(choice, None)
}

pub(super) fn offered_with_images(choice: Option<&ModelChoice>, images: Option<bool>) -> bool {
    let host = runtime();
    let enabled = host.as_ref().is_some_and(|runtime| runtime.read_enabled());
    let sees = choice.is_some_and(|choice| images.unwrap_or_else(||
        model_sees_images(Some(&choice.driver_id), Some(&choice.model_id))));
    resolve_offer(host.is_some(), enabled, sees).0
}

/// `listCodevalancheComputerUseClaudeAllowedToolNames`.
pub fn claude_allowed(names: impl Iterator<Item = String>) -> Vec<String> {
    names.map(|name| format!("mcp__codevalanche_permission__{name}")).collect()
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}
fn units(value: &str) -> usize {
    value.encode_utf16().count()
}
fn js_slice(value: &str, max: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}

type Checked<T> = Result<T, String>;
fn invalid(label: &str) -> String {
    format!("computer_use_{label}_invalid")
}
/// `requiredText`.
fn required_text(value: Option<&Value>, label: &str, max: usize) -> Checked<Value> {
    match value {
        Some(Value::String(text)) if !js_trim(text).is_empty() && units(text) <= max => Ok(json!(text)),
        _ => Err(invalid(label)),
    }
}
/// `optionalText`.
fn optional_text(value: Option<&Value>, label: &str) -> Checked<Value> {
    match value {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(Value::String(text)) if text.is_empty() => Ok(Value::Null),
        other => required_text(other, label, 256),
    }
}
/// `requiredNumber`.
fn required_number(value: Option<&Value>, label: &str) -> Checked<Value> {
    match value {
        Some(number @ Value::Number(_)) => Ok(number.clone()),
        _ => Err(invalid(label)),
    }
}
/// `Number.isSafeInteger(value)`.
fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}
fn bounded_required_integer(value: Option<&Value>, min: i64, max: i64, label: &str) -> Checked<Value> {
    match value.and_then(safe_integer) {
        Some(n) if (min..=max).contains(&n) => Ok(json!(n)),
        _ => Err(invalid(label)),
    }
}
fn bounded_integer(value: Option<&Value>, min: i64, max: i64, fallback: i64) -> Checked<Value> {
    let Some(value) = value else {
        return Ok(json!(fallback));
    };
    match safe_integer(value) {
        Some(n) if (min..=max).contains(&n) => Ok(json!(n)),
        _ => Err("computer_use_integer_invalid".into()),
    }
}
fn bounded_string(value: Option<&Value>, label: &str, max: usize) -> Checked<Value> {
    match value {
        Some(Value::String(text)) if units(text) <= max => Ok(json!(text)),
        _ => Err(invalid(label)),
    }
}
fn required_text_list(value: Option<&Value>, label: &str) -> Checked<Value> {
    let Some(Value::Array(items)) = value.filter(|v| v.as_array().is_some_and(|a| (1..=16).contains(&a.len()))) else {
        return Err(invalid(label));
    };
    items.iter().map(|item| required_text(Some(item), label, 64)).collect::<Checked<Vec<_>>>().map(Value::Array)
}
fn enum_value(value: Option<&Value>, allowed: &[&str], fallback: &str) -> Checked<Value> {
    match value {
        None => Ok(json!(fallback)),
        Some(Value::String(text)) if allowed.contains(&text.as_str()) => Ok(json!(text)),
        _ => Err("computer_use_enum_invalid".into()),
    }
}

/// `buildNativeRequest`, checks in the incumbent's evaluation order (an
/// action's own fields before the session it names).
pub fn build_request(tool: &str, args: &Map<String, Value>, new_id: &dyn Fn() -> String) -> Checked<Value> {
    let arg = |key: &str| args.get(key);
    let action = |fields: Value| -> Checked<Value> {
        Ok(json!({
            "type": "act",
            "sessionId": required_text(arg("sessionId"), "sessionId", 256)?,
            "targetId": required_text(arg("targetId"), "targetId", 256)?,
            "observationId": required_text(arg("observationId"), "observationId", 256)?,
            "actions": [fields],
        }))
    };
    // `then` follows every action tool; form fields add theirs after `more`.
    let action = |fields: Value| -> Checked<Value> {
        let mut request = action(fields)?;
        if tool != "computer_set_value" {
            follow_steps(&mut request, arg("then"))?;
        }
        Ok(request)
    };
    Ok(match tool {
        "computer_list_apps" => json!({"type":"list_apps"}),
        "computer_list_windows" => json!({"type":"list_windows","appId":optional_text(arg("appId"), "appId")?}),
        "computer_launch_app" => {
            let name = optional_text(arg("name"), "name")?;
            if !name.is_null() {
                json!({"type":"open_app","name":name})
            } else {
                json!({"type":"launch_app","appId":required_text(arg("appId"), "appId", 256)?})
            }
        }
        "computer_begin_session" => {
            let app = required_text(arg("appId"), "appId", 256)?;
            let window = required_text(arg("windowId"), "windowId", 256)?;
            json!({"type":"begin_session","appId":app,"windowId":window,"grantId":format!("computer-use-grant-{}", new_id())})
        }
        "computer_observe" => json!({
            "type": "observe",
            "sessionId": required_text(arg("sessionId"), "sessionId", 256)?,
            "includeScreenshot": arg("includeScreenshot") != Some(&json!(false)),
            "includeAccessibility": arg("includeAccessibility") != Some(&json!(false)),
        }),
        "computer_click" => {
            let x = required_number(arg("x"), "x")?;
            let y = required_number(arg("y"), "y")?;
            let button = enum_value(arg("button"), &["left", "right", "middle"], "left")?;
            let count = bounded_integer(arg("count"), 1, 3, 1)?;
            action(json!({"type":"click","x":x,"y":y,"button":button,"count":count}))?
        }
        "computer_type" => {
            let text = required_text(arg("text"), "text", 100_000)?;
            action(json!({"type":"type","text":text}))?
        }
        "computer_press" => {
            let keys = required_text_list(arg("keys"), "keys")?;
            action(json!({"type":"press","keys":keys}))?
        }
        "computer_scroll" => {
            let x = required_number(arg("x"), "x")?;
            let y = required_number(arg("y"), "y")?;
            let dx = required_number(arg("deltaX"), "deltaX")?;
            let dy = required_number(arg("deltaY"), "deltaY")?;
            action(json!({"type":"scroll","x":x,"y":y,"deltaX":dx,"deltaY":dy}))?
        }
        "computer_drag" => {
            let fx = required_number(arg("fromX"), "fromX")?;
            let fy = required_number(arg("fromY"), "fromY")?;
            let tx = required_number(arg("toX"), "toX")?;
            let ty = required_number(arg("toY"), "toY")?;
            action(json!({"type":"drag","fromX":fx,"fromY":fy,"toX":tx,"toY":ty}))?
        }
        "computer_invoke" => {
            let index = bounded_required_integer(arg("elementIndex"), 1, 10_000, "elementIndex")?;
            action(json!({"type":"invoke","elementIndex":index}))?
        }
        "computer_set_value" => {
            let index = bounded_required_integer(arg("elementIndex"), 1, 10_000, "elementIndex")?;
            let value = bounded_string(arg("value"), "value", 100_000)?;
            let mut request = action(json!({"type":"set_value","elementIndex":index,"value":value}))?;
            if let Some(more) = arg("more") {
                append_form_fields(&mut request, more)?;
            }
            follow_steps(&mut request, arg("then"))?;
            request
        }
        // Internal: the keyboard steps of a begin_session, never offered to a model.
        "computer_steps" => {
            let mut request = json!({
                "type": "act",
                "sessionId": required_text(arg("sessionId"), "sessionId", 256)?,
                "targetId": required_text(arg("targetId"), "targetId", 256)?,
                "observationId": required_text(arg("observationId"), "observationId", 256)?,
                "actions": [],
            });
            follow_steps(&mut request, arg("then"))?;
            request
        }
        "computer_stop" => json!({"type":"stop_session","sessionId":required_text(arg("sessionId"), "sessionId", 256)?,"reason":"agent_requested"}),
        _ => return Err("computer_use_tool_invalid".into()),
    })
}

// Validate the full batch before the runtime sees any write. The model
// cannot introduce another action kind, target, key or submission here.
fn append_form_fields(request: &mut Value, more: &Value) -> Checked<()> {
    let fields = more.as_array().filter(|v| (1..=15).contains(&v.len())).ok_or_else(|| invalid("more"))?;
    let actions = request["actions"].as_array_mut().ok_or_else(|| invalid("more"))?;
    for field in fields {
        if field.as_object().is_none_or(|obj| obj.len() != 2) {
            return Err(invalid("more"));
        }
        let index = bounded_required_integer(field.get("elementIndex"), 1, 10_000, "elementIndex")?;
        let value = bounded_string(field.get("value"), "value", 100_000)?;
        actions.push(json!({"type":"set_value","elementIndex":index,"value":value}));
    }
    let mut indices = HashSet::new();
    let mut bytes = 0;
    for action in actions {
        let value = action["value"].as_str().ok_or_else(|| invalid("value"))?;
        bytes += value.len();
        if bytes > 100_000 || value.contains(['\r', '\n', '\t', '\0']) || !indices.insert(action["elementIndex"].as_i64()) {
            return Err(invalid("more"));
        }
    }
    Ok(())
}

/// `then`: more steps in the same host batch (`followSteps` in the TS tools).
/// Each step is still classified against the frame the model saw, so only
/// shapes where that frame still describes every step are accepted: an
/// invoke only after form fields, never after a keystroke; a key that submits
/// or deletes only last, after typed text, form fields and at most one leading
/// click (whose own check judged the element it focuses), so no other key
/// moved the focus it is judged by. Typed text is not classified (as for a
/// single computer_type).
fn follow_steps(request: &mut Value, steps: Option<&Value>) -> Checked<()> {
    let Some(steps) = steps else { return Ok(()) };
    let actions = request["actions"].as_array_mut().ok_or_else(|| THEN_INVALID.to_owned())?;
    let steps = steps.as_array().filter(|s| !s.is_empty() && actions.len() + s.len() <= 16).ok_or_else(|| THEN_INVALID.to_owned())?;
    for step in steps {
        let item = step.as_object().filter(|o| o.len() == 1).ok_or_else(|| THEN_INVALID.to_owned())?;
        let (key, value) = item.iter().next().ok_or_else(|| THEN_INVALID.to_owned())?;
        actions.push(match key.as_str() {
            "text" => json!({"type":"type","text":required_text(Some(value), "text", 100_000)?}),
            "keys" => json!({"type":"press","keys":required_text_list(Some(value), "keys")?}),
            "invoke" if !actions.is_empty() && actions.iter().all(|a| a["type"] == "set_value") => {
                json!({"type":"invoke","elementIndex":bounded_required_integer(Some(value), 1, 10_000, "elementIndex")?})
            }
            _ => return Err(THEN_INVALID.to_owned()),
        });
    }
    check_batch_shape(actions)
}

/// The model reads this and can fix the batch in its next call (same words as the TS tools).
const THEN_INVALID: &str = "computer_use_then_invalid: omit then and finish to inspect. Supply one of text, keys or invoke per step. Enter, Space, Backspace or Delete only last after text or one left click. Invoke only after set_value fields. For Notepad lines type one line per call, then Enter; set_value replaces the whole document.";
const POINTER: [&str; 4] = ["click", "drag", "scroll", "invoke"];

pub fn check_batch_shape(actions: &[Value]) -> Checked<()> {
    let pointer = |a: &Value| POINTER.iter().any(|p| a["type"] == *p);
    for (index, action) in actions.iter().enumerate() {
        let submits = if action["type"] == "press" {
            let keys = action["keys"].as_array().ok_or_else(|| THEN_INVALID.to_owned())?;
            wire::chord_submits(keys.iter().map(|k| k.as_str().unwrap_or("")))
                .ok_or_else(|| THEN_INVALID.to_owned())?
        } else {
            false
        };
        let typed_only = actions[..index].iter().enumerate().all(|(i, a)| {
            a["type"] == "type" || a["type"] == "set_value"
                || (i == 0 && a["type"] == "click" && a["count"] == 1 && a["button"] == "left")
        });
        if submits && (!typed_only || index != actions.len() - 1) {
            return Err(THEN_INVALID.to_owned());
        }
        if pointer(action) && actions[..index].iter().any(|a| a["type"] == "type" || a["type"] == "press" || pointer(a)) {
            return Err(THEN_INVALID.to_owned());
        }
    }
    Ok(())
}

/// The envelope `executeCodevalancheComputerUseTool` hands its host.
pub fn envelope(run_id: &str, turn_id: &str, tool: &str, args: &Map<String, Value>, new_id: &dyn Fn() -> String) -> Checked<Value> {
    let request_id = format!("computer-use-tool-{}", new_id());
    let run = required_text(Some(&json!(run_id)), "runId", 256)?;
    let turn = required_text(Some(&json!(turn_id)), "turnId", 256)?;
    let request = build_request(tool, args, new_id)?;
    Ok(json!({"protocolVersion":wire::PROTOCOL_VERSION,"requestId":request_id,"runId":run,"turnId":turn,"request":request}))
}

/// CU2-24n: a `begin_session` of a run in Full access says so to the host.
pub fn mark_full_access(envelope: &mut Value, full_access: bool) {
    if full_access && envelope["request"]["type"] == "begin_session" {
        envelope["request"]["fullAccess"] = json!(true);
    }
}

/// The answer to a call cancelled before it reached the host.
pub fn cancelled_answer(request_id: &str) -> Value {
    json!({"protocolVersion":wire::PROTOCOL_VERSION,"requestId":request_id,"response":{"type":"error","error":{"code":"interrupted","message":"Computer Use was cancelled before dispatch.","retryable":false}}})
}

/// `honorObservationChoices`.
pub fn honor_observation_choices(mut answer: Value, tool: &str, args: &Map<String, Value>) -> Value {
    if tool != "computer_observe" || answer["response"]["type"] != "observation" {
        return answer;
    }
    let drop_screenshot = args.get("includeScreenshot") == Some(&json!(false));
    let drop_accessibility = args.get("includeAccessibility") == Some(&json!(false));
    if drop_screenshot {
        answer["response"]["observation"]["screenshot"] = Value::Null;
    }
    if drop_accessibility {
        answer["response"]["observation"]["accessibility"] = Value::Null;
    }
    answer
}

// Same automatic caption as frameAccessibility. Only shorten a copy for
// the provider. The risk evaluator and manual observation keep the full tree.
fn frame_accessibility(response: &Value) -> Value {
    let observation = &response["observation"];
    let mut ax = observation["accessibility"].clone();
    if observation["screenshot"].is_null()
        || (response["type"] == "observation" && response["sessionId"].is_null())
    {
        return ax;
    }
    let Some(tree) = ax["tree"].as_str() else { return ax };
    if tree.len() < 2500 || !tree.trim_start().starts_with("control=5") {
        return ax;
    }
    let mut fields = Vec::new();
    let mut actions = Vec::new();
    let mut labels = Vec::new();
    for line in tree.split('\n').map(str::trim_start) {
        let named = !line.contains("name=\"\"");
        match line.get(8..13) {
            Some("50004" | "50007" | "50030") => fields.push(line),
            Some("50000" | "50011" | "50013") if named && enabled_with_box(line) => actions.push(line),
            Some("50000" | "50020") if named => labels.push(line),
            _ => {}
        }
    }
    if !fields.is_empty() || !actions.is_empty() || !labels.is_empty() {
        let short = fields.into_iter().chain(actions).chain(labels).take(40).collect::<Vec<_>>().join("\n");
        ax["tree"] = Value::String(short);
    }
    ax
}

/// The host writes `name={:?} enabled=.. box=.. [index=N]`; only the quoted
/// name is untrusted. Its quotes are escaped, and nothing after it is quoted,
/// so the last `" enabled=` is the host's own (same rule as the TS tools).
fn enabled_with_box(line: &str) -> bool {
    line.rfind("\" enabled=").is_some_and(|at| line[at + 1..].starts_with(" enabled=true box="))
}

/// `projectDurableCodevalancheComputerUseObservation` plus the
/// accessibility the model reads.
fn observation_text(response: &Value) -> Value {
    let observation = &response["observation"];
    let shot = &observation["screenshot"];
    let screenshot = if shot.is_object() {
        json!({"id":shot["id"],"mimeType":shot["mimeType"],"width":shot["width"],"height":shot["height"],"originX":shot["originX"],"originY":shot["originY"],"scaleFactor":shot["scaleFactor"]})
    } else {
        Value::Null
    };
    let mut result = json!({"type":response["type"]});
    for key in ["sessionId", "sessionEnded"] {
        if let Some(value) = response.get(key) {
            result[key] = value.clone();
        }
    }
    result["observation"] = json!({"id":observation["id"],"targetId":observation["targetId"],"capturedAtMs":observation["capturedAtMs"],"screenshot":screenshot,"accessibilityAvailable":!observation["accessibility"].is_null(),"accessibility":frame_accessibility(response)});
    result
}
/// A native error that carries only its short code leaves the model without
/// the one thing it needs: earlier effects may already have happened. This is
/// read by the model, never shown as a promise that nothing was pressed.
const LOOK_AGAIN: &str = "The outcome is not confirmed. Observe the window again, in a new session if this one ended, before repeating anything.";
fn with_advice(response: &Value) -> Value {
    let error = &response["error"];
    let uncertain = matches!(error["code"].as_str(), Some("unavailable" | "interrupted" | "input_failed" | "capture_failed"))
        && error["message"].as_str().is_some_and(|message| message.starts_with("computer_use_"));
    let mut response = response.clone();
    if uncertain {
        response["error"]["advice"] = json!(LOOK_AGAIN);
    }
    response
}
/// `responseText`.
pub fn response_text(answer: &Value, untrusted_id: Option<&str>) -> String {
    let response = &answer["response"];
    let kind = response["type"].as_str().unwrap_or("");
    let text = if matches!(kind, "observation" | "action_completed") {
        json_stringify(&observation_text(response), false)
    } else {
        json_stringify(&with_advice(response), false)
    };
    if FOREIGN.contains(&kind) {
        super::agents_tools_preview::wrap_untrusted_data(UNTRUSTED_SOURCE, &text, untrusted_id).unwrap_or(text)
    } else {
        text
    }
}
fn screenshot(answer: &Value) -> Option<&Value> {
    let response = &answer["response"];
    matches!(response["type"].as_str(), Some("observation" | "action_completed"))
        .then(|| &response["observation"]["screenshot"])
        .filter(|shot| shot.is_object())
}
/// `projectCodevalancheComputerUseCodexResult`.
pub fn codex(answer: &Value, untrusted_id: Option<&str>) -> Value {
    let mut items = vec![json!({"type":"inputText","text":response_text(answer, untrusted_id)})];
    if let Some(shot) = screenshot(answer) {
        items.push(json!({"type":"inputImage","imageUrl":format!("data:{};base64,{}", shot["mimeType"].as_str().unwrap_or(""), shot["dataBase64"].as_str().unwrap_or(""))}));
    }
    json!({"contentItems":items,"success":answer["response"]["type"] != "error"})
}
/// `projectCodevalancheComputerUseMcpResult`.
pub fn mcp(answer: &Value, untrusted_id: Option<&str>) -> Value {
    let mut content = vec![json!({"type":"text","text":response_text(answer, untrusted_id)})];
    if let Some(shot) = screenshot(answer) {
        content.push(json!({"type":"image","data":shot["dataBase64"],"mimeType":shot["mimeType"]}));
    }
    let mut result = json!({"content":content});
    if answer["response"]["type"] == "error" {
        result["isError"] = json!(true);
    }
    result
}

/// The runs bound to the runtime by this process (`computerUseRunBound`).
fn bound() -> &'static Mutex<HashSet<String>> {
    static BOUND: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    BOUND.get_or_init(Default::default)
}

/// One Computer Use call of a native run: the run bound with its workspace
/// and its conversation approver (`computerUseRunLifecycle.begin` +
/// `attachApprover`, at the run's first call here), the request, then the
/// answer as the host gave it (`executeCodevalancheComputerUseTool`).
pub struct ComputerCall<'a> {
    pub ctx: &'a codevalanche_agent_runtime::AgentContext,
    pub run_id: &'a str,
    pub workspace_id: &'a str,
    pub turn_id: &'a str,
    pub harness_id: &'static str,
    pub tool: &'a str,
    pub arguments: &'a Map<String, Value>,
    pub cancelled: &'a dyn Fn() -> bool,
    /// CU2-24n: the run is in Full access, read from the run itself (never
    /// from the agent's arguments). Only then may a session control
    /// Codevalanche's own window.
    pub full_access: bool,
}
pub fn execute(runtime: &Arc<cu::ComputerUseRuntime>, call: &ComputerCall<'_>) -> Checked<Value> {
    let mut dispatch = |tool: &str, args: &Map<String, Value>| {
        let new_id = || uuid::Uuid::new_v4().to_string();
        let mut request = envelope(call.run_id, call.turn_id, tool, args, &new_id)?;
        mark_full_access(&mut request, call.full_access);
        // Closing a session is never given up: it is how a cancelled start ends.
        let closing = tool == "computer_stop";
        if !closing && (call.cancelled)() {
            return Ok(cancelled_answer(request["requestId"].as_str().unwrap_or("")));
        }
        bind(runtime, call);
        let typed: wire::RequestEnvelope = serde_json::from_value(request).map_err(|_| "computer_use_request_invalid".to_owned())?;
        let _questions = CallQuestions::open();
        let answer = serde_json::to_value(runtime.request_cancellable(typed, &|| !closing && (call.cancelled)())).map_err(|_| "computer_use_response_invalid".to_owned())?;
        Ok(honor_observation_choices(answer, tool, args))
    };
    let mut answer = execute_steps(call.tool, call.arguments, &mut dispatch)?;
    // Nobody is left to use a session whose start was given up on the way.
    let started = [&answer["response"]["sessionId"], &answer["response"]["session"]["id"]].into_iter().find(|id| id.is_string()).cloned();
    if let Some(id) = started.filter(|_| call.tool == "computer_begin_session" && (call.cancelled)()) {
        let closed = dispatch("computer_stop", &Map::from_iter([("sessionId".into(), id)]))?;
        answer["response"]["sessionEnded"] = json!(closed["response"]["type"] == "session_stopped");
    }
    Ok(answer)
}

thread_local! {
    /// The call this thread is making, for the questions the runtime puts
    /// during it (`RunApprover::request` is called on this same thread).
    static CALL_OVER: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}
/// The questions of one call: when the call ends, whatever ended it (its own
/// cancellation, Stop in the activity panel), its card closes with it and a
/// later Yes finds nobody waiting.
struct CallQuestions(Arc<AtomicBool>);
impl CallQuestions {
    fn open() -> Self {
        let over = Arc::new(AtomicBool::new(false));
        CALL_OVER.set(Some(over.clone()));
        Self(over)
    }
}
impl Drop for CallQuestions {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
        CALL_OVER.set(None);
    }
}

fn app_key(name: &str) -> String {
    let lower = js_trim(name).to_lowercase();
    match lower.strip_suffix(".exe").unwrap_or(&lower) {
        "calculatorapp" => "calculator",
        "mspaint" => "paint",
        "microsoft edge" | "msedge" => "edge",
        "file explorer" => "explorer",
        other => other,
    }.to_owned()
}

// Only compose existing approved requests. Each gets a new id and runs
// through the same cancellation, ownership, approval and risk checks.
fn execute_steps(
    tool: &str,
    args: &Map<String, Value>,
    mut dispatch: impl FnMut(&str, &Map<String, Value>) -> Checked<Value>,
) -> Checked<Value> {
    if tool == "computer_begin_session" && args.contains_key("name") {
        if args.contains_key("appId") || args.contains_key("windowId") {
            return Err(invalid("name"));
        }
        let name = required_text(args.get("name"), "name", 256)?;
        let wanted = app_key(name.as_str().unwrap_or_default());
        // A wrong batch is refused before the window is touched.
        let steps = args.get("then");
        if args.get("finish").is_some_and(|v| steps.is_none() || !v.is_boolean()) {
            return Err(THEN_INVALID.to_owned());
        }
        if steps.is_some() {
            follow_steps(&mut json!({"actions":[]}), steps)?;
        }
        let mut listing = dispatch("computer_list_apps", &Map::new())?;
        if listing["response"]["type"] != "apps" {
            return Ok(listing);
        }
        let apps = listing["response"]["apps"].as_array_mut().ok_or_else(|| invalid("response"))?;
        apps.retain(|a| a["displayName"].as_str().is_some_and(|s| app_key(s) == wanted));
        let windows: Vec<_> = apps.iter().flat_map(|a| a["windows"].as_array().into_iter().flatten()).collect();
        let [window] = windows.as_slice() else { return Ok(listing) };
        let begin = Map::from_iter([
            ("appId".into(), window["appId"].clone()),
            ("windowId".into(), window["id"].clone()),
        ]);
        let start = dispatch(tool, &begin)?;
        if start["response"]["type"] != "session_started" {
            return Ok(start);
        }
        let id = start["response"]["session"]["id"].clone();
        let session = Map::from_iter([("sessionId".into(), id.clone())]);
        // The caller has no session id until the first frame arrives.
        // On refusal clean up only this new session and never replay steps.
        let first = dispatch("computer_observe", &session).and_then(|seen| {
            let Some(steps) = steps else { return Ok(seen) };
            if seen["response"]["type"] != "observation" {
                return Ok(seen);
            }
            let observation = &seen["response"]["observation"];
            let act = Map::from_iter([
                ("sessionId".into(), id.clone()),
                ("targetId".into(), observation["targetId"].clone()),
                ("observationId".into(), observation["id"].clone()),
                ("then".into(), steps.clone()),
            ]);
            dispatch("computer_steps", &act)
        });
        let mut answer = match first {
            Ok(answer) => answer,
            Err(error) => {
                let _ = dispatch("computer_stop", &session);
                return Err(error);
            }
        };
        let expected = if steps.is_some() { "action_completed" } else { "observation" };
        if answer["response"]["type"] != expected || args.get("finish") == Some(&Value::Bool(true)) {
            let closed = dispatch("computer_stop", &session).is_ok_and(|v| v["response"]["type"] == "session_stopped");
            answer["response"]["sessionEnded"] = json!(closed);
        }
        if answer["response"]["sessionEnded"] != true {
            answer["response"]["sessionId"] = id;
        }
        return Ok(answer);
    }
    if tool == "computer_begin_session" && (args.contains_key("then") || args.contains_key("finish")) {
        return Err(THEN_INVALID.to_owned());
    }
    let mut answer = dispatch(tool, args)?;
    if answer["response"]["type"] == "action_completed" && args.get("finish") == Some(&Value::Bool(true)) {
        let session = Map::from_iter([("sessionId".into(), args.get("sessionId").cloned().unwrap_or_default())]);
        let stopped = dispatch("computer_stop", &session);
        answer["response"]["sessionEnded"] = json!(stopped.is_ok_and(|v| v["response"]["type"] == "session_stopped"));
    }
    Ok(answer)
}

fn bind(runtime: &Arc<cu::ComputerUseRuntime>, call: &ComputerCall<'_>) {
    let mut runs = bound().lock().unwrap_or_else(|p| p.into_inner());
    if runs.contains(call.run_id) {
        return;
    }
    if runtime.bind_run_workspace(call.run_id, call.workspace_id).is_ok() {
        runtime.attach_run_approver(
            call.run_id,
            Arc::new(ConversationApprover {
                run_id: call.run_id.into(),
                harness_id: call.harness_id,
                asker: Arc::new(super::agents_tools_approvals::RuntimeApprovals { ctx: call.ctx.clone() }),
                run_stopped: super::agents_tools_approvals::run_stopped,
            }),
        );
        runs.insert(call.run_id.into());
    }
}

/// `computerUseRunLifecycle.end`: the run's binding (and any session it holds)
/// ends with the run; a stopped run's reason is `run_cancelled`.
pub fn run_ended(run_id: &str, stopped: bool) {
    let was_bound = bound().lock().unwrap_or_else(|p| p.into_inner()).remove(run_id);
    if !was_bound {
        return;
    }
    if let Some(runtime) = runtime() {
        runtime.end_run(run_id, if stopped { wire::StopReason::RunCancelled } else { wire::StopReason::OwnerExited });
    }
}

/// `createCodevalancheComputerUseConversationApprover`: the question goes on
/// the run as an approval card; the answer comes back through the approve
/// route. A wait that ends without an answer (the run ended, the call was
/// cancelled) answers nothing: whatever ended it released the waiting call.
pub struct ConversationApprover {
    pub run_id: String,
    pub harness_id: &'static str,
    pub asker: Arc<dyn ToolApprovals>,
    pub run_stopped: fn(&str) -> bool,
}
/// The card and the method a question is asked with, and how the person's
/// answer maps onto the runtime's decision.
pub fn question_card(run_id: &str, harness_id: &str, question: &cu::ApprovalQuestion, id: &str) -> Option<(String, Value)> {
    if question.control_tier == wire::ControlTier::Denied {
        return None;
    }
    let approval_id = format!("native_computer_use_{run_id}_{id}");
    let trimmed = js_slice(js_trim(&question.app_display_name), 120);
    let application = if trimmed.is_empty() { "this application".to_owned() } else { trimmed };
    let request = match &question.risky_action {
        Some(risky) => {
            let verb = match risky.category.as_str() {
                "delete" => "Delete",
                "send" => "Send",
                "pay" => "Pay",
                other => other,
            };
            let target = risky.target.as_deref().map(|t| js_slice(js_trim(t), 80)).filter(|t| !t.is_empty());
            let title = match target {
                Some(target) => format!("{verb} in {application}: “{target}”"),
                None => format!("{verb} in {application}"),
            };
            json!({"harnessId":harness_id,"method":RISKY_METHOD,"title":title})
        }
        None => json!({"harnessId":harness_id,"method":APP_METHOD,"title":format!("Use {application}"),"computerUse":{"application":application,"controlTier":tier(question.control_tier)}}),
    };
    Some((approval_id, request))
}
/// `mapCodevalancheComputerUseConversationDecision`; a risky action's allow
/// covers that action only.
pub fn decision(question: &cu::ApprovalQuestion, answer: ToolDecision) -> cu::ApprovalDecision {
    match (answer, question.risky_action.is_some()) {
        (ToolDecision::Deny, _) => cu::ApprovalDecision::Deny,
        (_, true) | (ToolDecision::AllowOnce, false) => cu::ApprovalDecision::AllowOnce,
        (ToolDecision::AllowSession, false) => cu::ApprovalDecision::AllowAlways,
    }
}
/// One question, put to the person and answered: a question that could
/// never be granted (a blocked app) is answered Deny without a card; a wait
/// that ends without an answer is the asker's error.
pub fn put_question(
    asker: &dyn ToolApprovals,
    run_id: &str,
    harness_id: &str,
    question: &cu::ApprovalQuestion,
    id: &str,
    cancelled: &dyn Fn() -> bool,
) -> Result<cu::ApprovalDecision, String> {
    let Some((approval_id, card)) = question_card(run_id, harness_id, question, id) else {
        return Ok(cu::ApprovalDecision::Deny);
    };
    let answer = asker.ask(run_id, &approval_id, "remote.execute", card, cancelled)?;
    if cancelled() {
        // An answer that raced the end of the call acted on nothing.
        return Err("native_approval_cancelled".into());
    }
    if answer != ToolDecision::Deny {
        asker.delivered(run_id, &approval_id);
    }
    Ok(decision(question, answer))
}
impl cu::RunApprover for ConversationApprover {
    /// Called on the runtime's own thread, which must not wait: the question
    /// is asked on a thread of its own.
    fn request(&self, question: cu::ApprovalQuestion, responder: cu::ApprovalResponder) {
        let asker = self.asker.clone();
        let run_id = self.run_id.clone();
        let harness_id = self.harness_id;
        let run_stopped = self.run_stopped;
        let call_over = CALL_OVER.with_borrow(Clone::clone);
        std::thread::spawn(move || {
            let stopped = || call_over.as_ref().is_some_and(|over| over.load(Ordering::Acquire)) || run_stopped(&run_id);
            let id = uuid::Uuid::new_v4().to_string();
            if let Ok(decision) = put_question(&*asker, &run_id, harness_id, &question, &id, &stopped) {
                responder.respond(decision);
            }
        });
    }
}

#[cfg(test)]
#[path = "agents_tools_computer_tests.rs"]
mod tests;
