//! Transport contract for connector requests and metadata discovery.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, TransportError};

const MAX_BYTES: usize = 1_048_576;

fn request_purpose(c: &Context, url: &str, purpose: &'static str) -> &'static str {
    if purpose == "identity_admin"
        && matches!(c.env("NODE_ENV"), Some("test" | "development"))
        && url::Url::parse(url).ok().is_some_and(|u| {
            matches!(
                u.host_str(),
                Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
            )
        })
    {
        "loopback_identity"
    } else {
        purpose
    }
}

pub(super) fn input(
    c: &Context,
    method: &str,
    url: &str,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
    timeout_ms: u64,
    purpose: &'static str,
) -> HttpRequest {
    HttpRequest {
        method: method.into(),
        url: url.into(),
        headers,
        body,
        timeout_ms,
        max_bytes: MAX_BYTES,
        purpose: request_purpose(c, url, purpose),
    }
}

pub(crate) fn request(
    c: &Context,
    method: &str,
    url: &str,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
    timeout_ms: u64,
    purpose: &'static str,
) -> Result<HttpResponse, String> {
    let request = input(c, method, url, headers, body, timeout_ms, purpose);
    send(c, request, None)
}

pub(crate) fn request_cancellable(
    c: &Context,
    method: &str,
    url: &str,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
    timeout_ms: u64,
    purpose: &'static str,
    cancel: &crate::Cancellation,
) -> Result<HttpResponse, String> {
    let request = input(c, method, url, headers, body, timeout_ms, purpose);
    send(c, request, Some(cancel))
}

fn transport_error(error: TransportError, cancel: Option<&Cancellation>) -> &'static str {
    if error == TransportError::TooLarge {
        "response_too_large"
    } else if cancel.is_some_and(|c| error == TransportError::Cancelled || c.is_cancelled()) {
        "request_cancelled"
    } else {
        "request_failed"
    }
}

fn buffered(transport: &dyn HttpTransport, request: HttpRequest) -> Result<HttpResponse, String> {
    let response = transport
        .execute(request)
        .map_err(|e| transport_error(e, None))?;
    if response.body.len() > MAX_BYTES {
        return Err("response_too_large".into());
    }
    Ok(response)
}

/// The transport owns cancellation of DNS, headers and body I/O. This layer also
/// rejects a response completed concurrently with cancellation and enforces the
/// same one-MiB identity/MCP response budget as the buffered request path.
pub(super) fn send(
    c: &Context,
    request: HttpRequest,
    cancel: Option<&Cancellation>,
) -> Result<HttpResponse, String> {
    let Some(cancel) = cancel else {
        return buffered(c.transport.as_ref(), request);
    };
    let check = || {
        if cancel.is_cancelled() {
            Err("request_cancelled".to_owned())
        } else {
            Ok(())
        }
    };
    check()?;
    let mut response = c
        .transport
        .stream_cancellable(request, cancel.clone())
        .map_err(|e| transport_error(e, Some(cancel)))?;
    let mut body = Vec::new();
    let mut chunk = [0; 8192];
    loop {
        check()?;
        let n = response.reader.read(&mut chunk).map_err(|error| {
            if cancel.is_cancelled() {
                "request_cancelled"
            } else if error.kind() == std::io::ErrorKind::InvalidData
                && error.to_string() == "response_body_too_large"
            {
                "response_too_large"
            } else {
                "request_failed"
            }
        })?;
        check()?;
        if n == 0 {
            break;
        }
        if body.len() + n > MAX_BYTES {
            return Err("response_too_large".into());
        }
        body.extend_from_slice(&chunk[..n]);
    }
    check()?;
    Ok(HttpResponse {
        status: response.status,
        headers: response.headers,
        body,
    })
}

fn header<'a>(r: &'a crate::HttpStreamResponse, key: &str) -> Option<&'a str> {
    r.headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

pub(super) fn json_get(c: &Context, reads: &FiniteReads, url: &str) -> Option<Value> {
    let headers = BTreeMap::from([("accept".into(), "application/json".into())]);
    let request = input(c, "GET", url, headers, Vec::new(), 8_000, "identity_admin");
    let r = buffered(reads, request).ok()?;
    if r.status != 200 {
        return None;
    }
    crate::json_compat::from_slice(&r.body).ok()
}

// This probe needs only the authentication challenge. A server may keep
// the response body open for events. Drop it before fetching metadata.
pub(super) fn discovery_challenge(
    c: &Context,
    url: &str,
    cancel: &Cancellation,
) -> Result<String, String> {
    let headers = BTreeMap::from([
        (
            "accept".into(),
            "application/json, text/event-stream".into(),
        ),
        ("content-type".into(), "application/json".into()),
        ("mcp-protocol-version".into(), "2025-06-18".into()),
    ]);
    let body = crate::json_compat::stringify(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": {"name": "Codevalanche", "version": "1"}
        }
    }));
    let request = input(
        c,
        "POST",
        url,
        headers,
        body.into_bytes(),
        8_000,
        "identity_admin",
    );
    match c.transport.stream_cancellable(request, cancel.clone()) {
        Ok(r) if r.status == 429 || (r.status >= 400 && header(&r, "retry-after").is_some()) => {
            Err("discovery_failed".into())
        }
        Ok(r) if r.status == 401 => Ok(header(&r, "www-authenticate").unwrap_or("").into()),
        Err(crate::TransportError::Cancelled) => Err("discovery_failed".into()),
        _ => Ok(String::new()),
    }
}
