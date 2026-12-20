//! The shared native owners the Projects host (L6f) and any other shell host
//! call, each over the one owner that already serves its route:
//!
//! - [`ShellOwners::models_for_caller`]: FN-2's models feed for the caller
//!   (`getCodevalancheDesktopModelsForCaller`), the `readFeed` of
//!   `createCodevalancheDesktopProjectsResourcesComposition`;
//! - [`ShellOwners::permissions_for_caller`]: the native permissions route
//!   (`getCodevalancheDesktopNativePermissionsForCaller`), the resource
//!   binding's `readPermissions` and the autonomy catalogue;
//! - [`ShellOwners::target_runtime`]: the runtime inventory row and executable
//!   identity of a harness (`resolveCodevalancheDesktopRuntimeInventory` +
//!   `readCodevalancheDesktopProjectsExecutableIdentity`), for `configure`'s
//!   target resolution and the resource binding;
//! - the harness registry and driver tables are `codevalanche_ai_connections::harness`
//!   (`codevalanche-harness-registry`), called directly.
//!
//! None of these keeps a copy of what it reads: the feed, the catalogue and
//! the inventory are the same answers the routes give.
use crate::proxy::http_ingress::session::AdmittedSession;
use codevalanche_agent_runtime::{
    fn2_adapter::Fn2AiPort,
    http::{metadata::dispatcher::MetadataService, AgentRequest, RequestLease},
    workspace::BodyState,
    AgentContext, AgentResult,
};
use codevalanche_ai_connections::harness::runtime::{self, ExecutableIdentity, HarnessCli};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc},
};

/// A caller-level refusal, as the Node `...ForCaller` helpers answer it.
#[derive(Debug, PartialEq)]
pub struct CallerRefusal {
    pub status: u16,
    pub body: Value,
}

/// `{ ok: false, error: "projects_resource_current_caller_required" }`, 401.
fn caller_required() -> CallerRefusal {
    CallerRefusal { status: 401, body: json!({"ok":false,"error":"projects_resource_current_caller_required"}) }
}

/// The session must still be current: Node re-enters `caller.session` and
/// every read below it refuses a lapsed one.
fn admitted(session: Option<&AdmittedSession>, now_ms: i64) -> Result<&AdmittedSession, CallerRefusal> {
    match session {
        Some(session) if !session.tenant_id.is_empty() && !session.user_id.is_empty() && session.expires_at_ms > now_ms => Ok(session),
        _ => Err(caller_required()),
    }
}

/// The owners over FN-2's live port and the composed metadata service.
#[derive(Clone)]
pub struct ShellOwners {
    pub fn2: Arc<Fn2AiPort>,
    pub metadata: Arc<MetadataService>,
}

struct Current;
impl RequestLease for Current {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

impl ShellOwners {
    /// The live owners, or `None` without FN-2's native owner (the same
    /// condition under which the `ai` and `metadata` owners relay).
    pub fn from_values(values: &BTreeMap<String, String>) -> Option<Self> {
        let (owner, context) = super::agents_owners_ai::connections(values)?;
        let fn2 = super::agents_owners_ai::port(owner, context)?;
        let metadata = super::agents_owners_commands::service(
            fn2.clone(),
            codevalanche_agent_runtime::http::metadata::companion::CompanionService::new(Arc::new(super::agents::ShellCompanion)),
        );
        Some(Self { fn2, metadata })
    }

    /// `getCodevalancheDesktopModelsForCaller(request, caller, { readOnly })`:
    /// 401 without a current caller, else FN-2's models feed.
    pub fn models_for_caller(&self, session: Option<&AdmittedSession>, now_ms: i64, read_only: bool) -> Result<Value, CallerRefusal> {
        admitted(session, now_ms)?;
        let query: &[(&str, &str)] = if read_only { &[("readOnly", "1")] } else { &[] };
        self.fn2.models_feed(query).map_err(|error| CallerRefusal { status: 503, body: json!({"ok":false,"error":error.code}) })
    }

    /// `getCodevalancheDesktopNativePermissionsForCaller(request, caller)`:
    /// 401 without a current caller, else the native permissions route's
    /// status and body for `query` (`workspaceRoot`, `workspaceId`, `modelId`,
    /// `harnessId`, `connectionId`, `part`), under the caller's projects
    /// context `ctx` (its tenant, owner and registry).
    pub fn permissions_for_caller(
        &self,
        session: Option<&AdmittedSession>,
        now_ms: i64,
        ctx: &AgentContext,
        query: &[(&str, &str)],
    ) -> Result<(u16, Value), CallerRefusal> {
        let session = admitted(session, now_ms)?;
        if session.tenant_id != ctx.projects.tenant_id || session.user_id != ctx.projects.owner_id {
            return Err(caller_required());
        }
        let request = AgentRequest {
            method: "GET".into(),
            path: "/api/codevalanche-desktop/permissions".into(),
            query: query.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
            query_pairs: Vec::new(),
            headers: Default::default(),
            body: BodyState::Absent,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        let response = self
            .metadata
            .dispatch(ctx, &request, Arc::new(Current), None)
            .ok_or_else(|| CallerRefusal { status: 404, body: json!({"ok":false,"error":"Not found."}) })?;
        let body = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
        Ok((response.status, body))
    }

    /// The runtime row and executable identity of `harness_id`'s CLI, as both
    /// Projects target paths read them; `enabled_provider` also requires that
    /// provider to be effectively enabled (`configure`). Refusals are Node's
    /// codes (`projects_target_route_unsupported`,
    /// `projects_native_runtime_unqualified`,
    /// `projects_native_executable_unqualified`/`_changed`/`_unreadable`).
    pub fn target_runtime(&self, harness_id: &str, enabled_provider: Option<&str>) -> Result<(HarnessCli, ExecutableIdentity), String> {
        let inventory = self.fn2.runtime_inventory().map_err(|error| error.code)?;
        let cli = runtime::harness_cli(&inventory, harness_id, enabled_provider).map_err(str::to_owned)?;
        let identity = runtime::executable_identity(std::path::Path::new(&cli.executable_path)).map_err(str::to_owned)?;
        Ok((cli, identity))
    }
}

#[cfg(test)]
#[path = "shared_owners_tests.rs"]
mod tests;
