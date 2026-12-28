//! FN-3's adapter for the admitted native ingress: the agent runtime's routes
//! (`codevalanche_agent_runtime::http::routes::ROUTES`, 37 paths) answered by
//! the services the startup composition (`native_composition::agents`) built
//! from live owners. Nothing here builds an owner.
//!
//! Every route family is optional. A family whose service was not composed,
//! a workspace tail whose owner is missing, and every request the crate
//! itself declines (its dispatch returns `None`) relay to Node unchanged, so
//! a route the FN-3 crate implements later lights up without a shell change.
use crate::proxy::http_ingress::{
    extensions::{
        ExtensionHandler, ExtensionRequest, ExtensionResponse, ExtensionStream, StreamCheck,
        StreamDelivery, StreamFrame, StreamProgress, StreamSession,
    },
    session::AdmittedSession,
};
use ::http::Method;
use codevalanche_agent_runtime::{
    http::{
        metadata::{companion::CompanionService, dispatcher::MetadataService},
        prediction_service::PredictionService,
        response::AgentResponse, routes,
        runs::{execution::RunStreamAnswer, observation::ObservationAnswer, service::RunsService},
        AdmittedRequest, AgentRequest, NativeIngressAdmission, RequestLease,
    },
    sse::native::{ObservationIdentity, StreamRead},
    workspace::{BodyState, WorkspaceRuntime},
    AgentContext, AgentError, AgentResult,
};
use codevalanche_projects::{ProjectsContext, WorkspaceAuthorization};
use codevalanche_static_pages::{StudioMessageContract, MESSAGE_CONTRACT_HEADER};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc, RwLock},
};

#[path = "agents_permission_diagnostic.rs"]
mod permission_diagnostic;
#[path = "agents_live_running_work.rs"]
mod live_running_work;
#[path = "agents_test_events.rs"]
mod test_events;

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_AGENT_RUNTIME";
pub(crate) const MESSAGE_GENERATION: &str = "CODEVALANCHE_NATIVE_MESSAGE_GENERATION";
pub(crate) const MESSAGE_REFUSAL: &str = "CODEVALANCHE_NATIVE_MESSAGE_REFUSAL";

/// The workspace adapters whose handler needs one of FN-3's foreign owners
/// (conversations, browser, computer use, harness turns, turn custody,
/// queue). A composition that lacks the owner leaves the tail to Node.
pub const OWNER_TAILS: &[&str] = &[
    "harness-turn",
    "activity/computer-use",
    "browser-agent",
    "agent-turns",
    "prompt-queue",
];

/// The workspace adapter and the tails it may answer.
pub struct WorkspaceRoutes {
    pub runtime: Arc<WorkspaceRuntime>,
    /// Tails from [`OWNER_TAILS`] whose owner is the live one; every other
    /// tail needs only FN-1's registry and the session.
    pub owned: BTreeSet<&'static str>,
}

/// What the composition hands the adapter. Each `None` relays its routes.
pub struct AgentServices {
    pub authorization: Arc<dyn WorkspaceAuthorization>,
    pub runs: Option<Arc<RunsService>>,
    pub metadata: Option<Arc<MetadataService>>,
    /// The phone companion catalog: the shell's flag and FN-4's conversation
    /// reads, composed without the run runtime.
    pub companion: Option<Arc<CompanionService>>,
    /// The phone attachment route reads FN-1's registry only.
    pub attachments: bool,
    pub workspace: Option<WorkspaceRoutes>,
    pub prediction: Option<Arc<PredictionService>>,
    /// Whether `metadata`'s permissions route is live; without it
    /// `/permissions` relays while `harness-commands` answers natively.
    pub permissions: bool,
}
impl AgentServices {
    /// Whether this set answers `definition` (the matched route) natively.
    pub fn answers(&self, path: &str, definition: &str) -> bool {
        match family(path, definition) {
            Family::Runs => self.runs.is_some(),
            Family::Metadata => {
                self.metadata.is_some() && (definition != PERMISSIONS || self.permissions)
            }
            Family::Companion => self.companion.is_some() || self.metadata.is_some(),
            Family::Attachments => self.attachments,
            Family::Prediction => self.prediction.is_some(),
            Family::Workspace => self.workspace.as_ref().is_some_and(|workspace| {
                let tail = workspace_tail(definition);
                !OWNER_TAILS.contains(&tail) || workspace.owned.contains(tail)
            }),
        }
    }
}

