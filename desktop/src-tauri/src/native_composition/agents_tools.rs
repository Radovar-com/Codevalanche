//! FN-3 Lot T: Codevalanche's own tools in a native run, offered to Codex as
//! `dynamicTools` (`codexCliDynamicToolOffer.ts`) and to Claude Code through
//! the run's MCP bridge (`codevalancheDesktopClaudePermissionBridge.ts`), and
//! answered here (`codexCliServerRequestRouter.ts` `item/tool/call`).
//!
//! Each tool family keeps its own module (`agents_tools_browser`,
//! `agents_tools_preview`): whether its host is present for a workspace, the
//! call itself (Node's `{ ok, result?, error? }` answer) and the two
//! projections (Codex `contentItems`, MCP `content`).
use serde_json::{Map, Value};
use std::{path::PathBuf, sync::Arc};

/// One call of one of our tools, bound to the run that made it.
#[derive(Clone)]
pub struct ToolCall {
    pub run_id: String,
    pub workspace_id: String,
    pub workspace_root: PathBuf,
    pub conversation_id: String,
    /// The provider's own call id (Codex request id / MCP `callId`).
    pub call_id: String,
    pub tool: String,
    pub arguments: Map<String, Value>,
    /// The run was stopped (Node's `signal.aborted`).
    pub cancelled: Arc<dyn Fn() -> bool + Send + Sync>,
}

use super::{
    agents_tools_android as android, agents_tools_browser as browser, agents_tools_computer as computer, agents_tools_peer as peer, agents_tools_preview as preview,
    agents_tools_supabase as supabase, agents_tools_wake as wake,
};
use codevalanche_agent_runtime::{
    peers::service::Enablement,
    ports::ModelChoice,
    runtime::{native_plans::McpPrimitives, NativeEffectResult, NativeRuntime, NativeToolRequest, RunScope},
    AgentContext, AgentError, AgentResult,
};
use codevalanche_projects::ProjectsContext;
use codevalanche_missions::discovery;
use codevalanche_claude_permission_bridge::host::{Cancellation, RunOptions, ToolHandler};
use serde_json::json;
use std::{collections::HashMap, path::Path};

#[path = "agents_tools_progressive.rs"]
mod progressive;
pub use progressive::summarize;
pub(crate) use progressive::account_offer;

#[path = "agents_tools_pages.rs"]
mod pages;

/// The bridge's own catalog: every tool's MCP definition (name, description,
/// schema), the one-line summaries and the guide, as the MCP server lists them.
const CATALOG: &str = include_str!("../../../native/rust/codevalanche-claude-permission-bridge/src/catalog.json");
fn catalog() -> &'static Value {
    static CATALOG_VALUE: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    CATALOG_VALUE.get_or_init(|| serde_json::from_str(CATALOG).expect("embedded catalog"))
}

/// `CODEVALANCHE_TOOL_GUIDE_NAME`.
pub const GUIDE: &str = "read_tool_guide";
/// `CODEVALANCHE_PROGRESSIVE_TOOLS_FEATURE_ID`.
pub const PROGRESSIVE_FEATURE: &str = "progressiveSkills";
/// `CODEVALANCHE_TOOL_OUTPUT_SPILL_FEATURE_ID`.
pub const SPILL_FEATURE: &str = "toolOutputSpill";

/// What the run's process can offer: the profile whose signed kill switch
/// decides the remote features (`progressiveSkills`, `toolOutputSpill`) and
/// where spilled outputs go.
#[derive(Clone, Default)]
pub struct ToolEnv {
    pub user_data: Option<PathBuf>,
    /// The app owner's switches for messaging between conversations (off
    /// unless read from the process environment).
    pub peers: Enablement,
    /// Where the installed Gemini CLI keeps its system settings and defaults
    /// (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`, `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`).
    pub gemini_settings: (Option<String>, Option<String>),
    /// `resolveCodevalancheStudioApprovalStoreRoot`: where a conversation's
    /// consent to Supabase changes is kept.
    pub studio_approvals: Option<PathBuf>,
}
impl ToolEnv {
    pub fn from_values(values: &std::collections::BTreeMap<String, String>) -> Self {
        Self {
            user_data: values
                .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
                .map(|dir| PathBuf::from(dir.trim()))
                .filter(|dir| dir.is_absolute()),
            peers: Enablement::from_values(values),
            gemini_settings: (
                values.get("GEMINI_CLI_SYSTEM_SETTINGS_PATH").cloned().filter(|v| !v.is_empty()),
                values.get("GEMINI_CLI_SYSTEM_DEFAULTS_PATH").cloned().filter(|v| !v.is_empty()),
            ),
            studio_approvals: supabase::FileApprovalDocuments::from_values(values).map(|store| store.root),
        }
    }
    /// `isCodevalancheFeatureRemotelyDisabled`: no profile reads no file, so
    /// nothing is switched off (the incumbent's missing-file answer).
    fn disabled(&self, feature: &str) -> bool {
        self.user_data
            .as_deref()
            .is_some_and(|dir| crate::remote_features::is_codevalanche_feature_remotely_disabled(dir, feature))
    }
    /// `isCodevalancheProgressiveToolDisclosureEnabled`.
    pub fn progressive(&self) -> bool {
        !self.disabled(PROGRESSIVE_FEATURE)
    }
}

