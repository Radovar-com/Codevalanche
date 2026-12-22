//! One HTTPS exchange with the other PC over the pinned socket, and the
//! home-first endpoint pick.
//!
//! Same rule as the phone: try the envelope's endpoints in their order (the
//! host already ranked the home address first), give each `/health` 1.5 s,
//! and use the first that answers as the bridge. Part 3 adds the relay after
//! the last endpoint.
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::Request;
use hyper_util::rt::TokioIo;
use rustls::pki_types::ServerName;
use serde_json::Value;

use crate::pin::pinned_client_config;

/// The phone's home probe budget, per endpoint.
pub const HOME_PROBE_BUDGET: Duration = Duration::from_millis(1_500);

/// A catalog is the largest thing read; the host caps it well below this.
pub const MAX_REPLY_BYTES: usize = 32 * 1024 * 1024;

/// What one exchange answered.
#[derive(Debug, PartialEq)]
pub struct PcReply {
    pub status: u16,
    pub body: Bytes,
    /// Response headers the client reads (lower-case names): the long-poll
    /// fingerprint and the command-replayed marker.
    pub headers: Vec<(String, String)>,
}

/// Response headers kept on a [`PcReply`].
pub const KEPT_HEADERS: [&str; 4] = ["x-codevalanche-fingerprint", "x-codevalanche-long-poll", "x-codevalanche-latest-seq", "x-codevalanche-command-replayed"];

impl PcReply {
    pub fn new(status: u16, body: Bytes) -> Self {
        Self { status, body, headers: Vec::new() }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }

    /// The host answered a resent command from its receipt; it did not run again.
    pub fn replayed(&self) -> bool {
        self.header("x-codevalanche-command-replayed") == Some("1")
    }

    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    /// The host's closed `error` word, if the body names one.
    pub fn error(&self) -> Option<String> {
        self.json().get("error").and_then(Value::as_str).map(str::to_owned)
    }
}

/// Why an exchange produced no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PcExchangeFault {
    /// Something answered, but not with the pinned key. Nothing was sent.
    PinMismatch,
    /// No connection or no TLS session: nothing was sent.
    Unreachable,
    /// The request went out but no whole answer came back: the other PC may
    /// have acted on it.
    NoAnswer,
    /// The reply passed [`MAX_REPLY_BYTES`].
    TooLarge,
}

/// One request on a fresh pinned connection to `endpoint` (an `https://`
/// origin from the envelope). `headers` are added as given.
pub async fn exchange(
    endpoint: &str,
    pin: &str,
    method: &str,
    path_with_query: &str,
    headers: &[(&str, String)],
    body: &str,
    budget: Duration,
) -> Result<PcReply, PcExchangeFault> {
    // Out of time on a write: it may already be on the other PC.
    let late = if method == "GET" { PcExchangeFault::Unreachable } else { PcExchangeFault::NoAnswer };
    tokio::time::timeout(budget, exchange_unbounded(endpoint, pin, method, path_with_query, headers, body))
        .await
        .unwrap_or(Err(late))
}

async fn exchange_unbounded(
    endpoint: &str,
    pin: &str,
    method: &str,
    path_with_query: &str,
    headers: &[(&str, String)],
    body: &str,
) -> Result<PcReply, PcExchangeFault> {
    let (address, port, host) = dial_target(endpoint)?;
    let stream = tokio::net::TcpStream::connect((address, port)).await.map_err(|_| PcExchangeFault::Unreachable)?;
    // The certificate carries no names; the pin is the identity. The name is
    // only what the handshake needs (an IP literal sends no SNI).
    let name = ServerName::try_from(host.clone()).unwrap_or(ServerName::IpAddress(address.into()));
    let connector = tokio_rustls::TlsConnector::from(pinned_client_config(pin).map_err(|_| PcExchangeFault::Unreachable)?);
    let stream = connector.connect(name, stream).await.map_err(|error| {
        let pinned = error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<rustls::Error>())
            .is_some_and(|tls| matches!(tls, rustls::Error::InvalidCertificate(_)));
        if pinned {
            PcExchangeFault::PinMismatch
        } else {
            PcExchangeFault::Unreachable
        }
    })?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.map_err(|_| PcExchangeFault::Unreachable)?;
    tokio::spawn(connection);
    let mut request = Request::builder().method(method).uri(path_with_query).header("host", "codevalanche-bridge");
    if !body.is_empty() || method != "GET" {
        request = request.header("content-type", "application/json");
    }
    for (name, value) in headers {
        request = request.header(*name, value.as_str());
    }
    let request = request.body(Full::new(Bytes::from(body.to_owned()))).map_err(|_| PcExchangeFault::Unreachable)?;
    let response = sender.send_request(request).await.map_err(|_| PcExchangeFault::NoAnswer)?;
    let status = response.status().as_u16();
    let headers = KEPT_HEADERS
        .iter()
        .filter_map(|name| Some(((*name).to_owned(), response.headers().get(*name)?.to_str().ok()?.to_owned())))
        .collect();
    let body = Limited::new(response.into_body(), MAX_REPLY_BYTES)
        .collect()
        .await
        .map_err(|error| if error.downcast_ref::<http_body_util::LengthLimitError>().is_some() { PcExchangeFault::TooLarge } else { PcExchangeFault::NoAnswer })?
        .to_bytes();
    Ok(PcReply { status, body, headers })
}

