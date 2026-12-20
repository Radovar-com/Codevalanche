//! `/api/codevalanche-desktop/terminal` and `terminal/[...segments]`, Node's
//! `terminalGateway.ts` answered in the shell.
//!
//! The transport is the one Node used: a buffered JSON request, at most
//! 410 000 bytes, relayed to the proxy's own terminal door
//! (`/__codevalanche/terminal/*`, `proxy::terminal`) over loopback with the
//! launch token, its answer buffered (at most 4 MiB, 8 seconds, redirects
//! refused). There is no stream, no upgrade and no long poll, so the door and
//! the routes behind it (Projects, conversations, running agents) keep their
//! own admission and owners; nothing here reaches Node. The loopback client
//! is the Rust terminal console's own (`terminal::exchange`).
use crate::proxy::http_ingress::extensions::{
    self, Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, PreSessionRequest,
};
use codevalanche_desktop_host_domain::terminal::{exchange, ExchangeError};
use http::{HeaderMap, Method};
use std::{collections::HashMap, path::PathBuf, sync::Arc};

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_FN7_TERMINAL_NATIVE";
pub const BARE: &str = "/api/codevalanche-desktop/terminal";
pub const PREFIX: &str = "/api/codevalanche-desktop/terminal/";
/// Node's own body bound: a larger body is answered 413.
pub const MAX_TERMINAL_BODY: usize = 410_000;
const BROWSER_HEADERS: [&str; 6] = [
    "origin",
    "cookie",
    "sec-fetch-site",
    "sec-fetch-mode",
    "sec-fetch-dest",
    "upgrade",
];

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    Some(Arc::new(TerminalGateway::new(
        environment
            .get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN")
            .copied()
            .unwrap_or(""),
        environment
            .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .copied()
            .filter(|value| !value.is_empty())
            .map(PathBuf::from),
    )))
}

pub struct TerminalGateway {
    token: String,
    profile: Option<PathBuf>,
}

fn reply(status: u16) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: vec![
            ("content-type".into(), "application/json".into()),
            ("cache-control".into(), "no-store".into()),
        ],
        body: br#"{"ok":false}"#.to_vec(),
    }
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// `Headers.get`: every value of the name, joined with `, `.
fn header(headers: &HeaderMap, name: &str) -> Option<String> {
    let values: Vec<_> = headers
        .get_all(name)
        .iter()
        .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
        .collect();
    (!values.is_empty()).then(|| values.join(", "))
}

/// `url.search`: empty for no query or an empty one.
fn search(url: &url::Url) -> String {
    url.query()
        .filter(|query| !query.is_empty())
        .map(|query| format!("?{query}"))
        .unwrap_or_default()
}

impl TerminalGateway {
    pub fn new(token: &str, profile: Option<PathBuf>) -> Self {
        Self {
            token: token.to_owned(),
            profile,
        }
    }