/// The hosts a run resolved: `None` is a family the run does not offer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Offer {
    /// The browser's `screenshotSupported` (with the model's eyes).
    pub browser: Option<bool>,
    /// The preview's `vercel`.
    pub preview: Option<bool>,
    /// Messaging between conversations (`agents_tools_peer`).
    pub peer: bool,
    /// The wake-ups' `monitorsOffered`.
    pub wake: Option<bool>,
    /// `supabaseToolsAvailable(env) && readCodevalancheSupabaseToolRunner()`.
    pub supabase: bool,
    /// `resolveCodevalancheComputerUseToolOffer(...).registerCodevalancheTools`.
    pub computer: bool,
    /// The automations' read tools (the harness policy's `automation` bridge
    /// group), while this process owns automations.
    pub automation: bool,
    /// Missions v2: the coordinator's five tools, in its own runs only.
    pub missions: bool,
    /// The Simulator's `android_device` (`agents_tools_android::offer`).
    pub android: bool,
    /// Publish local HTML as a project page from the admitted run.
    pub pages: bool,
}
impl Offer {
    /// The run's hosts, read now: Computer Use while this process owns its
    /// runtime, it is switched on and the run's model reads screenshots; the
    /// browser while the Studio serves this project (its screenshot only for
    /// a model that reads images, Lot E5); the preview while its native owner
    /// is composed; messaging while the app owner's switches leave it on and
    /// the runtime owns the journal. Without the run's model (a call answered after the run
    /// left this runtime), the browser keeps the incumbent's absent
    /// `modelSeesImages` and Computer Use fails closed.
    pub fn resolve(env: &ToolEnv, scope: &RunScope, choice: Option<&ModelChoice>) -> Self {
        let sees = choice.is_none_or(|choice| computer::model_sees_images(Some(&choice.driver_id), Some(&choice.model_id)));
        let offer = Self {
            browser: browser::offer(&scope.workspace_id, sees),
            preview: preview::offer(&scope.workspace_id, &scope.workspace_root),
            peer: super::agents::composed_runtime().is_some() && peer::offer(&env.peers, &scope.workspace_id),
            wake: Self::wake(env),
            supabase: supabase::available(env.user_data.as_deref()),
            computer: computer::offered(choice),
            automation: super::agents_automations::owned(),
            missions: super::missions::offered(scope),
            android: android::offer(scope),
            pages: choice.is_some() && scope.conversation_id != super::missions::coordinator_conversation(&scope.workspace_id),
        };
        if super::missions::is_coordinator(scope) { offer.for_coordinator() } else { offer }
    }
    /// The Coordinator starts light (owner, 10 Nov 2026): its Missions tools
    /// and nothing else of the app's. No peer messages, wake-ups or monitors,
    /// so a wake never starts another wake; no browser, preview, computer,
    /// device, Supabase or automation tools either: work that needs them goes
    /// to a helper agent, whose offer is not narrowed.
    pub fn for_coordinator(self) -> Self {
        Self { missions: self.missions, ..Self::default() }
    }
    /// The wake-ups while the kill switch leaves them on and the runtime owns
    /// the journal (the run's own checks come with its host).
    fn wake(env: &ToolEnv) -> Option<bool> {
        let features = wake::features(env.user_data.as_deref());
        (features.wake_tool && super::agents::composed_runtime().is_some()).then_some(features.process_monitor)
    }
    /// No family that prepares the Claude bridge (computer use, browser,
    /// peer, preview, wake): the Supabase tools alone never do
    /// (`claudeCliExternalAgentProvider.ts:584`).
    pub fn is_empty(&self) -> bool {
        !self.computer && self.browser.is_none() && self.preview.is_none() && !self.peer && self.wake.is_none() && !self.automation && !self.missions && !self.android && !self.pages
    }
}

fn catalog_entries(group: &str) -> impl Iterator<Item = &'static Value> {
    catalog()[group].as_array().into_iter().flatten()
}

/// The MCP definitions of the offered tools, in the incumbent's order
/// (Supabase, computer use, browser, peer, preview, wake; computer use has no
/// native host).
fn offered_mcp(offer: Offer) -> Vec<Value> {
    let mut tools = Vec::new();
    if offer.supabase {
        tools.extend(catalog_entries("supabase").cloned());
    }
    if offer.computer {
        tools.extend(catalog_entries("computer").cloned());
    }
    if let Some(screenshot) = offer.browser {
        tools.extend(
            catalog_entries("browser")
                .filter(|tool| screenshot || tool["name"] != "browser_screenshot")
                .cloned(),
        );
    }
    if offer.peer {
        tools.extend(catalog_entries("peer").cloned());
    }
    if let Some(vercel) = offer.preview {
        tools.extend(
            catalog_entries("preview")
                .filter(|tool| vercel || tool["name"] != "vercel_publish")
                .cloned(),
        );
    }
    if offer.android {
        tools.extend(catalog_entries("android").cloned());
    }
    if offer.missions {
        tools.extend(catalog_entries("missions").cloned());
    }
    if let Some(monitors) = offer.wake {
        tools.extend(
            catalog_entries("wake")
                .filter(|tool| monitors || tool["name"] != "monitor_start")
                .cloned(),
        );
    }
    if offer.automation {
        tools.extend(catalog_entries("automation").cloned());
    }
    if offer.pages {
        tools.extend(catalog_entries("pages").cloned());
    }
    tools
}

/// `listCodexCliOfferedDynamicTools`: each definition as a Codex function
/// (`{ type: "function", ...tool, deferLoading: false }`, without the MCP-only
/// `annotations` the preview's MCP list adds), then
/// `discloseCodevalancheDynamicToolsProgressively`.
pub fn codex_dynamic_tools(offer: Offer, progressive: bool) -> Vec<Value> {
    let mut shortened = Vec::new();
    let mut tools: Vec<Value> = offered_mcp(offer)
        .into_iter()
        .map(|tool| {
            let mut entry = Map::new();
            entry.insert("type".into(), json!("function"));
            // `listCodevalancheComputerUseDynamicTools` writes its own entries
            // (`deferLoading` before the schema); the other families spread
            // their MCP definition and add it last.
            let computer = family("computer", text(&tool["name"]));
            for (key, value) in tool.as_object().into_iter().flatten().filter(|(key, _)| *key != "annotations") {
                if computer && key == "inputSchema" {
                    entry.insert("deferLoading".into(), json!(false));
                }
                entry.insert(key.clone(), value.clone());
            }
            entry.insert("deferLoading".into(), json!(false));
            if progressive {
                if let Some(summary) = progressive::shortened(&tool) {
                    entry.insert("description".into(), json!(summary));
                    shortened.push(tool["name"].clone());
                }
            }
            super::agents_tools_browser::note_codex_picture(&mut entry, ["computer", "android"].iter().any(|group| family(group, text(&tool["name"]))));
            if tool["name"] == "codevalanche_page_check" {
                let description = text(&entry["description"]);
                entry.insert("description".into(), json!(format!("{description} In a script, pass each returned data:image/png;base64 URL separately to image() to see the wide and narrow captures. Never print screenshot data.")));
            }
            Value::Object(entry)
        })
        .collect();
    if !shortened.is_empty() {
        let guide = &catalog()["guide"];
        let mut schema = guide["inputSchema"].clone();
        schema["properties"]["name"]["enum"] = Value::Array(shortened);
        tools.push(json!({"type":"function","name":GUIDE,"description":guide["description"],"deferLoading":false,"inputSchema":schema}));
    }
    tools
}

