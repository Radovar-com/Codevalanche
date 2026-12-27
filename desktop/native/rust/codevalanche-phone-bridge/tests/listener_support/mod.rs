//! Shared fixtures for the listener tests: a real HTTP(S) client that does what
//! the phone's pinned transport does (accept the self-signed certificate, then
//! compare what was served), a minted per-install identity, and stub parts.
#![allow(dead_code)]

#[path = "../b_support/shell_validators.rs"]
pub mod shell_validators;

use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use codevalanche_phone_bridge::listener::*;
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::rt::TokioIo;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::Notify;

/// Trusts any certificate: the phone trusts by SPKI pin, which the tests check
/// separately by comparing the served certificate with the stored one.
#[derive(Debug)]
struct AcceptAnyCertificate(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for AcceptAnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

pub fn client_tls_config() -> Arc<ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAnyCertificate(provider)))
        .with_no_client_auth();
    Arc::new(config)
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub text: String,
    pub headers: hyper::HeaderMap,
    /// The certificate the server presented (TLS only), DER.
    pub served_certificate: Option<Vec<u8>>,
}

/// One request on a fresh connection.
pub async fn send(
    addr: SocketAddr,
    tls: bool,
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<Reply, String> {
    let stream = TcpStream::connect(addr)
        .await
        .map_err(|error| error.to_string())?;
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "bridge")
        .header("content-type", "application/json")
        .body(Full::new(Bytes::copy_from_slice(body)))
        .unwrap();
    if tls {
        let connector = tokio_rustls::TlsConnector::from(client_tls_config());
        let name = ServerName::try_from("codevalanche-bridge").unwrap();
        let stream = connector
            .connect(name, stream)
            .await
            .map_err(|error| error.to_string())?;
        let served = stream
            .get_ref()
            .1
            .peer_certificates()
            .and_then(|certs| certs.first())
            .map(|cert| cert.as_ref().to_vec());
        let mut reply = exchange(stream, request).await?;
        reply.served_certificate = served;
        Ok(reply)
    } else {
        exchange(stream, request).await
    }
}

async fn exchange<S>(stream: S, request: Request<Full<Bytes>>) -> Result<Reply, String>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|error| error.to_string())?;
    tokio::spawn(connection);
    let response = sender
        .send_request(request)
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .map_err(|error| error.to_string())?
        .to_bytes();
    Ok(Reply {
        status,
        text: String::from_utf8_lossy(&bytes).into_owned(),
        headers,
        served_certificate: None,
    })
}

pub async fn can_connect(addr: SocketAddr) -> bool {
    TcpStream::connect(addr).await.is_ok()
}

/// A port nobody is on, by taking one and giving it straight back.
pub fn reserve_port() -> u16 {
    let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    probe.local_addr().unwrap().port()
}

/// The per-install identity, minted by the real satellite library.
pub struct Minted {
    pub material: Value,
    pub cert_der: Vec<u8>,
    pub spki: String,
}

pub fn mint(root: &Path) -> Minted {
    let store = codevalanche_bridge_tls::CertificateStore::open(&root.join("bridge-tls")).unwrap();
    let ensured = store.ensure().unwrap();
    let cert_pem = std::fs::read(&ensured.cert_pem_path).unwrap();
    use rustls::pki_types::pem::PemObject;
    let cert_der = CertificateDer::from_pem_slice(&cert_pem)
        .unwrap()
        .as_ref()
        .to_vec();
    Minted {
        material: json!({
            "certPemPath": ensured.cert_pem_path.to_string_lossy(),
            "keyPemPath": ensured.key_pem_path.to_string_lossy(),
            "spkiSha256": ensured.spki_sha256_base64,
        }),
        cert_der,
        spki: ensured.spki_sha256_base64,
    }
}

// ── stub parts ───────────────────────────────────────────────────────────────

