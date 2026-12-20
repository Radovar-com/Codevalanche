//! Port of `web-remote/keys.mjs` on `ring`: P-256 signing and exchange keys,
//! their public JWK form and fingerprint, request proofs (ECDSA P-256 SHA-256,
//! raw r||s as WebCrypto produces it) and the web-room credentials (ECDH, then
//! HKDF-SHA256 to an AES-256-GCM key and a routing token).
//!
//! Private keys never leave this module: the signing key stays in ring's key
//! pair, the exchange key is ring's single-use ephemeral key, consumed by the
//! one credential derivation each pairing makes.
use super::codec::{b64, exact, fail, is_id, js_len, sha256_hex, unb64, Fail, Result};
use super::ordered::Ordered;
use ring::{agreement, rand::SystemRandom, signature};
use serde_json::{json, Value};
use std::sync::Mutex;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicKey {
    pub x: String,
    pub y: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicKeys {
    pub signing: PublicKey,
    pub exchange: PublicKey,
}

fn refuse<T>() -> Result<T> {
    fail("keys_invalid")
}

fn validate_key(value: &Value) -> Result<PublicKey> {
    if !exact(value, &["kty", "crv", "x", "y"]) || value["kty"] != "EC" || value["crv"] != "P-256" {
        return refuse();
    }
    let (Some(x), Some(y)) = (value["x"].as_str(), value["y"].as_str()) else { return refuse() };
    if x.len() != 43 || y.len() != 43 || unb64(x).map(|b| b.len()) != Some(32) || unb64(y).map(|b| b.len()) != Some(32) {
        return refuse();
    }
    Ok(PublicKey { x: x.into(), y: y.into() })
}

impl PublicKey {
    fn to_json(&self) -> Value {
        json!({ "kty": "EC", "crv": "P-256", "x": self.x, "y": self.y })
    }
    fn ordered(&self) -> Ordered {
        let text = |s: &str| Ordered::String(s.into());
        Ordered::Object(vec![
            ("kty".into(), text("EC")),
            ("crv".into(), text("P-256")),
            ("x".into(), text(&self.x)),
            ("y".into(), text(&self.y)),
        ])
    }
    /// The uncompressed SEC1 point ring reads.
    fn point(&self) -> Vec<u8> {
        let mut point = vec![4u8];
        point.extend(unb64(&self.x).unwrap_or_default());
        point.extend(unb64(&self.y).unwrap_or_default());
        point
    }
    fn from_point(point: &[u8]) -> Result<Self> {
        if point.len() != 65 || point.first() != Some(&4) {
            return refuse();
        }
        Ok(Self { x: b64(&point[1..33]), y: b64(&point[33..65]) })
    }
}

impl PublicKeys {
    /// `validateWebRemotePublicKeys`.
    pub fn validate(value: &Value) -> Result<Self> {
        if !exact(value, &["signing", "exchange"]) {
            return refuse();
        }
        Ok(Self { signing: validate_key(&value["signing"])?, exchange: validate_key(&value["exchange"])? })
    }
    /// The JWK pair (key order is irrelevant: readers validate and rebuild it).
    pub fn to_json(&self) -> Value {
        json!({ "signing": self.signing.to_json(), "exchange": self.exchange.to_json() })
    }
    /// `fingerprintWebRemoteKeys`.
    pub fn fingerprint(&self) -> String {
        let pair = Ordered::Object(vec![("signing".into(), self.signing.ordered()), ("exchange".into(), self.exchange.ordered())]);
        sha256_hex(pair.stringify().as_bytes())
    }
}

/// A key set held by one side (the PC; tests also play the browser with it).
pub struct KeySet {
    signing: signature::EcdsaKeyPair,
    exchange: Mutex<Option<agreement::EphemeralPrivateKey>>,
    public: PublicKeys,
}

impl std::fmt::Debug for KeySet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeySet").field("public", &self.public).finish_non_exhaustive()
    }
}

