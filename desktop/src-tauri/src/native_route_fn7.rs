//! Adapts FN-7 in-process domains to the session admitted by ingress 131.
use crate::proxy::{
    cookies,
    http_ingress::extensions::{ExtensionHandler, ExtensionRequest, ExtensionResponse},
    policy,
};
use codevalanche_desktop_domain_api::{
    self as api, Access, Context, DispatchError, Owner, Request, Router,
};
use std::{collections::HashMap, sync::Arc};

pub const MAX_BODY: usize = 1024 * 1024;

/// Startup composition supplies the domains' live collaborators. Without it,
/// or for a port it leaves empty, that domain stays unbound and Node answers.
pub type CollaboratorsFactory =
    Box<dyn Fn(&HashMap<&str, &str>) -> crate::fn7_host::Collaborators + Send + Sync>;
static COLLABORATORS: std::sync::OnceLock<CollaboratorsFactory> = std::sync::OnceLock::new();
pub fn install_collaborators(factory: CollaboratorsFactory) -> Result<(), &'static str> {
    COLLABORATORS
        .set(factory)
        .map_err(|_| "fn7_collaborators_already_installed")
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let ports = COLLABORATORS
        .get()
        .map(|factory| factory(environment))
        .unwrap_or_default();
    // The installed app says at every start which ports nobody is bound to, by
    // name: an empty port is a decision a person can read, not a silence.
    let census = ports.census();
    let names = |wanted: bool| -> Vec<&'static str> {
        census
            .iter()
            .filter(|(_, bound)| *bound == wanted)
            .map(|(name, _)| *name)
            .collect()
    };
    crate::logging::boot_event(
        "native.fn7-ports",
        "ok",
        Some(serde_json::json!({ "bound": names(true), "unbound": names(false) })),
    );
    let router = crate::fn7_host::build_with_collaborators(environment, ports)
        .ok()?
        .router;
    Some(Arc::new(NativeFn7::new(
        router,
        environment
            .get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")
            .copied()
            .unwrap_or("")
            .into(),
        environment
            .get("CODEVALANCHE_DESKTOP_ADMISSION_SECRET")
            .copied()
            .unwrap_or("")
            .into(),
    )))
}

pub struct NativeFn7 {
    router: Router,
    launch_token: String,
    admission_secret: String,
}
impl NativeFn7 {
    pub fn new(router: Router, launch_token: String, admission_secret: String) -> Self {
        Self {
            router,
            launch_token,
            admission_secret,
        }
    }
    fn request(&self, incoming: &ExtensionRequest<'_>) -> Result<Request, &'static str> {
        let body = std::str::from_utf8(incoming.body).map_err(|_| "fn7_body_encoding")?;
        let mut headers = std::collections::BTreeMap::new();
        for (key, value) in incoming.headers {
            let value = value.to_str().map_err(|_| "fn7_header_encoding")?;
            if headers.insert(key.as_str().into(), value.into()).is_some() {
                return Err("fn7_header_values");
            }
        }
        Ok(Request {
            method: incoming.method.as_str().into(),
            path: incoming.uri.path().into(),
            query: url::form_urlencoded::parse(incoming.uri.query().unwrap_or("").as_bytes())
                .into_owned()
                .collect(),
            body: body.into(),
            headers,
            now_ms: cookies::now_ms().min(i64::MAX as u64) as i64,
        })
    }
    fn admit(&self, request: &Request) -> Result<(), &'static str> {
        match api::required_access(request).ok_or("fn7_route_unknown")? {
            // 131 admits only LocalDev owner/tenant-admin entitlements in the
            // signed session's own tenant; domain lookups receive that tenant.
            Access::Tenant(_) | Access::Account | Access::OptionalAccount => Ok(()),
            Access::LaunchToken | Access::NativePrivate => {
                if self.launch_token.is_empty()
                    || !secure_eq(request.header(policy::LAUNCH_TOKEN_HEADER), &self.launch_token)
                {
                    return Err("fn7_private_caller");
                }
                // The proxy injects the launch token into every desktop request
                // the Studio makes, so on its own the token only proves "has a
                // session" (security review 1.1.17, finding 4). The ONE
                // LaunchToken route the Studio itself may call is Computer Use
                // "stop" (the Settings and picture-in-picture Stop buttons, which
                // must work without a tool entitlement). Every other LaunchToken
                // route, including any added later, gets the private-caller
                // rules: no browser markers at all.
                let private_caller = !is_renderer_stop_route(request)
                    || matches!(api::required_access(request), Some(Access::NativePrivate));
                if private_caller
                    && [
                        "origin",
                        "cookie",
                        "sec-fetch-site",
                        "sec-fetch-mode",
                        "sec-fetch-dest",
                        "upgrade",
                    ]
                    .iter()
                    .any(|key| request.header(key).is_some())
                {
                    return Err("fn7_private_caller");
                }
                if matches!(api::required_access(request), Some(Access::NativePrivate))
                    && (self.admission_secret.is_empty()
                        || !secure_eq(request.header(policy::ADMISSION_HEADER), &self.admission_secret)
                        || request.header("referer").is_some())
                {
                    return Err("fn7_private_caller");
                }
                Ok(())
            }
        }
    }
}
#[cfg(test)]
impl NativeFn7 {
    /// The route's own admission, for the headers the proxy actually hands it
    /// (`proxy::forwarding::build_native_headers`).
    pub(crate) fn admit_headers(&self, method: &str, path: &str, incoming: &http::HeaderMap) -> Result<(), &'static str> {
        let mut headers = std::collections::BTreeMap::new();
        for (key, value) in incoming {
            let value = value.to_str().map_err(|_| "fn7_header_encoding")?;
            if headers.insert(key.as_str().to_owned(), value.to_owned()).is_some() {
                return Err("fn7_header_values");
            }
        }
        self.admit(&Request {
            method: method.into(),
            path: path.into(),
            query: vec![],
            body: String::new(),
            headers,
            now_ms: 1,
        })
    }
}