/// A coordinator always gets the portable entry points. Its thread can
/// resume under another model that does not implement native tool search.
pub fn codex_run_tools(offer: Offer, progressive: bool, native_namespace: bool) -> Vec<Value> {
    if offer.missions {
        return discovery::codex_tools(catalog()["missions"].as_array().expect("Missions catalog"), native_namespace);
    }
    codex_dynamic_tools(offer, progressive)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

/// `readCodevalancheToolGuide` over `listEveryCodevalancheTool` (computer use,
/// browser with its screenshot, peer, preview without Vercel, wake with its
/// monitor), projected for Codex (`projectCodevalancheToolGuideCodexResult`).
pub fn guide_codex(arguments: &Value) -> Value {
    guide_for_run(arguments, || false)
}

fn guide_for_run(arguments: &Value, pages_offered: impl FnOnce() -> bool) -> Value {
    let every: Vec<&Value> = ["computer", "browser", "peer", "preview", "android", "wake"]
        .iter()
        .flat_map(|group| catalog()[*group].as_array().into_iter().flatten())
        .filter(|tool| tool["name"] != "vercel_publish")
        .collect();
    let wanted = arguments.as_object().and_then(|args| args.get("name")).and_then(Value::as_str).map(js_trim);
    // Never add run-scoped names to the shared list in an unknown-tool reply.
    let found = wanted.and_then(|name| {
        every.iter().copied().find(|tool| tool["name"] == name).or_else(|| {
            let page = catalog()["pages"].as_array()?.iter().find(|tool| tool["name"] == name)?;
            (progressive::shortened(page).is_some() && pages_offered()).then_some(page)
        })
    });
    let (ok, answer) = match found {
        Some(tool) => (true, format!("{}\n\n{}", text(&tool["name"]), text(&tool["description"]))),
        None => (
            false,
            format!(
                "Unknown Codevalanche tool. Known tools: {}.",
                every.iter().map(|tool| text(&tool["name"])).collect::<Vec<_>>().join(", ")
            ),
        ),
    };
    json!({"success":ok,"contentItems":[{"type":"inputText","text":answer}]})
}

/// JavaScript's `String.prototype.trim` (its whitespace set, not Rust's).
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// The family a tool name belongs to among those this run offers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Family {
    Browser,
    Preview,
    Peer,
    Wake,
    Automation,
    Missions,
    Android,
}
impl Family {
    fn spill(self) -> &'static str {
        match self {
            Family::Browser => "browser",
            Family::Preview => "preview",
            Family::Peer => "peer",
            Family::Wake => "wake",
            Family::Automation => "automation",
            Family::Missions => "missions",
            Family::Android => "android",
        }
    }
}

/// What a peer call needs beyond its scope: the composed runtime (journal
/// and queue owner) and the run's projects context.
#[derive(Clone)]
pub struct PeerSource {
    pub runtime: Arc<NativeRuntime>,
    pub projects: ProjectsContext,
}
impl PeerSource {
    pub fn composed(ctx: &AgentContext) -> Option<Self> {
        Some(Self { runtime: super::agents::composed_runtime()?, projects: ctx.projects.clone() })
    }
}
/// One peer call through a host resolved now; `None` when it does not resolve.
fn peer_call(env: &ToolEnv, source: &PeerSource, scope: &RunScope, call: &ToolCall) -> Option<Result<Value, String>> {
    let host = peer::resolve(&env.peers, scope, &call.run_id, peer::shell_ports(&source.runtime, &source.projects, scope))?;
    Some(peer::execute(&host, call))
}
/// One wake call through a host resolved now; `None` when it does not resolve.
fn wake_call(env: &ToolEnv, source: &PeerSource, scope: &RunScope, call: &ToolCall) -> Option<Result<Value, String>> {
    let host = wake::resolve(env.user_data.as_deref(), &source.projects, source.runtime.store.as_ref(), scope, &call.run_id)?;
    Some(wake::execute(env.user_data.as_deref(), &host, call))
}
/// The run's model, while a composed runtime owns the run (`computerUseChoice`).
/// CU2-24n: whether the run is in Full access now (false when unknown).
fn run_full_access(ctx: &AgentContext, run_id: &str) -> bool {
    super::agents_tools_approvals::runtime_for(run_id).is_some_and(|runtime| runtime.run_full_access(ctx, run_id))
}

fn run_choice(run_id: &str) -> Option<ModelChoice> {
    super::agents_tools_approvals::runtime_for(run_id).and_then(|runtime| runtime.run_choice(run_id))
}

/// The JSON-RPC error the Codex router answers with instead of a result
/// (`respond(id, undefined, { code, message })`).
fn rpc_error(code: i64, message: &str) -> NativeEffectResult {
    let mut answer = Map::new();
    answer.insert(codevalanche_agent_runtime::runtime::RPC_ERROR.into(), json!({"code":code,"message":message}));
    NativeEffectResult::Output(Value::Object(answer))
}

