//! The engine over loopback HTTP: what the Node bridge did with `fetch`.
//!
//! The desktop shell does NOT use this (it calls its native routes in
//! process, see `desktop/src-tauri/src/phone_bridge_engine.rs`). It is for a
//! bridge hosted outside the shell, such as the line-protocol host the phone
//! probe drives (`examples/phone_bridge_host.rs`), and keeps server.mjs's two
//! credential modes:
//! - a native proxy capability (managed launches): the private
//!   `x-codevalanche-proxy-host-capability` header, and the message-contract
//!   header on the message routes (`nativeProxy.mjs`);
//! - otherwise the launch-token header, plus the bridge's own session cookie
//!   when a session secret was given (`upstreamHeaders`).
//!
//! Only a loopback `http://` origin with an explicit port is accepted.
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::Request;
use hyper_util::rt::TokioIo;
use serde_json::Value;

use super::upstream_session::normalize_desktop_session;
use super::components::EngineFactory;
use crate::listener::StartContext;
use crate::pairing::BridgeSessionCredential;
use crate::policy::dispatch::{BoxFuture, Engine, EngineError, EngineRequest, EngineResponse, COMMAND_REPLAYED_HEADER};

pub const DESKTOP_LAUNCH_TOKEN_HEADER: &str = "x-codevalanche-desktop-launch-token";
pub const PROXY_HOST_CAPABILITY_HEADER: &str = "x-codevalanche-proxy-host-capability";
pub const MESSAGE_CONTRACT_HEADER: &str = "x-codevalanche-message-contract";

/// The most a single engine answer may carry (the attachment relay caps at 16 MB).
const MAX_ENGINE_ANSWER_BYTES: usize = 32 * 1024 * 1024;
/// A connect that does not finish in this time is "upstream_unreachable".
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

enum Credential {
    NativeProxy { capability: String, message_contract: Option<String> },
    LaunchToken { token: String, session: Option<Arc<BridgeSessionCredential>> },
}

pub struct LoopbackHttpEngine {
    authority: String,
    credential: Credential,
}

fn is_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// `^[1-9][0-9]*\.[a-f0-9]{64}$`
fn is_message_contract(value: &str) -> bool {
    let Some((generation, digest)) = value.split_once('.') else { return false };
    !generation.is_empty()
        && !generation.starts_with('0')
        && generation.bytes().all(|byte| byte.is_ascii_digit())
        && is_hex64(digest)
}

impl LoopbackHttpEngine {
    /// `None` for a target that is not a canonical loopback `http://` origin
    /// or a capability that is malformed (`bridge_native_proxy_invalid`).
    pub fn from_context(context: &StartContext) -> Option<Self> {
        let url = url::Url::parse(&context.target).ok()?;
        let loopback = match url.host()? {
            url::Host::Ipv4(ip) => ip.is_loopback(),
            url::Host::Ipv6(ip) => ip.is_loopback(),
            url::Host::Domain(_) => false,
        };
        let port = url.port()?;
        if url.scheme() != "http" || !loopback || url.origin().ascii_serialization() != context.target {
            return None;
        }
        let authority = format!("{}:{port}", url.host_str()?);
        let credential = match &context.native_proxy_capability {
            Some(capability) => {
                let capability = capability.as_str().filter(|value| is_hex64(value))?.to_owned();
                let message_contract = match &context.native_message_contract {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(value.as_str().filter(|text| is_message_contract(text))?.to_owned()),
                };
                Credential::NativeProxy { capability, message_contract }
            }
            None => {
                let session = (!context.session_secret.is_empty()).then(|| {
                    let clock: crate::registry::Clock = Arc::new(|| {
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|elapsed| elapsed.as_millis() as i64)
                            .unwrap_or(0)
                    });
                    Arc::new(BridgeSessionCredential::new(Some(context.session_secret.clone()), clock))
                });
                Credential::LaunchToken { token: context.launch_token.clone(), session }
            }
        };
        Some(Self { authority, credential })
    }

    fn request(&self, call: &EngineRequest) -> Result<Request<Full<Bytes>>, EngineError> {
        let mut builder = Request::builder()
            .method(call.method)
            .uri(&call.path)
            .header("host", &self.authority)
            .header("accept", "application/json");
        if call.body.is_some() {
            builder = builder.header("content-type", "application/json");
        }
        for (name, value) in &call.headers {
            builder = builder.header(*name, value);
        }
        match &self.credential {
            Credential::NativeProxy { capability, message_contract } => {
                builder = builder.header(PROXY_HOST_CAPABILITY_HEADER, capability);
                if let Some(contract) = message_contract.as_ref().filter(|_| call.message_route) {
                    builder = builder.header(MESSAGE_CONTRACT_HEADER, contract);
                }
            }
            Credential::LaunchToken { token, session } => {
                builder = builder.header(DESKTOP_LAUNCH_TOKEN_HEADER, token);
                if let Some(cookie) = session.as_ref().and_then(|session| session.cookie_header()) {
                    builder = builder.header("cookie", cookie);
                }
            }
        }
        builder
            .body(Full::new(call.body.clone().unwrap_or_default()))
            .map_err(|_| EngineError("upstream_request_invalid".into()))
    }
}

