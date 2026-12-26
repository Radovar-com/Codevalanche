//! In-process domain dispatch; the HTTP ingress owns session admission.
use crate::{
    accounts::AccountService,
    image_proxy::ImageProxy,
    local_ai::{
        engine::EngineRuntime,
        runtime_packs::{NativePackPreparer, RuntimePackService},
        LocalAiService,
    },
    models::{ModelsService, Selection},
    native_custody,
    qualification::{CliActivity, QualificationService, UpdateLeaseGate},
    routes,
    secrets::{CredentialSnapshot, SecretRuntime},
    services::{NativeServicesAuthority, Services},
    usage::UsageService,
    Context, Request, Response,
};
use crate::connections_runtime::RuntimeAuthority;
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    Tenant(&'static str),
    ShellPrivate,
}
struct UnknownActivity;
impl CliActivity for UnknownActivity {
    fn in_use(&self, _: &Context, _: &str) -> Result<bool, String> {
        Err("cli_update_active_state_unknown".into())
    }
}
pub fn admission(path: &str, method: &str) -> Option<Admission> {
    let route = routes::lookup(path)?;
    let method = if method == "HEAD" { "GET" } else { method };
    if !route.methods.contains(&method) {
        return None;
    }
    if route.owner == "secrets" {
        return Some(Admission::ShellPrivate);
    }
    if route.owner == "image_proxy" || route.path.ends_with("/models") {
        return Some(Admission::Tenant("workspace.read"));
    }
    let read = method == "GET"
        || route.path.ends_with("/providers/qualification")
        || route.path.ends_with("/qualification/updates/auto-update");
    Some(Admission::Tenant(if read {
        "desktop.settings_read"
    } else {
        "desktop.settings_write"
    }))
}

