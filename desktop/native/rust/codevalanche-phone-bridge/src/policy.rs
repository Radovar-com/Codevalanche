//! The route policy of the phone bridge (port of `desktop/bridge/policy.mjs`,
//! `policy-conversations.mjs`, `policy-queue-goals.mjs` and the route dispatch
//! of `server.mjs`).
//!
//! This is the security boundary. The bridge is NOT a proxy: an inbound request
//! is resolved against a CLOSED table of known routes and, on a match, yields
//! the single upstream request it may make. Anything unmatched is a 404.
//!
//! 1. **Closed upstream set.** Reads pass [`is_upstream_request_allowed`] (GET
//!    to an enumerated set), writes pass [`is_upstream_write_allowed`] (POST to
//!    an enumerated set; #118: PATCH or DELETE on exactly one conversation).
//! 2. **No passthrough.** The upstream path is rebuilt from captured, validated
//!    parameters, never concatenated from the inbound path.
//! 3. **No body passthrough.** A write's upstream body is rebuilt by the route's
//!    body builder from whitelisted, validated fields.

pub mod bodies;
pub mod contracts;
pub mod conversations;
pub mod dispatch;
pub mod js;
pub mod queue_goals;

use crate::events::query::{is_run_events_upstream_allowed, read_run_events_query, PageRead};
use bodies::*;
use conversations::*;
use js::{encode_component, encode_query, parse_path, Query};
use queue_goals::*;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub use contracts::COMPANION_BRIDGE_PROTOCOL_VERSION;
pub use queue_goals::{COMPANION_PROMPT_BODY_BYTES, COMPANION_QUEUE_INTENT_BODY_BYTES};

/// What a route does (`kind` in policy.mjs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteKind {
    /// Answered by the bridge itself (health, pair); never touches the desktop.
    Bridge,
    /// One GET against the desktop engine.
    Upstream,
    /// A bridge-owned SSE loop that repeatedly performs the upstream read.
    Stream,
    /// One write; body rebuilt by the route's builder.
    UpstreamWrite,
    /// A write allowed a large body (attachments, voice).
    UpstreamWriteLarge,
    /// The one binary read (an attachment's bytes).
    UpstreamBinary,
}

impl RouteKind {
    pub fn as_str(self) -> &'static str {
        match self {
            RouteKind::Bridge => "bridge",
            RouteKind::Upstream => "upstream",
            RouteKind::Stream => "stream",
            RouteKind::UpstreamWrite => "upstream-write",
            RouteKind::UpstreamWriteLarge => "upstream-write-large",
            RouteKind::UpstreamBinary => "upstream-binary",
        }
    }
    pub fn is_write(self) -> bool {
        matches!(self, RouteKind::UpstreamWrite | RouteKind::UpstreamWriteLarge)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteAuth {
    None,
    PairingCode,
    DeviceSignature,
}

impl RouteAuth {
    pub fn as_str(self) -> &'static str {
        match self {
            RouteAuth::None => "none",
            RouteAuth::PairingCode => "pairing-code",
            RouteAuth::DeviceSignature => "device-signature",
        }
    }
}

/// Parameters captured from the path (and rebuilt queries).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Params {
    pub run_id: Option<String>,
    pub workspace_id: Option<String>,
    pub attachment_id: Option<String>,
    pub conversation_id: Option<String>,
    /// The approval decision word from the path.
    pub decision: Option<String>,
    /// A query the route rebuilt (closed keys, validated values).
    pub query: Option<String>,
    /// A paged run-events read the phone opted into.
    pub page_read: Option<PageRead>,
}

pub type BodyBuilder = fn(&Value, &Params) -> Result<Value, String>;
type Matcher = Box<dyn Fn(&[&str]) -> Option<Params> + Send + Sync>;
type UpstreamBuilder = Box<dyn Fn(&Params) -> String + Send + Sync>;
type QueryReader = fn(&Query) -> Result<String, String>;