static SERVICES: RwLock<Option<Arc<AgentServices>>> = RwLock::new(None);

/// The composition installs what it built: at startup, before the ingress,
/// and again when an owner that exists only later (the shell's process
/// authority) completes a family. Each request reads the current set.
pub fn install_services(services: Arc<AgentServices>) {
    *SERVICES.write().unwrap_or_else(|p| p.into_inner()) = Some(services);
}
pub fn installed_services() -> Option<Arc<AgentServices>> {
    SERVICES.read().unwrap_or_else(|p| p.into_inner()).clone()
}

fn absolute(environment: &HashMap<&str, &str>, key: &str) -> Option<PathBuf> {
    let value = environment.get(key)?.trim();
    let path = PathBuf::from(value);
    (!value.is_empty() && path.is_absolute()).then_some(path)
}

/// The base context every request starts from: the profile's roots, as the
/// Projects row reads them. Identity is the admitted session's, per request.
pub fn base_context(environment: &HashMap<&str, &str>) -> Option<ProjectsContext> {
    Some(ProjectsContext {
        storage_root: absolute(environment, "CODEVALANCHE_WORKSPACE_ROOT")?,
        profile_dir: absolute(environment, "CODEVALANCHE_DESKTOP_USER_DATA_DIR")?,
        home_dir: absolute(environment, codevalanche_platform::HOME_KEY)?,
        tenant_id: String::new(),
        owner_id: String::new(),
        now: String::new(),
        authorization: None,
    })
}

/// Called under [`FLAG`] while the ingress is built. Families are read per
/// request, so a family composed after the ingress starts answering then;
/// until one is installed every request relays.
pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let context = base_context(environment)?;
    Some(Arc::new(AgentIngress {
        context,
        services: Source::Installed,
        test_mode: None,
        message_contract: environment
            .get(MESSAGE_GENERATION)
            .zip(environment.get(MESSAGE_REFUSAL))
            .map(|(generation, refusal)| {
                StudioMessageContract::new(routes::MESSAGE_CONTRACT_REVISION, generation, refusal)
            }),
    }))
}

enum Source {
    Installed,
    Fixed(Arc<AgentServices>),
}

pub struct AgentIngress {
    context: ProjectsContext,
    services: Source,
    message_contract: Option<StudioMessageContract>,
    /// Whether the probe hook (`test_events`) is routed; `None` reads the
    /// process's `--test-mode`.
    test_mode: Option<bool>,
}
impl AgentIngress {
    /// A handler over a fixed set of services (tests and diagnostics).
    pub fn new(context: ProjectsContext, services: Arc<AgentServices>) -> Self {
        Self {
            context,
            services: Source::Fixed(services),
            message_contract: None,
            test_mode: None,
        }
    }
    #[cfg(test)]
    pub(crate) fn with_test_mode(mut self, on: bool) -> Self {
        self.test_mode = Some(on);
        self
    }
    fn test_mode(&self) -> bool {
        self.test_mode.unwrap_or_else(crate::playlist_mode::enabled)
    }
    #[cfg(test)]
    pub(crate) fn with_message_contract(mut self, contract: StudioMessageContract) -> Self {
        self.message_contract = Some(contract);
        self
    }
    fn services(&self) -> Option<Arc<AgentServices>> {
        match &self.services {
            Source::Installed => installed_services(),
            Source::Fixed(services) => Some(services.clone()),
        }
    }
}

