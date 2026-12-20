//! The transport decisions the loopback proxy makes, as pure functions.
//!
//! WHY THIS FILE EXISTS SEPARATELY. Tauri has no equivalent of Electron's
//! session-wide `webRequest.onBeforeSendHeaders`, so the shell terminates the
//! WebView2 connection itself and re-authors every request before it reaches the
//! unchanged Next sidecar. That makes this module the single security decision
//! point for the desktop launch token and the session cookie. It is deliberately
//! free of I/O so every rule below is exercised by unit tests rather than argued
//! about.
//!
//! The rules are a port of the shipped Electron contract, not a new design:
//!
//! * `canonicalize_request_path` mirrors
//!   `canonicalizeCodevalancheDesktopRequestPath` in the Electron `auth-session.cjs` (deleted).
//! * `should_inject_launch_token` mirrors
//!   `shouldInjectCodevalancheDesktopAuthHeaders` in the same file, including the
//!   strict `/api/codevalanche/auth/` sub-path carve-out that keeps
//!   `/api/codevalanche/auth/session` protected.
//! * `strip_session_cookie` / `is_session_set_cookie` mirror the identically named
//!   Electron helpers.
//!
//! Divergence from Electron is intentional in exactly one direction: the browser
//! never holds the session cookie at all here (see `super::cookies`), so the
//! shell strips it out of responses instead of relying on `httpOnly`.

use std::borrow::Cow;
use std::collections::HashSet;

use http::header::{HeaderMap, HeaderName};
use percent_encoding::percent_decode_str;

/// The cookie the Next identity adapter reads. Same name as Electron ships.
pub const SESSION_COOKIE_NAME: &str = "codevalanche_session";

/// The per-launch header the sidecar's desktop gate requires.
pub const LAUNCH_TOKEN_HEADER: &str = "x-codevalanche-desktop-launch-token";

/// The per-launch admission secret the shell's own sidecar calls carry.
pub const ADMISSION_HEADER: &str = "x-codevalanche-desktop-admission";

/// The browser-held proof that a request came through this launch's Tauri
/// bootstrap. It is `HttpOnly`, stripped before the sidecar hop, and unrelated
/// to the identity session secret.
pub const PROXY_CLIENT_COOKIE_NAME: &str = "codevalanche_proxy_client";

/// Route prefixes that receive the launch token: the roots the sidecar gate
/// protects (tests/codevalanche-desktop-protected-route-prefixes.test.mts).
pub const PROTECTED_ROUTE_PREFIXES: [&str; 5] = [
    "/studio",
    "/codevalanche",
    "/api/codevalanche",
    "/api/codevalanche-desktop",
    "/api/ai-usage",
];

/// Request headers the browser is never allowed to speak with. `cookie` and the
/// `x-codevalanche-` namespace are re-authored by the shell; the rest are
/// hop-by-hop or connection-scoped and must not be relayed.
const STRIPPED_REQUEST_HEADERS: [&str; 15] = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "host",
    "origin",
    "referer",
    "connection",
    "proxy-connection",
    "keep-alive",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "forwarded",
    "expect",
];

