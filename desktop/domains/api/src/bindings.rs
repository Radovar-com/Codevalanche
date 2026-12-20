use crate::*;
use codevalanche_automations_domain::{AdmittedContext, AutomationDomain, RouteRequest};
use codevalanche_computer_use_domain::ComputerUseRuntime;
use codevalanche_desktop_host_domain::{
    accounts::{AccountContext, AccountProvider, AccountRoute, AccountsDomain},
    adoption::{AdoptionAuthority, AdoptionIdentity},
    feature_flags::{FeatureFlagSignals, FeatureFlagsOwner},
    terminal_command::TerminalCommandOwner,
};
use codevalanche_local_host_domain::{local_servers, sandbox};
use codevalanche_settings_domain::{LosslessValue, SettingsProjection, SettingsStore};
use creator_native_updates::NativeUpdateService;
use serde_json::{json, Value};

impl Router {
    pub fn bind_computer_use(&mut self, runtime: Arc<ComputerUseRuntime>) {
        self.bind(
            Domain::ComputerUse,
            Arc::new(move |request, context| {
                let body = serde_json::from_str(&request.body).unwrap_or(Value::Null);
                let reply = runtime.handle(&request.method, body, !context.session_id.is_empty());
                let mut result = HttpReply::json(reply.status, reply.body);
                result.headers = reply.headers;
                Ok(result)
            }),
        );
    }
    pub fn bind_sandbox(
        &mut self,
        binding: Arc<dyn sandbox::PersonalCodexBinding + Send>,
        factory: Arc<dyn sandbox::MetadataSessionFactory + Send>,
        cache: Arc<dyn sandbox::SandboxCacheInvalidator + Send>,
        client_version: String,
    ) {
        struct Selected<'a> {
            binding: &'a dyn sandbox::PersonalCodexBinding,
            connection_id: Option<&'a str>,
            prepare: bool,
        }
        impl sandbox::PersonalCodexBinding for Selected<'_> {
            fn bind(&self) -> Result<Option<sandbox::MetadataBinding>, String> {
                match self.connection_id {
                    Some(id) => self.binding.bind_api_key(id, self.prepare),
                    None => self.binding.bind(),
                }
            }
        }
        self.bind(
            Domain::Sandbox,
            Arc::new(move |request, _| {
                let mut ids = request.query.iter().filter(|(name, _)| name == "connectionId");
                let connection_id = ids.next().map(|(_, id)| id.as_str());
                if connection_id.is_some_and(str::is_empty) || ids.next().is_some() {
                    return Ok(HttpReply::json(400, json!({"ok":false,"error":"invalid_connection_id"})));
                }
                let selected = Selected { binding: &*binding, connection_id, prepare: request.method == "POST" };
                let service = sandbox::SandboxDomain {
                    binding: &selected,
                    factory: &*factory,
                    cache: &*cache,
                    client_version: &client_version,
                };
                let reply = if request.method == "GET" {
                    service.get()
                } else {
                    service.post(request.body.as_bytes())
                };
                Ok(HttpReply::raw_json(
                    reply.status,
                    String::from_utf8(reply.body_bytes().to_vec()).expect("native JSON is UTF-8"),
                ))
            }),
        );
    }
    pub fn bind_local_servers(
        &mut self,
        pids: Arc<dyn local_servers::PreviewPidSource + Send>,
        workspaces: Arc<dyn local_servers::WorkspaceRegistry + Send>,
        collectors: Arc<dyn local_servers::Collectors + Send>,
    ) {
        self.bind(
            Domain::LocalServers,
            Arc::new(move |request, context| {
                let query = url::form_urlencoded::Serializer::new(String::new())
                    .extend_pairs(
                        request
                            .query
                            .iter()
                            .map(|(key, value)| (key.as_str(), value.as_str())),
                    )
                    .finish();
                let reply = local_servers::LocalServersDomain {
                    pids: &*pids,
                    workspaces: &*workspaces,
                    collectors: &*collectors,
                }
                .get(&context.tenant_id, &query);
                Ok(HttpReply::raw_json(
                    reply.status,
                    String::from_utf8(reply.body_bytes().to_vec()).expect("native JSON is UTF-8"),
                ))
            }),
        );
    }
    /// The shell supplies its existing native terminal handler directly. This
    /// alias introduces no second listener or transport to another process.
    pub fn bind_terminal(&mut self, native_terminal: NativeHandler) {
        self.bind(
            Domain::Terminal,
            Arc::new(move |request, context| {
                let Some(suffix) = request
                    .path
                    .strip_prefix("/api/codevalanche-desktop/terminal/")
                else {
                    return Ok(HttpReply::json(403, json!({"ok":false})).no_store("no-store"));
                };
                let mut request = request.clone();
                request.path = format!("/__codevalanche/terminal/{suffix}");
                native_terminal(&request, context)
            }),
        );
    }
    pub fn bind_settings(
        &mut self,
        store: SettingsStore,
        projection: Arc<dyn SettingsProjection>,
        warm_catalog: Arc<dyn Fn() + Send + Sync>,
    ) {
        self.bind(
            Domain::Settings,
            Arc::new(move |request, _| {
                let result = match request.method.as_str() {
                    "GET" => {
                        warm_catalog();
                        store.get_raw(&*projection)
                    }
                    "PUT" => store.put_raw(
                        &request.body,
                        request.header("x-codevalanche-settings-revision"),
                        &*projection,
                    ),
                    "POST" => store.post_raw(&request.body, &*projection),
                    _ => return Err(DispatchError::MethodNotAllowed("GET, PUT, POST")),
                }
                .map_err(|_| {
                    DispatchError::DomainFailure(Domain::Settings, "settings_io_failed")
                })?;
                let inspected = LosslessValue::parse(&result).map_err(|_| {
                    DispatchError::DomainFailure(Domain::Settings, "settings_response_invalid")
                })?;
                let status = inspected["statusCode"]
                    .as_u64()
                    .and_then(|status| u16::try_from(status).ok())
                    .unwrap_or(if inspected["ok"] == false { 400 } else { 200 });
                Ok(HttpReply::raw_json(status, result))
            }),
        );
    }
    pub fn bind_updates(&mut self, updates: Arc<NativeUpdateService>) {
        self.bind(
            Domain::Updates,
            Arc::new(move |request, _| {
                let (status, body) = if request.path.ends_with("/status") {
                    updates.handle_status()
                } else if request.path.ends_with("/idle") {
                    (200, updates.idle_json())
                } else {
                    let body =
                        serde_json::from_str::<Value>(&request.body).unwrap_or_else(|_| json!({}));
                    updates.handle_download(&request.method, &body)
                };
                Ok(HttpReply::json(status, body))
            }),
        );
    }
    pub fn bind_automations(&mut self, automations: Arc<AutomationDomain>) {
        self.bind(Domain::Automations,Arc::new(move|request,context|{
            let mut body=Value::Null;
            if matches!(request.method.as_str(),"POST"|"PATCH")&&!request.path.ends_with("/tick"){
                body=if request.body.trim().is_empty(){json!({})}else{match serde_json::from_str::<Value>(&request.body){Ok(body)=>body,Err(_)=>return Ok(HttpReply::json(400,json!({"ok":false,"error":"Invalid request body","issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]})))}};
                if !body.is_object(){return Ok(HttpReply::json(400,json!({"ok":false,"error":"Invalid request body"})));}
            }
            let result=automations.handle(RouteRequest{context:AdmittedContext{tenant_id:context.tenant_id.clone(),session_id:context.session_id.clone(),user_id:context.user_id.clone()},method:request.method.clone(),path:request.path.clone(),query:request.query.clone(),body,now_ms:request.now_ms});
            let mut reply=HttpReply::json(result.status,result.body);if let Some(allow)=result.allow{reply.headers.insert("Allow".into(),allow);}Ok(reply)
        }));
    }
    pub fn bind_feature_flags(&mut self, owner: Arc<FeatureFlagsOwner>) {
        self.bind(
            Domain::FeatureFlags,
            Arc::new(move |request, _| {
                owner
                    .handle(&request.method, &request.body)
                    .ok_or(DispatchError::MethodNotAllowed("GET, PUT"))
            }),
        );
    }
    pub fn bind_terminal_command(&mut self, owner: Arc<TerminalCommandOwner>) {
        self.bind(
            Domain::TerminalCommand,
            Arc::new(move |request, _| {
                owner
                    .handle(&request.method, &request.body)
                    .ok_or(DispatchError::MethodNotAllowed("GET, POST"))
            }),
        );
    }
    pub fn bind_accounts(&mut self, provider: Arc<dyn AccountProvider>, v2: bool) {
        self.bind(
            Domain::Accounts,
            Arc::new(move |request, context| {
                let route = if request.path.ends_with("/events") {
                    AccountRoute::Events
                } else if request.path.ends_with("/feedback") {
                    AccountRoute::Feedback
                } else {
                    AccountRoute::Account
                };
                let identity = AccountContext {
                    source: context.source.clone(),
                    user_id: context.user_id.clone(),
                    session_id: context.session_id.clone(),
                };
                Ok(AccountsDomain::new(&*provider, v2).handle(
                    route,
                    &request.method,
                    Some(&request.body),
                    Some(&identity),
                    request.now_ms,
                    request.header("content-type"),
                ))
            }),
        );
    }
    pub fn bind_adoption(&mut self, projects: Arc<dyn AdoptionAuthority>) {
        self.bind(
            Domain::Adoption,
            Arc::new(move |request, context| {
                let identity = AdoptionIdentity {
                    source: context.source.clone(),
                    tenant_id: context.tenant_id.clone(),
                    user_id: context.user_id.clone(),
                };
                codevalanche_desktop_host_domain::adoption::handle(
                    &*projects,
                    Some(&identity),
                    &request.method,
                    &request.body,
                )
                .ok_or(DispatchError::MethodNotAllowed("GET, POST"))
            }),
        );
    }
}
pub struct UpdateFeatureSignals(pub Arc<NativeUpdateService>);
impl FeatureFlagSignals for UpdateFeatureSignals {
    fn remotely_disabled(&self) -> bool {
        self.0.is_feature_disabled("phoneCompanion")
    }
}
