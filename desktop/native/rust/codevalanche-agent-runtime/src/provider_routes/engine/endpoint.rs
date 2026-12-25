use super::http::{auth, get, get_with_headers};
use super::{health_identity_matches, read_lock, Lock, StatusRead, PROBE_TIMEOUT_MS};
use codevalanche_ai_connections::{HttpTransport, TransportError};
use codevalanche_loopback_http::proof;
use std::{collections::BTreeMap, path::Path};

fn base_port(base: &str) -> Option<u16> {
    url::Url::parse(base.trim_end_matches('/')).ok().and_then(|url| url.port_or_known_default())
}

/// A fresh challenge: 256 random bits.
fn random_challenge() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) fn check_identity(transport: &dyn HttpTransport, base: &str) -> Result<(), StatusRead> {
    let base = base.trim_end_matches('/');
    let key = base_port(base).and_then(proof::key_for).ok_or(StatusRead::Unavailable)?;
    let challenge = random_challenge();
    let headers: BTreeMap<String, String> = [(proof::CHALLENGE_HEADER.to_owned(), challenge.clone())].into_iter().collect();
    match get_with_headers(transport, &format!("{base}/api/health"), headers, PROBE_TIMEOUT_MS) {
        Ok((401, Some(body), response)) if body["error"] == "engine_unauthorized" => {
            let presented = response.iter().find(|(name, _)| name.eq_ignore_ascii_case(proof::PROOF_HEADER)).map(|(_, value)| value.as_str());
            proof::answered(&key, &challenge, presented).then_some(()).ok_or(StatusRead::Unavailable)
        }
        Err(TransportError::Timeout) => Err(StatusRead::TimedOut),
        _ => Err(StatusRead::Unavailable),
    }
}

pub(super) fn proven_lock(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> Result<Lock, StatusRead> {
    let lock = read_lock(engine_root).ok_or(StatusRead::Unavailable)?;
    if base_port(base).map(f64::from) != Some(lock.port) {
        return Err(StatusRead::Unavailable);
    }
    check_identity(transport, base)?;
    Ok(lock)
}

pub(super) fn endpoint_observation(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> Option<bool> {
    let base = base.trim_end_matches('/');
    let lock = match proven_lock(transport, base, engine_root) {
        Ok(lock) => lock,
        Err(StatusRead::TimedOut) => return None,
        Err(_) => return Some(false),
    };
    match get(transport, &format!("{base}/api/health"), auth(&lock.token), PROBE_TIMEOUT_MS) {
        Ok((status, Some(body))) if (200..300).contains(&status) => Some(health_identity_matches(&lock, &body)),
        Err(TransportError::Timeout) => None,
        _ => Some(false),
    }
}

/// The identity proof (`codevalanche_loopback_http::proof`): an unauthenticated
/// health read carrying a fresh random challenge must be refused exactly as
/// before (401 `engine_unauthorized`) AND carry the HMAC only the engine this
/// app started can compute, with the per-launch key the app gave it at spawn.
/// No credential is sent. A deadline provides no evidence of identity or death.
pub fn identity_proven(transport: &dyn HttpTransport, base: &str) -> bool {
    check_identity(transport, base).is_ok()
}

/// Return the token only from a lock matched to a proven engine.
/// Callers that cannot wait for an answer fail closed on a missed deadline.
pub fn proven_token(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> Option<String> {
    proven_lock(transport, base, engine_root).ok().map(|lock| lock.token)
}

/// `isCodevalancheManagedLocalEngineEndpointTrusted`: the lock names this
/// port, the occupant proves it holds the key this app gave its engine
/// (before any secret is sent), and the authenticated health document is the
/// lock's own process.
pub fn endpoint_trusted(transport: &dyn HttpTransport, base: &str, engine_root: &Path) -> bool {
    endpoint_observation(transport, base, engine_root) == Some(true)
}