/// Response headers that describe the proxy<->browser hop and must not be copied
/// from the sidecar hop. `content-length` is preserved deliberately: the shell
/// never transforms a body, so the upstream length stays true.
const STRIPPED_RESPONSE_HEADERS: [&str; 8] = [
    "connection",
    "proxy-connection",
    "keep-alive",
    "proxy-authenticate",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// Reduce a request path (or absolute request URL) to the single spelling the
/// security decision is made on. Port of the Electron canonicalizer: query and
/// fragment dropped, percent-encoding resolved (bounded to three passes),
/// separators unified, `.`/`..` resolved, and the trailing dots and spaces
/// Windows discards stripped per segment.
pub fn canonicalize_request_path(url_path: &str) -> Option<String> {
    let trimmed = url_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut value: Cow<'_, str> = if is_absolute_http_url(trimmed) {
        match url::Url::parse(trimmed) {
            Ok(parsed) => Cow::Owned(parsed.path().to_owned()),
            Err(_) => return None,
        }
    } else {
        Cow::Borrowed(trimmed)
    };

    // Fragment first, then query: '#' can legally precede '?' in a raw string.
    if let Some(index) = value.find('#') {
        value = Cow::Owned(value[..index].to_owned());
    }
    if let Some(index) = value.find('?') {
        value = Cow::Owned(value[..index].to_owned());
    }

    for _ in 0..3 {
        let decoded = match percent_decode_str(value.as_ref()).decode_utf8() {
            Ok(decoded) => decoded.into_owned(),
            // JavaScript's decodeURIComponent throws on a malformed sequence and
            // the Electron canonicalizer breaks out of the loop; invalid UTF-8
            // reaches the same place here.
            Err(_) => break,
        };
        if decoded == value.as_ref() {
            break;
        }
        value = Cow::Owned(decoded);
    }

    let unified = value.replace('\\', "/");
    let mut segments: Vec<&str> = Vec::new();
    for raw_segment in unified.split('/') {
        if raw_segment.is_empty() || raw_segment == "." {
            continue;
        }
        if raw_segment == ".." {
            segments.pop();
            continue;
        }
        let segment = raw_segment.trim_end_matches(['.', ' ']);
        if segment.is_empty() {
            continue;
        }
        segments.push(segment);
    }
    Some(format!("/{}", segments.join("/")))
}

fn is_absolute_http_url(value: &str) -> bool {
    let lowered = value.to_ascii_lowercase();
    lowered.starts_with("http://") || lowered.starts_with("https://")
}

fn has_route_prefix(candidate: &str, prefix: &str) -> bool {
    candidate == prefix || candidate.starts_with(&format!("{prefix}/"))
}

/// True when this request path receives the per-launch desktop token.
///
/// A protected prefix stays protected whatever the suffix looks like; static
/// assets go unsigned because they live outside these prefixes, never because of
/// their extension. `/api/codevalanche/auth/` sub-paths are unsigned EXCEPT
/// `/api/codevalanche/auth/session`, exactly as DS-0054 closed it.
pub fn should_inject_launch_token(url_path: &str) -> bool {
    let Some(canonical) = canonicalize_request_path(url_path) else {
        return false;
    };
    let candidate = canonical.to_lowercase();
    if candidate.starts_with("/api/codevalanche/auth/")
        && candidate != "/api/codevalanche/auth/session"
    {
        return false;
    }
    PROTECTED_ROUTE_PREFIXES
        .iter()
        .any(|prefix| has_route_prefix(&candidate, prefix))
}

/// True when a request header name must be dropped before the sidecar hop.
pub fn is_stripped_request_header(name: &str) -> bool {
    let lowered = name.to_ascii_lowercase();
    STRIPPED_REQUEST_HEADERS.contains(&lowered.as_str())
        || lowered.starts_with("x-codevalanche-")
        || lowered.starts_with("x-forwarded-")
}

/// True when a response header name describes the browser hop rather than the
/// payload.
pub fn is_stripped_response_header(name: &str) -> bool {
    let lowered = name.to_ascii_lowercase();
    STRIPPED_RESPONSE_HEADERS.contains(&lowered.as_str())
}

/// Headers named by any `Connection` field are hop-by-hop even when they are
/// not part of the standard fixed vocabulary (RFC 9110 section 7.6.1).
pub fn connection_option_header_names(headers: &HeaderMap) -> HashSet<HeaderName> {
    headers
        .get_all(http::header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|token| HeaderName::from_bytes(token.trim().as_bytes()).ok())
        .collect()
}

/// Remove the shell-owned session cookie from a browser `Cookie` header,
/// preserving every other cookie. Port of `stripCodevalancheDesktopSessionCookie`.
pub fn strip_session_cookie(cookie_header: &str) -> Option<String> {
    strip_cookie(cookie_header, SESSION_COOKIE_NAME)
}

/// Remove the proxy-client capability before the sidecar hop. The sidecar must
/// never learn the proof that authorizes access to the proxy itself.
pub fn strip_proxy_client_cookie(cookie_header: &str) -> Option<String> {
    strip_cookie(cookie_header, PROXY_CLIENT_COOKIE_NAME)
}

