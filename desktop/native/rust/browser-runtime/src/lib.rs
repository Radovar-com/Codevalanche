//! Browser domain authority shared by native HTTP ingress and preview tools.
#[cfg(test)]
extern crate codevalanche_browser_bootstrap as browser_bootstrap;
#[cfg(test)]
extern crate self as codevalanche_browser_runtime;
mod access;
mod events;
pub use access::BrowserWorkspaceAccess;
mod evidence;
mod owned_preview;
mod policy;
pub use owned_preview::{OwnedPreviewAction, OwnedPreviewSession};
mod preview;
mod screenshot;
mod targets;
use codevalanche_browser_cdp::Cancellation;
use codevalanche_browser_consent::{CancellationToken, ConsentStore, ProfileContext};
/// What a trusted native consumer of [`BrowserAuthority::consent_store`] asks with.
pub mod consent {
    pub use codevalanche_browser_consent::{
        CancellationToken, ConsentAnswer, ConsentStore, RequestInput,
    };
}
pub use codevalanche_browser_data::{
    field_utf, parse_fields, replace_json_object_field, RawFields,
};
use codevalanche_settings_domain::{SettingsEnvironment, SettingsStore};
pub use screenshot::{screenshot_policy, screenshot_receipt};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
pub use targets::{assert_visible_point, failure_kind, VISIBLE_BOUNDS_REFUSAL};

#[derive(Clone, Debug)]
pub struct BrowserSubject {
    pub tenant_id: String,
    pub user_id: String,
    pub roles: Vec<String>,
    pub disabled_actions: Vec<String>,
}
#[derive(Clone)]
pub struct BrowserRequest {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub subject: BrowserSubject,
    pub app_origin: String,
}
#[derive(Debug)]
pub struct BrowserAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl BrowserAnswer {
    pub fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: serde_json::to_vec(&body).expect("JSON value"),
        }
    }
    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: vec![],
            body: vec![],
        }
    }
}
#[derive(Clone)]
pub struct BrowserCancellation {
    pub(crate) cdp: Cancellation,
    pub(crate) consent: CancellationToken,
    pub(crate) identity: uuid::Uuid,
}
impl Default for BrowserCancellation {
    fn default() -> Self {
        Self {
            cdp: Cancellation::default(),
            consent: CancellationToken::default(),
            identity: uuid::Uuid::new_v4(),
        }
    }
}
impl BrowserCancellation {
    pub fn cancel(&self) {
        self.cdp.cancel();
        self.consent.cancel();
    }
}