/// `codexCliServerRequestRouter.ts`'s Computer Use branch: reached by every
/// tool call no earlier family answered while this process owns the runtime.
fn computer_codex(env: &ToolEnv, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest, runtime: &Arc<codevalanche_desktop_domain_api::computer_use::ComputerUseRuntime>) -> NativeEffectResult {
    let params = &request.input;
    let tool = text(&params["tool"]);
    let turn_id = params["turnId"].as_str().filter(|turn| !js_trim(turn).is_empty());
    let (true, false, Some(turn_id)) = (family("computer", tool), js_trim(&request.run_id).is_empty(), turn_id) else {
        return rpc_error(-32602, "Invalid Codevalanche Computer Use tool call.");
    };
    if !computer::offered(run_choice(&request.run_id).as_ref()) {
        return rpc_error(-32602, "Computer Use is not available in this run.");
    }
    let arguments = params["arguments"].as_object().cloned().unwrap_or_default();
    let run_id = request.run_id.clone();
    let stopped = move || super::agents_tools_approvals::run_stopped(&run_id);
    let call = computer::ComputerCall {
        ctx,
        run_id: &request.run_id,
        workspace_id: &scope.workspace_id,
        turn_id,
        harness_id: "codex",
        tool,
        arguments: &arguments,
        cancelled: &stopped,
        full_access: run_full_access(ctx, &request.run_id),
    };
    match computer::execute(runtime, &call) {
        Ok(answer) => NativeEffectResult::Output(spill(env, computer::codex(&answer, None), "computer_use", tool, &request.run_id)),
        Err(message) => rpc_error(-32003, &message),
    }
}
/// One automation read through the domain this process owns, for the run's
/// project: Node's `{ ok, result }` / `{ ok: false, error }`; `Err` when the
/// domain or the project does not resolve.
fn automation_call(source: &PeerSource, scope: &RunScope, call: &ToolCall) -> Result<Value, String> {
    let unavailable = || "automation_tool_unavailable".to_owned();
    let domain = super::agents_automations::domain().ok_or_else(unavailable)?;
    let workspace = super::agents_automations::tool_workspace(&source.projects, &scope.workspace_id).ok_or_else(unavailable)?;
    let input = Value::Object(call.arguments.clone());
    let answer = match call.tool.as_str() {
        "codevalanche_list_automations" => domain.tool_list_automations(&workspace, &input),
        "codevalanche_read_automation" => domain.tool_read_automation(&workspace, &input),
        "codevalanche_list_automation_runs" => domain.tool_list_automation_runs(&workspace, &input),
        _ => return Err(unavailable()),
    };
    Ok(match answer {
        Ok(result) => json!({"ok": true, "result": result}),
        Err(error) => json!({"ok": false, "error": error.code}),
    })
}
fn family(group: &str, name: &str) -> bool {
    catalog_entries(group).any(|tool| tool["name"] == name)
}

/// `codexCliServerRequestRouter.ts` `item/tool/call`: a Supabase tool
/// (answered whatever this run was offered, as the incumbent's router does,
/// while its runner exists), the guide, then the preview, the wake-ups, the
/// peer tools, then the browser, each only while its host is present; any
/// other tool is the router's unowned answer.
pub fn execute_codex(env: &ToolEnv, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest, actor: Option<(&Path, &ModelChoice)>) -> AgentResult<NativeEffectResult> {
    let params = &request.input;
    let tool = text(&params["tool"]);
    if !progressive::valid_call(params, || Offer::resolve(env, scope, actor.map(|(_, choice)| choice))) {
        return Err(AgentError::new(409, "native_dynamic_tool_unavailable", super::agents_owners_plans::UNOWNED_TOOL_CALL));
    }
    if supabase::is_tool(tool) {
        let arguments = params["arguments"].as_object().cloned().unwrap_or_default();
        let run_id = request.run_id.clone();
        let stopped = move || super::agents_tools_approvals::run_stopped(&run_id);
        let answered = supabase::call_in_run(ctx, env.studio_approvals.as_deref(), scope, &request.run_id, "codex", tool, &arguments, &stopped);
        if let Some(result) = answered {
            return Ok(NativeEffectResult::Output(supabase::codex(&result)));
        }
    }
    if tool == GUIDE {
        let reply = guide_for_run(&params["arguments"], || {
            actor.is_some_and(|(_, choice)| env.progressive() && Offer::resolve(env, scope, Some(choice)).pages)
        });
        return Ok(NativeEffectResult::Output(reply));
    }
    if family("pages", tool) {
        let (cwd, choice) = actor.filter(|(_, choice)| Offer::resolve(env, scope, Some(choice)).pages)
            .ok_or_else(|| AgentError::new(409, "native_dynamic_tool_unavailable", super::agents_owners_plans::UNOWNED_TOOL_CALL))?;
        // callId belongs to the provider. The outer request's tool_call_id is shared by
        // every dynamic call during this actor turn and cannot identify a publication.
        let rpc_id = peer::request_id(&request.operation["nativeRequestId"]);
        let call_id = params["callId"].as_str().filter(|s| !s.is_empty()).unwrap_or(&rpc_id);
        let result = pages::execute(ctx, scope, choice, pages::accepts_images(choice, None), cwd, &request.run_id, call_id, tool, &params["arguments"]);
        return Ok(NativeEffectResult::Output(pages::codex(result)));
    }
    let offer = Offer::resolve(env, scope, run_choice(&request.run_id).as_ref());
    let chosen = if offer.preview.is_some() && family("preview", tool) {
        Some(Family::Preview)
    } else if offer.wake.is_some() && family("wake", tool) {
        Some(Family::Wake)
    } else if offer.automation && family("automation", tool) {
        Some(Family::Automation)
    } else if offer.peer && family("peer", tool) {
        Some(Family::Peer)
    } else if offer.browser.is_some() && family("browser", tool) {
        Some(Family::Browser)
    } else if offer.missions && (family("missions", tool) || matches!(tool, discovery::DISCOVER | discovery::INVOKE)) {
        Some(Family::Missions)
    } else if offer.android && family("android", tool) {
        Some(Family::Android)
    } else {
        None
    };
    let Some(chosen) = chosen else {
        if let Some(runtime) = computer::runtime() {
            return Ok(computer_codex(env, ctx, scope, request, &runtime));
        }
        return Err(AgentError::new(
            409,
            "native_dynamic_tool_unavailable",
            super::agents_owners_plans::UNOWNED_TOOL_CALL,
        ));
    };
    let browser_run_id = request.run_id.clone();
    let call = ToolCall {
        run_id: request.run_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        workspace_root: scope.workspace_root.clone(),
        conversation_id: scope.conversation_id.clone(),
        call_id: params["callId"].as_str().map(str::to_owned).unwrap_or_else(|| request.tool_call_id.clone()),
        tool: tool.into(),
        arguments: params["arguments"].as_object().cloned().unwrap_or_default(),
        cancelled: if matches!(chosen, Family::Browser | Family::Android) {
            Arc::new(move || super::agents_tools_approvals::run_stopped(&browser_run_id))
        } else { Arc::new(|| false) },
    };
    let projected = match chosen {
        Family::Browser => browser::codex(&browser::execute(Some(ctx), &call)),
        Family::Preview if call.tool == "vercel_publish" => preview::codex(&preview::publish(ctx, "codex", offer.preview == Some(true), &call)),
        Family::Preview => preview::codex(&preview::execute(&call)),
        // A Codex dynamic tool call passes no Codex approval: install and launch are asked on the run.
        Family::Android => android::codex(&android::execute(scope, &call, &android::Approver::Run { ctx, harness: "codex" })),
        // The peer call id is the Codex request id (`String(id)`); answers
        // are not spilled.
        Family::Peer => {
            let call = ToolCall { call_id: peer::request_id(&request.operation["nativeRequestId"]), ..call };
            let outcome = PeerSource::composed(ctx).and_then(|source| peer_call(env, &source, scope, &call));
            let Some(outcome) = outcome else {
                return Err(AgentError::new(409, "native_dynamic_tool_unavailable", super::agents_owners_plans::UNOWNED_TOOL_CALL));
            };
            return Ok(NativeEffectResult::Output(peer::codex(outcome, &call.tool)));
        }
        Family::Automation => {
            let outcome = PeerSource::composed(ctx).and_then(|source| automation_call(&source, scope, &call).ok());
            let Some(result) = outcome else {
                return Err(AgentError::new(409, "native_dynamic_tool_unavailable", super::agents_owners_plans::UNOWNED_TOOL_CALL));
            };
            return Ok(NativeEffectResult::Output(codevalanche_agent_runtime::wakes::tools::codex_result(&result)));
        }
        // A thrown code is the router's `{ ok: false, error }`; not spilled.
        Family::Wake => {
            let outcome = PeerSource::composed(ctx).and_then(|source| wake_call(env, &source, scope, &call));
            let Some(outcome) = outcome else {
                return Err(AgentError::new(409, "native_dynamic_tool_unavailable", super::agents_owners_plans::UNOWNED_TOOL_CALL));
            };
            let result = outcome.unwrap_or_else(|error| json!({"ok":false,"error":error}));
            return Ok(NativeEffectResult::Output(codevalanche_agent_runtime::wakes::tools::codex_result(&result)));
        }
        // Missions answers are small: never spilled.
        Family::Missions => {
            let answer = discovery::call(catalog()["missions"].as_array().expect("Missions catalog"), &call.tool, &call.arguments, |name, args| {
                super::missions::execute(Some(ctx), scope, &call.run_id, &call.call_id, name, args)
            });
            return Ok(NativeEffectResult::Output(codevalanche_missions::tools::codex(&answer)));
        }
    };
    Ok(NativeEffectResult::Output(spill(env, projected, chosen.spill(), &call.tool, &call.run_id)))
}