fn strip_cookie(cookie_header: &str, removed_name: &str) -> Option<String> {
    if cookie_header.is_empty() {
        return None;
    }
    let retained: Vec<&str> = cookie_header
        .split(';')
        .map(str::trim)
        .filter(|part| {
            if part.is_empty() {
                return false;
            }
            let name = match part.find('=') {
                Some(index) => &part[..index],
                None => part,
            };
            !name.trim().eq_ignore_ascii_case(removed_name)
        })
        .collect();
    if retained.is_empty() {
        None
    } else {
        Some(retained.join("; "))
    }
}

/// True when a `Set-Cookie` value carries the shell-owned session cookie. Port of
/// `isCodevalancheDesktopSessionSetCookie`.
pub fn is_session_set_cookie(value: &str) -> bool {
    let pair = value.split(';').next().unwrap_or("");
    match pair.find('=') {
        Some(index) => pair[..index]
            .trim()
            .eq_ignore_ascii_case(SESSION_COOKIE_NAME),
        None => false,
    }
}

/// A sidecar cannot overwrite or clear the browser's proxy-client capability.
pub fn is_proxy_client_set_cookie(value: &str) -> bool {
    let pair = value.split(';').next().unwrap_or("");
    match pair.find('=') {
        Some(index) => pair[..index]
            .trim()
            .eq_ignore_ascii_case(PROXY_CLIENT_COOKIE_NAME),
        None => false,
    }
}

/// The `Cookie` header the sidecar hop receives: the browser's non-session
/// cookies, plus the shell-held session cookie appended last.
pub fn merge_cookie_header(
    browser_cookie: Option<&str>,
    session_value: Option<&str>,
) -> Option<String> {
    let retained = browser_cookie
        .and_then(strip_session_cookie)
        .and_then(|value| strip_proxy_client_cookie(&value));
    match (retained, session_value) {
        (Some(retained), Some(session)) => {
            Some(format!("{retained}; {SESSION_COOKIE_NAME}={session}"))
        }
        (Some(retained), None) => Some(retained),
        (None, Some(session)) => Some(format!("{SESSION_COOKIE_NAME}={session}")),
        (None, None) => None,
    }
}

/// A `Referer` the sidecar will accept.
///
/// Next's Server Actions compare `Origin` against `Host`, and some routes read
/// `Referer`. The browser's referer names the proxy origin, which the sidecar has
/// never heard of, so a same-origin referer is rewritten onto the sidecar origin
/// and anything else is dropped rather than forwarded.
pub fn rewrite_referer(
    browser_referer: &str,
    proxy_origin: &str,
    sidecar_origin: &str,
) -> Option<String> {
    let parsed = url::Url::parse(browser_referer).ok()?;
    let proxy = url::Url::parse(proxy_origin).ok()?;
    if parsed.origin() != proxy.origin() {
        return None;
    }
    Some(format!(
        "{}{}",
        sidecar_origin.trim_end_matches('/'),
        path_with_query(&parsed)
    ))
}

/// The part of a URL that survives an origin swap: path, query, fragment.
fn path_with_query(parsed: &url::Url) -> String {
    let mut suffix = parsed.path().to_owned();
    if let Some(query) = parsed.query() {
        suffix.push('?');
        suffix.push_str(query);
    }
    if let Some(fragment) = parsed.fragment() {
        suffix.push('#');
        suffix.push_str(fragment);
    }
    suffix
}

/// A `Location` the browser can follow.
///
/// Redirects are never followed by the shell: the sidecar's 3xx is relayed and
/// the browser re-requests through the proxy. That only works when an absolute
/// `Location` naming the sidecar origin is rewritten onto the proxy origin;
/// relative locations and genuinely external locations are passed through
/// unchanged.
pub fn rewrite_location(location: &str, sidecar_origin: &str, proxy_origin: &str) -> String {
    let Ok(sidecar) = url::Url::parse(sidecar_origin) else {
        return location.to_owned();
    };
    let proxy = proxy_origin.trim_end_matches('/');
    match url::Url::parse(location).or_else(|_| sidecar.join(location)) {
        Ok(parsed) if parsed.origin() == sidecar.origin() => {
            format!("{proxy}{}", path_with_query(&parsed))
        }
        // A genuinely external destination, or a relative location the browser
        // already resolves against the proxy origin.
        _ => location.to_owned(),
    }
}