/// One entry of the closed route table.
pub struct Route {
    pub id: &'static str,
    pub kind: RouteKind,
    pub method: &'static str,
    pub auth: RouteAuth,
    /// The verb the desktop route takes when it is not POST (#118).
    pub upstream_method: Option<&'static str>,
    /// A wider body cap for prompt-carrying routes (#91).
    pub max_body_bytes: Option<usize>,
    pub body: Option<BodyBuilder>,
    matcher: Matcher,
    upstream: Option<UpstreamBuilder>,
    query: Option<QueryReader>,
}

impl Route {
    /// The desktop path of a route whose upstream takes no parameters.
    pub fn fixed_upstream_path(&self) -> Option<String> {
        self.upstream.as_ref().map(|build| build(&Params::default()))
    }
}

impl std::fmt::Debug for Route {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Route").field("id", &self.id).field("kind", &self.kind).field("method", &self.method).finish()
    }
}

/// `{id, kind, method, auth}` for the operator banner and tests.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteSummary {
    pub id: &'static str,
    pub kind: RouteKind,
    pub method: &'static str,
    pub auth: RouteAuth,
}

/// A refusal: `{ok:false, error: reason}` with this status.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteRefusal {
    pub status: u16,
    pub reason: String,
    /// Sent along with `page_version_unsupported`.
    pub supported_page_versions: Option<Vec<u32>>,
}

impl RouteRefusal {
    pub fn new(status: u16, reason: impl Into<String>) -> Self {
        RouteRefusal { status, reason: reason.into(), supported_page_versions: None }
    }
}

/// A resolved route: the one upstream request it may make.
#[derive(Debug)]
pub struct RouteDecision {
    pub route: &'static Route,
    pub params: Params,
    pub upstream_path: Option<String>,
}

/// The desktop's PC-resources read (the shell's native route).
pub const HOST_LOAD_UPSTREAM: &str = "/api/codevalanche-desktop/host-load";

pub const MAX_REQUEST_BODY_BYTES: usize = 4 * 1024;
pub const MAX_WRITE_BODY_BYTES: usize = 96 * 1024;
pub const MAX_ATTACHMENT_BODY_BYTES: usize = 14 * 1024 * 1024;
pub const MAX_VOICE_BODY_BYTES: usize = 2 * 1024 * 1024;

impl Route {
    pub fn summary(&self) -> RouteSummary {
        RouteSummary { id: self.id, kind: self.kind, method: self.method, auth: self.auth }
    }
    /// The bounded body a write may carry (`writeBodyCap` in server.mjs).
    pub fn body_cap(&self) -> usize {
        if let Some(cap) = self.max_body_bytes {
            cap
        } else if self.id == "companion-voice" {
            MAX_VOICE_BODY_BYTES
        } else if self.kind == RouteKind::UpstreamWriteLarge {
            MAX_ATTACHMENT_BODY_BYTES
        } else if self.kind == RouteKind::UpstreamWrite {
            MAX_WRITE_BODY_BYTES
        } else {
            MAX_REQUEST_BODY_BYTES
        }
    }
}

fn run_path(params: &Params, tail: &str) -> String {
    format!("/api/codevalanche-desktop/agent/runs/{}{tail}", encode_component(params.run_id.as_deref().unwrap_or("")))
}

fn exact(words: &'static [&'static str]) -> Matcher {
    Box::new(move |segments| (segments == words).then(Params::default))
}

/// `companion/runs/{runId}/<verb>`
fn run_verb(verb: &'static str) -> Matcher {
    Box::new(move |segments| match segments {
        ["companion", "runs", run, last] if *last == verb => Some(Params { run_id: Some((*run).to_owned()), ..Params::default() }),
        _ => None,
    })
}

fn fixed(path: &'static str) -> Option<UpstreamBuilder> {
    Some(Box::new(move |_| path.to_owned()))
}