/// The route table's own actions are applied by FN-3's admission per path;
/// the ingress admits the session for every method listed here.
const METHODS: &[(&str, &str)] = &[
    ("GET", ""),
    ("HEAD", ""),
    ("POST", ""),
    ("DELETE", ""),
    ("OPTIONS", ""),
];
/// The largest JSON body any FN-3 route reads: the phone attachment upload
/// (12 files of 10 MiB, base64 in JSON), within the ingress ceiling.
const ATTACHMENT_LIMIT: usize = 24 * 1024 * 1024;
const JSON_LIMIT: usize = 4 * 1024 * 1024;
const CHAT_ATTACHMENTS: &str = "/api/codevalanche-desktop/agent/chat-attachments";
const PREDICTION: &str = codevalanche_agent_runtime::http::prediction::PATH;
/// The companion catalog route; the proxy marks browser catalog reads on it.
pub(crate) const COMPANION: &str = "/api/codevalanche-desktop/agent/companion";
const PERMISSIONS: &str = "/api/codevalanche-desktop/permissions";
const WORKSPACES: &str = "/api/codevalanche/workspaces/";

/// The legacy `creator` spellings Node still serves under the same handlers.
fn canonical_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("/api/creator-desktop/") {
        format!("/api/codevalanche-desktop/{rest}")
    } else if let Some(rest) = path.strip_prefix("/api/creator/") {
        format!("/api/codevalanche/{rest}")
    } else {
        path.to_owned()
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Family {
    Runs,
    Metadata,
    Companion,
    Attachments,
    Prediction,
    Workspace,
}
fn family(path: &str, definition: &str) -> Family {
    if path == CHAT_ATTACHMENTS {
        Family::Attachments
    } else if path == PREDICTION {
        Family::Prediction
    } else if path == COMPANION {
        Family::Companion
    } else if definition.starts_with(WORKSPACES) {
        Family::Workspace
    } else if matches!(definition, PERMISSIONS | "/api/codevalanche-desktop/harness-commands") {
        Family::Metadata
    } else {
        Family::Runs
    }
}
fn workspace_tail(definition: &str) -> &str {
    if definition.ends_with("/harness-turn") {
        return "harness-turn";
    }
    definition
        .split_once("/[workspaceId]/")
        .map_or("", |(_, tail)| tail)
}

/// The session the ingress verified, until it expires; the ingress itself
/// drops a safe method's answer if the jar moved meanwhile.
struct SessionLease {
    expires_at_ms: i64,
}
impl RequestLease for SessionLease {
    fn assert_current(&self) -> AgentResult<()> {
        if (crate::proxy::cookies::now_ms() as i64) < self.expires_at_ms {
            Ok(())
        } else {
            Err(AgentError::new(
                403,
                "codevalanche_agent_run_caller_required",
                "codevalanche_agent_run_caller_required",
            ))
        }
    }
}

const BROWSER_POLICY_HEADER: &str = "x-browser-workspace-policy";

/// `withSession` for the agent routes: the ingress admitted only a LocalDev
/// or offline-account session, which holds every agent entitlement; the
/// identity is the session's and nothing in the request can change it.
pub struct SessionAdmission<'a> {
    session: AdmittedSession,
    message_contract: Option<&'a StudioMessageContract>,
}
impl SessionAdmission<'_> {
    fn lease(&self) -> SessionLease {
        SessionLease {
            expires_at_ms: self.session.expires_at_ms,
        }
    }
}
impl NativeIngressAdmission for SessionAdmission<'_> {
    fn admit(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        route: &routes::RouteMatch<'_>,
        _: &str,
    ) -> AgentResult<AdmittedRequest> {
        if ctx.projects.tenant_id.is_empty() || ctx.projects.owner_id.is_empty() {
            return Err(AgentError::new(401, "unauthorized", "Authentication required."));
        }
        if request.headers.contains_key(BROWSER_POLICY_HEADER) {
            return Err(AgentError::new(
                403,
                "browser_workspace_policy",
                "Browser access to app-private workspace roots is refused.",
            ));
        }
        let lease = self.lease();
        lease.assert_current()?;
        let path = route.definition.path;
        let base = "/api/codevalanche-desktop/agent/runs";
        if let Some(contract) = self.message_contract {
            if (path == codevalanche_agent_runtime::http::runs::admission_receipt::RECEIPT_PATH
                || path == base
                || path.strip_prefix(base).is_some_and(|tail| tail.starts_with('/')))
                && !contract.accepts(request.headers.get(MESSAGE_CONTRACT_HEADER).map(String::as_str))
            {
                return Err(AgentError::new(
                    409,
                    "studio_message_contract_incompatible",
                    contract.refusal(),
                ));
            }
        }
        Ok(AdmittedRequest {
            context: ctx.clone(),
            lease: Box::new(lease),
        })
    }
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c as u32, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff))
}

