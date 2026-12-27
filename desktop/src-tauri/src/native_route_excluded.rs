//! FN-8 (L9): the routes of features this build leaves out, answered by the
//! shell in a payload without Node.
//!
//! The Web remote (phone link) and the iOS preview are not part of the
//! public build (LISTA-FINALA part 5), and the
//! accounts admin route belongs to the public accounts service, not to the
//! desktop app. Their owners stay off here (`native_defaults::HELD`), but a
//! payload without Node still answers every request that reaches them, the
//! way Node answers in the public build where the feature is off:
//!
//! - Web remote: the owner's route with the phone link off
//!   (`web_remote::build_excluded`): GET is the "off" state, a command is
//!   `web_remote_unavailable`, after Node's origin and body checks.
//! - Android emulator pane: shipped (owner, 8 Nov 2026), answered by its own
//!   owner (`android_device`). Only its quit door stays here as a fallback
//!   for a profile where the owner could not be built: with no device ever
//!   started it answers `{ ok: true }` to the shell's two launch factors.
//! - iOS preview: Node's answer on every platform but macOS, GET
//!   `{ available: false, devices: [] }` and a POST `ios_preview_unavailable`
//!   (409). The app ships for Windows only.
//! - Accounts admin: Node's answer where no operator admin token is
//!   configured, which no desktop build carries: OPTIONS 204, GET and POST
//!   `admin_unauthorized` (401), or `backend_not_supported` (409) under the
//!   account v2 backend, which Node checks first.
//!
//! Every row is built only under the FN-8 flag in a payload without Node;
//! with Node, Node keeps the routes. A developer who turns a held owner on
//! gets that owner first, because its row is registered before these.
use crate::proxy::http_ingress::extensions::{Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, PreSessionRequest};
use http::{HeaderMap, Method};
use std::{collections::HashMap, sync::Arc};

pub const ADMIN_PATH: &str = "/api/codevalanche/accounts/admin";
const WORKSPACES: &str = "/api/codevalanche/workspaces/";
/// `operatorAdminToken.length < 32` is refused by `authorizeAdmin`.
const ADMIN_TOKEN_MIN: usize = 32;

/// Whether this row may exist: the FN-8 flag on, and no Node to answer.
fn nodeless(environment: &HashMap<&str, &str>) -> bool {
    environment.get(super::fn8::FLAG).copied() == Some("1") && super::fn8::node_backend_absent(environment)
}

fn json(status: u16, body: &str, extra: Vec<(String, String)>) -> ExtensionResponse {
    let mut headers = vec![
        ("content-type".to_owned(), "application/json".to_owned()),
        ("cache-control".to_owned(), "no-store".to_owned()),
    ];
    headers.extend(extra);
    ExtensionResponse { status, headers, body: body.as_bytes().to_vec() }
}

// ------------------------------------------------------------- web remote

pub fn build_web_remote(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    nodeless(environment).then(|| super::web_remote::build_excluded(environment))
}

// ----------------------------------------------------------------- iOS pane

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Pane {
    Ios,
}

/// The pane of a workspace path, with Next's one-segment parameter.
fn pane_of(path: &str) -> Option<Pane> {
    let rest = path.split(['?', '#']).next()?.strip_prefix(WORKSPACES)?;
    let (workspace, pane) = rest.split_once('/')?;
    if workspace.is_empty() {
        return None;
    }
    match pane {
        "ios-preview" => Some(Pane::Ios),
        _ => None,
    }
}

pub struct ExcludedPanes;

impl ExcludedPanes {
    pub fn answer(path: &str, method: &Method) -> Option<ExtensionResponse> {
        let post = match (pane_of(path)?, method.as_str()) {
            (Pane::Ios, "GET") => false,
            (Pane::Ios, "POST") => true,
            _ => return None,
        };
        let answer = codevalanche_device_preview::ios::route::excluded(post);
        Some(json(answer.status, &answer.body, vec![]))
    }
}

impl ExtensionHandler for ExcludedPanes {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.preview"), ("POST", "workspace.edit")]
    }
    fn matches(&self, path: &str) -> bool {
        pane_of(path).is_some()
    }
    /// The answer never reads the body; a command is accepted up to this.
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST { 64 * 1024 } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Self::answer(request.uri.path(), request.method).ok_or("excluded_pane_method")
    }
}