/// Computer Use "stop": the only LaunchToken route the Studio calls itself.
fn is_renderer_stop_route(request: &Request) -> bool {
    api::resolve(&request.path)
        .is_some_and(|route| matches!(route.owner, Owner::Native(api::Domain::ComputerUse)))
        && matches!(api::required_access(request), Some(Access::LaunchToken))
}

/// Constant-time comparison of a presented secret with the expected one.
fn secure_eq(presented: Option<&str>, expected: &str) -> bool {
    let Some(presented) = presented else {
        return false;
    };
    let (presented, expected) = (presented.as_bytes(), expected.as_bytes());
    presented.len() == expected.len()
        && presented
            .iter()
            .zip(expected)
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
}

impl ExtensionHandler for NativeFn7 {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        // This row contains several domains. Their exact access requirement
        // is resolved in `admit`, after the bounded body is available.
        &[
            ("GET", "fn7.dispatch"),
            ("POST", "fn7.dispatch"),
            ("PUT", "fn7.dispatch"),
            ("PATCH", "fn7.dispatch"),
            ("DELETE", "fn7.dispatch"),
            ("OPTIONS", "fn7.dispatch"),
        ]
    }
    fn matches(&self, path: &str) -> bool {
        matches!(api::resolve(path).map(|route|route.owner), Some(Owner::Native(domain)) if self.router.is_bound(domain))
    }
    fn max_body(&self, method: &http::Method, _: &'static str) -> usize {
        if matches!(
            *method,
            http::Method::POST | http::Method::PUT | http::Method::PATCH | http::Method::DELETE
        ) {
            MAX_BODY
        } else {
            0
        }
    }
    fn serve(&self, incoming: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let _in_flight = crate::fn7_host::cleanup::InFlight::enter();
        let request = self.request(incoming)?;
        let route = api::resolve(&request.path).ok_or("fn7_route_unknown")?;
        let Owner::Native(domain) = route.owner else {
            return Err("fn7_route_unknown");
        };
        if !self.router.is_bound(domain) {
            return Err("fn7_domain_unbound");
        }
        if !route
            .methods
            .split(", ")
            .any(|method| method == request.method)
        {
            return Err("fn7_method");
        }
        self.admit(&request)?;
        let context = Context {
            tenant_id: incoming.session.tenant_id.clone(),
            session_id: incoming.session.jti.clone(),
            user_id: incoming.session.user_id.clone(),
            source: incoming.session.source.name().into(),
        };
        // Once dispatched, a domain may have committed a mutation. Every
        // failure becomes a native response, never permission to replay Node.
        match self.router.dispatch(&request, &context) {
            Ok(Some(reply)) => Ok(ExtensionResponse {
                status: reply.status,
                body: reply.encoded_body(),
                headers: reply.headers.into_iter().collect(),
            }),
            Err(DispatchError::DomainFailure(_, reason)) => Ok(error(reason)),
            _ => Ok(error("native_domain_failed")),
        }
    }
}
fn error(reason: &str) -> ExtensionResponse {
    ExtensionResponse {
        status: 500,
        headers: vec![
            ("content-type".into(), "application/json".into()),
            ("cache-control".into(), "no-store".into()),
        ],
        body: serde_json::to_vec(&serde_json::json!({"ok":false,"error":reason}))
            .expect("static JSON"),
    }
}

#[cfg(test)]
mod launch_token_tests {
    use super::*;

    fn request(path: &str, body: &str) -> Request {
        Request {
            method: "POST".into(),
            path: path.into(),
            query: Default::default(),
            body: body.into(),
            headers: Default::default(),
            now_ms: 0,
        }
    }

    #[test]
    fn only_computer_use_stop_is_a_renderer_launch_token_route() {
        assert!(is_renderer_stop_route(&request(
            "/api/codevalanche-desktop/computer-use",
            r#"{"action":"stop"}"#
        )));
        assert!(!is_renderer_stop_route(&request(
            "/api/codevalanche-desktop/computer-use",
            r#"{"action":"start"}"#
        )));
        assert!(!is_renderer_stop_route(&request(
            "/api/codevalanche-desktop/terminal/sessions",
            "{}"
        )));
    }

    #[test]
    fn secrets_compare_exactly() {
        assert!(secure_eq(Some("abc"), "abc"));
        assert!(!secure_eq(Some("abd"), "abc"));
        assert!(!secure_eq(Some("ab"), "abc"));
        assert!(!secure_eq(None, "abc"));
    }
}

#[cfg(test)]
#[path = "native_route_fn7_ingress_tests/mod.rs"]
mod ingress_tests;
