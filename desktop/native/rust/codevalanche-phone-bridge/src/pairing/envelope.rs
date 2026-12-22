//! The LAN pairing envelope the desktop renders as a QR. Port of
//! `desktop/bridge/pairingEnvelope.mjs` plus the relay block `host.mjs` adds.
//!
//! ```text
//! {v:3, bridgeId, tls:{spkiSha256}, endpoints:[https://…], nonce, code, expiresAt, relay?}
//! relay = {v:1, url:"wss://<relay>/v1/companion-relay/<roomId>", roomId, pairDeviceId, epoch}
//! ```
//!
//! Field order is part of the contract (pinned by test). The builder refuses
//! rather than degrade: a plaintext origin or a missing pin would hand the
//! nonce to whoever answers first on the Wi-Fi.
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::registry::text::{is_lower_hex, lower_hex};

/// The only envelope version this build mints or accepts.
pub const LAN_PAIRING_ENVELOPE_VERSION: u64 = 3;

const SPKI_DIGEST_BYTES: usize = 32;

/// Why the builder refused. Messages match Node's error prefixes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EnvelopeError {
    SpkiInvalid,
    EndpointMissing,
    EndpointInsecure,
    NonceInvalid,
    CodeInvalid,
    ExpiryInvalid,
    RelayInvalid,
}

impl EnvelopeError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SpkiInvalid => "lan_pairing_envelope_spki_invalid",
            Self::EndpointMissing => "lan_pairing_envelope_endpoint_missing",
            Self::EndpointInsecure => "lan_pairing_envelope_endpoint_insecure",
            Self::NonceInvalid => "lan_pairing_envelope_nonce_invalid",
            Self::CodeInvalid => "lan_pairing_envelope_code_invalid",
            Self::ExpiryInvalid => "lan_pairing_envelope_expiry_invalid",
            Self::RelayInvalid => "lan_pairing_envelope_relay_invalid",
        }
    }
}

impl std::fmt::Display for EnvelopeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl std::error::Error for EnvelopeError {}

fn decode_pin(spki_sha256_base64: &str) -> Option<Vec<u8>> {
    if spki_sha256_base64.trim().is_empty() {
        return None;
    }
    base64::engine::general_purpose::STANDARD
        .decode(spki_sha256_base64)
        .ok()
        .filter(|decoded| decoded.len() == SPKI_DIGEST_BYTES)
}

/// `deriveBridgeId`: the first 8 bytes of the SPKI digest, lower hex.
/// Derived, never stored, so it cannot drift from the pin it summarises.
pub fn derive_bridge_id(spki_sha256_base64: &str) -> String {
    let decoded = base64::engine::general_purpose::STANDARD.decode(spki_sha256_base64).unwrap_or_default();
    lower_hex(&decoded[..decoded.len().min(8)])
}

/// An https origin with no credentials in the authority.
fn is_secure_endpoint(value: &str) -> bool {
    !value.is_empty()
        && url::Url::parse(value)
            .is_ok_and(|parsed| parsed.scheme() == "https" && parsed.username().is_empty() && parsed.password().is_none())
}

fn is_pairing_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
}

/// The relay route a QR carries while the relay is connected.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayQrDescriptor {
    pub v: u64,
    pub url: String,
    pub room_id: String,
    pub pair_device_id: String,
    pub epoch: u64,
}

impl RelayQrDescriptor {
    /// The shape the shell's `is_relay_qr_descriptor` and the phone accept.
    pub fn is_valid(&self) -> bool {
        let id = |value: &str| {
            (1..=128).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        };
        self.v == 1
            && id(&self.room_id)
            && id(&self.pair_device_id)
            && (1..=9_007_199_254_740_991).contains(&self.epoch)
            && self.url.len() <= 2048
            && !self.url.contains('#')
            && url::Url::parse(&self.url).is_ok_and(|url| {
                url.scheme() == "wss"
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.path() == format!("/v1/companion-relay/{}", self.room_id)
                    && url.as_str() == self.url
            })
    }
}

#[derive(Serialize)]
struct Tls<'a> {
    #[serde(rename = "spkiSha256")]
    spki_sha256: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Envelope<'a> {
    v: u64,
    bridge_id: String,
    tls: Tls<'a>,
    endpoints: &'a [String],
    nonce: &'a str,
    code: &'a str,
    expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    host_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relay: Option<&'a RelayQrDescriptor>,
}

