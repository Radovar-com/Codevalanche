//! In-process update discovery, transfer, recovery, and status authority.
mod service;
pub use service::*;
mod compatibility;
mod errors;
mod events;
pub use events::{NativeListener, Subscription};
mod feed;
mod installer_files;
mod remote_features;
mod small_updates;
mod storage;
#[cfg(feature = "test-support")]
pub mod test_support;
pub use feed::{compare_versions, rollout_bucket};
mod transport;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{
    pkcs8::{DecodePublicKey, EncodePublicKey},
    Signature, VerifyingKey,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
pub use transport::{authorize_https_destination, NativeHttpsTransport};

/// The persisted remote statement for `feature`, exactly as a new service
/// would load it from `staging_root`. For an owner that reads the kill switch
/// while no live service exists and must not create a second authority.
pub fn persisted_feature_disabled(staging_root: &std::path::Path, feature: &str) -> bool {
    compatibility::FEATURES.contains(&feature)
        && compatibility::load_remote_features(staging_root)["features"][feature]["disabled"]
            == true
}

pub const SIGNATURE_DOMAIN: &str = "codevalanche.desktop-update-feed@1\n";
pub const SIGNATURE_SCHEMA: &str = "codevalanche.desktop-update-feed-signature@1";

pub const PRODUCTION_FEED_PUBLIC_KEY: &str = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA7mkRn/oDcxMbcmUIQ90mB0ufeEcq9Uy8pDPj5ABgslM=\n-----END PUBLIC KEY-----\n";

/// Mirrors JSON.stringify number formatting and JavaScript's UTF-16 key ordering.
pub fn canonicalize(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!(
                "{{{}}}",
                keys.into_iter()
                    .map(|key| format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap(),
                        canonicalize(&map[key])
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        Value::Array(values) => format!(
            "[{}]",
            values
                .iter()
                .map(canonicalize)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Number(number) => {
            let number = number.as_f64().expect("JSON number");
            if number == 0.0 {
                "0".into()
            } else {
                ryu_js::Buffer::new().format_finite(number).to_owned()
            }
        }
        _ => serde_json::to_string(value).unwrap(),
    }
}

pub fn verify_feed(value: &Value, keys: &[String]) -> Result<Value, String> {
    let trusted: Result<Vec<_>, _> = keys
        .iter()
        .map(|pem| {
            let key = VerifyingKey::from_public_key_pem(pem).map_err(|_| ())?;
            let der = key.to_public_key_der().map_err(|_| ())?;
            let digest = format!("{:x}", Sha256::digest(der.as_bytes()));
            Ok::<_, ()>((format!("ed25519-{}", &digest[..16]), key))
        })
        .collect();
    let trusted = trusted.map_err(|_| "update_feed_trust_not_configured".to_string())?;
    if trusted.is_empty() {
        return Err("update_feed_trust_not_configured".into());
    }
    let object = value.as_object().ok_or("update_feed_unsigned")?;
    let envelope = object
        .get("feedSignature")
        .ok_or("update_feed_unsigned")?
        .as_object()
        .ok_or("update_feed_signature_invalid")?;
    let invalid = || "update_feed_signature_invalid".to_owned();
    if envelope.len() != 3
        || envelope.get("schema").and_then(Value::as_str) != Some(SIGNATURE_SCHEMA)
    {
        return Err(invalid());
    }
    let key_id = envelope
        .get("keyId")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let (_, key) = trusted
        .iter()
        .find(|(id, _)| id == key_id)
        .ok_or_else(invalid)?;
    let encoded = envelope
        .get("signature")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let bytes = STANDARD.decode(encoded).map_err(|_| invalid())?;
    if bytes.len() != 64 || STANDARD.encode(&bytes) != encoded {
        return Err(invalid());
    }
    let signature = Signature::from_slice(&bytes).map_err(|_| invalid())?;
    let mut body = object.clone();
    body.remove("feedSignature");
    let body = Value::Object(body);
    key.verify_strict(
        format!("{SIGNATURE_DOMAIN}{}", canonicalize(&body)).as_bytes(),
        &signature,
    )
    .map_err(|_| invalid())?;
    Ok(body)
}