#[allow(clippy::too_many_arguments)]
fn route(
    id: &'static str,
    kind: RouteKind,
    method: &'static str,
    auth: RouteAuth,
    matcher: Matcher,
    upstream: Option<UpstreamBuilder>,
    body: Option<BodyBuilder>,
    max_body_bytes: Option<usize>,
) -> Route {
    Route { id, kind, method, auth, upstream_method: None, max_body_bytes, body, matcher, upstream, query: None }
}

use RouteAuth::DeviceSignature as SIGNED;
use RouteKind::*;

fn permissions_upstream(params: &Params) -> String {
    format!("/api/codevalanche-desktop/permissions?{}", params.query.as_deref().unwrap_or(""))
}

static ROUTES: LazyLock<Vec<Route>> = LazyLock::new(|| {
    let mut routes = vec![
        route("companion-permissions", Upstream, "GET", SIGNED, exact(&["companion", "permissions"]), Some(Box::new(permissions_upstream)), None, None),
        // Owner, 11 Oct 2026: the harness's own starting mode; `part` comes from this PATH.
        route("companion-permissions-harness-mode", Upstream, "GET", SIGNED, exact(&["companion", "permissions", "harness-mode"]), Some(Box::new(permissions_upstream)), None, None),
        route("companion-admission-receipt", UpstreamWrite, "POST", SIGNED, exact(&["companion", "admissions", "receipt"]), fixed("/api/codevalanche-desktop/agent/admissions/receipt"), Some(build_companion_admission_receipt_body), None),
        route("companion-voice", UpstreamWriteLarge, "POST", SIGNED, exact(&["companion", "voice", "transcribe"]), fixed("/api/codevalanche-desktop/voice/transcribe"), Some(build_companion_voice_body), None),
        route("companion-run-steer", UpstreamWrite, "POST", SIGNED, run_verb("steer"), Some(Box::new(|p| run_path(p, "/steer"))), Some(build_companion_steer_body), Some(COMPANION_PROMPT_BODY_BYTES)),
        route("health", Bridge, "GET", RouteAuth::None, exact(&["health"]), None, None, None),
        route("pair", Bridge, "POST", RouteAuth::PairingCode, exact(&["pair"]), None, None, None),
        // Several PCs: a device removes itself (Remove on the other PC), with
        // its own signature; answered by the bridge, never the engine.
        route("device-self-revoke", Bridge, "POST", SIGNED, exact(&["companion", "devices", "self", "revoke"]), None, None, None),
        route("runs", Upstream, "GET", SIGNED, exact(&["mirror", "runs"]), fixed("/api/codevalanche-desktop/agent/runs"), None, None),
        route(
            "run-events-detail", Upstream, "GET", SIGNED,
            Box::new(|s| match s {
                ["mirror", "runs", run, "events", "detail"] => Some(Params { run_id: Some((*run).to_owned()), ..Params::default() }),
                _ => None,
            }),
            Some(Box::new(|p| run_path(p, "/events/detail"))), None, None,
        ),
        route(
            "run-events", Upstream, "GET", SIGNED,
            Box::new(|s| match s {
                ["mirror", "runs", run, "events"] => Some(Params { run_id: Some((*run).to_owned()), ..Params::default() }),
                _ => None,
            }),
            Some(Box::new(|p| run_path(p, "/events"))), None, None,
        ),
        // The stream tails the SAME read-only events endpoint; never the route that starts a run.
        route(
            "run-stream", Stream, "GET", SIGNED,
            Box::new(|s| match s {
                ["mirror", "runs", run, "stream"] => Some(Params { run_id: Some((*run).to_owned()), ..Params::default() }),
                _ => None,
            }),
            Some(Box::new(|p| run_path(p, "/events"))), None, None,
        ),
        route(
            "attachment", UpstreamBinary, "GET", SIGNED,
            Box::new(|s| match s {
                ["mirror", "attachments", workspace, attachment] => Some(Params {
                    workspace_id: Some((*workspace).to_owned()),
                    attachment_id: Some((*attachment).to_owned()),
                    ..Params::default()
                }),
                _ => None,
            }),
            Some(Box::new(|p| {
                format!(
                    "/api/codevalanche-desktop/agent/chat-attachments?workspaceId={}&attachmentId={}",
                    encode_component(p.workspace_id.as_deref().unwrap_or("")),
                    encode_component(p.attachment_id.as_deref().unwrap_or(""))
                )
            })),
            None, None,
        ),
        route("companion-options", Upstream, "GET", SIGNED, exact(&["companion", "options"]), fixed("/api/codevalanche-desktop/agent/companion"), None, None),
        route("companion-models", Upstream, "GET", SIGNED, exact(&["companion", "models"]), fixed("/api/codevalanche-desktop/models"), None, None),
        // PC resources (18 Dec 2026): HostLoadSnapshot v1. Each read is a watcher
        // lease on the desktop's sampler; with no reads it stops measuring.
        route("companion-host-load", Upstream, "GET", SIGNED, exact(&["companion", "host-load"]), fixed(HOST_LOAD_UPSTREAM), None, None),
        route("companion-run-start", UpstreamWrite, "POST", SIGNED, exact(&["companion", "runs"]), fixed("/api/codevalanche-desktop/agent/runs"), Some(build_companion_run_start_body), Some(COMPANION_PROMPT_BODY_BYTES)),
        route("companion-attachment", UpstreamWriteLarge, "POST", SIGNED, exact(&["companion", "attachments"]), fixed("/api/codevalanche-desktop/agent/chat-attachments"), Some(build_companion_attachment_body), None),
        route("companion-run-cancel", UpstreamWrite, "POST", SIGNED, run_verb("cancel"), Some(Box::new(|p| run_path(p, "/cancel"))), Some(build_companion_run_cancel_body), None),
        route("companion-question", UpstreamWrite, "POST", SIGNED, run_verb("question"), Some(Box::new(|p| run_path(p, "/question"))), Some(build_companion_question_answer_body), None),
        route("companion-run-recover", UpstreamWrite, "POST", SIGNED, run_verb("recover"), Some(Box::new(|p| run_path(p, "/recover"))), Some(build_companion_run_recover_body), None),
        // The decision word lives in the PATH; an unknown word is not a route at all.
        route(
            "companion-run-approval", UpstreamWrite, "POST", SIGNED,
            Box::new(|s| match s {
                ["companion", "runs", run, "approvals", decision] if native_approval_grant(decision).is_some() => Some(Params {
                    run_id: Some((*run).to_owned()),
                    decision: Some((*decision).to_owned()),
                    ..Params::default()
                }),
                _ => None,
            }),
            Some(Box::new(|p| run_path(p, "/approve"))), Some(build_companion_native_approval_body), None,
        ),
        // #91: the prompt queue, queued Steer and goals.
        Route {
            query: Some(read_companion_prompt_queue_query),
            ..route(
                "companion-prompt-queue", Upstream, "GET", SIGNED,
                Box::new(|s| match_workspace(s, 4, &[Some("prompt-queue")])),
                Some(Box::new(|p| format!("{}/prompt-queue?{}", workspace_path(p), p.query.as_deref().unwrap_or("")))), None, None,
            )
        },
        route(
            "companion-prompt-queue-intent", UpstreamWrite, "POST", SIGNED,
            Box::new(|s| match_workspace(s, 5, &[Some("prompt-queue"), Some("intents")])),
            Some(Box::new(|p| format!("{}/prompt-queue", workspace_path(p)))), Some(build_companion_prompt_queue_intent_body), Some(COMPANION_QUEUE_INTENT_BODY_BYTES),
        ),
        route(
            "companion-queued-steer", UpstreamWrite, "POST", SIGNED,
            Box::new(|s| match_workspace(s, 4, &[Some("queued-steer")])),
            fixed("/api/codevalanche-desktop/agent/queued-steer"), Some(build_companion_queued_steer_body), None,
        ),
        route(
            "companion-goals", Upstream, "GET", SIGNED,
            Box::new(|s| match_conversation(s, &["goals"])),
            Some(Box::new(|p| format!("{}/conversations/{}/goals", workspace_path(p), p.conversation_id.as_deref().unwrap_or("")))), None, None,
        ),
        route(
            "companion-goal-action", UpstreamWrite, "POST", SIGNED,
            Box::new(|s| match_conversation(s, &["goals", "actions"])),
            Some(Box::new(|p| format!("{}/conversations/{}/goals", workspace_path(p), p.conversation_id.as_deref().unwrap_or("")))), Some(build_companion_goal_action_body), None,
        ),
        // #118: conversation update/delete, live permission mode, archive list, slash commands.
        Route {
            upstream_method: Some("PATCH"),
            ..route("companion-conversation-update", UpstreamWrite, "POST", SIGNED, Box::new(|s| match_conversation_control(s, "update")), Some(Box::new(conversation_path)), Some(build_companion_conversation_update_body), None)
        },
        Route {
            upstream_method: Some("DELETE"),
            ..route("companion-conversation-delete", UpstreamWrite, "POST", SIGNED, Box::new(|s| match_conversation_control(s, "delete")), Some(Box::new(conversation_path)), Some(build_companion_conversation_delete_body), None)
        },
        route("companion-run-permission-mode", UpstreamWrite, "POST", SIGNED, run_verb("permission-mode"), Some(Box::new(|p| run_path(p, "/permission-mode"))), Some(build_companion_run_permission_mode_body), None),
        Route {
            query: Some(read_companion_archived_conversations_query),
            ..route(
                "companion-archived-conversations", Upstream, "GET", SIGNED, exact(&["companion", "archive", "conversations"]),
                Some(Box::new(|p| match p.query.as_deref() {
                    Some(query) if !query.is_empty() => format!("/api/codevalanche-desktop/archive/conversations?{query}"),
                    _ => "/api/codevalanche-desktop/archive/conversations".to_owned(),
                })),
                None, None,
            )
        },
        Route {
            query: Some(read_companion_harness_commands_query),
            ..route(
                "companion-harness-commands", Upstream, "GET", SIGNED, exact(&["companion", "harness-commands"]),
                Some(Box::new(|p| format!("/api/codevalanche-desktop/harness-commands?{}", p.query.as_deref().unwrap_or("")))), None, None,
            )
        },
        route("companion-harness-command-expand", UpstreamWrite, "POST", SIGNED, exact(&["companion", "harness-commands", "expand"]), fixed("/api/codevalanche-desktop/harness-commands"), Some(build_companion_harness_command_expand_body), None),
    ];
    routes.shrink_to_fit();
    routes
});