/// Is this the bridge's own `/health` answer?
fn is_bridge_health(reply: &PcReply) -> bool {
    let body = reply.json();
    reply.status == 200 && body.get("ok") == Some(&Value::Bool(true)) && body.get("service").and_then(Value::as_str) == Some("codevalanche-bridge")
}

/// The first endpoint, in the envelope's order, whose pinned `/health`
/// answers within [`HOME_PROBE_BUDGET`]. When none does and at least one
/// answered with another key, the answer is [`PcExchangeFault::PinMismatch`].
pub async fn find_home_endpoint(endpoints: &[String], pin: &str) -> Result<String, PcExchangeFault> {
    let mut mismatch = false;
    for endpoint in endpoints {
        match exchange(endpoint, pin, "GET", "/health", &[], "", HOME_PROBE_BUDGET).await {
            Ok(reply) if is_bridge_health(&reply) => return Ok(endpoint.clone()),
            Err(PcExchangeFault::PinMismatch) => mismatch = true,
            _ => {}
        }
    }
    Err(if mismatch { PcExchangeFault::PinMismatch } else { PcExchangeFault::Unreachable })
}

/// Where an advertised endpoint is dialled: `https` only, an IP literal only
/// (LAN or loopback, v4 or v6). The pairing key names addresses, home
/// network first; a host name is never resolved, so nothing but the
/// addresses the other PC advertised is ever dialled. The pinned
/// certificate, not the address, is the identity.
fn dial_target(endpoint: &str) -> Result<(std::net::IpAddr, u16, String), PcExchangeFault> {
    let origin = url::Url::parse(endpoint).map_err(|_| PcExchangeFault::Unreachable)?;
    if origin.scheme() != "https" {
        // Never plain HTTP, whatever the record says.
        return Err(PcExchangeFault::Unreachable);
    }
    let host = origin.host_str().ok_or(PcExchangeFault::Unreachable)?.trim_matches(['[', ']']).to_owned();
    let address = host.parse::<std::net::IpAddr>().map_err(|_| PcExchangeFault::Unreachable)?;
    let port = origin.port_or_known_default().ok_or(PcExchangeFault::Unreachable)?;
    Ok((address, port, host))
}

#[cfg(test)]
mod dial_tests {
    use super::*;

    #[test]
    fn home_network_and_loopback_addresses_are_dialled_and_names_never_resolved() {
        let ip = |text: &str| text.parse::<std::net::IpAddr>().unwrap();
        assert_eq!(dial_target("https://192.168.1.20:7788").unwrap().0, ip("192.168.1.20"));
        assert_eq!(dial_target("https://10.0.0.5:7788").unwrap().1, 7788);
        assert_eq!(dial_target("https://[fd00::5]:7788").unwrap().0, ip("fd00::5"));
        assert_eq!(dial_target("https://127.0.0.1:7788").unwrap().0, ip("127.0.0.1"));
        for refused in ["https://office-pc.local:7788", "http://192.168.1.20:7788", "wss://192.168.1.20:7788", "not a url"] {
            assert_eq!(dial_target(refused).err(), Some(PcExchangeFault::Unreachable), "{refused}");
        }
    }
}