pub struct BrowserAuthority {
    profile: ProfileContext,
    settings: SettingsStore,
    storage_root: PathBuf,
    environment: HashMap<String, String>,
    pub(crate) consents: ConsentStore,
    pub(crate) sessions: Mutex<HashMap<String, Arc<preview::SessionSlot>>>,
    command_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    pub(crate) generations: Mutex<HashMap<String, u64>>,
    pub(crate) launches: Mutex<HashMap<String, PreviewLaunch>>,
    pub(crate) active: Mutex<HashMap<(uuid::Uuid, uuid::Uuid), ActiveOperation>>,
    pub(crate) granted_origins: Mutex<HashMap<String, HashSet<String>>>,
    pub(crate) run_cancellations: Mutex<HashMap<String, BrowserCancellation>>,
    pub(crate) open_requests: Mutex<HashMap<String, policy::PendingOpen>>,
    pub(crate) human_epochs: Mutex<HashMap<String, u64>>,
    pub(crate) event_pump: Arc<events::EventPump>,
    pub(crate) retirement_epoch: AtomicU64,
    producers: Mutex<ProducerState>,
}
#[derive(Clone, Debug)]
pub struct PreviewLaunch {
    pub tenant_id: String,
    pub workspace_id: String,
    pub launch_id: String,
    pub url: String,
    pub status: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct OperationScope {
    pub tenant: String,
    pub user: String,
    pub workspace: String,
    pub artifact: String,
    pub run: String,
}
impl OperationScope {
    fn new(request: &BrowserRequest, input: &Value) -> Self {
        let workspace = input["workspaceId"].as_str().unwrap_or("").to_owned();
        let mut scope = Self {
            tenant: request.subject.tenant_id.clone(),
            user: request.subject.user_id.clone(),
            artifact: input["artifactWorkspaceId"]
                .as_str()
                .filter(|v| !v.is_empty())
                .unwrap_or(&workspace)
                .into(),
            workspace,
            run: input["runKey"]
                .as_str()
                .filter(|v| !v.is_empty())
                .unwrap_or("default")
                .into(),
        };
        if matches!(
            input["action"].as_str(),
            Some("consent_open" | "cancel" | "dispose" | "human_control")
        ) {
            if let Some(workspace) = input["sessionKey"]
                .as_str()
                .and_then(policy::session_workspace)
            {
                scope.workspace = workspace;
            }
        }
        scope
    }
    fn session_key(&self) -> String {
        serde_json::to_string(&(&self.tenant, &self.user, &self.workspace, &self.run))
            .expect("scope tuple")
    }
    fn same_session(&self, other: &Self) -> bool {
        self.tenant == other.tenant
            && self.user == other.user
            && self.workspace == other.workspace
            && self.run == other.run
    }
    fn wire_key(&self) -> String {
        format!("{}:{}", self.workspace, self.run)
    }
    fn registry_key(&self, producer: &Option<String>) -> String {
        serde_json::to_string(&(self.session_key(), producer)).expect("session owner tuple")
    }
    fn human_key(&self) -> String {
        serde_json::to_string(&(&self.tenant, &self.user, &self.artifact))
            .expect("human scope tuple")
    }
}
pub const PRODUCER_GENERATION_HEADER: &str = "x-codevalanche-browser-producer-generation";
pub const BROWSER_WORKING_DIRECTORY_ENV: &str = "CODEVALANCHE_DESKTOP_BROWSER_WORKING_DIRECTORY";
#[derive(Default)]
struct ProducerState {
    retired: HashSet<String>,
    tokens: HashMap<String, HashMap<uuid::Uuid, ProducerToken>>,
    run_scopes: HashMap<uuid::Uuid, HashSet<OperationScope>>,
}
struct ProducerToken {
    token: BrowserCancellation,
    active: usize,
    persistent: bool,
}
pub(crate) struct ProducerRequestGuard<'a> {
    authority: &'a BrowserAuthority,
    generation: String,
    identity: uuid::Uuid,
}
impl Drop for ProducerRequestGuard<'_> {
    fn drop(&mut self) {
        let mut state = self
            .authority
            .producers
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(tokens) = state.tokens.get_mut(&self.generation) {
            if let Some(binding) = tokens.get_mut(&self.identity) {
                binding.active = binding.active.saturating_sub(1);
                if binding.active == 0 && !binding.persistent {
                    tokens.remove(&self.identity);
                }
            }
            if tokens.is_empty() {
                state.tokens.remove(&self.generation);
            }
        }
    }
}
pub(crate) struct ActiveOperation {
    scope: OperationScope,
    launch_id: String,
    token: BrowserCancellation,
    producer: Option<String>,
    browser_work: bool,
}
pub(crate) struct OperationGuard<'a> {
    authority: &'a BrowserAuthority,
    id: (uuid::Uuid, uuid::Uuid),
}
struct CommandLease<'a> {
    authority: &'a BrowserAuthority,
    key: String,
    lock: Arc<Mutex<()>>,
}
impl Drop for CommandLease<'_> {
    fn drop(&mut self) {
        let mut locks = self
            .authority
            .command_locks
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if locks
            .get(&self.key)
            .is_some_and(|lock| Arc::ptr_eq(lock, &self.lock) && Arc::strong_count(lock) == 2)
        {
            locks.remove(&self.key);
        }
    }
}
impl Drop for OperationGuard<'_> {
    fn drop(&mut self) {
        self.authority
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.id);
    }
}
impl OperationGuard<'_> {
    fn enter_browser(&self) {
        if let Some(operation) = self
            .authority
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get_mut(&self.id)
        {
            operation.browser_work = true;
        }
    }
}
impl BrowserAuthority {
    /// Configuration is captured from the shell's launch environment. No IO or
    /// identity lookup happens until a request has passed native admission.
    pub fn from_values(environment: &HashMap<String, String>) -> Option<Arc<Self>> {
        if environment
            .get("CODEVALANCHE_DESKTOP_BROWSER_BACKEND")
            .is_some_and(|v| v == "playwright")
        {
            return None;
        }
        let settings = SettingsStore::new(match environment.get("CODEVALANCHE_DESKTOP_SETTINGS_PATH") {
            Some(path) => SettingsEnvironment::explicit(path),
            None => environment
                .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
                .map(SettingsEnvironment::user_data)
                .unwrap_or_default(),
        });
        let profile = settings
            .environment
            .settings_path()
            .map(ProfileContext::new)
            .unwrap_or_else(ProfileContext::unavailable);
        let storage_root = environment
            .get("CODEVALANCHE_WORKSPACE_ROOT")
            .map(PathBuf::from)
            .unwrap_or_default();
        let authority = Arc::new(Self {
            profile,
            settings,
            storage_root,
            environment: environment.clone(),
            consents: ConsentStore::new(),
            sessions: Mutex::new(HashMap::new()),
            command_locks: Mutex::new(HashMap::new()),
            generations: Mutex::new(HashMap::new()),
            launches: Mutex::new(HashMap::new()),
            active: Mutex::new(HashMap::new()),
            granted_origins: Mutex::new(HashMap::new()),
            run_cancellations: Mutex::new(HashMap::new()),
            open_requests: Mutex::new(HashMap::new()),
            human_epochs: Mutex::new(HashMap::new()),
            event_pump: Arc::new(events::EventPump::new()),
            retirement_epoch: AtomicU64::new(0),
            producers: Mutex::new(ProducerState::default()),
        });
        events::start(&authority);
        Some(authority)
    }
    pub fn handles(&self, path: &str) -> bool {
        matches!(
            path,
            "/api/codevalanche-desktop/browser-reachability"
                | "/api/codevalanche-desktop/browser/consent"
                | "/api/codevalanche-desktop/browser/downloads"
                | "/api/codevalanche-desktop/browser/history"
                | "/api/codevalanche-desktop/browser/screenshot"
                | "/api/codevalanche-desktop/browser/studio-bootstrap"
                | "/api/codevalanche-desktop/browser/preview"
        )
    }
    /// The shared question registry for trusted native browser consumers.
    pub fn consent_store(&self) -> ConsentStore {
        self.consents.clone()
    }
    pub fn answer(&self, request: BrowserRequest) -> BrowserAnswer {
        self.answer_with_cancel(request, BrowserCancellation::default())
    }
    pub fn answer_with_cancel(
        &self,
        request: BrowserRequest,
        cancel: BrowserCancellation,
    ) -> BrowserAnswer {
        self.answer_internal(request, cancel, None)
    }
    fn answer_internal(
        &self,
        request: BrowserRequest,
        cancel: BrowserCancellation,
        access: Option<BrowserWorkspaceAccess>,
    ) -> BrowserAnswer {
        if !self.handles(&request.path) {
            return BrowserAnswer::empty(404);
        }
        if let Some(access) = access {
            if !access.matches(self, &request, &cancel) {
                return BrowserAnswer::json(
                    403,
                    json!({"ok":false,"error":"browser_workspace_authorization_mismatch"}),
                );
            }
        } else if let Some(refusal) = authorize(&request.subject, &request.method, &request.path) {
            return refusal;
        }
        let _producer = match self.bind_producer_request(&request, &cancel) {
            Ok(guard) => guard,
            Err(_) => {
                return BrowserAnswer::json(
                    500,
                    json!({"ok":false,"error":"BrowserActionCancelled","code":"BrowserActionCancelled"}),
                )
            }
        };
        let mut answer = match request.path.as_str() {
            "/api/codevalanche-desktop/browser-reachability" => {
                let a = codevalanche_browser_data::reachability_route(
                    &self.profile_directory().unwrap_or_default(),
                    &request.method,
                    &request.query,
                    &request.body,
                );
                BrowserAnswer {
                    status: a.status,
                    headers: a.headers,
                    body: a.body,
                }
            }
            "/api/codevalanche-desktop/browser/history"
            | "/api/codevalanche-desktop/browser/downloads" => {
                let Some(dir) = self.profile_directory() else {
                    return BrowserAnswer::json(
                        503,
                        json!({"ok":false,"error":"browser_profile_unavailable"}),
                    );
                };
                let context = self.workspace_context(&request);
                let mut visible = HashMap::new();
                let mut in_scope = |workspace: &codevalanche_browser_data::Utf16String| {
                    let Some(id) = workspace.to_unicode() else { return false; };
                    *visible.entry(id).or_insert_with_key(|id| {
                        codevalanche_browser_bootstrap::contains_browser_workspace(&context, id)
                    })
                };
                let a = if request.path.ends_with("/history") {
                    codevalanche_browser_data::history_route_in_scope(
                        &dir,
                        &request.method,
                        &request.query,
                        &request.body,
                        &mut in_scope,
                    )
                } else {
                    codevalanche_browser_data::downloads_route_in_scope(
                        &dir,
                        &request.method,
                        &request.query,
                        &request.body,
                        &mut in_scope,
                    )
                };
                BrowserAnswer {
                    status: a.status,
                    headers: a.headers,
                    body: a.body,
                }
            }
            "/api/codevalanche-desktop/browser/consent" => {
                let a = self.consents.route_with_cancel(
                    &request.method,
                    &request.query,
                    &request.body,
                    &self.profile,
                    Some(&cancel.consent),
                );
                BrowserAnswer {
                    status: a.status,
                    headers: a.headers,
                    body: a.body,
                }
            }
            "/api/codevalanche-desktop/browser/studio-bootstrap" => {
                let a = codevalanche_browser_bootstrap::handle(
                    &request.method,
                    &request.query,
                    &self.workspace_context(&request),
                );
                BrowserAnswer {
                    status: a.status,
                    headers: a.headers,
                    body: a.body,
                }
            }
            "/api/codevalanche-desktop/browser/screenshot" => self.screenshot(&request, &cancel),
            "/api/codevalanche-desktop/browser/preview" => self.preview(&request, &cancel),
            _ => BrowserAnswer::empty(404),
        };
        if request.method == "HEAD" {
            answer.body.clear();
        }
        answer
    }
    fn profile_directory(&self) -> Option<PathBuf> {
        self.environment
            .get("CODEVALANCHE_DESKTOP_SETTINGS_PATH")
            .and_then(|p| PathBuf::from(p).parent().map(std::path::Path::to_path_buf))
            .or_else(|| {
                self.environment
                    .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
                    .map(PathBuf::from)
            })
    }
    pub(crate) fn workspace_context(
        &self,
        request: &BrowserRequest,
    ) -> codevalanche_browser_bootstrap::Context {
        codevalanche_browser_bootstrap::Context {
            storage_root: self.storage_root.clone(),
            profile_dir: self
                .environment
                .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
                .map(PathBuf::from),
            tenant_id: request.subject.tenant_id.clone(),
            user_id: request.subject.user_id.clone(),
            pc_name: self
                .environment
                .get("COMPUTERNAME")
                .or_else(|| self.environment.get("HOSTNAME"))
                .cloned()
                .unwrap_or_default(),
            browser_policy: request
                .headers
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("x-browser-workspace-policy") && v == "1"),
            now: None,
        }
    }
    pub fn publish_launch(&self, launch: PreviewLaunch) {
        let key = launch_key(&launch.tenant_id, &launch.workspace_id);
        let previous = {
            let mut launches = self.launches.lock().unwrap_or_else(|p| p.into_inner());
            if launch.status == "running"
                && launches.get(&key).is_some_and(|previous| {
                    previous.launch_id == launch.launch_id && previous.status == "stopped"
                })
            {
                return;
            }
            launches.insert(key, launch.clone())
        };
        if let Some(previous) =
            previous.filter(|old| old.launch_id != launch.launch_id || launch.status != "running")
        {
            self.retire_launch_capabilities(
                &previous.tenant_id,
                &previous.workspace_id,
                &previous.launch_id,
            );
        }
    }
    pub fn retire_launch(&self, tenant: &str, workspace: &str, launch: &str) {
        let retired = {
            let mut launches = self.launches.lock().unwrap_or_else(|p| p.into_inner());
            match launches.get_mut(&launch_key(tenant, workspace)) {
                Some(current) if current.launch_id == launch => {
                    current.status = "stopped".into();
                    true
                }
                _ => false,
            }
        };
        if retired {
            self.retire_launch_capabilities(tenant, workspace, launch);
        }
    }
    fn cancel_operations(&self, select: impl Fn(&ActiveOperation) -> bool) {
        let tokens = self
            .active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .filter(|operation| select(operation))
            .map(|operation| operation.token.clone())
            .collect::<Vec<_>>();
        for token in tokens {
            token.cancel();
        }
    }
    fn retire_launch_capabilities(&self, tenant: &str, workspace: &str, launch: &str) {
        self.cancel_operations(|op| {
            op.scope.tenant == tenant && op.scope.workspace == workspace && op.launch_id == launch
        });
        let _ = self.close_preview_slots(|slot| {
            slot.scope.tenant == tenant
                && slot.scope.workspace == workspace
                && slot.launch_id == launch
        });
    }
    /// Retire browser-owned capabilities, never the independent account grant.
    pub fn retire_sessions(&self) {
        let mut producers = self.producers.lock().unwrap_or_else(|p| p.into_inner());
        self.retirement_epoch.fetch_add(1, Ordering::AcqRel);
        let active = std::mem::take(&mut *self.active.lock().unwrap_or_else(|p| p.into_inner()));
        for operation in active.into_values() {
            operation.token.cancel();
        }
        let producer_tokens = std::mem::take(&mut producers.tokens);
        producers.run_scopes.clear();
        for token in producer_tokens.into_values().flat_map(HashMap::into_values) {
            token.token.cancel();
        }
        let runs = std::mem::take(
            &mut *self
                .run_cancellations
                .lock()
                .unwrap_or_else(|p| p.into_inner()),
        );
        for token in runs.into_values() {
            token.cancel();
        }
        self.open_requests
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.granted_origins
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.human_epochs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        drop(producers);
        let _ = self.close_preview_slots(|_| true);
    }
    fn begin_operation(
        &self,
        scope: OperationScope,
        launch_id: String,
        token: &BrowserCancellation,
        producer: Option<String>,
        retirement: u64,
    ) -> OperationGuard<'_> {
        let lifecycle = self.producers.lock().unwrap_or_else(|p| p.into_inner());
        if self.retirement_epoch.load(Ordering::Acquire) != retirement
            || producer
                .as_ref()
                .is_some_and(|generation| lifecycle.retired.contains(generation))
        {
            token.cancel();
        }
        let id = (token.identity, uuid::Uuid::new_v4());
        self.active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(
                id,
                ActiveOperation {
                    scope,
                    launch_id,
                    token: token.clone(),
                    producer,
                    browser_work: false,
                },
            );
        OperationGuard {
            authority: self,
            id,
        }
    }
    fn command_lease(&self, scope: &OperationScope, producer: &Option<String>) -> CommandLease<'_> {
        let key = scope.registry_key(producer);
        let lock = self
            .command_locks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(key.clone())
            .or_default()
            .clone();
        CommandLease {
            authority: self,
            key,
            lock,
        }
    }
    pub(crate) fn producer_generation(
        request: &BrowserRequest,
    ) -> Result<Option<String>, codevalanche_browser_cdp::Error> {
        let mut values = request
            .headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case(PRODUCER_GENERATION_HEADER));
        let value = values.next();
        if values.next().is_some() {
            return Err(codevalanche_browser_cdp::Error::new(
                "BrowserActionCancelled",
            ));
        }
        match value {
            None => Ok(None),
            Some((_, value))
                if !value.is_empty()
                    && value.len() <= 256
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b)) =>
            {
                Ok(Some(value.clone()))
            }
            _ => Err(codevalanche_browser_cdp::Error::new(
                "BrowserActionCancelled",
            )),
        }
    }
    fn bind_producer_request(
        &self,
        request: &BrowserRequest,
        token: &BrowserCancellation,
    ) -> Result<Option<ProducerRequestGuard<'_>>, codevalanche_browser_cdp::Error> {
        let Some(generation) = Self::producer_generation(request)? else {
            return Ok(None);
        };
        let mut state = self.producers.lock().unwrap_or_else(|p| p.into_inner());
        if state.retired.contains(&generation) {
            drop(state);
            token.cancel();
            return Err(codevalanche_browser_cdp::Error::new(
                "BrowserActionCancelled",
            ));
        }
        let binding = state
            .tokens
            .entry(generation.clone())
            .or_default()
            .entry(token.identity)
            .or_insert_with(|| ProducerToken {
                token: token.clone(),
                active: 0,
                persistent: false,
            });
        binding.active += 1;
        Ok(Some(ProducerRequestGuard {
            authority: self,
            generation,
            identity: token.identity,
        }))
    }
    pub(crate) fn producer_commit<T>(
        &self,
        request: &BrowserRequest,
        cancel: &BrowserCancellation,
        commit: impl FnOnce() -> T,
    ) -> Result<T, codevalanche_browser_cdp::Error> {
        let generation = Self::producer_generation(request)?;
        let state = self.producers.lock().unwrap_or_else(|p| p.into_inner());
        if cancel.consent.is_cancelled()
            || generation
                .as_ref()
                .is_some_and(|generation| state.retired.contains(generation))
        {
            return Err(codevalanche_browser_cdp::Error::new(
                "BrowserActionCancelled",
            ));
        }
        let value = commit();
        drop(state);
        Ok(value)
    }
    pub(crate) fn register_run_token(
        &self,
        request: &BrowserRequest,
        key: String,
        bound: bool,
        input: &Value,
    ) -> BrowserCancellation {
        let generation = match Self::producer_generation(request) {
            Ok(value) => value,
            Err(_) => {
                let token = BrowserCancellation::default();
                token.cancel();
                return token;
            }
        };
        let mut state = self.producers.lock().unwrap_or_else(|p| p.into_inner());
        if generation
            .as_ref()
            .is_some_and(|generation| state.retired.contains(generation))
        {
            let token = BrowserCancellation::default();
            token.cancel();
            return token;
        }
        let token = {
            let mut runs = self
                .run_cancellations
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let entry = runs.entry(key).or_default();
            if !bound && entry.consent.is_cancelled() {
                *entry = BrowserCancellation::default();
            }
            entry.clone()
        };
        let mut scope = OperationScope::new(request, input);
        if let Some(preview) = input["sessionKey"]
            .as_str()
            .and_then(policy::session_workspace)
        {
            scope.workspace = preview;
        }
        state
            .run_scopes
            .entry(token.identity)
            .or_default()
            .insert(scope);
        if let Some(generation) = generation {
            state
                .tokens
                .entry(generation)
                .or_default()
                .entry(token.identity)
                .and_modify(|binding| binding.persistent = true)
                .or_insert_with(|| ProducerToken {
                    token: token.clone(),
                    active: 0,
                    persistent: true,
                });
        }
        token
    }
    /// A retired producer can never re-admit a queued request or persistent run.
    /// Native callers without a producer binding remain independent owners.
    pub fn retire_producer_generation(&self, generation: &str) {
        {
            let mut state = self.producers.lock().unwrap_or_else(|p| p.into_inner());
            state.retired.insert(generation.into());
            let tokens = state.tokens.remove(generation).unwrap_or_default();
            for (identity, binding) in tokens {
                binding.token.cancel();
                state.run_scopes.remove(&identity);
            }
        }
        self.cancel_operations(|operation| operation.producer.as_deref() == Some(generation));
        let _ = self.close_preview_slots(|slot| slot.producer.as_deref() == Some(generation));
        self.open_requests
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, pending| {
                if pending.producer.as_deref() == Some(generation) {
                    pending.cancel();
                    false
                } else {
                    true
                }
            });
        self.run_cancellations
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|key, _| {
                policy::parse_run_token_key(key)
                    .is_none_or(|scope| scope.producer.as_deref() != Some(generation))
            });
        self.granted_origins
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|key, _| {
                serde_json::from_str::<Vec<String>>(key)
                    .ok()
                    .is_none_or(|parts| parts.get(3).is_none_or(|owner| owner != generation))
            });
    }
    fn human_epoch(&self, scope: &OperationScope) -> u64 {
        *self
            .human_epochs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&scope.human_key())
            .unwrap_or(&0)
    }
    pub(crate) fn read_launch(
        &self,
        subject: &BrowserSubject,
        workspace: &str,
    ) -> Option<PreviewLaunch> {
        self.launches
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&launch_key(&subject.tenant_id, workspace))
            .cloned()
    }
    pub(crate) fn executable(&self, headless: bool) -> Option<PathBuf> {
        if let Some(path) = self
            .environment
            .get("CODEVALANCHE_DESKTOP_BROWSER_EXECUTABLE")
        {
            return Some(PathBuf::from(path));
        }
        let root = self
            .environment
            .get("PLAYWRIGHT_BROWSERS_PATH")
            .map(PathBuf::from)
            .or_else(|| {
                self.environment
                    .get("LOCALAPPDATA")
                    .map(|p| PathBuf::from(p).join("ms-playwright"))
            })?;
        let manifest: Value = serde_json::from_str(include_str!("pinned-browser.json")).ok()?;
        let browser = &manifest["browsers"][if headless { 1 } else { 0 }];
        let host = if cfg!(windows) && cfg!(target_arch = "x86_64") {
            "win-x64"
        } else if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
            "mac-arm64"
        } else if cfg!(target_os = "macos") && cfg!(target_arch = "x86_64") {
            "mac-x64"
        } else if cfg!(target_os = "linux") && cfg!(target_arch = "aarch64") {
            "linux-arm64"
        } else if cfg!(target_os = "linux") && cfg!(target_arch = "x86_64") {
            "linux-x64"
        } else {
            return None;
        };
        let path = root
            .join(format!(
                "{}-{}",
                browser["directoryName"].as_str()?,
                browser["revision"].as_str()?
            ))
            .join(browser["executables"][host].as_str()?);
        path.is_file().then_some(path)
    }
    pub(crate) fn temporary_profile(&self) -> PathBuf {
        self.environment
            .get("CODEVALANCHE_DESKTOP_BROWSER_TEMP_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!("codevalanche-cdp-{}", uuid::Uuid::new_v4()))
    }
}
impl Drop for BrowserAuthority {
    fn drop(&mut self) {
        self.event_pump.stop();
        self.retire_sessions();
    }
}
fn launch_key(tenant: &str, workspace: &str) -> String {
    serde_json::to_string(&(tenant, workspace)).expect("launch scope tuple")
}