/// Every route the bridge knows (`listRoutes`).
pub fn list_routes() -> Vec<RouteSummary> {
    ROUTES.iter().map(Route::summary).collect()
}

/// The route with this id, for the integrator and tests.
pub fn route_by_id(id: &str) -> Option<&'static Route> {
    ROUTES.iter().find(|route| route.id == id)
}

const SCOPE_KEYS: &str = "connectionId,harnessId,modelId,workspaceRoot";
const SCOPE_KEYS_WITH_PROJECT: &str = "connectionId,harnessId,modelId,workspaceId,workspaceRoot";

/// The permission scope query shared by the catalogue and the harness-mode read.
fn permission_scope_query(query: &Query, harness_mode: bool) -> Result<String, RouteRefusal> {
    let refused = || RouteRefusal::new(400, "permission_scope_invalid");
    if harness_mode {
        let mut keys: Vec<&str> = query.keys().collect();
        keys.sort_unstable();
        let joined = keys.join(",");
        if joined != SCOPE_KEYS && joined != SCOPE_KEYS_WITH_PROJECT {
            return Err(refused());
        }
    }
    let workspace_root = query.get("workspaceRoot").unwrap_or("");
    let model_id = query.get("modelId").unwrap_or("");
    let harness_id = query.get("harnessId").unwrap_or("");
    let connection_id = query.get("connectionId").unwrap_or("");
    let project = companion_workspace_id(query.get("workspaceId").map(|id| Value::String(id.to_owned())).as_ref()).map_err(|()| refused())?;
    if !contracts::workspace_root(js::js_trim(workspace_root))
        || !contracts::opaque_id(model_id)
        || !contracts::native_permission_contract_id(harness_id)
        || !contracts::connection_id(connection_id)
    {
        return Err(refused());
    }
    let mut pairs = vec![("workspaceRoot", workspace_root), ("modelId", model_id), ("harnessId", harness_id), ("connectionId", connection_id)];
    if let Some(id) = project.as_deref() {
        pairs.push(("workspaceId", id));
    }
    if harness_mode {
        pairs.push(("part", "harness-mode"));
    }
    Ok(encode_query(pairs))
}