/// The Claude run's MCP bridge (`prepareCodevalancheDesktopClaudePermissionBridge`):
/// the offered families' flags for the bridge's own server, and the handler
/// that answers its calls. `None` when no family is offered or the bridge's
/// server is not shipped beside the app, exactly the list the run had before.
pub fn mcp(env: &ToolEnv, ctx: &AgentContext, scope: &RunScope, run_id: &str, choice: &ModelChoice, acp_images: Option<bool>) -> Option<McpPrimitives> {
    bridge(env, ctx, scope, run_id, choice, Harness::Claude, acp_images)
}

/// The Gemini CLI's overlay MCP server (`geminiCliExternalAgentProvider.ts`):
/// the provider is given only a peer and a wake host, never a browser,
/// preview, Supabase or computer-use one, and no progressive disclosure; with
/// neither host there is no server at all.
pub fn gemini_mcp(env: &ToolEnv, ctx: &AgentContext, scope: &RunScope, run_id: &str, choice: &ModelChoice) -> Option<McpPrimitives> {
    bridge(env, ctx, scope, run_id, choice, Harness::Gemini, None)
}

/// Whose bridge: Claude Code's (every family) or the Gemini CLI's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Harness {
    Claude,
    Gemini,
}
impl Harness {
    /// The families this harness's provider hands the bridge.
    pub fn narrow(self, offer: Offer) -> Offer {
        match self {
            Harness::Claude => offer,
            // Only the Claude provider hands its bridge the Computer Use host, and L4b
            // ported the Supabase tools for Codex and Claude only: the Gemini bridge
            // keeps exactly peer and wake (the L4a2 oracle).
            Harness::Gemini => Offer { browser: None, preview: None, supabase: false, computer: false, automation: false, android: false, ..offer },
        }
    }
}

