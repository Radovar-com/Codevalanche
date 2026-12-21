//! Port of `webRemotePhoneDispatch.mjs`: a browser's admitted request runs
//! through the phone's own upstream calls, inside the browser's scope (its
//! cancellation and the workspace policy header), and a write gets the same
//! audit entry a phone write gets. Reads add none.
use super::authority::{DispatchInput, Dispatched};
use super::codec::{fail, BoxFuture, Fail, Result, Signal};
use super::route::{self, PhonePolicy};
use super::run_binding::{self, BindingError};
use crate::events::text_delta::{read_text_delta_request, strip_text_delta_query, TextDeltaProducer};
use crate::policy::js::Query;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// What one native call answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpstreamResult {
    pub status: u16,
    pub text: String,
    /// The PC accepted the write and continues it in the background.
    pub detached: bool,
    pub run_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpstreamError {
    /// The call was cancelled (`AbortError`).
    Aborted,
    /// The browser's grant ended (`web_remote_not_approved`).
    NotApproved,
    Failed,
}

/// The browser's scope for every native subrequest it causes, detached
/// continuations included (`createScopedBridgeFetch`): an upstream
/// implementation must refuse once `signal` is aborted, cancel with it, add
/// the browser workspace policy header, and register detached work with
/// [`BrowserScope::continue_with`].
pub struct BrowserScope {
    pub signal: Signal,
    pub(crate) command: Option<crate::policy::dispatch::Command>,
    continuations: Mutex<Vec<BoxFuture<'static, ()>>>,
}

impl BrowserScope {
    pub fn new(signal: Signal) -> Self {
        Self { signal, command: None, continuations: Mutex::new(Vec::new()) }
    }
    /// `createScopedBridgeFetch`'s first check.
    pub fn check(&self) -> std::result::Result<(), UpstreamError> {
        if self.signal.is_aborted() {
            Err(UpstreamError::NotApproved)
        } else {
            Ok(())
        }
    }
    pub fn continue_with(&self, work: BoxFuture<'static, ()>) {
        if let Ok(mut list) = self.continuations.lock() {
            list.push(work);
        }
    }
    fn take(&self) -> Vec<BoxFuture<'static, ()>> {
        self.continuations.lock().map(|mut list| std::mem::take(&mut *list)).unwrap_or_default()
    }
}

/// The phone's upstream calls (part c/listener owns them): `callUpstream`,
/// `callUpstreamWrite` and `resolveCompanionRunStart`.
pub trait PhoneUpstream: Send + Sync {
    fn read<'a>(&'a self, upstream_path: &'a str, scope: &'a BrowserScope) -> BoxFuture<'a, std::result::Result<UpstreamResult, UpstreamError>>;
    fn write<'a>(&'a self, upstream_path: &'a str, body: &'a Value, scope: &'a BrowserScope) -> BoxFuture<'a, std::result::Result<UpstreamResult, UpstreamError>>;
    fn run_start<'a>(&'a self, body: &'a Value, upstream_path: &'a str, scope: &'a BrowserScope) -> BoxFuture<'a, std::result::Result<UpstreamResult, UpstreamError>>;
}

/// The bridge audit chain (part d owns it).
pub trait AuditSink: Send + Sync {
    fn append(&self, entry: Value) -> BoxFuture<'_, ()>;
}

/// What the protocol calls for an admitted browser request.
pub trait WebDispatch: Send + Sync {
    fn dispatch(&self, input: DispatchInput) -> BoxFuture<'_, Result<Dispatched>>;
}

/// `legacyBrowserAllowed`: an old (pre-Web-remote) browser pairing works
/// only while the check says so; a failing check pauses it.
pub fn legacy_browser_allowed(authorize: impl FnOnce(&str) -> Option<bool>, device_id: &str) -> bool {
    authorize(device_id) == Some(true)
}

/// The audit entry of a write; the run id the PC answered wins over the path's.
fn write_audit(session_id: &str, route: &route::WebRoute, result: &UpstreamResult) -> Value {
    let answered = if result.detached {
        result.run_id.clone()
    } else {
        serde_json::from_str::<Value>(&result.text).ok().and_then(|v| v.get("runId").and_then(Value::as_str).map(str::to_owned))
    };
    let run_id = answered.filter(|r| !r.is_empty()).or_else(|| route.params.get("runId").and_then(Value::as_str).filter(|r| !r.is_empty()).map(str::to_owned));
    let mut entry = serde_json::Map::new();
    entry.insert("deviceId".into(), json!(session_id));
    entry.insert("routeId".into(), json!(route.route_id));
    if let Some(run_id) = run_id {
        entry.insert("runId".into(), json!(run_id));
    }
    if let Some(decision) = route.params.get("decision").and_then(Value::as_str) {
        entry.insert("decision".into(), json!(decision));
    }
    entry.insert("outcome".into(), json!(if result.detached { "write_detached" } else { "write_relayed" }));
    Value::Object(entry)
}

pub struct PhoneDispatcher {
    policy: Arc<dyn PhonePolicy>,
    upstream: Arc<dyn PhoneUpstream>,
    audit: Option<Arc<dyn AuditSink>>,
    /// Catalog text deltas, one held catalog per browser session.
    text_delta: Arc<TextDeltaProducer>,
}