impl Engine for LoopbackHttpEngine {
    fn call(&self, call: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>> {
        let request = self.request(&call);
        let authority = self.authority.clone();
        let managed_proxy = matches!(self.credential, Credential::NativeProxy { .. });
        Box::pin(async move {
            let request = request?;
            let stream = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect(&authority))
                .await
                .map_err(|_| EngineError("upstream_connect_timeout".into()))?
                .map_err(|error| EngineError(error.to_string()))?;
            let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
                .await
                .map_err(|error| EngineError(error.to_string()))?;
            tokio::spawn(connection);
            let response = sender.send_request(request).await.map_err(|error| EngineError(error.to_string()))?;
            let status = response.status().as_u16();
            let command_replayed = response.headers().get(COMMAND_REPLAYED_HEADER).is_some_and(|value| value.as_bytes() == b"1");
            let content_type = response
                .headers()
                .get("content-type")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let body = Limited::new(response.into_body(), MAX_ENGINE_ANSWER_BYTES)
                .collect()
                .await
                .map_err(|error| EngineError(error.to_string()))?
                .to_bytes();
            Ok(normalize_desktop_session(EngineResponse { status, content_type, body, command_replayed }, managed_proxy))
        })
    }
}

/// Builds a [`LoopbackHttpEngine`] for each start.
pub struct LoopbackHttpEngineFactory;

impl EngineFactory for LoopbackHttpEngineFactory {
    fn engine(&self, context: &StartContext) -> Result<Arc<dyn Engine>, &'static str> {
        LoopbackHttpEngine::from_context(context)
            .map(|engine| Arc::new(engine) as Arc<dyn Engine>)
            .ok_or("bridge_start_failed")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUNS_PATH: &str = "/api/codevalanche-desktop/agent/runs";

    fn context(target: &str) -> StartContext {
        StartContext {
            target: target.into(),
            launch_token: "token".into(),
            session_secret: String::new(),
            native_proxy_capability: None,
            native_message_contract: None,
            registry_path: "devices.json".into(),
            web_remote_root: "web-remote".into(),
            tls: None,
            push: None,
        }
    }

    #[test]
    fn only_a_canonical_loopback_http_origin_is_an_engine() {
        assert!(LoopbackHttpEngine::from_context(&context("http://127.0.0.1:4100")).is_some());
        for target in ["https://127.0.0.1:4100", "http://example.com:4100", "http://127.0.0.1", "http://127.0.0.1:4100/path", "http://10.0.0.2:4100"] {
            assert!(LoopbackHttpEngine::from_context(&context(target)).is_none(), "{target}");
        }
    }

