//! In-process domain dispatch after the shell's current admission and audit.

mod routes;
pub use routes::*;
mod bindings;
pub use bindings::UpdateFeatureSignals;
mod features;
pub use codevalanche_automations_domain as automations;
pub use codevalanche_computer_use_domain as computer_use;
pub use codevalanche_desktop_host_domain::HttpReply;
pub use codevalanche_local_host_domain as local_host;
pub use codevalanche_settings_domain as settings;
pub use creator_native_updates as updates;
pub use features::{
    connect_updates_to_computer_use, NativeCleanupSignals, SharedSettingsProjection,
};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};

#[derive(Clone, Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub body: String,
    pub headers: BTreeMap<String, String>,
    pub now_ms: i64,
}
impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}
/// This is domain input from the shell's current admitted resource. It is not
/// parsed from request JSON and contains no cookie or authentication machinery.
#[derive(Clone, Debug)]
pub struct Context {
    pub tenant_id: String,
    pub session_id: String,
    pub user_id: String,
    pub source: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DispatchError {
    Unbound(Domain),
    DeferredAuthentication,
    ExternalAccountsService,
    MethodNotAllowed(&'static str),
    DomainFailure(Domain, &'static str),
}
pub type NativeHandler =
    Arc<dyn Fn(&Request, &Context) -> Result<HttpReply, DispatchError> + Send + Sync>;
#[derive(Default)]
pub struct Router {
    handlers: HashMap<Domain, NativeHandler>,
}
impl Router {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn bind(&mut self, domain: Domain, handler: NativeHandler) {
        self.handlers.insert(domain, handler);
    }
    /// Check availability before admitting a request to a domain that can act.
    pub fn is_bound(&self, domain: Domain) -> bool {
        self.handlers.contains_key(&domain)
    }
    /// A matched native domain with no supplied authority is an explicit error.
    /// Callers must never reinterpret that result as permission to replay a
    /// possibly committed mutation against a retained backend.
    pub fn dispatch(
        &self,
        request: &Request,
        context: &Context,
    ) -> Result<Option<HttpReply>, DispatchError> {
        let Some(route) = resolve(&request.path) else {
            return Ok(None);
        };
        let domain = match route.owner {
            Owner::Native(domain) => domain,
            Owner::Authentication => return Err(DispatchError::DeferredAuthentication),
            Owner::AccountsService => return Err(DispatchError::ExternalAccountsService),
        };
        if !route
            .methods
            .split(", ")
            .any(|method| method == request.method)
        {
            return Err(DispatchError::MethodNotAllowed(route.methods));
        }
        let handler = self
            .handlers
            .get(&domain)
            .ok_or(DispatchError::Unbound(domain))?;
        handler(request, context).map(Some)
    }
}