/// Answers every request with what it saw, so the transport is observable.
pub fn echo_handler() -> Arc<dyn BridgeHandler> {
    Arc::new(|request: BridgeRequest| async move {
        let info = request.extensions().get::<ConnectionInfo>().copied();
        let path = request.uri().path().to_owned();
        json_response(
            hyper::StatusCode::OK,
            &json!({ "ok": true, "path": path, "tls": info.map(|info| info.tls) }),
        )
    })
}

#[derive(Default)]
pub struct StubRegistry {
    pub devices: Mutex<Vec<Value>>,
    pub pending: Mutex<Option<PendingPairing>>,
    pub opened: AtomicUsize,
    pub fail_hydrate: AtomicBool,
    /// When set, hydrate waits for it (a slow registry).
    pub hold_hydrate: Mutex<Option<Arc<Notify>>>,
}

impl StubRegistry {
    /// The window ends (expired, spent or closed), as the real registry does.
    pub fn close_pairing_for_test(&self) {
        *self.pending.lock().unwrap() = None;
    }
}

impl PairingRegistry for StubRegistry {
    fn hydrate(&self) -> BoxFuture<Result<usize, &'static str>> {
        let fail = self.fail_hydrate.load(Ordering::SeqCst);
        let hold = self.hold_hydrate.lock().unwrap().clone();
        let count = self.devices.lock().unwrap().len();
        Box::pin(async move {
            if let Some(hold) = hold {
                hold.notified().await;
            }
            if fail {
                Err("registry_unreadable")
            } else {
                Ok(count)
            }
        })
    }
    fn device_count(&self) -> usize {
        self.devices.lock().unwrap().len()
    }
    fn paired_pc_count(&self) -> usize {
        self.devices.lock().unwrap().iter().filter(|device| device["deviceKind"] == "pc").count()
    }
    fn open_pairing(&self) -> Option<PendingPairing> {
        let index = self.opened.fetch_add(1, Ordering::SeqCst);
        let pending = PendingPairing {
            code: format!("{:06}", 123_456 + index),
            nonce: format!("nonce-{index}"),
            expires_at: 1_900_000_000_000,
        };
        *self.pending.lock().unwrap() = Some(pending.clone());
        Some(pending)
    }
    fn pending_nonce(&self) -> Option<String> {
        self.pending
            .lock()
            .unwrap()
            .as_ref()
            .map(|pending| pending.nonce.clone())
    }
    fn close_pairing(&self) {
        *self.pending.lock().unwrap() = None;
    }
    fn pairing_open(&self) -> bool {
        self.pending.lock().unwrap().is_some()
    }
    fn lan_pairing_envelope(&self, input: &LanEnvelopeInput) -> Option<String> {
        Some(
            json!({
                "v": 3,
                "code": input.code,
                "nonce": input.nonce,
                "endpoints": input.endpoints,
                "expiresAt": input.expires_at,
                "spkiSha256": input.spki_sha256,
            })
            .to_string(),
        )
    }
    fn list_devices(&self) -> Vec<Value> {
        self.devices.lock().unwrap().clone()
    }
    fn revoke_device(&self, device_id: &str) -> BoxFuture<Result<Value, ()>> {
        let mut devices = self.devices.lock().unwrap();
        let before = devices.len();
        devices.retain(|device| device["deviceId"] != device_id);
        let answer = if devices.len() == before {
            json!({ "ok": false, "error": "device_not_found" })
        } else {
            json!({ "ok": true, "deviceCount": devices.len() })
        };
        Box::pin(async move { Ok(answer) })
    }
    fn rename_device(&self, device_id: &Value, name: &Value) -> BoxFuture<Value> {
        let mut devices = self.devices.lock().unwrap();
        let answer = match devices.iter_mut().find(|device| &device["deviceId"] == device_id) {
            Some(device) => {
                device["name"] = name.clone();
                json!({ "ok": true, "name": name })
            }
            None => json!({ "ok": false, "error": "device_not_found" }),
        };
        Box::pin(async move { answer })
    }
    fn revoke_all_devices(&self) -> BoxFuture<Result<codevalanche_phone_bridge::registry::RevokeAllOutcome, ()>> {
        let revoked_device_ids = self
            .devices
            .lock()
            .unwrap()
            .drain(..)
            .filter_map(|device| device["deviceId"].as_str().map(str::to_owned))
            .collect();
        Box::pin(async move { Ok(codevalanche_phone_bridge::registry::RevokeAllOutcome { device_count: 0, revoked_device_ids }) })
    }
}

