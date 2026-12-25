//! In-process desktop metadata route composition. Session/action admission is
//! supplied by the ingress, then the concrete workspace is rechecked here.
use super::{
    commands::{expansion_input, CommandRequest, CommandService},
    companion::CompanionService,
    permissions::PermissionService,
    route_input::{parse_strings, refusal, StringField},
    service::{self, MetadataResponse},
};
use crate::{
    http::{AgentRequest, RequestLease},
    AgentContext,
};
use serde_json::json;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

pub struct MetadataService {
    pub permissions: Arc<PermissionService>,
    pub commands: CommandService,
    pub companion: CompanionService,
}
impl MetadataService {
    pub fn dispatch(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: Arc<dyn RequestLease>,
        raw_body: Option<&[u8]>,
    ) -> Option<MetadataResponse> {
        match request.path.as_str() {
            "/api/codevalanche-desktop/agent/chat-attachments" => {
                Some(service::handle_attachment(ctx, request, lease.as_ref()))
            }
            "/api/codevalanche-desktop/agent/companion" if request.method == "GET" => {
                let view = super::companion::CatalogView::of_query(&request.query);
                Some(self.companion.handle_view(ctx, lease.as_ref(), view))
            }
            "/api/codevalanche-desktop/permissions" if request.method == "GET" => {
                use codevalanche_projects::answer_steps;
                answer_steps::begin();
                let mut response = self.permissions(ctx, request, lease);
                if let Some(steps) = answer_steps::finish() {
                    response.headers.insert(answer_steps::STEPS_HEADER.into(), steps);
                }
                Some(response)
            }
            "/api/codevalanche-desktop/harness-commands" => {
                Some(self.commands(ctx, request, lease.as_ref(), raw_body))
            }
            _ => None,
        }
    }
    fn permissions(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: Arc<dyn RequestLease>,
    ) -> MetadataResponse {
        if lease.assert_current().is_err() {
            return denied();
        }
        let q = &request.query;
        let mut query = serde_json::Map::new();
        for (key, value) in q {
            query.insert(key.clone(), json!(value));
        }
        let optional = |key, max| StringField::required(key).max(max).optional();
        if let Err(issues) = parse_strings(
            &serde_json::Value::Object(query),
            &[
                optional("workspaceRoot", 4096),
                optional("workspaceId", 512),
                optional("modelId", 512),
                optional("harnessId", 512),
                optional("connectionId", 512),
                optional("boot", 8),
                optional("part", 64),
            ],
            false,
        ) {
            return MetadataResponse::plain_json(400, refusal("workspace_root_required", issues));
        }
        let text = |key: &str| q.get(key).map(|s| crate::projection::js_trim(s)).unwrap_or("");
        let requested = text("workspaceRoot");
        if requested.is_empty() {
            return MetadataResponse::plain_json(
                400,
                json!({"ok":false,"error":"workspace_root_required"}),
            );
        }
        // With a workspace id the incumbent asks the direct resolver alone:
        // the root must be that workspace's, and every refusal is
        // `workspace_root_not_authorized`.
        // Two projects may share one folder (a folder added twice): the hint
        // names which of them is asking, so only that one is considered.
        let hint = text("workspaceId");
        let mut laps = codevalanche_projects::answer_steps::Laps::start();
        let resolved = resolve_workspace_named(
            ctx,
            requested,
            "workspace.read",
            lease.as_ref(),
            Some(hint).filter(|id| !id.is_empty()),
        );
        laps.lap("workspace");
        let root = match (hint.is_empty(), resolved) {
            (true, Ok(resolved)) => resolved.root,
            (false, Ok(resolved)) if resolved.manifest["id"] == hint => resolved.root,
            (true, Err(e)) => {
                return MetadataResponse::plain_json(400, json!({"ok":false,"error":e}))
            }
            (false, _) => {
                return MetadataResponse::plain_json(
                    400,
                    json!({"ok":false,"error":"workspace_root_not_authorized"}),
                )
            }
        };
        let model = text("modelId");
        let harness = text("harnessId");
        let connection = text("connectionId");
        let deadline = Instant::now() + Duration::from_secs(15);
        let result = if q.get("part").map(String::as_str) == Some("harness-mode") {
            self.permissions.mode(
                ctx,
                lease.clone(),
                model,
                harness,
                connection,
                &root,
                &request.cancelled,
                deadline,
            )
        } else if q.get("boot").map(String::as_str) == Some("1") {
            self.permissions.boot(
                ctx,
                model,
                harness,
                connection,
                &root,
                lease.clone(),
                &request.cancelled,
                deadline,
            )
        } else {
            self.permissions.catalog(
                ctx,
                lease.as_ref(),
                model,
                harness,
                connection,
                &root,
                &request.cancelled,
                deadline,
            )
        };
        // This subtotal includes the finer-grained probe times below it.
        laps.lap(if text("part") == "harness-mode" { "mode_total" }
            else if text("boot") == "1" { "boot_total" } else { "catalog_total" });
        let current = lease.assert_current();
        laps.lap("caller");
        if current.is_err() {
            return denied();
        }
        match result {
            Ok(value) => MetadataResponse::plain_json(200, value),
            Err(error) => {
                let code = if !error.code.is_empty()
                    && error.code.len() <= 128
                    && error
                        .code
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
                {
                    error.code
                } else {
                    if harness == "claude-code" {
                        "claude_permission_discovery_unavailable".into()
                    } else {
                        "codex_permissions_unavailable".into()
                    }
                };
                MetadataResponse::plain_json(503, json!({"ok":false,"error":code}))
            }
        }
    }
    fn commands(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
        raw_body: Option<&[u8]>,
    ) -> MetadataResponse {
        if lease.assert_current().is_err() {
            return denied();
        }
        if request.method == "GET" {
            let mut query = serde_json::Map::new();
            for (key, value) in &request.query {
                query.insert(key.clone(), json!(value));
            }
            let parsed = match parse_strings(
                &serde_json::Value::Object(query),
                &[
                    StringField::trimmed("workspaceRoot", 4096),
                    StringField::trimmed("harnessId", 128),
                    StringField::trimmed("connectionId", 512),
                    StringField::trimmed("driverId", 128),
                    StringField::required("modelConnectionId").max(512).optional(),
                    StringField::required("harnessVersion").max(256).optional(),
                    StringField::required("nativeAccountRef").max(512).optional(),
                ],
                false,
            ) {
                Ok(parsed) => parsed,
                Err(issues) => {
                    return MetadataResponse::command_json(
                        400,
                        refusal("exact_harness_workspace_connection_required", issues),
                    )
                }
            };
            let field = |index: usize| parsed[index].clone().unwrap_or_default();
            let (root, harness, connection, driver) = (field(0), field(1), field(2), field(3));
            let root = match resolve_root(ctx, &root, "workspace.read", lease) {
                Ok(v) => v,
                Err(e) => return MetadataResponse::command_json(400, json!({"error":e})),
            };
            let input = CommandRequest {
                workspace_root: root,
                driver_id: driver,
                harness_id: harness,
                connection_id: connection,
                model_connection_id: parsed[4].clone(),
                harness_version: parsed[5].clone(),
                native_account_ref: parsed[6].clone(),
            };
            let result = self.commands.catalog(
                ctx,
                lease,
                &input,
                &request.cancelled,
                Instant::now() + Duration::from_secs(15),
            );
            if lease.assert_current().is_err() {
                return denied();
            }
            return match result {
                Ok(value) => MetadataResponse::command_json(200, value),
                Err(error) => MetadataResponse::command_json(503, json!({"error":error.code})),
            };
        }
        if request.method != "POST" {
            return MetadataResponse::command_json(405, json!({"error":"method_not_allowed"}));
        }
        let length = request
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .map(|(_, v)| v.as_str());
        let body = match expansion_input(raw_body.unwrap_or(&[]), length) {
            Ok(v) => v,
            Err(refusal) => return MetadataResponse::command_json(400, refusal),
        };
        let root = match resolve_root(
            ctx,
            body["workspaceRoot"].as_str().unwrap_or(""),
            "workspace.read",
            lease,
        ) {
            Ok(v) => v,
            Err(e) => return MetadataResponse::command_json(400, json!({"error":e})),
        };
        let input = CommandRequest {
            workspace_root: root,
            driver_id: body["driverId"].as_str().unwrap().into(),
            harness_id: body["harnessId"].as_str().unwrap().into(),
            connection_id: body["connectionId"].as_str().unwrap().into(),
            model_connection_id: body["modelConnectionId"].as_str().map(str::to_owned),
            native_account_ref: body["nativeAccountRef"].as_str().map(str::to_owned),
            harness_version: body["harnessVersion"].as_str().map(str::to_owned),
        };
        let result = self.commands.expand(
            ctx,
            lease,
            &input,
            body["command"].as_str().unwrap(),
            body["sourceId"].as_str().unwrap(),
            body["arguments"].as_str().unwrap(),
            &request.cancelled,
            Instant::now() + Duration::from_secs(15),
        );
        if lease.assert_current().is_err() {
            return denied();
        }
        match result {
            Ok(value) => MetadataResponse::command_json(200, value),
            Err(error) => {
                let code = if error.code.starts_with("prompt-")
                    || error.code.starts_with("command-binding-")
                {
                    error.code
                } else {
                    "prompt-expansion-unavailable".into()
                };
                MetadataResponse::command_json(409, json!({"error":code}))
            }
        }
    }
}
fn denied() -> MetadataResponse {
    MetadataResponse::json(
        403,
        json!({"ok":false,"error":"codevalanche_agent_run_caller_required"}),
    )
}
/// A registry workspace a request root resolved to: the current manifest, the
/// registered root as the incumbent returns it, and its physical identity.
pub(crate) struct ResolvedWorkspace {
    pub manifest: serde_json::Value,
    pub root: String,
    pub canonical: std::path::PathBuf,
}
/// `isCodevalancheDesktopPlainLocalWorkspaceRoot` (Lot G, SEC-01).
fn plain_local_root(value: &str) -> bool {
    if value.starts_with("//")
        || value.starts_with("\\\\")
        || value.starts_with("/\\")
        || value.starts_with("\\/")
    {
        return false;
    }
    if cfg!(windows) {
        let bytes = value.as_bytes();
        bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/')
    } else {
        value.starts_with('/')
    }
}
/// Node's `path.resolve` spelling of a root, text only, never the disk.
fn lexical_resolve(value: &str) -> String {
    if cfg!(windows) {
        let text = std::path::absolute(value)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| value.to_owned());
        return text.to_lowercase();
    }
    let mut parts: Vec<String> = Vec::new();
    let joined = if value.starts_with('/') {
        value.to_owned()
    } else {
        format!(
            "{}/{value}",
            std::env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default()
        )
    };
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other.to_owned()),
        }
    }
    format!("/{}", parts.join("/"))
}
fn resolve_root(
    ctx: &AgentContext,
    root: &str,
    action: &str,
    lease: &dyn RequestLease,
) -> Result<String, &'static str> {
    resolve_workspace(ctx, root, action, lease).map(|resolved| resolved.root)
}
/// `resolveCodevalancheDesktopAuthorizedWorkspaceRoot` over the registry:
/// a root that is not a plain local folder must first match a registered
/// root by spelling; then the physical identities are compared and the
/// current manifest's policy is applied.
pub(crate) fn resolve_workspace(
    ctx: &AgentContext,
    root: &str,
    action: &str,
    lease: &dyn RequestLease,
) -> Result<ResolvedWorkspace, &'static str> {
    resolve_workspace_named(ctx, root, action, lease, None)
}
/// [`resolve_workspace`] restricted to one registered workspace when the
/// caller names it. Without the name the first project registered on the
/// folder wins, so a second project on the same folder (9 Nov 2026: "Sample
/// Shop" and "Sample Travel - West") was refused its own permission modes.
pub(crate) fn resolve_workspace_named(
    ctx: &AgentContext,
    root: &str,
    action: &str,
    lease: &dyn RequestLease,
    workspace_id: Option<&str>,
) -> Result<ResolvedWorkspace, &'static str> {
    if lease.assert_current().is_err() {
        return Err("workspace_root_not_authorized");
    }
    let requested_root = crate::projection::js_trim(root);
    if requested_root.is_empty() {
        return Err("workspace_root_required");
    }
    let rows = codevalanche_projects::registry::list(&ctx.projects)
        .map_err(|_| "workspace_root_not_authorized")?;
    let rows = if plain_local_root(requested_root) {
        rows
    } else {
        let key = lexical_resolve(requested_root);
        let matched: Vec<_> = rows
            .into_iter()
            .filter(|row| {
                row["rootDir"]
                    .as_str()
                    .map(crate::projection::js_trim)
                    .is_some_and(|candidate| {
                        !candidate.is_empty() && lexical_resolve(candidate) == key
                    })
            })
            .collect();
        if matched.is_empty() {
            return Err("workspace_root_not_registered");
        }
        matched
    };
    let requested =
        std::fs::canonicalize(requested_root).map_err(|_| "workspace_root_unresolved")?;
    for row in rows {
        if workspace_id.is_some_and(|id| row["id"].as_str() != Some(id)) {
            continue;
        }
        let Ok(path) = ctx.projects.root(&row) else {
            continue;
        };
        if std::fs::canonicalize(&path).ok().as_ref() != Some(&requested) {
            continue;
        }
        if ctx.projects.authorize_workspace(&row, action).is_err() {
            return Err("workspace_root_not_authorized");
        }
        let id = row["id"].as_str().ok_or("workspace_root_not_authorized")?;
        let current = codevalanche_projects::registry::get(&ctx.projects, id)
            .map_err(|_| "workspace_root_not_authorized")?;
        if ctx.projects.authorize_workspace(&current, action).is_err()
            || ctx
                .projects
                .root(&current)
                .ok()
                .and_then(|p| std::fs::canonicalize(p).ok())
                .as_ref()
                != Some(&requested)
            || lease.assert_current().is_err()
        {
            return Err("workspace_root_not_authorized");
        }
        let text = path.to_string_lossy();
        return Ok(ResolvedWorkspace {
            manifest: current,
            root: text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned(),
            canonical: requested,
        });
    }
    Err("workspace_root_not_registered")
}
