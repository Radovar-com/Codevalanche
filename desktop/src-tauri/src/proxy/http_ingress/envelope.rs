//! The success envelope Node's `proxy()` puts around a route answer: the
//! domain headers, then `x-request-id`, the API CSP, `vary` and the legacy
//! route header. Next keeps the proxy's value where both write a header.
use super::{refusal, routes::RouteMatch, NativeAnswer};
use http::{
    header::{CONTENT_SECURITY_POLICY, VARY as VARY_HEADER},
    HeaderMap, HeaderName, HeaderValue,
};

/// The `vary` Next writes on every app route answer
/// (`audit/ASTRA-126/http-final.json`).
pub const VARY: &str =
    "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch";
const LEGACY_ROUTE_HEADER: &str = "x-codevalanche-legacy-route";

pub struct DomainResponse {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

pub fn finish(
    m: &RouteMatch,
    request_headers: &HeaderMap,
    r: DomainResponse,
    credentialed: bool,
) -> NativeAnswer {
    let mut headers = HeaderMap::new();
    for (name, value) in r.headers {
        let Ok(name) = HeaderName::from_bytes(name.as_bytes()) else {
            continue;
        };
        // Fetch `Headers` joins a repeated name into one value.
        let value = match headers.get(&name) {
            Some(previous) => [previous.as_bytes(), b", ", value.as_bytes()].concat(),
            None => value.into_bytes(),
        };
        if let Ok(value) = HeaderValue::from_bytes(&value) {
            headers.insert(name, value);
        }
    }
    headers.insert(
        "x-request-id",
        HeaderValue::from_str(&refusal::request_id(request_headers)).expect("valid request id"),
    );
    if !m.route.owns_content_security_policy() {
        headers.insert(
            CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(refusal::api_policy()),
        );
    }
    headers.insert(VARY_HEADER, HeaderValue::from_static(VARY));
    if let Some(prefix) = m.legacy_prefix {
        headers.insert(LEGACY_ROUTE_HEADER, HeaderValue::from_static(prefix));
    }
    NativeAnswer {
        status: r.status,
        headers,
        body: r.body,
        credentialed,
        stream: None,
    }
}