/// `prepareCodevalancheDesktopClaudePermissionBridge`'s server switches for
/// an offer: each family's flag, and the guide's only where the harness asks
/// for progressive disclosure (Claude) and an offered tool has a shorter line.
pub fn bridge_flags(env: &ToolEnv, offer: Offer, harness: Harness, mut options: RunOptions) -> RunOptions {
    if offer.computer {
        options = options.enable("CODEVALANCHE_COMPUTER_USE_ENABLED");
    }
    if let Some(screenshot) = offer.browser {
        options = options.enable("CODEVALANCHE_BROWSER_TOOLS_ENABLED");
        if screenshot {
            options = options.enable("CODEVALANCHE_BROWSER_SCREENSHOT_ENABLED");
        }
    }
    if offer.peer {
        options = options.enable("CODEVALANCHE_PEER_TOOLS_ENABLED");
    }
    if let Some(vercel) = offer.preview {
        options = options.enable("CODEVALANCHE_PREVIEW_TOOLS_ENABLED");
        if vercel {
            options = options.enable("CODEVALANCHE_VERCEL_PUBLISH_ENABLED");
        }
    }
    if let Some(monitors) = offer.wake {
        options = options.enable("CODEVALANCHE_WAKE_TOOLS_ENABLED");
        if monitors {
            options = options.enable("CODEVALANCHE_MONITOR_TOOLS_ENABLED");
        }
    }
    if offer.supabase {
        options = options.enable("CODEVALANCHE_SUPABASE_ENABLED");
    }
    if offer.automation {
        options = options.enable("CODEVALANCHE_AUTOMATION_TOOLS_ENABLED");
    }
    if offer.missions {
        options = options.enable("CODEVALANCHE_MISSIONS_TOOLS_ENABLED");
    }
    if offer.android {
        options = options.enable("CODEVALANCHE_ANDROID_TOOLS_ENABLED");
    }
    if offer.pages {
        options = options.enable("CODEVALANCHE_PAGE_TOOLS_ENABLED");
    }
    if harness == Harness::Claude && shortens(env, offer) {
        options.flags.insert("CODEVALANCHE_PROGRESSIVE_TOOLS".into(), "1".into());
    }
    options
}