/// What the relay transport needs to carry an approved browser's traffic.
/// The key is the AES-256-GCM key Node keeps as a non-extractable CryptoKey;
/// nothing here prints it.
#[derive(Clone)]
pub struct WebCredentials {
    pub key: [u8; 32],
    pub route_token: String,
    pub route_token_hash: String,
}

impl std::fmt::Debug for WebCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebCredentials").field("route_token_hash", &self.route_token_hash).finish_non_exhaustive()
    }
}

impl Drop for WebCredentials {
    fn drop(&mut self) {
        self.key.fill(0);
    }
}

/// The descriptor fields bound into the derivation.
pub struct CredentialContext<'a> {
    pub room_id: &'a str,
    pub device_id: &'a str,
    pub epoch: u32,
}

struct Len(usize);
impl ring::hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

impl KeySet {
    /// `createWebRemoteKeys`.
    pub fn create() -> Result<Self> {
        let rng = SystemRandom::new();
        let alg = &signature::ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs8 = signature::EcdsaKeyPair::generate_pkcs8(alg, &rng).map_err(|_| Fail::web("keys_invalid"))?;
        let signing = signature::EcdsaKeyPair::from_pkcs8(alg, pkcs8.as_ref(), &rng).map_err(|_| Fail::web("keys_invalid"))?;
        let exchange = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).map_err(|_| Fail::web("keys_invalid"))?;
        let exchange_public = exchange.compute_public_key().map_err(|_| Fail::web("keys_invalid"))?;
        use signature::KeyPair as _;
        let public = PublicKeys {
            signing: PublicKey::from_point(signing.public_key().as_ref())?,
            exchange: PublicKey::from_point(exchange_public.as_ref())?,
        };
        Ok(Self { signing, exchange: Mutex::new(Some(exchange)), public })
    }

    /// `publicWebRemoteKeys`.
    pub fn public(&self) -> &PublicKeys {
        &self.public
    }

    /// `signWebRemoteRequest`: base64url of the 64-byte signature (86 chars).
    pub fn sign(&self, input: &Ordered) -> Result<String> {
        let bytes = request_bytes(input)?;
        let signature = self.signing.sign(&SystemRandom::new(), &bytes).map_err(|_| Fail::web("keys_invalid"))?;
        Ok(b64(signature.as_ref()))
    }

    /// `deriveWebRemoteCredentials`. The exchange key is single use.
    pub fn derive_credentials(&self, peer: &PublicKeys, context: &CredentialContext<'_>) -> Result<WebCredentials> {
        if !is_id(context.room_id) || !is_id(context.device_id) || context.epoch < 1 {
            return refuse();
        }
        let Some(private) = self.exchange.lock().ok().and_then(|mut slot| slot.take()) else { return refuse() };
        let peer_point = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, peer.exchange.point());
        let derived = agreement::agree_ephemeral(private, &peer_point, |shared| expand_credentials(shared, context));
        match derived {
            Ok(Some(credentials)) => Ok(credentials),
            _ => refuse(),
        }
    }
}

/// HKDF-SHA256 from the ECDH secret: the AES-256-GCM key and the routing token.
pub(crate) fn expand_credentials(shared: &[u8], context: &CredentialContext<'_>) -> Option<WebCredentials> {
    let binding = json!([context.room_id, context.device_id, context.epoch, "device"]).to_string();
    let prk = ring::hkdf::Salt::new(ring::hkdf::HKDF_SHA256, context.room_id.as_bytes()).extract(shared);
    let expand = |purpose: &str| -> Option<[u8; 32]> {
        let info = format!("Codevalanche web remote {purpose} v1 {binding}");
        let infos = [info.as_bytes()];
        let okm = prk.expand(&infos, Len(32)).ok()?;
        let mut out = [0u8; 32];
        okm.fill(&mut out).ok()?;
        Some(out)
    };
    let key = expand("encryption")?;
    let mut routing = expand("routing")?;
    let route_token = b64(&routing);
    routing.fill(0);
    let route_token_hash = sha256_hex(route_token.as_bytes());
    Some(WebCredentials { key, route_token, route_token_hash })
}

