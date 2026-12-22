//! Another Codevalanche desktop as a paired device (phase 2, "several PCs",
//! 18 Dec 2026).
//!
//! A PC has no camera to scan the QR, so the host also offers the SAME v3
//! envelope as one line of text, the **pairing key**:
//! `cva-pair:` + base64url (no padding) of the envelope's JSON text, exactly
//! the bytes the QR carries. Parsing the key ends in the existing
//! [`parse_pairing_envelope`]: one set of field rules for both.
//!
//! A pasted key may have travelled through a chat app, so a `pc` is enrolled
//! WAITING: every signed route refuses it until the owner allows it on this
//! PC. Both screens then show the same 4-digit **match number**, which only
//! the two ends of this pairing can compute:
//!
//! ```text
//! digest = HMAC-SHA256(key = deviceSecret as its 64 ASCII hex characters,
//!                      message = "codevalanche-pc-match/v1\n" + deviceId)
//! number = (big-endian u32 of digest[0..4]) mod 10000, as 4 decimal digits
//! ```
//!
//! The key is the HMAC key the device signs every request with (the same
//! bytes [`super::signing::sign_request`] uses); `deviceId` and
//! `deviceSecret` are exactly what `/pair` answered. The number reveals
//! nothing usable about the secret (13 bits of a MAC).
use base64::Engine as _;
use hmac::{Hmac, Mac};
use sha2::Sha256;

use super::envelope::{parse_pairing_envelope, ParsedEnvelope};
use crate::registry::DeviceKind;

/// The pairing key's fixed prefix.
pub const PAIRING_KEY_PREFIX: &str = "cva-pair:";
/// The QR envelope is at most 8 KiB of JSON; its base64url is 4/3 of that.
pub const PAIRING_KEY_MAX_LEN: usize = PAIRING_KEY_PREFIX.len() + 8_192 * 4 / 3 + 4;
/// The domain-separation label of the match number (version 1).
pub const PC_MATCH_LABEL: &str = "codevalanche-pc-match/v1\n";

/// The one-line pairing key for an envelope JSON text (the QR's payload).
pub fn pairing_key_from_envelope(envelope_json: &str) -> String {
    format!("{PAIRING_KEY_PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(envelope_json.as_bytes()))
}

/// The envelope JSON text inside a pairing key, or a closed refusal.
/// Surrounding whitespace (a paste) is ignored; nothing else is forgiven.
pub fn pairing_key_envelope_text(key: &str) -> Result<String, &'static str> {
    let key = key.trim();
    if key.len() > PAIRING_KEY_MAX_LEN {
        return Err("pairing_key_too_long");
    }
    let encoded = key.strip_prefix(PAIRING_KEY_PREFIX).ok_or("pairing_key_malformed")?;
    if encoded.is_empty() || !encoded.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_') {
        return Err("pairing_key_malformed");
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(encoded).map_err(|_| "pairing_key_malformed")?;
    String::from_utf8(bytes).map_err(|_| "pairing_key_malformed")
}

/// Parse a pairing key into the envelope a QR would have given.
pub fn parse_pairing_key(key: &str, now: i64) -> Result<ParsedEnvelope, &'static str> {
    parse_pairing_envelope(&pairing_key_envelope_text(key)?, now)
}

/// The 4-digit match number for one pairing (see the module notes).
pub fn pc_match_number(device_id: &str, device_secret: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(device_secret.as_bytes()).expect("HMAC accepts any key length");
    mac.update(PC_MATCH_LABEL.as_bytes());
    mac.update(device_id.as_bytes());
    let digest = mac.finalize().into_bytes();
    let value = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    format!("{:04}", value % 10_000)
}

/// Which kinds of device this bridge accepts right now. Phones (and the
/// legacy browser enrolment) follow the `phoneCompanion` switch, PCs the
/// `remotePcs` switch (design §10): a kind that is switched off cannot pair,
/// and a device of that kind already paired is refused on every signed
/// route (`403 device_kind_disabled`) while the switch is off. Nothing is
/// forgotten: switching back on restores it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeviceKinds {
    pub phones: bool,
    pub pcs: bool,
}

impl DeviceKinds {
    /// The bridge before PCs existed: phones yes, PCs no.
    pub const PHONES_ONLY: Self = Self { phones: true, pcs: false };

    pub fn allows(self, kind: DeviceKind) -> bool {
        match kind {
            DeviceKind::Pc => self.pcs,
            DeviceKind::Phone | DeviceKind::Browser | DeviceKind::Legacy => self.phones,
        }
    }
}

/// The switches, read at the moment of each request (they can change while
/// the bridge runs). A panicking gate counts as everything off.
pub trait DeviceKindGate: Send + Sync {
    fn kinds(&self) -> DeviceKinds;
}

impl DeviceKindGate for DeviceKinds {
    fn kinds(&self) -> DeviceKinds {
        *self
    }
}

/// [`DeviceKindGate::kinds`], fail closed.
pub fn read_device_kinds(gate: &dyn DeviceKindGate) -> DeviceKinds {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| gate.kinds())).unwrap_or(DeviceKinds { phones: false, pcs: false })
}
