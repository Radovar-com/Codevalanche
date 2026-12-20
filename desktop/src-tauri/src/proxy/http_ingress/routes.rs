//! The exact native route table and its authorization. Matching is on the raw
//! path bytes; any other spelling, method or header shape relays to Next.
use super::{envelope::VARY, gate::trim, session::AdmittedSession};
use http::{HeaderMap, Method, Uri};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum NativeRoute {
    Health,
    VisualFrame,
    PageFrame,
    ThirdPartyNotices,
    FeatureFlags,
    StudioUiState,
    AiUsage,
    Profile,
    ReleaseHistory,
    Models,
}
impl NativeRoute {
    pub const ALL: [Self; 10] = [
        Self::Health,
        Self::VisualFrame,
        Self::PageFrame,
        Self::ThirdPartyNotices,
        Self::FeatureFlags,
        Self::StudioUiState,
        Self::AiUsage,
        Self::Profile,
        Self::ReleaseHistory,
        Self::Models,
    ];

    /// The path of the module Next serves the route from.
    pub fn path(self) -> &'static str {
        match self {
            Self::Health => "/api/health",
            Self::VisualFrame => "/api/codevalanche-desktop/visual-frame",
            Self::PageFrame => "/api/codevalanche-desktop/page-frame",
            Self::ThirdPartyNotices => "/api/codevalanche-desktop/third-party-notices",
            Self::FeatureFlags => "/api/codevalanche-desktop/feature-flags",
            Self::StudioUiState => "/api/codevalanche/studio-ui-state",
            Self::AiUsage => "/api/ai-usage",
            Self::Profile => "/api/codevalanche/profile",
            Self::ReleaseHistory => "/api/codevalanche-desktop/release-history",
            Self::Models => "/api/codevalanche/models",
        }
    }

    /// The action the route's GET is wrapped in; health has no session.
    pub fn action(self) -> Option<&'static str> {
        match self {
            Self::Health => None,
            Self::ThirdPartyNotices | Self::FeatureFlags | Self::ReleaseHistory => {
                Some("desktop.settings_read")
            }
            Self::VisualFrame
            | Self::PageFrame
            | Self::StudioUiState
            | Self::AiUsage
            | Self::Profile
            | Self::Models => Some("workspace.read"),
        }
    }

    pub fn requires_session(self) -> bool {
        self.action().is_some()
    }

    /// The route writes its own policy, so the proxy adds none
    /// (`codevalancheRouteOwnsContentSecurityPolicy`).
    pub fn owns_content_security_policy(self) -> bool {
        matches!(self, Self::VisualFrame | Self::PageFrame)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RouteMatch {
    pub route: NativeRoute,
    /// The legacy prefix an alias was reached through, echoed by Node in
    /// `x-codevalanche-legacy-route`.
    pub legacy_prefix: Option<&'static str>,
}

/// `CODEVALANCHE_LEGACY_API_ALIASES` in `proxy.ts`, in its order.
const LEGACY_ALIASES: [(&str, &str); 2] = [
    ("/api/creator-desktop", "/api/codevalanche-desktop"),
    ("/api/creator", "/api/codevalanche"),
];
/// `withSession` runs the browser workspace boundary when this is present.
const WORKSPACE_POLICY_HEADER: &str = "x-browser-workspace-policy";

pub fn match_route(method: &Method, uri: &Uri, headers: &HeaderMap) -> Option<RouteMatch> {
    // HEAD has no parity vector yet, and every other method keeps Next's 405.
    if method != Method::GET {
        return None;
    }
    if varies(headers) {
        return None;
    }
    let path = uri.path();
    if let Some(route) = NativeRoute::ALL
        .into_iter()
        .find(|route| route.path() == path)
    {
        return Some(RouteMatch {
            route,
            legacy_prefix: None,
        });
    }
    let (legacy, current) = LEGACY_ALIASES.into_iter().find(|(legacy, _)| {
        path.strip_prefix(legacy)
            .is_some_and(|rest| rest.starts_with('/'))
    })?;
    let rest = &path[legacy.len()..];
    let route = NativeRoute::ALL
        .into_iter()
        .find(|route| route.path().strip_prefix(current) == Some(rest))?;
    Some(RouteMatch {
        route,
        legacy_prefix: Some(legacy),
    })
}

/// Next declares its answer varies on these request headers, and the
/// workspace policy header runs another boundary: a request carrying one is
/// not the plain fetch a native route answers.
pub fn varies(headers: &HeaderMap) -> bool {
    headers.contains_key(WORKSPACE_POLICY_HEADER)
        || VARY.split(", ").any(|name| headers.contains_key(name))
}

/// Only `Ok` or a relay reason: the shell never answers an authorization
/// refusal, Node does. LocalDev entitlements give every admitted session
/// `owner` and `tenant_admin` in its own tenant, and every route resolves its
/// resource in that tenant, so only ai-usage's requested tenant can differ.
pub fn authorize(m: &RouteMatch, s: &AdmittedSession, uri: &Uri) -> Result<(), &'static str> {
    if m.route != NativeRoute::AiUsage {
        return Ok(());
    }
    let query = uri.query().unwrap_or("");
    // The URL parser would re-encode anything outside printable ASCII before
    // `URLSearchParams` decodes it; leave those spellings to Node.
    if !query.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("authz_non_allow");
    }
    // `searchParams.get("tenantId")?.trim() || null`, else the session tenant.
    match form_value(query, "tenantId") {
        Some(requested) if !trim(&requested).is_empty() && trim(&requested) != s.tenant_id => {
            Err("authz_non_allow")
        }
        _ => Ok(()),
    }
}

/// The first value of `name` under the `application/x-www-form-urlencoded`
/// parser `URLSearchParams` uses.
fn form_value(query: &str, name: &str) -> Option<String> {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .find_map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            (form_decode(key) == name).then(|| form_decode(value))
        })
}

fn form_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = |offset: usize| {
            bytes
                .get(index + offset)
                .and_then(|byte| char::from(*byte).to_digit(16))
        };
        match (bytes[index], hex(1), hex(2)) {
            (b'%', Some(high), Some(low)) => {
                decoded.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
            (b'+', _, _) => decoded.push(b' '),
            (byte, _, _) => decoded.push(byte),
        }
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}