/// Whether the shell must add `Cache-Control: no-store` to this response.
///
/// The launch token rotates every launch and the session identity can change
/// inside one, so a WebView2 disk-cache entry for a credentialed route would be
/// served back under an identity that no longer produced it. Responses on
/// protected routes therefore become non-storable unless the sidecar already
/// stated its own caching intent. Everything outside the protected prefixes -
/// `/_next/static`, fonts, images - keeps the sidecar's headers untouched so
/// immutable assets still cache.
pub fn requires_no_store(url_path: &str, response_is_credentialed: bool) -> bool {
    response_is_credentialed || should_inject_launch_token(url_path)
}

/// The upgrade protocol this proxy relays, or `None` for a normal request.
///
/// A closed vocabulary: only a WebSocket upgrade is relayed. Anything else keeps
/// the request on the ordinary path, where the `upgrade` and `connection`
/// headers are stripped, so an unknown protocol cannot tunnel through the shell.
pub fn requested_upgrade(connection: Option<&str>, upgrade: Option<&str>) -> Option<&'static str> {
    let connection = connection?;
    let upgrade = upgrade?;
    let connection_requests_upgrade = connection
        .split(',')
        .any(|token| token.trim().eq_ignore_ascii_case("upgrade"));
    if !connection_requests_upgrade {
        return None;
    }
    if upgrade.trim().eq_ignore_ascii_case("websocket") {
        Some("websocket")
    } else {
        None
    }
}

