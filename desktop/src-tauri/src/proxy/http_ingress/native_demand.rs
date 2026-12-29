//! A hint is consulted only after the native origin, route and action gates.
//! It can require a newer confirmation or refuse to start one. In either
//! case the ordinary session admission and generation checks still run.
use crate::{
    fn7_auth::{self, custody},
    proxy::{is_background_demand, policy, BACKGROUND_DEMAND_HEADER},
};
use http::{header::RETRY_AFTER, HeaderMap, HeaderName, HeaderValue, Method};

pub(super) use custody::DEFERRED;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Demand {
    Ordinary,
    Background,
    Reconnect,
}

impl Demand {
    /// Consult the raw hint without forwarding it to any route or sidecar.
    pub(super) fn classify(method: &Method, path: &str, headers: &HeaderMap) -> Self {
        if method != Method::GET
            || headers.get_all(BACKGROUND_DEMAND_HEADER).iter().count() != 1
            || policy::connection_option_header_names(headers)
                .contains(&HeaderName::from_static(BACKGROUND_DEMAND_HEADER))
        {
            return Self::Ordinary;
        }
        if path == fn7_auth::routes::SESSION
            && headers.get(BACKGROUND_DEMAND_HEADER).is_some_and(|v| v == "reconnect")
        {
            return Self::Reconnect;
        }
        if is_background_demand(method, headers) && passive_read(path) {
            return Self::Background;
        }
        Self::Ordinary
    }

    /// Synchronous on the bounded worker, scoped to this admission alone.
    pub(super) fn admit<T>(self, verify: impl FnOnce() -> T) -> T {
        match self {
            Self::Ordinary => verify(),
            Self::Background => custody::with_background(verify),
            Self::Reconnect => custody::with_reconnect(verify),
        }
    }
}

fn passive_read(path: &str) -> bool {
    let Some(("api", route)) = path.strip_prefix('/').and_then(|p| p.split_once('/')) else {
        return false;
    };
    match route.split_once('/') {
        Some(("codevalanche-desktop", resource)) => matches!(
            resource,
            "usage" | "providers/inventory" | "claude/accounts" | "codex/accounts" | "automations/tick"
        ),
        Some(("codevalanche", "unread-notifications")) => true,
        Some(("codevalanche", resource)) => resource
            .strip_prefix("workspaces/")
            .and_then(|tail| tail.split_once('/'))
            .is_some_and(|(workspace, read)| {
                !workspace.is_empty() && matches!(read, "agent-coordination" | "android-device")
            }),
        _ => false,
    }
}

pub(super) fn deferred_headers(headers: &mut HeaderMap) {
    headers.insert(BACKGROUND_DEMAND_HEADER, HeaderValue::from_static("background"));
    if let Some(custody) = fn7_auth::installed().and_then(|authority| authority.custody.clone()) {
        headers.insert(RETRY_AFTER, HeaderValue::from(custody.background_retry_seconds()));
    }
}

#[cfg(test)]
#[path = "native_demand_tests.rs"]
mod tests;
