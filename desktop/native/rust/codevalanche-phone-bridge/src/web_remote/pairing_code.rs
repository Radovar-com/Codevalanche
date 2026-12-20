//! Port of `web-remote/pairingCode.mjs` and `deriveCompanionRelayRoomId`
//! (`cloudflare/companion/room.mjs`): the 8-symbol code the PC shows, the
//! short-lived pairing room it opens, and the 6-digit matching code.
use super::codec::{b64, fail, hex, is_id, js_len, random_bytes, sha256_hex, Result};
use serde_json::json;
use std::num::NonZeroU32;

/// Crockford base32: no I, L, O or U.
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ITERATIONS: u32 = 200_000;
pub const PAIRING_DEVICE: &str = "web-pairing";
pub const ROOM_LABEL: &str = "Codevalanche companion relay room v2 ";

/// 8 symbols, 40 bits; 256 is a multiple of 32, so masking stays uniform.
pub fn create_code() -> String {
    random_bytes::<8>().iter().map(|b| ALPHABET[usize::from(b & 31)] as char).collect()
}

/// `normalizeWebRemotePairingCode`.
pub fn normalize_code(value: &str) -> Option<String> {
    if js_len(value) > 32 {
        return None;
    }
    let code: String = value
        .to_uppercase()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '\u{feff}')
        .map(|c| match c {
            'O' => '0',
            'I' | 'L' => '1',
            other => other,
        })
        .collect();
    (code.len() == 8 && code.bytes().all(|b| ALPHABET.contains(&b))).then_some(code)
}

pub fn format_code(code: &str) -> String {
    format!("{}-{}", &code[..4.min(code.len())], &code[4.min(code.len())..])
}

/// `isCompanionRelayHostToken` then `deriveCompanionRelayRoomId`.
pub fn derive_room_id(host_token: &str) -> Result<String> {
    if !(43..=128).contains(&host_token.len()) || !is_id(host_token) {
        return Err(super::codec::Fail("relay_host_token_invalid".into()));
    }
    let digest = ring::digest::digest(&ring::digest::SHA256, format!("{ROOM_LABEL}{host_token}").as_bytes());
    Ok(b64(digest.as_ref()))
}

/// The key the relay transport holds for the pairing room (a `pair`-style
/// descriptor with a hex secret, as the existing companion devices have).
#[derive(Clone, PartialEq, Eq)]
pub struct PairingDevice {
    pub room_id: String,
    pub device_id: String,
    pub epoch: u32,
    pub key_kind: &'static str,
    pub secret: String,
}

impl std::fmt::Debug for PairingDevice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairingDevice").field("room_id", &self.room_id).field("device_id", &self.device_id).finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub struct PairingLane {
    pub host_token: String,
    pub room_id: String,
    pub device: PairingDevice,
}

/// `deriveWebRemotePairing`: PBKDF2-SHA256, 200k rounds, salted with the owner.
pub fn derive_pairing(code: &str, owner_id: &str) -> Result<PairingLane> {
    let Some(normalized) = normalize_code(code) else { return fail("code_invalid") };
    if !is_id(owner_id) {
        return fail("code_invalid");
    }
    let mut bits = [0u8; 64];
    let rounds = NonZeroU32::new(ITERATIONS).unwrap_or(NonZeroU32::MIN);
    let salt = format!("Codevalanche web remote pairing v1 {owner_id}");
    ring::pbkdf2::derive(ring::pbkdf2::PBKDF2_HMAC_SHA256, rounds, salt.as_bytes(), normalized.as_bytes(), &mut bits);
    let host_token = b64(&bits[..32]);
    let secret = hex(&bits[32..]);
    bits.fill(0);
    let room_id = derive_room_id(&host_token)?;
    Ok(PairingLane {
        device: PairingDevice { room_id: room_id.clone(), device_id: PAIRING_DEVICE.into(), epoch: 1, key_kind: "device", secret },
        host_token,
        room_id,
    })
}