fn authorize(subject: &BrowserSubject, method: &str, path: &str) -> Option<BrowserAnswer> {
    if subject.tenant_id.is_empty() || subject.user_id.is_empty() {
        return Some(BrowserAnswer::json(
            401,
            json!({"ok":false,"error":"Codevalanche identity provider rejected the request.","reasons":["identity-session-missing"]}),
        ));
    }
    let action = match (method, path) {
        (
            "GET" | "HEAD",
            "/api/codevalanche-desktop/browser-reachability"
            | "/api/codevalanche-desktop/browser/consent"
            | "/api/codevalanche-desktop/browser/downloads"
            | "/api/codevalanche-desktop/browser/history"
            | "/api/codevalanche-desktop/browser/studio-bootstrap",
        ) => "workspace.read",
        (
            "POST",
            "/api/codevalanche-desktop/browser/consent"
            | "/api/codevalanche-desktop/browser/history",
        )
        | (
            "DELETE",
            "/api/codevalanche-desktop/browser/downloads"
            | "/api/codevalanche-desktop/browser/history",
        ) => "desktop.settings_write",
        (
            "POST",
            "/api/codevalanche-desktop/browser/screenshot"
            | "/api/codevalanche-desktop/browser/preview",
        ) => "tool.invoke",
        _ => return None,
    };
    if subject.disabled_actions.iter().any(|a| a == action) {
        return Some(BrowserAnswer::json(
            403,
            json!({"ok":false,"error":format!("Action {action} is disabled by local Codevalanche constraints."),"reasons":["local-constraint"]}),
        ));
    }
    let has = |role: &str| subject.roles.iter().any(|r| r == role);
    let detail = match action {
        "workspace.read" => return None,
        "desktop.settings_write" if has("auditor") => {
            "Auditor role may not change desktop settings."
        }
        "desktop.settings_write" if has("owner") || has("tenant_admin") => return None,
        "desktop.settings_write" => "desktop.settings_write requires owner or tenant_admin role.",
        _ if has("auditor") => "Auditor role may not write, export, or invoke tools.",
        _ if has("tenant_admin") || has("owner") || has("editor") => return None,
        _ => "Tenant scope tool.invoke requires editor/owner/tenant_admin.",
    };
    Some(BrowserAnswer::json(
        403,
        json!({"ok":false,"error":detail,"reasons":["insufficient-rights"]}),
    ))
}

#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-runtime/configuration.rs"]
mod configuration_tests;