    /// `forwardTerminalRequest`, step for step.
    pub fn answer(
        &self,
        method: &Method,
        path_and_query: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> ExtensionResponse {
        let candidate = header(headers, "x-codevalanche-desktop-launch-token");
        if self.token.is_empty()
            || !candidate.is_some_and(|candidate| {
                constant_time_eq(self.token.as_bytes(), candidate.as_bytes())
            })
            || BROWSER_HEADERS
                .iter()
                .any(|name| headers.contains_key(*name))
        {
            return reply(403);
        }
        let Some(profile) = &self.profile else {
            return reply(503);
        };
        let Some(record) = std::fs::read(profile.join("auth/terminal-session.json"))
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        else {
            return reply(503);
        };
        if record["token"].as_str() != Some(self.token.as_str()) {
            return reply(503);
        }
        let parse =
            |value: &serde_json::Value| value.as_str().and_then(|raw| url::Url::parse(raw).ok());
        let (Some(origin), Some(proxy)) = (parse(&record["origin"]), parse(&record["proxyOrigin"]))
        else {
            return reply(503);
        };
        let origin_host = origin.port().map(|port| format!("127.0.0.1:{port}"));
        if origin.scheme() != "http"
            || origin.host_str() != Some("127.0.0.1")
            || origin_host.is_none()
            || header(headers, "host") != origin_host
        {
            return reply(403);
        }
        let loopback = proxy.host_str().is_some_and(|host| {
            let parts: Vec<_> = host.split('.').collect();
            parts.len() == 4
                && parts[0] == "127"
                && parts[1..].iter().all(|part| {
                    (1..=3).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
                })
        });
        if proxy.scheme() != "http"
            || !loopback
            || proxy.port().is_none()
            || !proxy.username().is_empty()
            || proxy
                .password()
                .is_some_and(|password| !password.is_empty())
            || proxy.path() != "/"
            || !search(&proxy).is_empty()
            || proxy
                .fragment()
                .is_some_and(|fragment| !fragment.is_empty())
        {
            return reply(503);
        }
        let Ok(url) = url::Url::parse(&format!("http://127.0.0.1{path_and_query}")) else {
            return reply(503);
        };
        if !url.path().starts_with(PREFIX) || !matches!(*method, Method::GET | Method::POST) {
            return reply(403);
        }
        let suffix = format!("{}{}", &url.path()[PREFIX.len()..], search(&url));
        if body.len() > MAX_TERMINAL_BODY {
            return reply(413);
        }
        let Ok(target) = proxy.join(&format!("/__codevalanche/terminal/{suffix}")) else {
            return reply(503);
        };
        let target = format!("{}{}", target.path(), search(&target));
        match exchange(&proxy, method.as_str(), &target, &self.token, body, false) {
            Err(ExchangeError::TooLarge) => reply(502),
            Err(_) => reply(503),
            Ok((status, _)) if !(200..300).contains(&status) && !(400..600).contains(&status) => {
                // Redirects are refused; a status Node's `Response` cannot
                // carry never reaches the caller either.
                reply(502)
            }
            Ok((_, Err(_))) => reply(502),
            Ok((status, Ok(bytes))) => ExtensionResponse {
                status,
                headers: vec![
                    ("content-type".into(), "application/json".into()),
                    ("cache-control".into(), "no-store".into()),
                ],
                body: bytes,
            },
        }
    }
}

/// The two Node routes: the bare path and a catch-all with at least one
/// segment. Spellings Next would normalize to another path (dot segments,
/// empty segments, backslashes, a trailing slash) stay with Node.
fn routed(path: &str) -> bool {
    if path == BARE {
        return true;
    }
    path.strip_prefix(PREFIX).is_some_and(|rest| {
        !rest.contains('\\')
            && rest
                .split('/')
                .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
    })
}

impl ExtensionHandler for TerminalGateway {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "terminal.gateway"), ("POST", "terminal.gateway")]
    }
    fn matches(&self, path: &str) -> bool {
        routed(path)
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        // Node reads up to its own bound and answers 413 past it.
        if *method == Method::POST {
            extensions::BODY_CEILING
        } else {
            0
        }
    }
    /// The gateway's proof is the launch token, never the jar's session.
    fn admission(&self, _: &Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let _in_flight = crate::fn7_host::cleanup::InFlight::enter();
        Ok(self.answer(
            request.method,
            request
                .uri
                .path_and_query()
                .map(|p| p.as_str())
                .unwrap_or(""),
            request.headers,
            request.body,
        ))
    }
    fn serve_pre_session(
        &self,
        request: &PreSessionRequest<'_>,
    ) -> Result<ExtensionResponse, &'static str> {
        let _in_flight = crate::fn7_host::cleanup::InFlight::enter();
        Ok(self.answer(
            request.method,
            request
                .uri
                .path_and_query()
                .map(|p| p.as_str())
                .unwrap_or(""),
            request.headers,
            request.body,
        ))
    }
}