/// Longest PC name the QR carries.
pub const PAIRING_HOST_NAME_MAX: usize = 64;

/// `normalizePairingHostName` (03382b3c3f): the PC's name for the phone's
/// "connecting to <name>" line. Trimmed; 1–64 characters (Unicode scalars);
/// left out (never altered) when it looks like an address (all digits and
/// dots, or any of `/ \ @ :`) or holds control or direction characters.
pub fn normalize_pairing_host_name(value: Option<&str>) -> Option<String> {
    let name = crate::registry::text::js_trim(value?);
    let length = name.chars().count();
    let forbidden = |character: char| {
        matches!(character, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' | '\u{2028}' | '\u{2029}' | '/' | '\\' | '@' | ':')
    };
    if !(1..=PAIRING_HOST_NAME_MAX).contains(&length)
        || name.chars().any(forbidden)
        || name.chars().all(|character| character.is_ascii_digit() || character == '.')
    {
        return None;
    }
    Some(name.to_owned())
}

/// This PC's name, as Node's `os.hostname()` gives it (Windows: the DNS host
/// name, `GetComputerNameExW(ComputerNameDnsHostname)`), or `None`.
pub fn computer_host_name() -> Option<String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::{ComputerNameDnsHostname, GetComputerNameExW};
        let mut buffer = [0u16; 256];
        let mut size = buffer.len() as u32;
        // SAFETY: the buffer and its length in UTF-16 units are valid for the call.
        if unsafe { GetComputerNameExW(ComputerNameDnsHostname, buffer.as_mut_ptr(), &mut size) } != 0 {
            let name = String::from_utf16_lossy(&buffer[..size as usize]);
            if !name.is_empty() {
                return Some(name);
            }
        }
        std::env::var("COMPUTERNAME").ok().filter(|name| !name.is_empty())
    }
    #[cfg(not(windows))]
    {
        ["/proc/sys/kernel/hostname", "/etc/hostname"]
            .iter()
            .find_map(|path| std::fs::read_to_string(path).ok().map(|text| text.trim().to_owned()).filter(|name| !name.is_empty()))
            .or_else(|| std::env::var("HOSTNAME").ok().filter(|name| !name.is_empty()))
    }
}

/// `buildLanPairingEnvelope`, with the optional `hostName` after `expiresAt`
/// and the optional relay block appended last (as `host.mjs` adds it). Returns the exact JSON text for the QR.
pub fn build_lan_pairing_envelope(
    code: &str,
    nonce: &str,
    endpoints: &[String],
    expires_at: i64,
    spki_sha256: &str,
    host_name: Option<&str>,
    relay: Option<&RelayQrDescriptor>,
) -> Result<String, EnvelopeError> {
    if decode_pin(spki_sha256).is_none() {
        return Err(EnvelopeError::SpkiInvalid);
    }
    if endpoints.is_empty() {
        return Err(EnvelopeError::EndpointMissing);
    }
    if !endpoints.iter().all(|endpoint| is_secure_endpoint(endpoint)) {
        return Err(EnvelopeError::EndpointInsecure);
    }
    if !is_lower_hex(nonce, 64) {
        return Err(EnvelopeError::NonceInvalid);
    }
    if !is_pairing_code(code) {
        return Err(EnvelopeError::CodeInvalid);
    }
    if relay.is_some_and(|relay| !relay.is_valid()) {
        return Err(EnvelopeError::RelayInvalid);
    }
    let envelope = Envelope {
        v: LAN_PAIRING_ENVELOPE_VERSION,
        bridge_id: derive_bridge_id(spki_sha256),
        tls: Tls { spki_sha256 },
        endpoints,
        nonce,
        code,
        expires_at,
        host_name: normalize_pairing_host_name(host_name),
        relay,
    };
    Ok(serde_json::to_string(&envelope).expect("an envelope always serializes"))
}