/// `^[A-Za-z0-9_.-]{1,160}$`
fn attachment_segment(value: &str) -> bool {
    js::charset(value, 1, 160, |c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Resolve an inbound request to a route decision (`resolveRoute`). Never
/// returns a partially trusted result.
pub fn resolve_route(method: &str, raw_path: &str) -> Result<RouteDecision, RouteRefusal> {
    let Some(parsed) = parse_path(raw_path) else { return Err(RouteRefusal::new(400, "path_unparseable")) };
    let segments: Vec<&str> = parsed.pathname.split('/').filter(|segment| !segment.is_empty()).collect();
    if segments.iter().any(|segment| *segment == "." || *segment == "..") {
        return Err(RouteRefusal::new(400, "path_traversal"));
    }
    let method = method.to_ascii_uppercase();
    for route in ROUTES.iter() {
        let Some(mut params) = (route.matcher)(&segments) else { continue };
        if route.method != method {
            return Err(RouteRefusal::new(405, "method_not_allowed"));
        }
        if params.run_id.as_deref().is_some_and(|id| !contracts::run_id(id)) {
            return Err(RouteRefusal::new(400, "run_id_invalid"));
        }
        if params.workspace_id.as_deref().is_some_and(|id| !contracts::workspace_id(id)) {
            return Err(RouteRefusal::new(400, "workspace_id_invalid"));
        }
        if params.attachment_id.as_deref().is_some_and(|id| !attachment_segment(id)) {
            return Err(RouteRefusal::new(400, "attachment_id_invalid"));
        }
        if matches!(route.id, "run-events" | "run-stream" | "run-events-detail") {
            let read = read_run_events_query(&parsed.query, route.id == "run-events-detail", false)?;
            if read.is_paged() {
                params.page_read = Some(read);
            }
        }
        if matches!(route.id, "companion-permissions" | "companion-permissions-harness-mode") {
            params.query = Some(permission_scope_query(&parsed.query, route.id == "companion-permissions-harness-mode")?);
        }
        if let Some(reader) = route.query {
            params.query = Some(reader(&parsed.query).map_err(|reason| RouteRefusal::new(400, reason))?);
        }
        let upstream_path = route.upstream.as_ref().map(|build| {
            let base = build(&params);
            match params.page_read.as_ref().map(PageRead::query) {
                Some(query) => format!("{base}?{query}"),
                None => base,
            }
        });
        return Ok(RouteDecision { route, params, upstream_path });
    }
    Err(RouteRefusal::new(404, "route_not_found"))
}

static CHAT_ATTACHMENT_READ: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/codevalanche-desktop/agent/chat-attachments\?workspaceId=[A-Za-z0-9_.-]{1,128}&attachmentId=[A-Za-z0-9_.-]{1,160}$").expect("static pattern")
});
static EVENTS_MARKER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/events(?:/detail)?(?:\?|$)").expect("static pattern"));
static RUN_WRITE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/api/codevalanche-desktop/agent/runs/[A-Za-z0-9_-]{1,128}/(?:cancel|question|approve|steer|recover)$").expect("static pattern")
});
static RUN_ORCHESTRATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/api/codevalanche-desktop/agent/runs/[A-Za-z0-9_-]{1,128}/(?:input|run)$").expect("static pattern"));