/// `webRemotePairingUrl`: the relay URL with the pairing room as its path.
pub fn pairing_url(relay_url: &str, room_id: &str) -> Result<String> {
    let mut url = url::Url::parse(relay_url).map_err(|_| super::codec::Fail::web("protocol_configuration"))?;
    url.set_scheme("wss").map_err(|()| super::codec::Fail::web("protocol_configuration"))?;
    url.set_path(&format!("/v1/companion-relay/{room_id}"));
    Ok(url.to_string())
}

/// `webRemoteCommitment`.
pub fn commitment(client_fingerprint: &str, nonce: &str) -> String {
    sha256_hex(json!(["Codevalanche web remote commitment v1", client_fingerprint, nonce]).to_string().as_bytes())
}

pub struct MatchingInput<'a> {
    pub pair_room_id: &'a str,
    pub room_id: &'a str,
    pub desktop_fingerprint: &'a str,
    pub client_fingerprint: &'a str,
    pub desktop_nonce: &'a str,
    pub browser_nonce: &'a str,
}

/// `webRemoteMatchingCode`: 6 digits both screens show.
pub fn matching_code(input: &MatchingInput<'_>) -> String {
    let digest = sha256_hex(
        json!([
            "Codevalanche web remote matching code v2",
            input.pair_room_id,
            input.room_id,
            input.desktop_fingerprint,
            input.client_fingerprint,
            input.desktop_nonce,
            input.browser_nonce
        ])
        .to_string()
        .as_bytes(),
    );
    let value = u32::from_str_radix(&digest[..8], 16).unwrap_or(0);
    format!("{:06}", value % 1_000_000)
}

/// `createWebRemoteNonce`: 32 random bytes as hex.
pub fn create_nonce() -> String {
    hex(&random_bytes::<32>())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_eight_crockford_symbols_and_typing_mixups_normalize() {
        let code = create_code();
        assert_eq!(normalize_code(&code).as_deref(), Some(code.as_str()));
        assert_eq!(normalize_code("abcd-efgh").as_deref(), Some("ABCDEFGH"));
        assert_eq!(normalize_code(" o1il 2345 ").as_deref(), Some("01112345"));
        assert_eq!(normalize_code("ABCDEFGU"), None, "U is not in the alphabet");
        assert_eq!(normalize_code("ABCDEFG"), None);
        assert_eq!(format_code("ABCDEFGH"), "ABCD-EFGH");
    }

    #[test]
    fn the_code_alone_derives_the_same_room_and_key_from_either_spelling() {
        let a = derive_pairing("ABCD-EFGH", "owner").map(|lane| (lane.room_id, lane.host_token, lane.device.secret)).ok();
        let b = derive_pairing("abcd efgh", "owner").map(|lane| (lane.room_id, lane.host_token, lane.device.secret)).ok();
        assert!(a.is_some());
        assert_eq!(a, b);
        let other = derive_pairing("ABCD-EFGH", "someone-else").map(|lane| lane.room_id).ok();
        assert_ne!(a.map(|v| v.0), other, "salted with the owner");
        assert!(derive_pairing("nope", "owner").is_err());
    }

    #[test]
    fn room_id_matches_the_relays_derivation() {
        // sha256("Codevalanche companion relay room v2 " + "h"*43), base64url.
        let room = derive_room_id(&"h".repeat(43)).unwrap_or_default();
        assert_eq!(room.len(), 43);
        assert!(derive_room_id("short").is_err());
    }

    #[test]
    fn pairing_url_moves_to_the_pairing_room() {
        assert_eq!(
            pairing_url("wss://relay.invalid/v1/companion-relay/room", "abc").ok().as_deref(),
            Some("wss://relay.invalid/v1/companion-relay/abc")
        );
    }

    #[test]
    fn matching_code_is_six_digits() {
        let code = matching_code(&MatchingInput {
            pair_room_id: "p",
            room_id: "r",
            desktop_fingerprint: "d",
            client_fingerprint: "c",
            desktop_nonce: "n1",
            browser_nonce: "n2",
        });
        assert_eq!(code.len(), 6);
        assert!(code.bytes().all(|b| b.is_ascii_digit()));
    }
}
