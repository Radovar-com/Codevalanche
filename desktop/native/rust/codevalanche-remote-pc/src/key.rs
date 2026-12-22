//! The pasted pairing key and the 4-digit match number.
//!
//! The key's form and the match number are the host's (part 1,
//! `codevalanche_phone_bridge::pairing::pc`): one definition on both ends.
//! This module adds only what a paste needs: line breaks or spaces a chat app
//! put inside the key, and base64 padding, are dropped before the host's
//! strict parser runs; its closed reasons become the four the UI words.
use codevalanche_phone_bridge::pairing::pc::PAIRING_KEY_MAX_LEN;
use codevalanche_phone_bridge::pairing::{parse_pairing_key as parse_host_key, ParsedEnvelope};

pub use codevalanche_phone_bridge::pairing::{pairing_key_from_envelope as format_pairing_key, pc_match_number, PAIRING_KEY_PREFIX};

/// Why a pasted key was refused. The UI maps each to one sentence; none of
/// them is shown as a code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyRefusal {
    /// Not a `cva-pair:` line, or not base64url, or not JSON.
    NotAKey,
    /// A key from a newer (or older) Codevalanche than this one understands.
    VersionUnsupported,
    /// Its five minutes are over.
    Expired,
    /// Any other envelope rule (pin, identity, endpoints, nonce).
    Invalid,
}

/// Unwrap and check a pasted key.
pub fn parse_pairing_key(text: &str, now_ms: i64) -> Result<ParsedEnvelope, KeyRefusal> {
    // Bounded before any work: a paste far larger than a key is not a key.
    if text.len() > PAIRING_KEY_MAX_LEN * 2 {
        return Err(KeyRefusal::NotAKey);
    }
    let compact: String = text.chars().filter(|character| !character.is_whitespace()).collect();
    parse_host_key(compact.trim_end_matches('='), now_ms).map_err(|reason| match reason {
        "envelope_version_unsupported" => KeyRefusal::VersionUnsupported,
        "envelope_expired" => KeyRefusal::Expired,
        reason if reason.starts_with("pairing_key_") || reason == "envelope_malformed" => KeyRefusal::NotAKey,
        _ => KeyRefusal::Invalid,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_phone_bridge::pairing::{build_lan_pairing_envelope, derive_bridge_id};

    const SPKI: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

    fn envelope(expires_at: i64) -> String {
        build_lan_pairing_envelope(
            "123456",
            &"a".repeat(64),
            &["https://192.168.1.20:7788".to_owned(), "https://10.0.0.5:7788".to_owned()],
            expires_at,
            SPKI,
            Some("Birou"),
            None,
        )
        .unwrap()
    }

    #[test]
    fn a_key_round_trips_to_the_same_envelope_and_survives_line_breaks_and_padding() {
        let key = format_pairing_key(&envelope(10_000));
        assert!(key.starts_with(PAIRING_KEY_PREFIX) && !key.contains('='), "{key}");
        let parsed = parse_pairing_key(&key, 9_000).unwrap();
        assert_eq!(parsed.bridge_id, derive_bridge_id(SPKI));
        assert_eq!(parsed.endpoints, vec!["https://192.168.1.20:7788", "https://10.0.0.5:7788"], "home-first order is kept");
        assert_eq!(parsed.host_name.as_deref(), Some("Birou"));

        let wrapped = format!("  {}\r\n{}==\n", &key[..30], &key[30..]);
        assert_eq!(parse_pairing_key(&wrapped, 9_000).unwrap(), parsed);
    }

    #[test]
    fn anything_but_a_live_key_is_refused_with_its_reason() {
        assert_eq!(parse_pairing_key("hello", 0), Err(KeyRefusal::NotAKey));
        assert_eq!(parse_pairing_key("cva-pair:!!!", 0), Err(KeyRefusal::NotAKey));
        assert_eq!(parse_pairing_key(&format_pairing_key("[1]"), 0), Err(KeyRefusal::NotAKey));
        assert_eq!(parse_pairing_key(&format_pairing_key(&envelope(10_000)), 10_001), Err(KeyRefusal::Expired));
        let newer = envelope(10_000).replacen("\"v\":3", "\"v\":4", 1);
        assert_eq!(parse_pairing_key(&format_pairing_key(&newer), 0), Err(KeyRefusal::VersionUnsupported));
        let plaintext = envelope(10_000).replace("https://192.168.1.20", "http://192.168.1.20");
        assert_eq!(parse_pairing_key(&format_pairing_key(&plaintext), 0), Err(KeyRefusal::Invalid));
        assert_eq!(parse_pairing_key(&"x".repeat(PAIRING_KEY_MAX_LEN * 2 + 1), 0), Err(KeyRefusal::NotAKey));
    }
}