/// True when a response status forbids a body (RFC 9110 §6.4.1).
pub fn status_forbids_body(status: u16) -> bool {
    status == 204 || status == 304 || (100..200).contains(&status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizer_matches_the_electron_normalization_contract() {
        assert_eq!(
            canonicalize_request_path("/api/codevalanche/runs?x=1#frag").unwrap(),
            "/api/codevalanche/runs"
        );
        assert_eq!(
            canonicalize_request_path("/_next/../api/codevalanche/x").unwrap(),
            "/api/codevalanche/x"
        );
        assert_eq!(
            canonicalize_request_path("/api%2Fcodevalanche%2Fruns").unwrap(),
            "/api/codevalanche/runs"
        );
        assert_eq!(
            canonicalize_request_path(r"\studio\chat").unwrap(),
            "/studio/chat"
        );
        assert_eq!(canonicalize_request_path("/studio. . ").unwrap(), "/studio");
        assert_eq!(
            canonicalize_request_path("http://127.0.0.1:4300/studio?a=b").unwrap(),
            "/studio"
        );
        assert_eq!(canonicalize_request_path("   "), None);
    }

    #[test]
    fn launch_token_follows_the_shipped_protected_prefix_set() {
        for protected in [
            "/studio",
            "/studio/chat",
            "/codevalanche",
            "/api/codevalanche/runs",
            "/api/codevalanche-desktop/state",
            "/api/ai-usage/digest",
            "/api/codevalanche/auth/session",
        ] {
            assert!(should_inject_launch_token(protected), "{protected}");
        }
        for unprotected in [
            "/api/health",
            "/_next/static/chunk.js",
            "/favicon.ico",
            "/api/codevalanche/auth/oidc/start",
            "/studiox",
            "/",
        ] {
            assert!(!should_inject_launch_token(unprotected), "{unprotected}");
        }
    }

    #[test]
    fn launch_token_survives_the_suffix_and_casing_evasions_ds_0054_closed() {
        assert!(should_inject_launch_token("/api/codevalanche/runs.json"));
        assert!(should_inject_launch_token("/API/Codevalanche/Runs"));
        assert!(should_inject_launch_token(
            "/_next/../api/codevalanche/runs"
        ));
        assert!(should_inject_launch_token("/studio/%2E%2E/studio/chat"));
        // A traversal that genuinely leaves the protected prefix must lose it.
        assert!(!should_inject_launch_token("/studio/../api/health"));
    }

    #[test]
    fn browser_credentials_and_the_codevalanche_namespace_never_reach_the_sidecar() {
        for hostile in [
            "Authorization",
            "proxy-authorization",
            "Cookie",
            "X-Codevalanche-Desktop-Launch-Token",
            "x-codevalanche-tenant-id",
            "x-forwarded-for",
            "Host",
            "Origin",
            "Referer",
        ] {
            assert!(is_stripped_request_header(hostile), "{hostile}");
        }
        for relayed in ["accept", "content-type", "user-agent", "sec-websocket-key"] {
            assert!(!is_stripped_request_header(relayed), "{relayed}");
        }
    }

    #[test]
    fn session_cookie_is_replaced_and_other_cookies_survive_both_directions() {
        assert_eq!(
            strip_session_cookie("attacker=1; codevalanche_session=forged; theme=dark").unwrap(),
            "attacker=1; theme=dark"
        );
        assert_eq!(strip_session_cookie("codevalanche_session=forged"), None);
        assert!(is_session_set_cookie(
            "codevalanche_session=abc; Path=/; HttpOnly"
        ));
        assert!(!is_session_set_cookie("theme=dark; Path=/"));
        assert!(is_proxy_client_set_cookie(
            "codevalanche_proxy_client=forged; Path=/"
        ));
        assert_eq!(
            strip_proxy_client_cookie("codevalanche_proxy_client=proof; theme=dark").unwrap(),
            "theme=dark"
        );

        assert_eq!(
            merge_cookie_header(
                Some("attacker=1; codevalanche_session=forged; codevalanche_proxy_client=proof"),
                Some("real")
            )
            .unwrap(),
            "attacker=1; codevalanche_session=real"
        );
        assert_eq!(
            merge_cookie_header(Some("codevalanche_session=forged"), None),
            None
        );
        assert_eq!(
            merge_cookie_header(None, Some("real")).unwrap(),
            "codevalanche_session=real"
        );
    }

    #[test]
    fn referer_and_location_move_between_the_two_origins_without_leaking_either() {
        let proxy = "http://127.0.0.1:4300";
        let sidecar = "http://127.0.0.1:4200";

        assert_eq!(
            rewrite_referer("http://127.0.0.1:4300/studio/chat", proxy, sidecar).unwrap(),
            "http://127.0.0.1:4200/studio/chat"
        );
        assert_eq!(
            rewrite_referer("https://evil.example/x", proxy, sidecar),
            None
        );

        assert_eq!(
            rewrite_location("http://127.0.0.1:4200/studio?next=1", sidecar, proxy),
            "http://127.0.0.1:4300/studio?next=1"
        );
        assert_eq!(
            rewrite_location("//127.0.0.1:4200/studio", sidecar, proxy),
            "http://127.0.0.1:4300/studio"
        );
        assert_eq!(
            rewrite_location("/studio", sidecar, proxy),
            "http://127.0.0.1:4300/studio"
        );
        assert_eq!(
            rewrite_location("https://accounts.example/authorize", sidecar, proxy),
            "https://accounts.example/authorize"
        );
    }

    #[test]
    fn every_credentialed_response_overrides_upstream_caching_intent() {
        assert!(requires_no_store("/studio", false));
        assert!(requires_no_store("/studio", true));
        assert!(requires_no_store("/_next/static/chunk.js", true));
        assert!(!requires_no_store("/_next/static/chunk.js", false));
    }

    #[test]
    fn only_a_websocket_upgrade_is_relayed() {
        assert_eq!(
            requested_upgrade(Some("Upgrade"), Some("websocket")),
            Some("websocket")
        );
        assert_eq!(
            requested_upgrade(Some("keep-alive, Upgrade"), Some("WebSocket")),
            Some("websocket")
        );
        assert_eq!(requested_upgrade(Some("Upgrade"), Some("h2c")), None);
        assert_eq!(requested_upgrade(None, Some("websocket")), None);
        assert_eq!(
            requested_upgrade(Some("keep-alive"), Some("websocket")),
            None
        );
    }

    #[test]
    fn bodyless_statuses_are_recognised() {
        assert!(status_forbids_body(204));
        assert!(status_forbids_body(304));
        assert!(status_forbids_body(101));
        assert!(!status_forbids_body(200));
        assert!(!status_forbids_body(302));
    }
}