/// Append the relay block to an envelope already minted (`host.mjs`:
/// `JSON.stringify({...JSON.parse(qrPayload), relay})`).
pub fn with_relay_qr_descriptor(envelope_json: &str, relay: &RelayQrDescriptor) -> Result<String, EnvelopeError> {
    if !relay.is_valid() {
        return Err(EnvelopeError::RelayInvalid);
    }
    let parsed: Value = serde_json::from_str(envelope_json).map_err(|_| EnvelopeError::RelayInvalid)?;
    let field = |name: &str| parsed.get(name).cloned().unwrap_or(Value::Null);
    let endpoints: Vec<String> = serde_json::from_value(field("endpoints")).map_err(|_| EnvelopeError::EndpointMissing)?;
    build_lan_pairing_envelope(
        field("code").as_str().unwrap_or(""),
        field("nonce").as_str().unwrap_or(""),
        &endpoints,
        field("expiresAt").as_i64().ok_or(EnvelopeError::ExpiryInvalid)?,
        parsed.get("tls").and_then(|tls| tls.get("spkiSha256")).and_then(Value::as_str).unwrap_or(""),
        parsed.get("hostName").and_then(Value::as_str),
        Some(relay),
    )
}

/// A scanned envelope that passed every check (`parsePairingEnvelope`).
#[derive(Clone, Debug, PartialEq)]
pub struct ParsedEnvelope {
    pub bridge_id: String,
    pub spki_sha256: String,
    pub endpoints: Vec<String>,
    pub nonce: String,
    pub code: Option<String>,
    pub expires_at: f64,
    /// The PC's name (`hostName`), when it passed [`normalize_pairing_host_name`].
    pub host_name: Option<String>,
    /// The relay route, when present and valid; an invalid block is left out
    /// (the LAN envelope stays usable), never a refusal.
    pub relay: Option<RelayQrDescriptor>,
}

/// `parsePairingEnvelope`: the phone's refusals, before it discloses anything.
/// The error is the reason code (`envelope_*`).
pub fn parse_pairing_envelope(text: &str, now: i64) -> Result<ParsedEnvelope, &'static str> {
    let payload: Value = serde_json::from_str(text).map_err(|_| "envelope_malformed")?;
    let payload = payload.as_object().ok_or("envelope_malformed")?;
    if payload.get("v").and_then(Value::as_f64) != Some(LAN_PAIRING_ENVELOPE_VERSION as f64) {
        return Err("envelope_version_unsupported");
    }
    let spki = payload
        .get("tls")
        .and_then(Value::as_object)
        .and_then(|tls| tls.get("spkiSha256"))
        .and_then(Value::as_str)
        .filter(|pin| !pin.trim().is_empty())
        .ok_or("envelope_pin_missing")?;
    if decode_pin(spki).is_none() {
        return Err("envelope_pin_invalid");
    }
    let bridge_id = derive_bridge_id(spki);
    if payload.get("bridgeId").and_then(Value::as_str) != Some(bridge_id.as_str()) {
        return Err("envelope_identity_inconsistent");
    }
    let endpoints = payload
        .get("endpoints")
        .and_then(Value::as_array)
        .filter(|endpoints| !endpoints.is_empty())
        .ok_or("envelope_endpoint_missing")?;
    // ONE insecure origin refuses the whole envelope.
    let endpoints: Vec<String> = endpoints
        .iter()
        .map(|endpoint| endpoint.as_str().filter(|value| is_secure_endpoint(value)).map(str::to_owned))
        .collect::<Option<_>>()
        .ok_or("envelope_endpoint_insecure")?;
    let nonce = payload
        .get("nonce")
        .and_then(Value::as_str)
        .filter(|nonce| is_lower_hex(nonce, 64))
        .ok_or("envelope_nonce_invalid")?;
    let expires_at = payload.get("expiresAt").and_then(Value::as_f64).ok_or("envelope_expired")?;
    if now as f64 > expires_at {
        return Err("envelope_expired");
    }
    Ok(ParsedEnvelope {
        bridge_id,
        spki_sha256: spki.to_owned(),
        endpoints,
        nonce: nonce.to_owned(),
        code: payload.get("code").and_then(Value::as_str).map(str::to_owned),
        expires_at,
        host_name: normalize_pairing_host_name(payload.get("hostName").and_then(Value::as_str)),
        relay: payload
            .get("relay")
            .and_then(|relay| serde_json::from_value::<RelayQrDescriptor>(relay.clone()).ok())
            .filter(RelayQrDescriptor::is_valid),
    })
}

/// The SPKI digest of a served certificate, standard base64: the pin.
pub fn spki_sha256_of_certificate(der_subject_public_key_info: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(Sha256::digest(der_subject_public_key_info))
}
