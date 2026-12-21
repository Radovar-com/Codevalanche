//! Web remote (part e) on the real phone policy and dispatch (part c).
//!
//! A browser admitted by Web remote runs through the phone's own closed route
//! table, validators and upstream calls: [`PhoneBridgePolicy`] is
//! `web_remote::route::PhonePolicy` on `policy`, and [`DispatcherUpstream`]
//! is `web_remote::phone_dispatch::PhoneUpstream` on the same
//! [`Dispatcher`] a phone's requests go through.
use std::sync::Arc;
use std::path::PathBuf;

#[path = "native_catalog.rs"]
mod native_catalog;
pub use native_catalog::browser_project_root;

use serde_json::{Map, Value};

use super::audit_chain::SharedAudit;
use crate::policy::bodies::{build_companion_model_choice, build_companion_run_start_body};
use crate::policy::dispatch::{DeviceAuthority, DispatchConfig, Dispatcher, Engine, Log, WriteOutcome};
use crate::policy::{contracts, is_upstream_request_allowed, is_upstream_write_allowed, resolve_route, route_by_id, Params, RouteAuth, RouteKind};
use crate::web_remote::codec::BoxFuture;
use crate::web_remote::phone_dispatch::{BrowserScope, PhoneDispatcher, PhoneUpstream, UpstreamError, UpstreamResult, WebDispatch};
use crate::web_remote::route::{PhonePolicy, PhoneRoute};

/// `policy.mjs` as Web remote reads it.
pub struct PhoneBridgePolicy;

fn params_map(params: &Params) -> Map<String, Value> {
    let mut map = Map::new();
    let mut put = |key: &str, value: &Option<String>| {
        if let Some(value) = value {
            map.insert(key.into(), Value::String(value.clone()));
        }
    };
    put("runId", &params.run_id);
    put("workspaceId", &params.workspace_id);
    put("attachmentId", &params.attachment_id);
    put("conversationId", &params.conversation_id);
    put("decision", &params.decision);
    put("query", &params.query);
    map
}

fn params_of(map: &Map<String, Value>) -> Params {
    let text = |key: &str| map.get(key).and_then(Value::as_str).map(str::to_owned);
    Params {
        run_id: text("runId"),
        workspace_id: text("workspaceId"),
        attachment_id: text("attachmentId"),
        conversation_id: text("conversationId"),
        decision: text("decision"),
        query: text("query"),
        page_read: None,
    }
}

impl PhonePolicy for PhoneBridgePolicy {
    fn resolve(&self, method: &str, path: &str) -> Option<PhoneRoute> {
        let decision = resolve_route(method, path).ok()?;
        Some(PhoneRoute {
            id: decision.route.id.to_owned(),
            device_signature: decision.route.auth == RouteAuth::DeviceSignature,
            upstream: decision.route.kind == RouteKind::Upstream,
            params: params_map(&decision.params),
            upstream_path: decision.upstream_path.unwrap_or_default(),
        })
    }
    fn upstream_request_allowed(&self, method: &str, upstream_path: &str) -> bool {
        is_upstream_request_allowed(method, upstream_path)
    }
    fn upstream_write_allowed(&self, method: &str, upstream_path: &str) -> bool {
        is_upstream_write_allowed(method, upstream_path)
    }
    fn rebuild_body(&self, route_id: &str, body: Option<&Value>, params: &Map<String, Value>) -> Option<Value> {
        let builder = route_by_id(route_id)?.body?;
        builder(body.unwrap_or(&Value::Null), &params_of(params)).ok()
    }
    fn run_start_body(&self, body: &Value) -> Option<Value> {
        build_companion_run_start_body(body, &Params::default()).ok()
    }
    fn model_choice(&self, choice: &Value) -> Option<Option<Value>> {
        build_companion_model_choice(Some(choice)).ok()
    }
    fn workspace_id_valid(&self, value: &Value) -> bool {
        value.as_str().is_some_and(contracts::workspace_id)
    }
}

/// A browser has no registry record; the Web remote authority decides its grant.
struct BrowserGrant;

impl DeviceAuthority for BrowserGrant {
    fn authorized(&self, _device_id: &str) -> bool {
        true
    }
}

/// The phone's upstream calls, for a browser.
struct DispatcherUpstream(Arc<Dispatcher>, PathBuf);

fn outcome(result: Result<WriteOutcome, String>) -> Result<UpstreamResult, UpstreamError> {
    match result {
        Ok(WriteOutcome::Relayed { status, text }) => Ok(UpstreamResult { status, text, detached: false, run_id: None }),
        Ok(WriteOutcome::Detached { run_id }) => Ok(UpstreamResult { status: 202, text: String::new(), detached: true, run_id }),
        Err(_) => Err(UpstreamError::Failed),
    }
}


/// A desktop path as the phone route table writes it, so it is spelled in one place.
fn desktop_path(route_id: &str) -> Option<String> {
    route_by_id(route_id).and_then(|route| route.fixed_upstream_path())
}

impl DispatcherUpstream {
    async fn local_rows(&self, path: &str, scope: &BrowserScope) -> Result<Value, UpstreamError> {
        scope.check()?;
        let reply = self.0.upstream_reader().get(path.to_owned()).await.map_err(|_| UpstreamError::Failed)?;
        scope.check()?;
        if reply.status != 200 || reply.text.len() > 16 * 1024 * 1024 {
            return Err(UpstreamError::Failed);
        }
        serde_json::from_str(&reply.text).map_err(|_| UpstreamError::Failed)
    }