fn request_id(headers: &BTreeMap<String, String>) -> String {
    headers
        .get("x-request-id")
        .map(|s| js_trim(s))
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        })
        .map(str::to_owned)
        .unwrap_or_else(|| format!("req_{}", uuid::Uuid::new_v4().simple()))
}

fn extension(response: AgentResponse) -> ExtensionResponse {
    ExtensionResponse {
        status: response.status,
        headers: response.headers.into_iter().collect(),
        body: response.body,
    }
}

fn denied(error: AgentError, head: bool) -> ExtensionResponse {
    let mut response = AgentResponse::json(error.status, &json!({"ok":false,"error":error.message}));
    if head {
        response.body.clear();
    }
    extension(response)
}

impl AgentIngress {
    fn agent_request(&self, request: &ExtensionRequest<'_>, path: String) -> AgentRequest {
        let mut query = BTreeMap::new();
        let mut query_pairs = Vec::new();
        for (key, value) in
            url::form_urlencoded::parse(request.uri.query().unwrap_or("").as_bytes())
        {
            query
                .entry(key.to_string())
                .or_insert_with(|| value.to_string());
            query_pairs.push((key.into_owned(), value.into_owned()));
        }
        let mut headers = BTreeMap::<String, String>::new();
        for (name, value) in request.headers {
            let value: String = value.as_bytes().iter().map(|b| char::from(*b)).collect();
            headers
                .entry(name.as_str().into())
                .and_modify(|current| {
                    current.push_str(", ");
                    current.push_str(&value);
                })
                .or_insert(value);
        }
        let body = if request.body.is_empty() {
            BodyState::Absent
        } else {
            let text = String::from_utf8_lossy(request.body);
            match serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)) {
                Ok(value) => BodyState::Json(value),
                Err(_) => BodyState::Malformed,
            }
        };
        AgentRequest {
            method: request.method.as_str().into(),
            path,
            query,
            query_pairs,
            headers,
            body,
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    fn context(
        &self,
        authorization: &Arc<dyn WorkspaceAuthorization>,
        session: &AdmittedSession,
        headers: &BTreeMap<String, String>,
    ) -> Result<AgentContext, &'static str> {
        // `new Date().toISOString()`.
        let t = time::OffsetDateTime::now_utc();
        let now = format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            t.year(),
            u8::from(t.month()),
            t.day(),
            t.hour(),
            t.minute(),
            t.second(),
            t.millisecond()
        );
        let mut projects = self.context.clone();
        projects.tenant_id = session.tenant_id.clone();
        projects.owner_id = session.user_id.clone();
        projects.now = now.clone();
        projects.authorization = Some(authorization.clone());
        Ok(AgentContext {
            projects,
            request_id: request_id(headers),
            now,
        })
    }
}

/// A run's event stream keeps answering while the session that opened it is
/// current; once it lapses the stream ends with the revoked-identity frame.
struct SessionIdentity {
    expires_at_ms: i64,
}
impl ObservationIdentity for SessionIdentity {
    fn revoked(&self) -> bool {
        (crate::proxy::cookies::now_ms() as i64) >= self.expires_at_ms
    }
}