impl PhoneDispatcher {
    pub fn new(policy: Arc<dyn PhonePolicy>, upstream: Arc<dyn PhoneUpstream>, audit: Option<Arc<dyn AuditSink>>) -> Self {
        Self::with_text_delta(policy, upstream, audit, Arc::new(TextDeltaProducer::default()))
    }

    pub fn with_text_delta(policy: Arc<dyn PhonePolicy>, upstream: Arc<dyn PhoneUpstream>, audit: Option<Arc<dyn AuditSink>>, text_delta: Arc<TextDeltaProducer>) -> Self {
        Self { policy, upstream, audit, text_delta }
    }

    async fn run(&self, input: DispatchInput) -> Result<Dispatched> {
        if input.signal.is_aborted() {
            return fail("not_approved");
        }
        let original = input.route;
        // Rebuilt again from the browser's view, as Node does.
        let body = original.body.clone();
        // Only the catalog read speaks text deltas, and only to a browser that asked.
        let asked = (original.method == "GET").then(|| original.path.split_once('?').and_then(|(_, search)| read_text_delta_request(&Query::parse(search)))).flatten();
        let catalog_read = match &asked {
            Some(_) => Some(route::resolve(self.policy.as_ref(), "GET", &strip_text_delta_query(&original.path).unwrap_or_default(), None)?),
            None => None,
        };
        let (web_route, delta) = match catalog_read {
            Some(read) if read.route_id == "companion-options" => (read, asked),
            _ => (route::resolve(self.policy.as_ref(), &original.method, &original.path, body.as_ref())?, None),
        };
        if delta.is_some() {
            self.text_delta.pace(&input.session_id).await;
        }
        let mut scope = BrowserScope::new(input.signal.clone());
        // Use the approved browser session, never a scope supplied in the frame.
        let mut completion_watch = None;
        if let Some(id) = original.command_id {
            let signal = scope.signal.clone();
            // Every clone of the action holds this grant, including detached writes.
            let (hold, receiver) = tokio::sync::watch::channel(());
            let command = crate::policy::dispatch::Command::new(id, format!("browser:{}", input.session_id));
            scope.command = Some(command.while_authorized(move || { let _keep_alive = &hold; !signal.is_aborted() }));
            completion_watch = Some(receiver);
        }
        let upstream_error = |error: UpstreamError| match error {
            UpstreamError::Aborted | UpstreamError::NotApproved => Fail::web("not_approved"),
            UpstreamError::Failed => Fail::web("upstream_unavailable"),
        };
        let result = if let Some(request) = &delta {
            let read = self.upstream.read(&web_route.upstream_path, &scope).await.map_err(upstream_error)?;
            let text = self.text_delta.encode(&input.session_id, request, read.status, read.text);
            UpstreamResult { text, ..read }
        } else if web_route.method == "GET" {
            self.upstream.read(&web_route.upstream_path, &scope).await.map_err(upstream_error)?
        } else if web_route.route_id == "companion-run-start" {
            let body = web_route.body.clone().unwrap_or(Value::Null);
            let bound = run_binding::resolve(self.policy.as_ref(), &body, self.upstream.as_ref(), &scope).await.map_err(|error| match error {
                BindingError::Refused => Fail::web("route_refused"),
                BindingError::Aborted | BindingError::NotApproved => Fail::web("not_approved"),
            })?;
            self.upstream.run_start(&bound, &web_route.upstream_path, &scope).await.map_err(upstream_error)?
        } else {
            let body = web_route.body.clone().unwrap_or(Value::Null);
            self.upstream.write(&web_route.upstream_path, &body, &scope).await.map_err(upstream_error)?
        };
        // Before the abort check, as for phones: the write reached the PC.
        if web_route.method == "POST" {
            if let Some(audit) = &self.audit {
                audit.append(write_audit(&input.session_id, &web_route, &result)).await;
            }
        }
        if input.signal.is_aborted() {
            return fail("not_approved");
        }
        let (status, text) = if result.detached {
            let mut reply = serde_json::Map::new();
            reply.insert("ok".into(), json!(true));
            reply.insert("accepted".into(), json!(true));
            reply.insert("detached".into(), json!(true));
            if let Some(run_id) = &result.run_id {
                reply.insert("runId".into(), json!(run_id));
            }
            (202, Value::Object(reply).to_string())
        } else {
            (result.status, result.text)
        };
        if result.detached {
            if let Some(mut watch) = completion_watch {
                scope.continue_with(Box::pin(async move { let _ = watch.changed().await; }));
            }
        }
        let continuations = scope.take();
        let completion: Option<BoxFuture<'static, ()>> = (!continuations.is_empty()).then(|| {
            // `Promise.allSettled`: all run at once, a failure ends only its own.
            let handles: Vec<_> = continuations.into_iter().map(tokio::spawn).collect();
            Box::pin(async move {
                for handle in handles {
                    let _ = handle.await;
                }
            }) as BoxFuture<'static, ()>
        });
        Ok(Dispatched { status, text, completion })
    }
}

impl WebDispatch for PhoneDispatcher {
    fn dispatch(&self, input: DispatchInput) -> BoxFuture<'_, Result<Dispatched>> {
        Box::pin(self.run(input))
    }
}