fn bridge(env: &ToolEnv, ctx: &AgentContext, scope: &RunScope, run_id: &str, choice: &ModelChoice, harness: Harness, acp_images: Option<bool>) -> Option<McpPrimitives> {
    let source = PeerSource::composed(ctx);
    let mut offer = harness.narrow(Offer::resolve(env, scope, Some(choice)));
    // Only the Claude provider hands its bridge the Computer Use host; the
    // Gemini CLI's bridge never offers it (`Harness::narrow` drops it as well).
    offer.computer &= choice.harness_id == CLAUDE_HARNESS;
    // The bridge lists the peer tools only for a host that resolves now (Node
    // resolves it once, when the run starts).
    offer.peer = offer.peer
        && source.as_ref().is_some_and(|s| peer::resolve(&env.peers, scope, run_id, peer::shell_ports(&s.runtime, &s.projects, scope)).is_some());
    // The wake-ups likewise (`monitorsOffered` from the host).
    offer.wake = source
        .as_ref()
        .filter(|_| offer.wake.is_some())
        .and_then(|s| wake::resolve(env.user_data.as_deref(), &s.projects, s.runtime.store.as_ref(), scope, run_id))
        .map(|host| host.monitors_offered);
    if offer.is_empty() {
        return None;
    }
    let executable = bridge_path().filter(|path| path.is_file())?;
    // `createCodevalancheEmbeddedBrowserHost` for this run (a Codex run binds
    // on its first call, its plan carrying no run id).
    if offer.browser.is_some() {
        browser::bind(run_id, &scope.workspace_id, computer::model_sees_images(Some(&choice.driver_id), Some(&choice.model_id)));
    }
    // `resolveCodevalancheDesktopClaudePermissionPrivateRoot`: the profile's
    // `harness-private`; without a profile there is no bridge.
    let profile = env.user_data.as_ref()?.to_string_lossy().into_owned();
    let environment = HashMap::from([("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile)]);
    let base = codevalanche_claude_permission_bridge::host::ensure_private_root(&environment)?;
    let options = bridge_flags(env, offer, harness, RunOptions::new(base, executable, run_id));
    Some(McpPrimitives { options, callback: mcp_handler(env.clone(), Some((ctx.clone(), (choice.clone(), pages::accepts_images(choice, acp_images)))), scope.clone(), run_id.into(), offer, source) })
}

/// The Claude provider's harness id.
const CLAUDE_HARNESS: &str = "claude-code";

/// W6 item 7: the guide exists only when an offered tool has a shorter line
/// (the bridge's own families; the Supabase tools have none).
fn shortens(env: &ToolEnv, offer: Offer) -> bool {
    let summaries = &catalog()["summaries"];
    env.progressive() && offered_mcp(offer).iter().any(|tool| summaries.get(text(&tool["name"])).is_some())
}

/// `preAllowedTools`: the Computer Use tools' Claude names when they are
/// offered (their own consent is the app and risky-action questions,
/// `listCodevalancheComputerUseClaudeAllowedToolNames`), then the guide's when
/// the bridge lists it (reading our own text never needs a prompt).
pub fn claude_pre_allowed(env: &ToolEnv, scope: &RunScope, choice: &ModelChoice) -> Vec<String> {
    let offer = Offer::resolve(env, scope, Some(choice));
    let bridged = !offer.is_empty() && env.user_data.is_some() && bridge_path().is_some_and(|path| path.is_file());
    pre_allowed_names(offer.computer, bridged && shortens(env, offer))
}
/// n10 S3 (K7.5, test 11): the only names Claude may call without asking.
/// The guide is read-only; a Computer Use tool's consent is the app's own
/// question per target app (K7.13: a terminal, a browser or a risky action
/// always reaches the person). Nothing else is ever pre-allowed.
fn pre_allowed_names(computer: bool, guide: bool) -> Vec<String> {
    let mut names = Vec::new();
    if computer {
        names = computer::claude_allowed(computer_names());
    }
    if guide {
        names.push(format!("mcp__codevalanche_permission__{GUIDE}"));
    }
    names
}
fn computer_names() -> impl Iterator<Item = String> {
    catalog()["computer"].as_array().into_iter().flatten().map(|tool| text(&tool["name"]).to_owned())
}

/// `handlePermission`: one call of the bridge's server, answered by the family
/// the run offered; the incumbent's thrown codes for anything else.
pub fn mcp_handler(env: ToolEnv, actor: Option<(AgentContext, (ModelChoice, bool))>, scope: RunScope, run_id: String, offer: Offer, peers: Option<PeerSource>) -> ToolHandler {
    let (ctx, choice) = actor.unzip();
    Arc::new(move |body: Value, cancellation: Cancellation| {
        let tool = text(&body["tool"]).to_owned();
        if body["kind"] == "pages" {
            let binding = ctx.as_ref().zip(choice.as_ref())
                .filter(|_| offer.pages && family("pages", &tool) && !cancellation.is_cancelled());
            let (ctx, (choice, images)) = binding.ok_or_else(|| "page_tool_unavailable".to_owned())?;
            return Ok(pages::mcp(pages::execute(ctx, &scope, choice, *images, &scope.workspace_root, &run_id, text(&body["callId"]), &tool, &body["arguments"])));
        }
        if body["kind"] == "supabase" && supabase::is_tool(&tool) {
            let arguments = body["arguments"].as_object().cloned().unwrap_or_default();
            let stopped = || cancellation.is_cancelled() || super::agents_tools_approvals::run_stopped(&run_id);
            let answered = ctx.as_ref().and_then(|ctx| {
                supabase::call_in_run(ctx, env.studio_approvals.as_deref(), &scope, &run_id, "claude-code", &tool, &arguments, &stopped)
            });
            return answered.ok_or_else(|| "supabase_tool_unavailable".to_owned());
        }
        let chosen = match text(&body["kind"]) {
            "peer" if offer.peer && family("peer", &tool) && body["callId"].is_string() && peers.is_some() => Family::Peer,
            "preview" if offer.preview.is_some() && family("preview", &tool) => Family::Preview,
            "preview" => return Err("preview_tool_unavailable".into()),
            "browser" if offer.browser.is_some() && family("browser", &tool) => Family::Browser,
            "browser" => return Err("embedded_browser_tool_unavailable".into()),
            "computer_use_cancel" => return Ok(json!({"ok":true})),
            "computer_use" => {
                let runtime = computer::runtime().filter(|_| offer.computer && family("computer", &tool));
                let (Some(runtime), Some(ctx)) = (runtime, ctx.as_ref()) else {
                    return Err("claude_computer_use_tool_unavailable".into());
                };
                let turn_id = match body["turn_id"].as_str().filter(|turn| !js_trim(turn).is_empty()) {
                    Some(turn) => turn.to_owned(),
                    None => format!("claude:{run_id}"),
                };
                let arguments = body["arguments"].as_object().cloned().unwrap_or_default();
                let stopped = || cancellation.is_cancelled() || super::agents_tools_approvals::run_stopped(&run_id);
                let call = computer::ComputerCall {
                    ctx,
                    run_id: &run_id,
                    workspace_id: &scope.workspace_id,
                    turn_id: &turn_id,
                    harness_id: "claude-code",
                    tool: &tool,
                    arguments: &arguments,
                    cancelled: &stopped,
                    full_access: run_full_access(ctx, &run_id),
                };
                let answer = computer::execute(&runtime, &call)?;
                return Ok(spill(&env, computer::mcp(&answer, None), "computer_use", &tool, &run_id));
            }
            "wake" if offer.wake.is_some() && family("wake", &tool) && peers.is_some() => Family::Wake,
            "automation" if offer.automation && family("automation", &tool) && peers.is_some() => Family::Automation,
            "missions" if offer.missions && family("missions", &tool) => Family::Missions,
            "missions" => return Err("missions_tool_unavailable".into()),
            "android" if offer.android && family("android", &tool) => Family::Android,
            "android" => return Err("android_tool_unavailable".into()),
            "peer" => return Err("peer_tool_unavailable".into()),
            "wake" => return Err("wake_tool_unavailable".into()),
            "automation" => return Err("automation_tool_unavailable".into()),
            // A Supabase kind naming no Supabase tool falls through the
            // incumbent's handler to its last answer.
            "supabase" => return Err("claude_permission_bridge_tool_unknown".into()),
            _ => return Err("claude_permission_bridge_tool_unknown".into()),
        };
        let cancellation = Arc::new(cancellation);
        let call = ToolCall {
            run_id: run_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            workspace_root: scope.workspace_root.clone(),
            conversation_id: scope.conversation_id.clone(),
            call_id: text(&body["callId"]).into(),
            tool,
            arguments: body["arguments"].as_object().cloned().unwrap_or_default(),
            cancelled: Arc::new(move || cancellation.is_cancelled()),
        };
        let mut preview_test_call_id = None;
        let projected = match chosen {
            Family::Browser => browser::mcp(&browser::execute(ctx.as_ref(), &call)),
            // Claude Code asked its own permission for this MCP call already.
            Family::Android => android::mcp(&android::execute(&scope, &call, &android::Approver::Harness)),
            Family::Preview if call.tool == "vercel_publish" => {
                let Some(ctx) = ctx.as_ref() else {
                    return Err("preview_tool_unavailable".into());
                };
                preview::mcp(&preview::publish(ctx, "claude-code", offer.preview == Some(true), &call))
            }
            Family::Preview => {
                preview_test_call_id = preview::test_start_call(&call.tool);
                preview::mcp(&preview::execute_with_test_phases(&call, preview_test_call_id))
            }
            Family::Peer => {
                let source = peers.as_ref().expect("checked above");
                let outcome = peer_call(&env, source, &scope, &call).ok_or_else(|| "peer_tool_unavailable".to_owned())?;
                return peer::mcp(outcome, &call.tool);
            }
            Family::Automation => {
                let source = peers.as_ref().expect("checked above");
                let result = automation_call(source, &scope, &call)?;
                return Ok(codevalanche_agent_runtime::wakes::tools::mcp_result(&result));
            }
            // A thrown code propagates (the bridge's own error answer).
            Family::Wake => {
                let source = peers.as_ref().expect("checked above");
                let result = wake_call(&env, source, &scope, &call).ok_or_else(|| "wake_tool_unavailable".to_owned())??;
                return Ok(codevalanche_agent_runtime::wakes::tools::mcp_result(&result));
            }
            Family::Missions => {
                let answer = super::missions::execute(ctx.as_ref(), &scope, &call.run_id, &call.call_id, &call.tool, &call.arguments);
                return Ok(codevalanche_missions::tools::mcp(&answer));
            }
        };
        let answer = spill(&env, projected, chosen.spill(), &call.tool, &call.run_id);
        preview::test_start_phase(preview_test_call_id, "callback_spill_returned");
        Ok(answer)
    })
}

/// The bridge's MCP server, shipped beside the app executable like the
/// process helper: the Tauri resource map puts it at the install root
/// (scripts/codevalanche-desktop-claude-permission-bridge.mjs), which on
/// Windows is the executable's own directory.
///
/// A debug build (the shell run from its own cargo target) also finds the
/// bridge built by the native workspace (`cargo build -p
/// codevalanche-claude-permission-bridge` in desktop/native/rust), or the path
/// in `CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE`; a release build only ever
/// launches the shipped one.
pub fn bridge_path() -> Option<PathBuf> {
    let name = codevalanche_platform::executable!("codevalanche-claude-permission-bridge");
    let shipped = std::env::current_exe().ok()?.parent().map(|dir| dir.join(name))?;
    if !cfg!(debug_assertions) || shipped.is_file() {
        return Some(shipped);
    }
    let mut candidates: Vec<PathBuf> = std::env::var_os("CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE").map(PathBuf::from).into_iter().collect();
    let native = Path::new(env!("CARGO_MANIFEST_DIR")).join("../native/rust");
    let targets = option_env!("CARGO_TARGET_DIR").map(|dir| native.join(dir)).into_iter().chain([native.join("target")]);
    for target in targets {
        candidates.extend(["debug", "release"].map(|profile| target.join(profile).join(name)));
    }
    Some(candidates.into_iter().find(|path| path.is_file()).unwrap_or(shipped))
}

/// `CODEVALANCHE_TOOL_OUTPUT_SPILL_THRESHOLDS` (every family: 100 000).
pub const SPILL_THRESHOLD: usize = 100_000;
const SPILL_HEAD: usize = 8_000;
const SPILL_TAIL: usize = 4_000;
const SPILL_RETENTION: std::time::Duration = std::time::Duration::from_secs(14 * 24 * 60 * 60);

/// `spillCodevalancheToolOutput`: a text part longer than the threshold (in
/// UTF-16 units, as JavaScript counts) is saved whole under the profile's
/// `tool-output/<run>/` and replaced by its head, a marker and its tail.
pub fn spill(env: &ToolEnv, result: Value, family: &str, tool: &str, run_id: &str) -> Value {
    if env.disabled(SPILL_FEATURE) {
        return result;
    }
    let root = spill_root(env);
    spill_in(result, &root, None, SPILL_THRESHOLD, family, tool, run_id)
}

/// `resolveCodevalancheToolOutputSpillRoot`.
pub fn spill_root(env: &ToolEnv) -> PathBuf {
    env.user_data
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("codevalanche"))
        .join("tool-output")
}

/// The spill with its seams (`directory`, `threshold`).
pub fn spill_in(result: Value, root: &Path, directory: Option<&Path>, threshold: usize, _family: &str, tool: &str, run_id: &str) -> Value {
    let Value::Object(mut object) = result else {
        return result;
    };
    for (key, kind) in [("content", "text"), ("contentItems", "inputText")] {
        let Some(Value::Array(parts)) = object.get_mut(key) else {
            continue;
        };
        for part in parts.iter_mut() {
            if part["type"] != kind {
                continue;
            }
            let Some(text) = part["text"].as_str() else {
                continue;
            };
            if let Some(next) = spill_text(text, root, directory, threshold, tool, run_id) {
                part["text"] = json!(next);
            }
        }
    }
    Value::Object(object)
}

/// `safeSegment`.
fn safe_segment(value: &str, fallback: &str) -> String {
    let cleaned: String = value
        .encode_utf16()
        .take(80)
        .map(|unit| match char::from_u32(unit as u32) {
            Some(c) if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') => c,
            _ => '_',
        })
        .collect();
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') {
        fallback.into()
    } else {
        cleaned
    }
}

static PRUNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn spill_text(text: &str, root: &Path, directory: Option<&Path>, threshold: usize, tool: &str, run_id: &str) -> Option<String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= threshold {
        return None;
    }
    let dir = directory.map(Path::to_path_buf).unwrap_or_else(|| root.join(safe_segment(run_id, "run")));
    std::fs::create_dir_all(&dir).ok()?;
    let millis = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let nonce: String = uuid::Uuid::new_v4().to_string().chars().take(8).collect();
    let file = dir.join(format!("{}-{millis}-{nonce}.txt", safe_segment(tool, "tool")));
    codevalanche_fs_journal::atomic::replace_private_file(&file, text.as_bytes()).ok()?;
    if directory.is_none() && !PRUNED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        let (root, keep) = (root.to_path_buf(), dir.clone());
        std::thread::spawn(move || prune(&root, &keep));
    }
    Some(spill_preview(&units, text, &file.to_string_lossy()))
}