fn project_send_completion(
    ctx: &AgentContext,
    receipt: &serde_json::Value,
    result: &mut serde_json::Value,
) {
    let (Some(workspace), Some(conversation), Some(run)) = (
        receipt["workspaceId"].as_str(),
        receipt["conversationId"].as_str(),
        receipt["runId"].as_str(),
    ) else {
        return;
    };
    if result["runId"] != run {
        return;
    }
    let context = codevalanche_conversations::Context::new(ctx.projects.clone());
    if let Ok(Some(digest)) = codevalanche_conversations::messages::send_assistant_body_sha256(
        &context,
        workspace,
        conversation,
        run,
    ) {
        result["assistantBodySha256"] = json!(digest);
    }
}

/// The two run event streams, as the shell pulls their frames.
enum RunStream {
    Execution(codevalanche_agent_runtime::http::runs::execution::ExecutionStream),
    Observation(codevalanche_agent_runtime::sse::native::ObservationStream),
}
impl ExtensionStream for RunStream {
    fn next_frame(&mut self, wait: std::time::Duration) -> StreamFrame {
        let read = match self {
            Self::Execution(stream) => stream.recv_timeout(wait),
            Self::Observation(stream) => stream.recv_timeout(wait),
        };
        match read {
            Ok(StreamRead::Frame(bytes)) => StreamFrame::Data(bytes),
            Ok(StreamRead::Pending) => StreamFrame::Pending,
            Ok(StreamRead::Closed) | Err(_) => StreamFrame::End,
        }
    }
}

fn streamed(
    headers: BTreeMap<String, String>,
    stream: RunStream,
    head: bool,
) -> (ExtensionResponse, Option<Box<dyn ExtensionStream>>) {
    let response = ExtensionResponse {
        status: 200,
        headers: headers.into_iter().collect(),
        body: Vec::new(),
    };
    // A HEAD gets the stream's head only; dropping the stream detaches it.
    (response, (!head).then(|| Box::new(stream) as Box<dyn ExtensionStream>))
}

#[cfg(test)]
#[path = "agents_stream_session_tests.rs"]
mod stream_session_tests;

struct AdmittedRunStream {
    stream: Option<Box<dyn ExtensionStream>>,
    delivery: StreamDelivery,
    held: Option<(Vec<u8>, std::time::Instant)>,
    last_live_frame: Option<std::time::Instant>,
}

fn revoked_frame() -> Vec<u8> {
    codevalanche_agent_runtime::http::runs::execution::error_frame(
        "codevalanche_agent_run_identity_revoked",
    )
}

impl AdmittedRunStream {
    const KEEP_ALIVE: std::time::Duration = std::time::Duration::from_millis(
        codevalanche_agent_runtime::sse::protocol::HEARTBEAT_INTERVAL_MS as u64,
    );

    fn new(stream: Box<dyn ExtensionStream>, current: StreamSession, running_work: bool) -> Self {
        Self {
            stream: Some(stream),
            delivery: StreamDelivery {
                current,
                revoked: revoked_frame,
                progress: tokio::sync::watch::channel(StreamProgress::Quiet).0,
            },
            held: None,
            last_live_frame: running_work.then(std::time::Instant::now),
        }
    }

    fn pending_or_revoked(&mut self) -> StreamFrame {
        if self.delivery.check(StreamCheck::Continuity) {
            // Only a completed, empty live observation may renew the reader's
            // idle deadline. Never mask a stuck producer or a held data frame.
            if self.held.is_none() {
                if let Some(last) = self.last_live_frame.as_mut() {
                    if last.elapsed() >= Self::KEEP_ALIVE {
                        self.delivery.progress.send_replace(StreamProgress::KeepAlive);
                        *last = std::time::Instant::now();
                    }
                }
            }
            return StreamFrame::Pending;
        }
        self.stream.take();
        self.held.take();
        StreamFrame::Data(revoked_frame())
    }
}

impl ExtensionStream for AdmittedRunStream {
    fn delivery(&self) -> Option<StreamDelivery> {
        Some(self.delivery.clone())
    }