pub struct StubAudit;

impl AuditReader for StubAudit {
    fn read(&self, limit: Option<Value>) -> BoxFuture<Value> {
        Box::pin(async move { json!({ "ok": true, "entries": [], "limit": limit }) })
    }
    fn last_audit_at(&self) -> Option<u64> {
        None
    }
}

#[derive(Default)]
pub struct StubPush {
    pub tokens: Mutex<Vec<String>>,
    /// The token file cannot be read or rewritten.
    pub fail_revoke: AtomicBool,
}

impl PushTokens for StubPush {
    fn revoke(&self, device_id: &str) -> BoxFuture<Result<bool, ()>> {
        if self.fail_revoke.load(Ordering::SeqCst) {
            return Box::pin(async { Err(()) });
        }
        let mut tokens = self.tokens.lock().unwrap();
        let before = tokens.len();
        tokens.retain(|id| id != device_id);
        let removed = tokens.len() != before;
        Box::pin(async move { Ok(removed) })
    }
    fn notify(&self, _params: Value, paired: Vec<String>) -> BoxFuture<Value> {
        let devices = self.tokens.lock().unwrap().iter().filter(|id| paired.contains(id)).count();
        Box::pin(
            async move { json!({ "ok": true, "sent": devices, "failed": 0, "devices": devices }) },
        )
    }
}

#[derive(Default)]
pub struct StubRelay {
    pub starts: AtomicUsize,
    pub connected: AtomicBool,
    pub stopped: AtomicBool,
    pub fail_start: AtomicBool,
}

impl RelayLink for StubRelay {
    fn start(&self) -> BoxFuture<Result<(), ()>> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        let fail = self.fail_start.load(Ordering::SeqCst);
        if !fail {
            self.connected.store(true, Ordering::SeqCst);
        }
        Box::pin(async move {
            if fail {
                Err(())
            } else {
                Ok(())
            }
        })
    }
    fn is_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst) && !self.stopped.load(Ordering::SeqCst)
    }
    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
    fn pairing_descriptor(&self, nonce: &str) -> BoxFuture<Option<Value>> {
        let nonce = nonce.to_owned();
        Box::pin(async move {
            Some(
                json!({ "v": 1, "url": "wss://relay.example", "roomId": "room", "pairDeviceId": format!("pair-{nonce}"), "epoch": 1 }),
            )
        })
    }
}

#[derive(Default)]
pub struct StubComponents {
    pub registry: Arc<StubRegistry>,
    pub push: Option<Arc<StubPush>>,
    pub relay: Option<Arc<StubRelay>>,
    pub compose_error: Mutex<Option<&'static str>>,
    pub composed: AtomicUsize,
    /// The last StartContext's spki (what the routes were told).
    pub seen_spki: Mutex<Option<String>>,
}