/// `buildCodevalancheToolOutputSpillPreview`, over UTF-16 units: a cut never
/// splits a surrogate pair.
pub fn spill_preview(units: &[u16], text: &str, path: &str) -> String {
    let mut end = SPILL_HEAD.min(units.len());
    if end < units.len() && (0xd800..=0xdbff).contains(&units[end - 1]) {
        end -= 1;
    }
    let mut start = units.len().saturating_sub(SPILL_TAIL);
    if start > 0 && (0xdc00..=0xdfff).contains(&units[start]) {
        start += 1;
    }
    let head = String::from_utf16_lossy(&units[..end]);
    let tail = String::from_utf16_lossy(&units[start..]);
    let tail_len = units.len() - start;
    let omitted = units.len().saturating_sub(end + tail_len);
    format!(
        "{head}\n[Codevalanche: TRUNCATED tool output. The full result is {} characters ({} bytes); the first {end} and the last {tail_len} characters are shown here and {omitted} characters in between are omitted. The complete text is saved at: {path}]\n{tail}",
        units.len(),
        text.len()
    )
}

/// `pruneOldSpillRuns`: run folders older than 14 days, never this run's.
fn prune(root: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let full = entry.path();
        if full == keep || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|age| age > SPILL_RETENTION);
        if old {
            let _ = std::fs::remove_dir_all(&full);
        }
    }
}

#[cfg(test)]
#[path = "agents_tools_tests.rs"]
mod tests;