fn permissions_read_allowed(path: &str) -> bool {
    let Some(search) = path.strip_prefix("/api/codevalanche-desktop/permissions?") else { return false };
    let query = Query::parse(search);
    let keys = query.keys().collect::<Vec<_>>().join(",").replacen("connectionId,workspaceId", "connectionId", 1);
    let shape = keys == "workspaceRoot,modelId,harnessId,connectionId"
        || (keys == "workspaceRoot,modelId,harnessId,connectionId,part" && query.get("part") == Some("harness-mode"));
    shape
        && query.get("workspaceRoot").is_some_and(|root| !root.is_empty())
        && contracts::opaque_id(query.get("modelId").unwrap_or(""))
        && companion_workspace_id(query.get("workspaceId").map(|id| Value::String(id.to_owned())).as_ref()).is_ok()
        && contracts::workspace_root(js::js_trim(query.get("workspaceRoot").unwrap_or("")))
        && query.get("harnessId").is_some_and(contracts::native_permission_contract_id)
        && contracts::connection_id(query.get("connectionId").unwrap_or(""))
}

/// True when the bridge may issue this upstream READ. Called immediately
/// before every upstream GET, so the closed set holds even if a future table
/// entry is added carelessly.
/// Several PCs: the catalog's placement view (workspaces only), the one
/// query the catalog read may carry upstream.
pub const COMPANION_PLACEMENT_UPSTREAM: &str = "/api/codevalanche-desktop/agent/companion?view=placement";

