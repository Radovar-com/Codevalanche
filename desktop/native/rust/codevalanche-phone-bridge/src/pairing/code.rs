//! Pairing codes and the pending pairing window. Port of `mintPairingCode`
//! and `evaluatePairingRedemption` in `desktop/bridge/pairing.mjs`.
//!
//! One window at a time: a 6-digit code for typing and a 32-byte nonce for
//! the QR, both redeeming the same pending pairing, valid for
//! [`PAIRING_CODE_TTL_MS`]. Spending either closes the window.
use serde_json::Value;

use crate::registry::text::{constant_time_eq, js_trim, lower_hex};
use crate::registry::Entropy;

/// How long a freshly minted pairing code stays redeemable (Node: 5 minutes).
pub const PAIRING_CODE_TTL_MS: i64 = 5 * 60 * 1000;

/// A six-digit code must never be exposed to unbounded online guessing.
pub const MAX_PAIRING_FAILURES_PER_CODE: u32 = 10;

/// The open window. `Debug` never prints the code or the nonce.
#[derive(Clone, PartialEq, Eq)]
pub struct PendingPairing {
    pub code: String,
    pub nonce: String,
    pub issued_at: i64,
    pub expires_at: i64,
    pub redeemed: bool,
}

impl std::fmt::Debug for PendingPairing {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PendingPairing")
            .field("issued_at", &self.issued_at)
            .field("expires_at", &self.expires_at)
            .field("redeemed", &self.redeemed)
            .finish_non_exhaustive()
    }
}

impl PendingPairing {
    /// `/health`'s `pairingOpen`.
    pub fn is_open(&self, now: i64) -> bool {
        !self.redeemed && now <= self.expires_at
    }
}

/// What the desktop reads to mint the QR: the SAME window the verifier checks.
#[derive(Clone, PartialEq, Eq)]
pub struct PendingPairingSecrets {
    pub code: String,
    pub nonce: String,
    pub expires_at: i64,
}

impl std::fmt::Debug for PendingPairingSecrets {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("PendingPairingSecrets").field("expires_at", &self.expires_at).finish_non_exhaustive()
    }
}

/// `mintPairingCode`.
pub fn mint_pairing_code(now: i64, entropy: &dyn Entropy) -> PendingPairing {
    let code = format!("{:06}", entropy.below(1_000_000));
    let mut nonce = [0u8; 32];
    entropy.fill(&mut nonce);
    PendingPairing { code, nonce: lower_hex(&nonce), issued_at: now, expires_at: now + PAIRING_CODE_TTL_MS, redeemed: false }
}

/// Why a redemption was refused (for the operator's log; the phone only ever
/// hears `pairing_refused`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PairingRefusal {
    NotOpen,
    AlreadyUsed,
    Expired,
    SecretAmbiguous,
    CodeInvalid,
    NonceInvalid,
}

impl PairingRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotOpen => "pairing_not_open",
            Self::AlreadyUsed => "pairing_code_already_used",
            Self::Expired => "pairing_code_expired",
            Self::SecretAmbiguous => "pairing_secret_ambiguous",
            Self::CodeInvalid => "pairing_code_invalid",
            Self::NonceInvalid => "pairing_nonce_invalid",
        }
    }
}

/// `evaluatePairingRedemption`. `submitted` is the typed code (a bare string,
/// or `{code}`) or the scanned `{nonce}`; naming both is ambiguous. The
/// window's state is checked before the secret is read.
pub fn evaluate_pairing_redemption(pending: Option<&PendingPairing>, submitted: &Value, now: i64) -> Result<(), PairingRefusal> {
    let pending = pending.ok_or(PairingRefusal::NotOpen)?;
    if pending.redeemed {
        return Err(PairingRefusal::AlreadyUsed);
    }
    if now > pending.expires_at {
        return Err(PairingRefusal::Expired);
    }
    let (is_nonce, value) = match submitted {
        Value::String(_) => (false, submitted),
        Value::Object(object) => match (object.get("code"), object.get("nonce")) {
            (Some(_), Some(_)) => return Err(PairingRefusal::SecretAmbiguous),
            (None, Some(nonce)) => (true, nonce),
            (Some(code), None) => (false, code),
            (None, None) => return Err(PairingRefusal::CodeInvalid),
        },
        _ => return Err(PairingRefusal::CodeInvalid),
    };
    if is_nonce {
        // A window minted without a nonce can never be redeemed by one.
        let matches = !pending.nonce.is_empty()
            && value.as_str().is_some_and(|nonce| constant_time_eq(pending.nonce.as_bytes(), nonce.as_bytes()));
        return if matches { Ok(()) } else { Err(PairingRefusal::NonceInvalid) };
    }
    let Some(code) = value.as_str() else {
        return Err(PairingRefusal::CodeInvalid);
    };
    if constant_time_eq(pending.code.as_bytes(), js_trim(code).as_bytes()) {
        Ok(())
    } else {
        Err(PairingRefusal::CodeInvalid)
    }
}