    async fn view(&self, scope: &BrowserScope, runs: bool) -> Result<Value, UpstreamError> {
        let local = self.local_rows(&desktop_path("companion-options").ok_or(UpstreamError::Failed)?, scope).await?;
        let profile = self.1.clone();
        let catalog = tokio::task::spawn_blocking(move || native_catalog::eligible_catalog(local, &profile))
            .await.map_err(|_| UpstreamError::Failed)?.ok_or(UpstreamError::NotApproved)?;
        scope.check()?;
        if !runs {
            return Ok(catalog);
        }
        let history = self.local_rows(&desktop_path("runs").ok_or(UpstreamError::Failed)?, scope).await?;
        native_catalog::current_runs(&catalog, &history).ok_or(UpstreamError::NotApproved)
    }
}

impl PhoneUpstream for DispatcherUpstream {
    fn read<'a>(&'a self, upstream_path: &'a str, scope: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async move {
            scope.check()?;
            let runs = desktop_path("runs");
            if Some(upstream_path) == desktop_path("companion-options").as_deref() || Some(upstream_path) == runs.as_deref() {
                let filtered = self.view(scope, Some(upstream_path) == runs.as_deref()).await?;
                return Ok(UpstreamResult { status: 200, text: filtered.to_string(), detached: false, run_id: None });
            }
            if Some(upstream_path) != desktop_path("companion-models").as_deref() || scope.command.is_none() {
                return Err(UpstreamError::NotApproved);
            }
            let answer = self.0.upstream_reader().get(upstream_path.to_owned()).await.map_err(|_| UpstreamError::Failed)?;
            scope.check()?;
            Ok(UpstreamResult { status: answer.status, text: answer.text, detached: false, run_id: None })
        })
    }
    fn write<'a>(&'a self, upstream_path: &'a str, body: &'a Value, scope: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async move {
            scope.check()?;
            let Some(id) = desktop_path("runs").and_then(|runs| upstream_path.strip_prefix(runs.as_str())).and_then(|v| v.strip_prefix("/")).and_then(|v| v.strip_suffix("/cancel")) else {
                return Err(UpstreamError::NotApproved);
            };
            if scope.command.is_none() || !self.view(scope, true).await?["runs"].as_array().is_some_and(|rows| rows.iter().any(|r| r["runId"] == id)) {
                return Err(UpstreamError::NotApproved);
            }
            scope.check()?;
            outcome(self.0.call_upstream_write_as(upstream_path, body.clone(), "POST", scope.command.clone()).await)
        })
    }
    fn run_start<'a>(&'a self, body: &'a Value, upstream_path: &'a str, scope: &'a BrowserScope) -> BoxFuture<'a, Result<UpstreamResult, UpstreamError>> {
        Box::pin(async move {
            scope.check()?;
            if scope.command.is_none() || Some(upstream_path) != desktop_path("runs").as_deref() { return Err(UpstreamError::NotApproved); }
            outcome(self.0.resolve_companion_run_start_as(body.clone(), upstream_path, scope.command.clone()).await)
        })
    }
}

/// The policy and dispatch a Web remote `ServiceConfig` needs, on `engine`.
pub fn web_remote_dispatch(profile: PathBuf, engine: Arc<dyn Engine>, audit: Option<SharedAudit>, log: Log) -> (Arc<dyn PhonePolicy>, Arc<dyn WebDispatch>) {
    let policy: Arc<dyn PhonePolicy> = Arc::new(PhoneBridgePolicy);
    let dispatcher = Dispatcher::new(
        engine,
        Arc::new(BrowserGrant),
        Arc::new(audit.clone().unwrap_or_else(|| SharedAudit(Arc::new(super::MemoryAuditChain::default())))),
        log,
        DispatchConfig::default(),
    );
    let upstream: Arc<dyn PhoneUpstream> = Arc::new(DispatcherUpstream(Arc::new(dispatcher), profile));
    let audit = audit.map(|audit| Arc::new(audit) as Arc<dyn crate::web_remote::phone_dispatch::AuditSink>);
    let dispatch: Arc<dyn WebDispatch> = Arc::new(PhoneDispatcher::new(Arc::clone(&policy), upstream, audit));
    (policy, dispatch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_browser_sees_the_phone_table_and_its_validators() {
        let policy = PhoneBridgePolicy;
        let runs = policy.resolve("GET", "/mirror/runs").expect("mirror runs");
        assert!(runs.device_signature && runs.upstream);
        assert_eq!(runs.upstream_path, "/api/codevalanche-desktop/agent/runs");
        let steer = policy.resolve("POST", "/companion/runs/run_1/steer").expect("steer");
        assert_eq!(steer.params.get("runId"), Some(&json!("run_1")));
        assert!(policy.upstream_write_allowed("POST", &steer.upstream_path));
        assert!(policy.resolve("GET", "/nowhere").is_none());
        assert!(policy.workspace_id_valid(&json!("ws_1")));
        assert!(!policy.workspace_id_valid(&json!("../x")));
        assert!(policy.model_choice(&json!({ "connectionId": 1 })).is_none());
    }
}