    fn next_frame(&mut self, wait: std::time::Duration) -> StreamFrame {
        let Some(stream) = self.stream.as_mut() else {
            return StreamFrame::End;
        };
        let frame = if let Some((bytes, since)) = self.held.take() {
            // A first refusal is not a logout. Keep this frame private and
            // leave later frames in the producer until the watcher resolves it.
            if since.elapsed() < StreamDelivery::RETRY && !self.delivery.check(StreamCheck::Ready) {
                self.held = Some((bytes, since));
                std::thread::sleep(wait);
                return self.pending_or_revoked();
            }
            StreamFrame::Data(bytes)
        } else {
            stream.next_frame(wait)
        };
        match frame {
            StreamFrame::End => {
                self.stream.take();
                StreamFrame::End
            }
            StreamFrame::Pending => self.pending_or_revoked(),
            StreamFrame::Data(bytes) => {
                self.delivery.progress.send_replace(StreamProgress::Authorizing);
                let granted = self.delivery.check(StreamCheck::Authorize);
                self.delivery.progress.send_replace(StreamProgress::Quiet);
                if granted {
                    if let Some(last) = self.last_live_frame.as_mut() {
                        *last = std::time::Instant::now();
                    }
                    return StreamFrame::Data(bytes);
                }
                self.held = Some((bytes, std::time::Instant::now()));
                self.pending_or_revoked()
            }
        }
    }
}

