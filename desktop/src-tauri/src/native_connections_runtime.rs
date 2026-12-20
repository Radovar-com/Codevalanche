//! `POST /api/codevalanche-desktop/secrets/connections/reload` and the shell's
//! publication transport, in a payload without Node.
//!
//! The runtime authority is the in-memory cache of the shell's atomic connection
//! publication. With Node it lives in Node and the shell publishes to it over the
//! private loopback origin. Without Node the shell is the only backend process: its
//! one authority (`codevalanche_ai_connections::connections_runtime`) answers the same frames,
//! the shell's publisher reaches it in process, and the proxy's route answers the same
//! request with the same two shell-held factors. With Node the row is absent and the
//! transport stays the HTTP one. Either way the process holds one authority
//! (`connections_runtime::RuntimeAuthority::shared()`), the one runs read.
use crate::commands::authorities::connections_publication::ConnectionsTransport;
use crate::proxy::http_ingress::extensions::{
    self, Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, PreSessionRequest,
};
use codevalanche_ai_connections::configured::route::{self, HEADERS, PATH};
use codevalanche_ai_connections::connections_runtime::RuntimeAuthority;
use http::{HeaderMap, Method};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

/// FN-2's flag: the owner of the connection routes.
pub const FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_AI_CONNECTIONS";
const NODE_EXECUTABLE: &str = "CODEVALANCHE_DESKTOP_NODE_EXECUTABLE";
const USER_DATA: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";
const LAUNCH_TOKEN: &str = "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN";
const ADMISSION_SECRET: &str = "CODEVALANCHE_DESKTOP_ADMISSION_SECRET";

/// The one authority of this process: the one native runs capture their leases
/// from, and the one the route and the shell's transport publish to.
pub fn authority_for(_profile: &Path, _launch_token: &str) -> Arc<RuntimeAuthority> {
    RuntimeAuthority::shared()
}

/// The publisher's transport into this process's authority, as the HTTP one
/// answers: the body of a 2xx, nothing otherwise.
pub fn in_process_transport(profile: &Path, launch_token: &str) -> ConnectionsTransport {
    let authority = authority_for(profile, launch_token);
    Arc::new(move |frame: &Value| {
        let answer = authority.apply(frame);
        (answer["ok"] == true).then_some(answer)
    })
}

/// Backend ownership follows the payload, independently of route exposure.
/// A disabled native route must never select an absent Node process.
pub fn serves_in_process(node_executable: Option<&Path>) -> bool {
    node_executable.is_none_or(|path| path.as_os_str().is_empty())
}

pub fn build(values: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if values.get(FLAG).copied() != Some("1") || !values.get(NODE_EXECUTABLE).is_none_or(|p| p.is_empty()) {
        return None;
    }
    let profile = PathBuf::from(*values.get(USER_DATA)?);
    let launch = values.get(LAUNCH_TOKEN).copied().unwrap_or("");
    Some(Arc::new(ReloadRoute {
        authority: authority_for(&profile, launch),
        launch_token: values.get(LAUNCH_TOKEN).map(|v| (*v).to_owned()),
        admission_secret: values.get(ADMISSION_SECRET).map(|v| (*v).to_owned()),
    }))
}

pub struct ReloadRoute {
    pub authority: Arc<RuntimeAuthority>,
    pub launch_token: Option<String>,
    pub admission_secret: Option<String>,
}

/// `Headers.get` joins several headers of one name with ", ".
fn header(headers: &HeaderMap, name: &str) -> Option<String> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?;
    let mut joined = String::from_utf8_lossy(first.as_bytes()).into_owned();
    for next in values {
        joined.push_str(", ");
        joined.push_str(&String::from_utf8_lossy(next.as_bytes()));
    }
    Some(joined)
}

impl ReloadRoute {
    pub fn answer(&self, headers: &HeaderMap, body: &[u8]) -> ExtensionResponse {
        let reply = route::serve(
            &self.authority,
            self.launch_token.as_deref(),
            self.admission_secret.as_deref(),
            header(headers, "x-codevalanche-desktop-launch-token").as_deref(),
            header(headers, "x-codevalanche-desktop-admission").as_deref(),
            body,
        );
        ExtensionResponse {
            status: reply.status,
            headers: HEADERS.iter().map(|(n, v)| ((*n).to_owned(), (*v).to_owned())).collect(),
            body: reply.body.into_bytes(),
        }
    }
}

impl ExtensionHandler for ReloadRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "desktop.connections_publication")]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH
    }
    fn max_body(&self, method: &Method, _action: &'static str) -> usize {
        if *method == Method::POST { extensions::BODY_CEILING } else { 0 }
    }
    /// Its proof is the pair of shell-held factors, never the jar's session.
    fn admission(&self, _: &Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(self.answer(request.headers, request.body))
    }
    fn serve_pre_session(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(self.answer(request.headers, request.body))
    }
}

#[cfg(test)]
#[path = "native_connections_runtime_tests.rs"]
mod tests;