pub fn build_panes(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    nodeless(environment).then(|| Arc::new(ExcludedPanes) as Arc<dyn ExtensionHandler>)
}

pub fn build_android_shutdown(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if !nodeless(environment) {
        return None;
    }
    super::android_device::build_shutdown(environment)
}

// ---------------------------------------------------------- accounts admin

/// What `handleAccountOperation(request, "admin")` reads from the environment.
#[derive(Clone, Debug, Default)]
pub struct AdminConfig {
    /// `isProductAccountV2Enabled && CODEVALANCHE_ACCOUNTS_BACKEND === "supabase"`.
    pub account_v2: bool,
    /// `CODEVALANCHE_ACCOUNTS_ALLOWED_ORIGINS`, split on commas and trimmed.
    pub allowed_origins: Vec<String>,
    /// `CODEVALANCHE_WEB_AUTH_ORIGIN`, compared as text.
    pub web_auth_origin: Option<String>,
}

impl AdminConfig {
    pub fn from_environment(environment: &HashMap<&str, &str>) -> Self {
        let get = |key: &str| environment.get(key).copied();
        Self {
            account_v2: get("CODEVALANCHE_ACCOUNT_V2_ENABLED") == Some("1") && get("CODEVALANCHE_ACCOUNTS_BACKEND") == Some("supabase"),
            allowed_origins: get("CODEVALANCHE_ACCOUNTS_ALLOWED_ORIGINS")
                .unwrap_or("")
                .split(',')
                .map(|origin| super::android_device::js_trim(origin).to_owned())
                .filter(|origin| !origin.is_empty())
                .collect(),
            web_auth_origin: get("CODEVALANCHE_WEB_AUTH_ORIGIN").map(str::to_owned),
        }
    }

    /// `cors(request)`: the allowing headers for a listed origin, none otherwise.
    fn cors(&self, headers: &HeaderMap) -> Vec<(String, String)> {
        let Some(origin) = headers.get("origin").and_then(|value| value.to_str().ok()) else {
            return vec![];
        };
        if !self.allowed_origins.iter().any(|allowed| allowed == origin) && self.web_auth_origin.as_deref() != Some(origin) {
            return vec![];
        }
        vec![
            ("access-control-allow-origin".into(), origin.into()),
            ("access-control-allow-methods".into(), "GET, POST, OPTIONS".into()),
            ("access-control-allow-headers".into(), "Content-Type, Authorization".into()),
            ("vary".into(), "Origin".into()),
        ]
    }

    pub fn answer(&self, method: &Method, headers: &HeaderMap) -> ExtensionResponse {
        let cors = self.cors(headers);
        if *method == Method::OPTIONS {
            return ExtensionResponse { status: 204, headers: cors, body: Vec::new() };
        }
        let mut extra = vec![("x-content-type-options".to_owned(), "nosniff".to_owned())];
        extra.extend(cors);
        if self.account_v2 {
            return json(409, r#"{"ok":false,"reason":"backend_not_supported"}"#, extra);
        }
        json(401, r#"{"ok":false,"reason":"admin_unauthorized"}"#, extra)
    }
}

pub struct AccountsAdmin(pub AdminConfig);

impl ExtensionHandler for AccountsAdmin {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "accounts.admin"), ("POST", "accounts.admin"), ("OPTIONS", "accounts.admin")]
    }
    fn matches(&self, path: &str) -> bool {
        path == ADMIN_PATH
    }
    /// Node refuses before it reads a body.
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST { 64 * 1024 } else { 0 }
    }
    /// Node's route reads no session: only the operator's bearer token.
    fn admission(&self, _: &Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(self.0.answer(request.method, request.headers))
    }
    fn serve_pre_session(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(self.0.answer(request.method, request.headers))
    }
}

/// Built without Node, and only where no operator admin token is configured
/// (an operator's accounts service is not this app).
pub fn build_accounts_admin(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let operator = environment
        .get("CODEVALANCHE_ACCOUNTS_ADMIN_TOKEN")
        .is_some_and(|token| token.len() >= ADMIN_TOKEN_MIN);
    if !nodeless(environment) || operator {
        return None;
    }
    Some(Arc::new(AccountsAdmin(AdminConfig::from_environment(environment))))
}

#[cfg(test)]
#[path = "native_route_excluded_tests.rs"]
mod tests;