impl ExtensionHandler for AgentIngress {
    /// `POST runs/[runId]/run/stream` and `GET runs/[runId]/events/stream`:
    /// admitted as every runs route, then answered by the runs service's
    /// stream entries. Without the runs family both relay.
    fn serve_stream(
        &self,
        request: &ExtensionRequest<'_>,
    ) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        self.serve_stream_live(request, None)
    }

    /// The same streams, with the verifier of the session which admitted the
    /// request when the shell serves them (`None` from `serve_stream`).
    fn serve_stream_live(
        &self,
        request: &ExtensionRequest<'_>,
        live: Option<&dyn Fn() -> StreamSession>,
    ) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        let path = canonical_path(request.uri.path());
        let route = routes::route_for(&path)?;
        let definition = route.definition.path;
        let running_work = live_running_work::matches(definition);
        let observation = definition.ends_with("/[runId]/events/stream");
        let send = definition == "/api/codevalanche-desktop/agent/runs"
            && *request.method == Method::POST
            && request
                .headers
                .get_all("accept")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .any(|v| v.trim().eq_ignore_ascii_case("text/event-stream"));
        if !send && !observation && !running_work && !definition.ends_with("/[runId]/run/stream") {
            return None;
        }
        let head = *request.method == Method::HEAD;
        if running_work && !crate::feature_flags::agent_live_running_work_enabled() {
            return Some(Ok((live_running_work::disabled(head), None)));
        }
        let Some(services) = self.services() else {
            return running_work.then(|| Ok((live_running_work::unavailable(head), None)));
        };
        let Some(runs) = services.runs.clone() else {
            return running_work.then(|| Ok((live_running_work::unavailable(head), None)));
        };
        let agent = self.agent_request(request, path.clone());
        if send && !matches!(&agent.body, BodyState::Json(body) if body.get("send").is_some()) {
            return None;
        }
        let ctx = match self.context(&services.authorization, request.session, &agent.headers) {
            Ok(ctx) => ctx,
            Err(reason) => return Some(Err(reason)),
        };
        let admission = SessionAdmission {
            session: request.session.clone(),
            message_contract: self.message_contract.as_ref(),
        };
        let action = match request.method.as_str() {
            "OPTIONS" => None,
            "HEAD" => route.definition.action("GET"),
            method => route.definition.action(method),
        };
        let (ctx, lease): (AgentContext, Box<dyn RequestLease>) = match action {
            Some(action) => match admission.admit(&ctx, &agent, &route, action) {
                Ok(admitted) => (admitted.context, admitted.lease),
                Err(error) => return Some(Ok((denied(error, head), None))),
            },
            None => (ctx, Box::new(admission.lease())),
        };
        let identity = Arc::new(SessionIdentity {
            expires_at_ms: request.session.expires_at_ms,
        });
        let current = live.map(|make| make());
        let answer = if running_work {
            live_running_work::open(&runs, ctx, lease.as_ref(), request.method, &route.definition.allowed_methods())
        } else if observation {
            match runs.dispatch_observation(&ctx, &agent, lease.as_ref(), identity)? {
                ObservationAnswer::Refused(response) => (extension(response), None),
                ObservationAnswer::Stream { headers, stream } => {
                    streamed(headers, RunStream::Observation(stream), head)
                }
            }
        } else {
            let answer = if send {
                let project_session = current.clone();
                let admitted = match runs.start(&ctx, &agent, lease.as_ref()) {
                    Ok(answer) => answer,
                    Err(error) => Some(codevalanche_agent_runtime::http::runs::start::start_failure(error)),
                };
                runs.observe_send_stream(
                    &ctx,
                    &agent,
                    lease.as_ref(),
                    admitted,
                    identity,
                    move |ctx, receipt, result| {
                        if project_session.as_ref().is_some_and(|session| session(StreamCheck::Authorize)) {
                            project_send_completion(ctx, receipt, result);
                        }
                    },
                )
            } else {
                runs.dispatch_stream(&ctx, &agent, lease.as_ref(), identity)?
            };
            match answer {
                RunStreamAnswer::Refused(response) => (extension(response), None),
                RunStreamAnswer::Stream { headers, stream } => {
                    streamed(headers, RunStream::Execution(stream), head)
                }
            }
        };
        Some(Ok(match (answer, current) {
            ((head, Some(stream)), Some(current)) => (
                head,
                Some(Box::new(AdmittedRunStream::new(stream, current, running_work))),
            ),
            (answer, _) => answer,
        }))
    }

    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        METHODS
    }
    fn matches(&self, path: &str) -> bool {
        let path = canonical_path(path);
        if path == test_events::PATH {
            return self.test_mode() && self.services().is_some_and(|services| services.runs.is_some());
        }
        let Some(route) = routes::route_for(&path) else {
            return false;
        };
        if live_running_work::matches(route.definition.path) {
            return true;
        }
        self.services()
            .is_some_and(|services| services.answers(&path, route.definition.path))
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        match *method {
            Method::POST => ATTACHMENT_LIMIT,
            Method::DELETE => JSON_LIMIT,
            _ => 0,
        }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let path = canonical_path(request.uri.path());
        if path == test_events::PATH {
            return test_events::serve(self, request, path);
        }
        let route = routes::route_for(&path).ok_or("agent_route")?;
        let definition = route.definition.path;
        let services = self.services().ok_or("agent_services_unavailable")?;
        if !services.answers(&path, definition) {
            return Err("agent_family_unowned");
        }
        let head = *request.method == Method::HEAD;
        let agent = self.agent_request(request, path.clone());
        let ctx = self.context(&services.authorization, request.session, &agent.headers)?;
        let admission = SessionAdmission {
            session: request.session.clone(),
            message_contract: self.message_contract.as_ref(),
        };
        let family = family(&path, definition);
        if family == Family::Workspace {
            let mut agent = agent;
            if *request.method == Method::GET && workspace_tail(definition) == "browser-agent" {
                agent.cancelled = crate::proxy::http_ingress::client_gone::current();
            }
            let workspace = services.workspace.as_ref().ok_or("agent_workspace_unowned")?;
            return codevalanche_agent_runtime::http::dispatch_workspace(
                &ctx,
                &agent,
                &admission,
                &workspace.runtime,
            )
            .map(|response| extension(response.into()))
            .ok_or("agent_route_declined");
        }
        // The route's own OPTIONS and 405 answers precede admission, as the
        // crate's dispatchers order them.
        let action = match request.method.as_str() {
            "OPTIONS" => None,
            "HEAD" => route.definition.action("GET"),
            method => route.definition.action(method),
        };
        let admitted = match action {
            Some(action) => match admission.admit(&ctx, &agent, &route, action) {
                Ok(admitted) => Some(admitted),
                Err(error) => return Ok(denied(error, head)),
            },
            None => None,
        };
        let (ctx, lease): (AgentContext, Box<dyn RequestLease>) = match admitted {
            Some(admitted) => (admitted.context, admitted.lease),
            None => (ctx, Box::new(admission.lease())),
        };
        let answer = match family {
            Family::Runs => services.runs.as_ref().and_then(|runs| {
                let response = runs.dispatch(&ctx, &agent, lease.as_ref())?;
                if agent.method == "POST" && definition.ends_with("/cancel") {
                    use crate::native_composition::missions;
                    if let (Some(engine), Some(run_id)) = (missions::engine(), route.params.get("runId")) {
                        if let Err(error) = missions::confirmed_stop::apply(
                            &engine, &runs.runtime, &ctx, run_id, &response,
                            |state| missions::observation(false, state, 0, None).answer,
                        ) {
                            eprintln!("missions_confirmed_stop_deferred run={run_id} code={}", error.code);
                        }
                    }
                }
                Some(response)
            }),
            // Next's implicit OPTIONS (204 + allow) and HEAD (GET without a
            // body), as for the other families.
            Family::Metadata | Family::Prediction if agent.method == "OPTIONS" => {
                let mut response = codevalanche_projects::http::NativeResponse::empty(204);
                response
                    .headers
                    .insert("allow".into(), route.definition.allowed_methods().join(", "));
                Some(response.into())
            }
            Family::Metadata | Family::Prediction if action.is_none() => {
                Some(codevalanche_projects::http::NativeResponse::empty(405).into())
            }
            Family::Metadata => services.metadata.as_ref().and_then(|metadata| {
                let mut agent = agent;
                if head {
                    agent.method = "GET".into();
                }
                metadata
                    .dispatch(&ctx, &agent, Arc::from(lease), Some(request.body))
                    .map(|response| {
                        if !head {
                            if let Some(details) = permission_diagnostic::refusal(&agent, &response) {
                                crate::logging::warn("native_permission_catalog.refused", Some(details));
                            }
                        }
                        let mut response: AgentResponse = response.into();
                        if head {
                            response.body.clear();
                        }
                        response
                    })
            }),
            // The metadata dispatcher's own arm: GET only, anything else
            // relays.
            Family::Companion if agent.method == "GET" && agent.headers.get(crate::proxy::in_process::WEB_CATALOG).is_some_and(|v| v == "1") => {
                let catalog = services.companion.as_deref().or_else(|| services.metadata.as_ref().map(|m| &m.companion));
                catalog.map(|service| service.handle_browser(&ctx, lease.as_ref()).into())
            }
            Family::Companion => match (&services.companion, &services.metadata) {
                (Some(companion), _) if agent.method == "GET" => {
                    Some(companion.handle_view(&ctx, lease.as_ref(), codevalanche_agent_runtime::http::metadata::companion::CatalogView::of_query(&agent.query)).into())
                }
                (None, Some(metadata)) => metadata
                    .dispatch(&ctx, &agent, Arc::from(lease), None)
                    .map(Into::into),
                _ => None,
            },
            Family::Attachments => Some(
                codevalanche_agent_runtime::http::metadata::service::handle_attachment(
                    &ctx,
                    &agent,
                    lease.as_ref(),
                )
                .into(),
            ),
            Family::Prediction => services.prediction.as_ref().map(|prediction| {
                let content_type = agent.headers.get("content-type").map(String::as_str);
                let body = (!request.body.is_empty()).then_some(request.body);
                let method = if head { "GET" } else { agent.method.as_str() };
                let mut response: AgentResponse = prediction
                    .handle(&ctx, method, content_type, body, agent.cancelled.clone())
                    .into();
                if head {
                    response.body.clear();
                }
                response
            }),
            Family::Workspace => None,
        };
        answer.map(extension).ok_or("agent_route_declined")
    }
}

#[cfg(test)]
#[path = "agents_send_stream_tests.rs"]
mod send_stream_tests;