pub fn is_upstream_request_allowed(method: &str, upstream_path: &str) -> bool {
    if !method.eq_ignore_ascii_case("GET") {
        return false;
    }
    if upstream_path == "/api/codevalanche-desktop/agent/companion"
        || upstream_path == COMPANION_PLACEMENT_UPSTREAM
        || upstream_path == "/api/codevalanche-desktop/models"
        || upstream_path == HOST_LOAD_UPSTREAM
    {
        return true;
    }
    if upstream_path.starts_with("/api/codevalanche-desktop/permissions?") {
        return permissions_read_allowed(upstream_path);
    }
    if CHAT_ATTACHMENT_READ.is_match(upstream_path) {
        return true;
    }
    if EVENTS_MARKER.is_match(upstream_path) {
        return is_run_events_upstream_allowed(upstream_path);
    }
    if is_queue_goal_upstream_read_allowed(upstream_path) || is_conversation_control_upstream_read_allowed(upstream_path) {
        return true;
    }
    upstream_path == "/api/codevalanche-desktop/agent/runs"
}

/// True when the bridge may issue this upstream WRITE. A separate guard from
/// the read one, so neither can widen the other.
pub fn is_upstream_write_allowed(method: &str, upstream_path: &str) -> bool {
    if is_conversation_control_upstream_write_allowed(method, upstream_path) {
        return true;
    }
    if !method.eq_ignore_ascii_case("POST") {
        return false;
    }
    matches!(
        upstream_path,
        "/api/codevalanche-desktop/agent/runs"
            | "/api/codevalanche-desktop/agent/admissions/receipt"
            | "/api/codevalanche-desktop/agent/chat-attachments"
            | "/api/codevalanche-desktop/voice/transcribe"
    ) || is_queue_goal_upstream_write_allowed(upstream_path)
        || RUN_WRITE.is_match(upstream_path)
}

/// Private writes of the run-start sequence only (input → run). No inbound
/// path maps to them; the bridge constructs both bodies itself.
pub fn is_companion_run_orchestration_write_allowed(method: &str, upstream_path: &str) -> bool {
    method.eq_ignore_ascii_case("POST") && RUN_ORCHESTRATION.is_match(upstream_path)
}

/// `isCompanionPlainLocalWorkspaceRoot`.
pub fn is_companion_plain_local_workspace_root(value: &str) -> bool {
    contracts::workspace_root(value)
}