impl BridgeComponents for StubComponents {
    fn compose(&self, context: &StartContext) -> Result<ComposedBridge, &'static str> {
        if let Some(code) = *self.compose_error.lock().unwrap() {
            return Err(code);
        }
        self.composed.fetch_add(1, Ordering::SeqCst);
        *self.seen_spki.lock().unwrap() = context.tls.as_ref().map(|tls| tls.spki_sha256.clone());
        Ok(ComposedBridge {
            registry: self.registry.clone(),
            audit: Arc::new(StubAudit),
            handler: echo_handler(),
        })
    }
    fn compose_offline(&self, _registry_path: &Path) -> Result<ComposedBridge, &'static str> {
        Ok(ComposedBridge {
            registry: self.registry.clone(),
            audit: Arc::new(StubAudit),
            handler: echo_handler(),
        })
    }
    fn push_tokens(&self, _registry_path: &Path) -> Option<Arc<dyn PushTokens>> {
        self.push.clone().map(|push| push as Arc<dyn PushTokens>)
    }
    fn relay(
        &self,
        _context: &StartContext,
        _bridge: &ComposedBridge,
    ) -> BoxFuture<Option<Arc<dyn RelayLink>>> {
        let relay = self.relay.clone().map(|relay| relay as Arc<dyn RelayLink>);
        Box::pin(async move { relay })
    }
}

/// `assertStateEnvelope` in shell-host.test.mjs.
pub fn assert_state_envelope(state: &Value, label: &str) {
    assert!(shell_validators::state_ok(state, false), "{label}: the shell refuses {state}");
    const REQUIRED: &[&str] = &[
        "ok",
        "status",
        "port",
        "endpoints",
        "deviceCount",
        "lastAuditAt",
        "transport",
        "boundHost",
    ];
    const OPTIONAL: &[&str] = &["pairing", "error", "errorDetail"];
    let object = state
        .as_object()
        .unwrap_or_else(|| panic!("{label}: not an object"));
    for key in REQUIRED {
        assert!(object.contains_key(*key), "{label}: getState has no {key}");
    }
    for key in object.keys() {
        assert!(
            REQUIRED.contains(&key.as_str()) || OPTIONAL.contains(&key.as_str()),
            "{label}: getState invented {key}"
        );
    }
    let status = state["status"].as_str().unwrap();
    assert_eq!(
        state["ok"],
        json!(status != "error"),
        "{label}: ok disagrees with status"
    );
    assert!(
        ["stopped", "starting", "ready", "error"].contains(&status),
        "{label}: status"
    );
    assert!(
        ["127.0.0.1", "0.0.0.0"].contains(&state["boundHost"].as_str().unwrap()),
        "{label}: boundHost"
    );
    let transport = state["transport"].as_str().unwrap();
    assert!(
        transport == "lan" || (transport == "lan_relay" && status == "ready"),
        "{label}: transport"
    );
    if status != "ready" {
        assert_eq!(
            state["endpoints"],
            json!([]),
            "{label}: a bridge that is not ready advertised an endpoint"
        );
    }
    if object.contains_key("errorDetail") {
        assert!(
            object.contains_key("error"),
            "{label}: errorDetail without error"
        );
    }
    // The shell's own pairing rule (commands/mobile_bridge.rs validate_state_result).
    let pairing = state["pairing"].as_str().unwrap();
    let endpoints_empty = state["endpoints"].as_array().unwrap().is_empty();
    if pairing == "available" {
        assert!(
            status == "ready" && state["boundHost"] == "0.0.0.0" && !endpoints_empty,
            "{label}: available pairing"
        );
    } else {
        assert!(
            endpoints_empty && state["boundHost"] == "127.0.0.1",
            "{label}: requires_tls shape"
        );
    }
}

pub fn lan_interfaces() -> Arc<FixedInterfaces> {
    Arc::new(FixedInterfaces(vec![
        InterfaceAddress {
            name: "Loopback Pseudo-Interface 1".into(),
            address: "127.0.0.1".parse().unwrap(),
            internal: true,
        },
        InterfaceAddress {
            name: "Ethernet 2".into(),
            address: "169.254.10.4".parse().unwrap(),
            internal: false,
        },
        InterfaceAddress {
            name: "Wi-Fi".into(),
            address: "192.168.1.20".parse().unwrap(),
            internal: false,
        },
    ]))
}