/// `requestBytes`: the exact proof the browser signs, from the signed
/// object as the browser wrote it.
pub fn request_bytes(input: &Ordered) -> Result<Vec<u8>> {
    let fields = ["sessionId", "accountSessionId", "requestId", "method", "path", "body", "timestamp"];
    let value = input.to_value();
    let id_of = |key: &str| value[key].as_str().is_some_and(is_id);
    let path_ok = value["path"].as_str().is_some_and(|p| js_len(p) <= 4096);
    let timestamp = super::codec::is_safe_integer(&value["timestamp"]);
    if !exact(&value, &fields)
        || !id_of("sessionId")
        || !id_of("accountSessionId")
        || !id_of("requestId")
        || !matches!(value["method"].as_str(), Some("GET" | "POST"))
        || !path_ok
        || !timestamp.is_some_and(|t| t >= 1)
    {
        return refuse();
    }
    let field = |key: &str| input.get(key).cloned().unwrap_or(Ordered::Null);
    let mut items = vec![Ordered::String("Codevalanche web remote proof v1".into())];
    items.extend(["sessionId", "accountSessionId", "requestId", "method", "path", "body", "timestamp"].map(field));
    let bytes = Ordered::Array(items).stringify().into_bytes();
    if bytes.len() > 256 * 1024 {
        return refuse();
    }
    Ok(bytes)
}

/// `verifyWebRemoteRequest`: false for anything malformed.
pub fn verify(keys: &PublicKeys, input: &Ordered, signature: &str) -> bool {
    if signature.len() != 86 {
        return false;
    }
    let (Ok(bytes), Some(raw)) = (request_bytes(input), unb64(signature)) else { return false };
    signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, keys.signing.point()).verify(&bytes, &raw).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed(body: &str) -> Ordered {
        let text = format!(r#"{{"sessionId":"s","accountSessionId":"a","requestId":"r","method":"POST","path":"/x","body":{body},"timestamp":5}}"#);
        Ordered::parse(&text).unwrap_or(Ordered::Null)
    }

    #[test]
    fn a_proof_verifies_only_for_its_own_bytes_and_key() {
        let keys = KeySet::create().unwrap_or_else(|_| unreachable!());
        let other = KeySet::create().unwrap_or_else(|_| unreachable!());
        let input = signed(r#"{"b":1,"a":2}"#);
        let proof = keys.sign(&input).unwrap_or_default();
        assert_eq!(proof.len(), 86);
        assert!(verify(keys.public(), &input, &proof));
        assert!(!verify(other.public(), &input, &proof));
        assert!(!verify(keys.public(), &signed(r#"{"a":2,"b":1}"#), &proof), "key order is part of the proof");
    }

    #[test]
    fn public_keys_round_trip_and_reject_extra_fields() {
        let keys = KeySet::create().unwrap_or_else(|_| unreachable!());
        let json = keys.public().to_json();
        assert_eq!(PublicKeys::validate(&json).ok().as_ref(), Some(keys.public()));
        let mut extra = json.clone();
        extra["signing"]["d"] = json!("secret");
        assert!(PublicKeys::validate(&extra).is_err());
        assert_eq!(keys.public().fingerprint().len(), 64);
    }

    #[test]
    fn both_sides_derive_the_same_credentials_once() {
        let desktop = KeySet::create().unwrap_or_else(|_| unreachable!());
        let browser = KeySet::create().unwrap_or_else(|_| unreachable!());
        let context = CredentialContext { room_id: "room", device_id: "device", epoch: 1 };
        let a = desktop.derive_credentials(browser.public(), &context).ok();
        let b = browser.derive_credentials(desktop.public(), &context).ok();
        assert_eq!(a.as_ref().map(|c| (c.key, c.route_token.clone())), b.as_ref().map(|c| (c.key, c.route_token.clone())));
        assert!(desktop.derive_credentials(browser.public(), &context).is_err(), "the exchange key is single use");
        assert!(!format!("{a:?}").contains(&a.map(|c| c.route_token.clone()).unwrap_or_default()));
    }
}