    /// macOS answers the Studio on `[::1]`: the same engine as 127.0.0.1; a
    /// non-loopback IPv6 is not.
    #[test]
    fn the_ipv6_loopback_studio_is_an_engine_and_other_ipv6_is_not() {
        let engine = LoopbackHttpEngine::from_context(&context("http://[::1]:4100")).expect("[::1] is loopback");
        assert_eq!(engine.authority, "[::1]:4100");
        for target in ["http://[fd00::5]:4100", "http://[fe80::1]:4100", "http://[::]:4100", "http://[::ffff:c0a8:114]:4100", "https://[::1]:4100", "http://[::1]:4100/path"] {
            assert!(LoopbackHttpEngine::from_context(&context(target)).is_none(), "{target}");
        }
    }

    #[tokio::test]
    async fn an_ipv6_loopback_studio_is_reached_on_that_address() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let Ok(studio) = tokio::net::TcpListener::bind("[::1]:0").await else {
            eprintln!("no IPv6 loopback on this computer");
            return;
        };
        let port = studio.local_addr().unwrap().port();
        let served = tokio::spawn(async move {
            let (mut socket, peer) = studio.accept().await.unwrap();
            let mut seen = vec![0u8; 4096];
            let read = socket.read(&mut seen).await.unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{\"ok\":true}").await.unwrap();
            (peer, String::from_utf8_lossy(&seen[..read]).into_owned())
        });
        let engine = LoopbackHttpEngine::from_context(&context(&format!("http://[::1]:{port}"))).unwrap();
        let call = EngineRequest { method: "GET", path: RUNS_PATH.into(), body: None, message_route: true, timeout: None, headers: Vec::new() };
        let answer = engine.call(call).await.expect("the [::1] Studio answered");
        assert_eq!(answer.status, 200);
        let (peer, request) = served.await.unwrap();
        assert!(peer.ip().is_loopback());
        assert!(request.to_ascii_lowercase().contains(&format!("host: [::1]:{port}")), "{request}");
    }

    #[test]
    fn a_native_proxy_capability_must_be_64_hex_and_the_contract_well_formed() {
        let mut managed = context("http://127.0.0.1:4100");
        managed.native_proxy_capability = Some(Value::String("a".repeat(64)));
        managed.native_message_contract = Some(Value::String(format!("3.{}", "b".repeat(64))));
        let engine = LoopbackHttpEngine::from_context(&managed).expect("managed engine");
        let call = EngineRequest { method: "GET", path: RUNS_PATH.into(), body: None, message_route: true, timeout: None, headers: Vec::new() };
        let request = engine.request(&call).unwrap();
        assert_eq!(request.headers()[PROXY_HOST_CAPABILITY_HEADER], "a".repeat(64).as_str());
        assert!(request.headers().contains_key(MESSAGE_CONTRACT_HEADER));
        assert!(!request.headers().contains_key(DESKTOP_LAUNCH_TOKEN_HEADER));
        managed.native_proxy_capability = Some(Value::String("short".into()));
        assert!(LoopbackHttpEngine::from_context(&managed).is_none());
        managed.native_proxy_capability = Some(Value::String("a".repeat(64)));
        managed.native_message_contract = Some(Value::String("0.abc".into()));
        assert!(LoopbackHttpEngine::from_context(&managed).is_none());
    }

    #[test]
    fn without_a_capability_the_launch_token_travels() {
        let engine = LoopbackHttpEngine::from_context(&context("http://127.0.0.1:4100")).unwrap();
        let call = EngineRequest { method: "POST", path: "/api/codevalanche-desktop/agent/runs".into(), body: Some(Bytes::from_static(b"{}")), message_route: true, timeout: None, headers: Vec::new() };
        let request = engine.request(&call).unwrap();
        assert_eq!(request.headers()[DESKTOP_LAUNCH_TOKEN_HEADER], "token");
        assert_eq!(request.headers()["content-type"], "application/json");
        assert!(!request.headers().contains_key(MESSAGE_CONTRACT_HEADER));
    }
}