/// One native connection owner per admitted desktop profile. Session, tenant
/// and workspace admission must precede this blocking domain dispatch.
pub struct AiConnections {
    profile: PathBuf,
    accounts: AccountService,
    models: ModelsService,
    services: Services,
    local: LocalAiService,
    qualification: QualificationService,
    usage: UsageService,
    images: ImageProxy,
    secrets: Arc<SecretRuntime>,
    /// The scoped receipts of verification routes, and the tickets they claim.
    observer: crate::configured::authentication::Observer,
    /// The connection verification route, once the process holds the runtime authority.
    verifier: Option<crate::configured::verification::Verifier>,
    /// The qualification the flow services read, and the clock their records keep.
    qualifier: Arc<dyn crate::flows::setup_sources::Qualifier>,
    flow_clock: crate::flows::store::Clock,
    flow_cwd: Option<PathBuf>,
    /// `connections/native-setup`, created at first use from the first request's environment.
    setup: std::sync::OnceLock<Option<Arc<crate::flows::setup::SetupService>>>,
    /// `connections/login`, created the same way.
    login: std::sync::OnceLock<Option<Arc<crate::flows::login::LoginService>>>,
    /// The configured-connection inventory the models answer carries.
    feed: crate::feed::Feed,
}
impl AiConnections {
    pub fn new(base: &Context) -> Self {
        let observer = crate::configured::authentication::Observer::new(crate::configured::observation::Catalog::new(
            60_000,
            3_000,
            Arc::new(|| crate::configured::fsx::now_ms() as i64),
        ));
        let models = ModelsService::new();
        let invalidator = models.clone();
        let mut environment =
            native_custody::read_provider_environment(&base.user_data).unwrap_or_default();
        environment.extend(base.env.clone());
        let secrets = Arc::new(SecretRuntime::with_invalidator(
            environment,
            Arc::new(move || invalidator.invalidate()),
        ));
        Self {
            profile: base.user_data.clone(),
            accounts: AccountService::new(),
            models,
            services: Services::new(),
            local: LocalAiService::new(),
            qualification: QualificationService::new(),
            usage: UsageService::new(),
            images: ImageProxy::new(),
            secrets,
            verifier: None,
            qualifier: Arc::new(crate::flows::setup_sources::NativeQualifier),
            flow_clock: Arc::new(|| crate::configured::fsx::now_ms() as u64),
            flow_cwd: None,
            setup: std::sync::OnceLock::new(),
            login: std::sync::OnceLock::new(),
            feed: crate::feed::Feed::new(observer.clone(), RuntimeAuthority::shared()),
            observer,
        }
        .with_activity(Arc::new(UnknownActivity))
    }
    /// The authority the configured-connection inventory reads (this process's by default).
    pub fn with_feed_authority(mut self, authority: Arc<RuntimeAuthority>) -> Self {
        self.feed = self.feed.with_authority(authority);
        self
    }
    /// Where the inventory reads the ACP connections from.
    pub fn with_acp_source(mut self, source: Arc<dyn crate::feed::AcpSource>) -> Self {
        self.feed = self.feed.with_acp(source);
        self
    }
    /// `withCodevalancheDesktopConfiguredConnections` over a models answer.
    fn publish_inventory(&self, ctx: &Context, request: &Request, answer: serde_json::Value) -> Response {
        let settings = crate::models::settings_value(ctx);
        let options = crate::feed::Options {
            retry_identity_migration: request.query.get("fresh").is_some_and(|v| v == "1"),
            read_only: request.query.get("readOnly").is_some_and(|v| v == "1"),
            // The generation the answer was observed under: the one it names,
            // else the models route's own cache generation.
            observation_revision: Some(
                answer
                    .get("providerCatalogGeneration")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned)
                    .unwrap_or_else(|| self.models.provider_catalog_generation(ctx)),
            ),
        };
        let reading_lists = !options.read_only && self.verifier.as_ref().is_some_and(|verifier| verifier.refresh_lists(ctx));
        let mut published = self.feed.publish(ctx, answer, &settings, options);
        if let Some(answer) = published.as_object_mut().filter(|_| reading_lists) {
            answer.insert("revalidating".into(), serde_json::json!(true));
        }
        let mut response = Response::json(200, published);
        response.headers.insert("content-length".into(), response.body.len().to_string());
        response
    }
    /// Serve `connections/verify` against this process's runtime authority.
    pub fn with_runtime_authority(
        mut self,
        authority: Arc<crate::connections_runtime::RuntimeAuthority>,
    ) -> Self {
        self.verifier = Some(crate::configured::verification::Verifier::new(self.observer.clone(), authority));
        self
    }
    /// The qualification the flow services read (tests and oracles inject one).
    pub fn with_flow_qualifier(mut self, qualifier: Arc<dyn crate::flows::setup_sources::Qualifier>) -> Self {
        self.qualifier = qualifier;
        self
    }
    /// The clock the flow records are kept by.
    pub fn with_flow_clock(mut self, clock: crate::flows::store::Clock) -> Self {
        self.flow_clock = clock;
        self
    }
    /// The working directory the flow services ask the official CLIs from (the process's own by default).
    pub fn with_flow_cwd(mut self, cwd: PathBuf) -> Self {
        self.flow_cwd = Some(cwd);
        self
    }
    /// Whether this process holds the runtime authority `connections/verify` reads.
    pub fn serves_verification(&self) -> bool {
        self.verifier.is_some()
    }
    pub fn with_services_authority(mut self, authority: Arc<dyn NativeServicesAuthority>) -> Self {
        self.services = self.services.with_authority(authority);
        self
    }
    pub fn with_activity(mut self, activity: Arc<dyn CliActivity>) -> Self {
        let gate = UpdateLeaseGate::shared();
        self.qualification = QualificationService::with_activity(activity.clone(), gate.clone());
        let invalidator = self.models.clone();
        let packs = RuntimePackService::with_authorities(
            Arc::new(NativePackPreparer),
            activity,
            gate,
            Arc::new(move || invalidator.invalidate()),
        );
        let engine = EngineRuntime::shared();
        let invalidator = self.models.clone();
        engine.on_change(Arc::new(move || invalidator.invalidate()));
        self.local = LocalAiService::with_runtime(engine, packs);
        self
    }
    pub fn mark_studio_interactive(&self) {
        self.models.mark_studio_interactive();
    }
    /// Settings' non-observing read of the held runtime inventory.
    pub fn peek_runtime_inventory(&self, context: &Context) -> Option<serde_json::Value> {
        (context.user_data == self.profile)
            .then(|| self.models.peek_inventory(context))
            .flatten()
    }
    pub fn ensure_model_catalog(&self, context: &Context) {
        if context.user_data == self.profile {
            self.models.ensure_catalog(context);
        }
    }
    pub fn catalog_model_options(
        &self,
        context: &Context,
        provider_id: &str,
    ) -> Option<serde_json::Value> {
        (context.user_data == self.profile)
            .then(|| self.models.catalog_model_options(context, provider_id))
            .flatten()
    }
    pub fn retire_models(&self) {
        self.models.invalidate();
    }
    pub fn snapshot(&self, context: &Context) -> Result<CredentialSnapshot, &'static str> {
        if context.user_data != self.profile {
            return Err("native_profile_unavailable");
        }
        Ok(self.secrets.snapshot(context))
    }
    /// Internal model acquisition for a Claude Code run using the Anthropic API-key route.
    pub fn anthropic_api_key_models(&self, context: &Context) -> Result<serde_json::Value, &'static str> {
        for _ in 0..2 {
            let snapshot = self.snapshot(context)?;
            let models = self.models.project_anthropic_api_key_models(&snapshot.context);
            if snapshot.is_current() {
                return models.ok_or("native_metadata_invalid");
            }
        }
        Err("codevalanche_desktop_secret_authority_stale")
    }
    /// Metadata-only view of the same model connections used by GET models.
    /// The configured inventory adds presentation fields, never connections
    /// or model choices. It need not be published to inspect one selection.
    pub fn metadata_models(&self, context: &Context) -> Result<Arc<serde_json::Value>, &'static str> {
        self.read_models(context, None)
    }
    /// For an exact selection only. An unrelated local endpoint may be unobserved.
    pub fn selection_models(&self, context: &Context, driver: &str) -> Result<Arc<serde_json::Value>, &'static str> {
        self.read_models(context, Some(Selection { driver, local_claude: None, run: None }))
    }
    /// For a question about one connection, such as its permission mode. A list the app already
    /// holds answers when it `speaks` for the connection, so a question about one provider never
    /// waits for the list of another; otherwise the list is read.
    pub fn connection_models(
        &self, context: &Context, driver: &str, connection: &str, speaks: impl Fn(&serde_json::Value) -> bool,
    ) -> Result<Arc<serde_json::Value>, &'static str> {
        // No model and no program is named: the provider switched off, or the connection signed
        // out, still has the list read.
        let held = self.run_selection_models(context, driver, "", connection, "")?;
        if speaks(&held) { Ok(held) } else { self.selection_models(context, driver) }
    }
    /// Only admission supplies an exact choice. Metadata and account queries
    /// must still see all connection rows, including possible replacements.
    pub fn run_selection_models(
        &self, context: &Context, driver: &str, harness: &str, connection: &str, model: &str,
    ) -> Result<Arc<serde_json::Value>, &'static str> {
        let local_claude = (harness == "claude-code"
            && matches!(driver, "openai-compatible-local" | "lmstudio"))
            .then_some((connection, model));
        // The person's own local servers are asked every time: what they serve is theirs to change.
        let run = (!matches!(driver, "openai-compatible-local" | "lmstudio"))
            .then_some(crate::models::RunChoice { driver, harness, connection, model });
        self.read_models(context, Some(Selection { driver, local_claude, run }))
    }
    /// `metadata` with the model of a run added when the person's saved key lists it and
    /// this build has no row for it (22 Dec 2026). The chat offers those models by the
    /// same rule (`codevalancheDesktopConfiguredKeyModels.ts`); without this every run on
    /// one was refused `model_choice_not_offered`. It runs like the provider's own rows here.
    pub fn admit_listed_model(&self, metadata: Arc<serde_json::Value>, driver: &str, model: &str) -> Arc<serde_json::Value> {
        let rows = metadata["models"].as_array().map(Vec::as_slice).unwrap_or_default();
        let id = format!("{driver}:{model}");
        if rows.iter().any(|row| row["id"] == id.as_str()) {
            return metadata;
        }
        let template = rows.iter().find(|row| {
            row["provider"] == driver && row["providerStatus"] == "ready" && row["modelChoice"]["driverId"] == driver
                && row["harnessAvailability"].as_array().is_some_and(|all| {
                    all.iter().any(|one| one["harnessId"] == row["modelChoice"]["harnessId"] && one["executable"] == true)
                })
        });
        let Some(mut added) = template.cloned() else { return metadata };
        // An OpenAI key runs in Codex, which refuses a model its own list does not name.
        let mut codex = rows.iter().filter(|row| driver == "openai" && row["provider"] == "codex").peekable();
        if codex.peek().is_some() && !codex.any(|row| {
            row["connections"].as_array().is_none_or(|peers| peers.is_empty() || peers.iter().any(|peer| peer["isActive"] == true))
                && row["id"].as_str().and_then(|id| id.split_once(':')).is_some_and(|(_, bare)| bare == model)
        }) {
            return metadata;
        }
        if !self.verifier.as_ref().is_some_and(|verifier| verifier.lists_model(driver, model)) {
            return metadata;
        }
        let Some(row) = added.as_object_mut() else { return metadata };
        for field in ["reasoningEfforts", "defaultReasoningEffort", "nativeFastMode"] {
            row.remove(field);
        }
        row.insert("id".into(), id.into());
        row.insert("label".into(), model.into());
        row.insert("source".into(), "live-discovery".into());
        added["modelChoice"]["modelId"] = model.into();
        let mut metadata = Arc::unwrap_or_clone(metadata);
        if let Some(rows) = metadata["models"].as_array_mut() {
            rows.push(added);
        }
        Arc::new(metadata)
    }
    fn read_models(&self, context: &Context, selection: Option<Selection<'_>>) -> Result<Arc<serde_json::Value>, &'static str> {
        for _ in 0..2 {
            let snapshot = self.snapshot(context)?;
            let answer = self.models.metadata_models(&snapshot.context, selection);
            if snapshot.is_current() {
                return answer.map_err(|_| "native_metadata_unavailable");
            }
        }
        Err("codevalanche_desktop_secret_authority_stale")
    }
    pub fn secret_reloader(&self) -> Arc<dyn Fn(&str, &str) -> bool + Send + Sync> {
        crate::secrets::native_reloader(self.profile.clone(), self.secrets.clone())
    }
    pub fn services(&self) -> &Services {
        &self.services
    }
    /// Decode raw body/query bytes only after the ingress admitted the path,
    /// session and required permission returned by `admission`.
    pub fn handle_wire(
        &self,
        context: &Context,
        input: &crate::wire::WireRequest<'_>,
    ) -> Option<Response> {
        if crate::configured::owns(input.path) {
            return self.configured_route(context, input);
        }
        match crate::wire::decode(input) {
            Ok(request) => self.handle(context, &request),
            Err(crate::wire::DecodeError::Response(response)) => Some(response),
            Err(crate::wire::DecodeError::NotOwned) => None,
        }
    }
    /// `handle_wire_with_services_authority` for a request that carries its admitted
    /// session: the routes whose state is kept per session (`connections/native-setup`,
    /// `connections/login`) read it as `JSON.stringify([tenantId, userId])`.
    pub fn handle_wire_with_session(
        &self,
        context: &Context,
        input: &crate::wire::WireRequest<'_>,
        authority: Arc<dyn NativeServicesAuthority>,
        tenant_id: &str,
        user_id: &str,
        client_gone: Arc<std::sync::atomic::AtomicBool>,
    ) -> Option<Response> {
        if crate::flows::http::owns_setup(input.path) || crate::flows::http::owns_login(input.path) {
            return Some(self.flow_route(context, input, &crate::flows::common::session_key(tenant_id, user_id)));
        }
        self.handle_wire_scoped(context, input, authority, Some(client_gone))
    }
    /// A flow route exports GET and POST; any other method is the router's own answer.
    pub(crate) fn flow_route(&self, context: &Context, input: &crate::wire::WireRequest<'_>, session_key: &str) -> Response {
        let served = match crate::next_methods::resolve(crate::flows::http::EXPORTED, input.method) {
            crate::next_methods::Verdict::Reply(response) => return response,
            crate::next_methods::Verdict::Serve(method) => method,
        };
        if context.user_data != self.profile {
            return Response::error(503, "native_profile_unavailable");
        }
        let reply = if crate::flows::http::owns_setup(input.path) {
            let service = self
                .setup
                .get_or_init(|| {
                    let sources = crate::flows::setup_sources::SetupSources::new(context.clone(), self.observer.clone(), self.qualifier.clone(), self.flow_cwd.clone());
                    let user_data = context.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?;
                    crate::flows::setup::SetupService::new(Arc::new(sources), user_data, self.flow_clock.clone())
                })
                .clone();
            crate::flows::http::serve_setup(service.as_ref(), served, input.raw_query, input.body, session_key)
        } else if crate::flows::http::owns_login(input.path) {
            let service = self
                .login
                .get_or_init(|| {
                    let authority = self.verifier.as_ref().map(|v| v.authority.clone());
                    let profiles = crate::flows::login_profiles::LoginProfiles::new(context.clone(), self.observer.clone(), authority, self.flow_cwd.clone());
                    let user_data = context.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?;
                    crate::flows::login::LoginService::new(Arc::new(profiles), user_data, self.flow_clock.clone())
                })
                .clone();
            crate::flows::http::serve_login(service.as_ref(), served, input.raw_query, input.body, session_key)
        } else {
            return Response::error(500, "native_route_owner_missing");
        };
        let mut headers = BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]);
        if reply.no_store {
            headers.insert("cache-control".into(), "no-store".into());
        }
        let mut body = reply.body.into_bytes();
        if input.method == "HEAD" {
            headers.insert("content-length".into(), body.len().to_string());
            body.clear();
        }
        Response { status: reply.status, headers, body }
    }
    /// Workspace/conversation reads are bound to this admitted request's
    /// principal, while credential caches and OAuth jobs keep one owner.
    pub fn handle_wire_with_services_authority(
        &self,
        context: &Context,
        input: &crate::wire::WireRequest<'_>,
        authority: Arc<dyn NativeServicesAuthority>,
    ) -> Option<Response> {
        self.handle_wire_scoped(context, input, authority, None)
    }
    fn handle_wire_scoped(
        &self,
        context: &Context,
        input: &crate::wire::WireRequest<'_>,
        authority: Arc<dyn NativeServicesAuthority>,
        client_gone: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> Option<Response> {
        if crate::configured::owns(input.path) {
            return self.configured_route(context, input);
        }
        match crate::wire::decode(input) {
            Ok(request) => self.handle_scoped(context, &request, Some(authority), client_gone),
            Err(crate::wire::DecodeError::Response(response)) => Some(response),
            Err(crate::wire::DecodeError::NotOwned) => None,
        }
    }
    /// `connections/configuration` and `connections/auth-observation`: routes
    /// of the configured connections. Only their POST is exported; any other
    /// method is the router's own answer.
    fn configured_route(
        &self,
        context: &Context,
        input: &crate::wire::WireRequest<'_>,
    ) -> Option<Response> {
        if input.method != "POST" {
            return match crate::next_methods::resolve(&["POST"], input.method) {
                crate::next_methods::Verdict::Reply(response) => Some(response),
                crate::next_methods::Verdict::Serve(_) => None,
            };
        }
        if context.user_data != self.profile {
            return Some(Response::error(503, "native_profile_unavailable"));
        }
        if input.path == crate::configured::local_generation::PATH {
            return Some(crate::configured::local_generation::serve(context, input.body));
        }
        let reply = if crate::configured::verification::owns(input.path) {
            // Needs the runtime authority; without it this process cannot answer.
            self.verifier.as_ref()?.serve(context, input.body)
        } else if crate::configured::authentication::owns(input.path) {
            crate::configured::authentication::serve(context, &self.observer, input.body)
        } else {
            crate::configured::managed::serve(context, input.body)
        };
        let mut headers = BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]);
        if reply.no_store {
            headers.insert("cache-control".into(), "no-store".into());
        }
        Some(Response { status: reply.status, headers, body: reply.body.into_bytes() })
    }
    pub fn handle(&self, context: &Context, request: &Request) -> Option<Response> {
        self.handle_scoped(context, request, None, None)
    }
    fn handle_scoped(
        &self,
        context: &Context,
        request: &Request,
        authority: Option<Arc<dyn NativeServicesAuthority>>,
        client_gone: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> Option<Response> {
        let route = routes::lookup(&request.path)?;
        if context.user_data != self.profile {
            return Some(Response::error(503, "native_profile_unavailable"));
        }
        let mut request = request.clone();
        request.path = route.path.into();
        let served = match crate::next_methods::resolve(route.methods, &request.method) {
            crate::next_methods::Verdict::Serve(method) => method,
            crate::next_methods::Verdict::Reply(response) => return Some(response),
        };
        let head = request.method == "HEAD";
        request.method = served.into();
        for _ in 0..2 {
            let snapshot = self.secrets.snapshot(context);
            let ctx = &snapshot.context;
            let response = match route.owner {
                "accounts" => self.accounts.handle(ctx, &request),
                "models" if route.path.ends_with("/models") && request.method == "GET" => {
                    let answer = self.models.models_answer(ctx, &request);
                    if !snapshot.is_current() {
                        continue;
                    }
                    Some(answer.map_or_else(|error| error, |value| self.publish_inventory(ctx, &request, value)))
                }
                "models" => self.models.handle(ctx, &request),
                "services" => match &authority {
                    Some(authority) => self
                        .services
                        .clone()
                        .with_authority(authority.clone())
                        .handle_for_client(ctx, &request, client_gone.clone()),
                    None => self.services.handle_for_client(ctx, &request, client_gone.clone()),
                },
                "local_ai" => self.local.handle_for_client(ctx, &request, client_gone.clone()),
                "qualification" => self.qualification.handle(ctx, &request),
                "image_proxy" => self.images.handle(ctx, &request),
                "usage" => self.usage.handle(ctx, &request),
                "secrets" => self.secrets.handle(ctx, &request),
                _ => None,
            };
            let Some(mut response) = response else {
                return Some(Response::error(500, "native_route_owner_missing"));
            };
            if matches!(route.owner, "models" | "usage")
                && request.method == "GET"
                && !snapshot.is_current()
            {
                continue;
            }
            if head {
                response
                    .headers
                    .insert("content-length".into(), response.body.len().to_string());
                response.body.clear();
            }
            return Some(response);
        }
        Some(Response::error(
            409,
            "codevalanche_desktop_secret_authority_stale",
        ))
    }
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-domain.rs"
    ));
}
