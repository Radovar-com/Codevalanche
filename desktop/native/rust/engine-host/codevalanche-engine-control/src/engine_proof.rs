//! The engine's half of the identity proof (`codevalanche_loopback_http::proof`).
//!
//! The app that starts this process hands it a per-launch key in
//! `CODEVALANCHE_ENGINE_PROOF_KEY`. A client that is about to send the engine
//! token first sends an unauthenticated `GET /api/health` with a random
//! challenge; the refusal it gets (401 `engine_unauthorized`, as always) also
//! carries `HMAC-SHA256(key, label + challenge)`. A program that merely took
//! the port while this engine was down does not hold the key.
//!
//! The key leaves the environment at once, so no child (engine host, llama
//! server) inherits it, and it is never written to `engine.lock`.
use codevalanche_loopback_http::proof;
use std::sync::OnceLock;

static KEY: OnceLock<Option<String>> = OnceLock::new();

/// Take the key out of the environment. Called once, before any child exists.
pub(crate) fn install_from_env() {
    let key = std::env::var(proof::KEY_ENV).ok().map(|value| value.trim().to_owned()).filter(|value| proof::key_acceptable(value));
    std::env::remove_var(proof::KEY_ENV);
    let _ = KEY.set(key);
}

/// The proof header for a request, or none: no key, no challenge, a challenge
/// that is not random-shaped, or more than one challenge header.
pub(crate) fn answer(headers: &[(String, String)]) -> Option<tiny_http::Header> {
    answer_with(KEY.get().and_then(|key| key.as_deref()), headers)
}

pub(crate) fn answer_with(key: Option<&str>, headers: &[(String, String)]) -> Option<tiny_http::Header> {
    let key = key?;
    let mut challenges = headers.iter().filter(|(name, _)| name.eq_ignore_ascii_case(proof::CHALLENGE_HEADER));
    let (_, challenge) = challenges.next()?;
    if challenges.next().is_some() || !proof::challenge_acceptable(challenge) {
        return None;
    }
    tiny_http::Header::from_bytes(proof::PROOF_HEADER.as_bytes(), proof::proof(key, challenge).as_bytes()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(a, b)| ((*a).to_owned(), (*b).to_owned())).collect()
    }
    #[test]
    fn answers_only_a_single_well_formed_challenge_and_only_with_a_key() {
        let key = "k".repeat(40);
        let challenge = "c".repeat(40);
        let header = answer_with(Some(&key), &headers(&[("X-Codevalanche-Engine-Health-Challenge", &challenge)])).expect("a proof");
        assert_eq!(header.field.as_str().as_str().to_ascii_lowercase(), proof::PROOF_HEADER);
        assert!(proof::proof_matches(&key, &challenge, header.value.as_str()));
        assert!(answer_with(None, &headers(&[(proof::CHALLENGE_HEADER, &challenge)])).is_none());
        assert!(answer_with(Some(&key), &headers(&[])).is_none());
        assert!(answer_with(Some(&key), &headers(&[(proof::CHALLENGE_HEADER, "short")])).is_none());
        assert!(answer_with(Some(&key), &headers(&[(proof::CHALLENGE_HEADER, &challenge), (proof::CHALLENGE_HEADER, &challenge)])).is_none());
    }
}
