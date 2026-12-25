use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
/// PEM material is small; anything past this bound is not a certificate or key
/// this host ever wrote, so a reload refuses to buffer it and regenerates.
pub const MAX_PEM_BYTES: usize = 64 * 1024;
/// Ten years, the owner-decided per-installation certificate lifetime.
pub const CERTIFICATE_VALIDITY_DAYS: i64 = 3_650;

/// Closed refusal vocabulary. Every failure the store or host can produce is
/// one of these variants; the host serializes only the code so no detail text
/// (which may mention host paths) ever crosses the boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BridgeTlsErrorV1 {
    RootNotAbsolute(String),
    StoreIo(String),
    /// The stored pair is there and could not be read this time.
    IdentityUnreadable(String),
    GenerateFailed(String),
}

impl BridgeTlsErrorV1 {
    pub fn code(&self) -> &'static str {
        match self {
            Self::RootNotAbsolute(_) => "root_not_absolute",
            Self::StoreIo(_) => "store_io",
            Self::IdentityUnreadable(_) => "identity_unreadable",
            Self::GenerateFailed(_) => "certificate_generate_failed",
        }
    }

    pub fn detail(&self) -> &str {
        match self {
            Self::RootNotAbsolute(detail)
            | Self::StoreIo(detail)
            | Self::IdentityUnreadable(detail)
            | Self::GenerateFailed(detail) => detail,
        }
    }
}

impl fmt::Display for BridgeTlsErrorV1 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code(), self.detail())
    }
}

impl std::error::Error for BridgeTlsErrorV1 {}

pub type BridgeTlsResult<T> = Result<T, BridgeTlsErrorV1>;

/// The `ensure-certificate` frame. Carries nothing today; the closed shape
/// (`deny_unknown_fields`) keeps tomorrow's fields an explicit contract change
/// rather than something a caller can smuggle in early.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnsureCertificatePayloadV1 {}

/// Host-only outcome of `ensure-certificate`. The paths are absolute and stay
/// inside Electron main's custody — the fingerprint alone is what a renderer
/// or a phone ever sees (inside the pairing payload).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnsuredCertificateV1 {
    pub cert_pem_path: PathBuf,
    pub key_pem_path: PathBuf,
    /// SHA-256 over the certificate's SubjectPublicKeyInfo DER, standard
    /// base64 — the HPKP `pin-sha256` format iOS and OkHttp pin against.
    pub spki_sha256_base64: String,
    /// True when this invocation minted a new pair (first run, or a corrupt
    /// file forced regeneration); false when the stored pair was reloaded.
    pub created: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeTlsResponseV1 {
    Result { result: BridgeTlsResultV1 },
    Refusal { code: String },
}

impl BridgeTlsResponseV1 {
    pub fn result(result: BridgeTlsResultV1) -> Self {
        Self::Result { result }
    }

    pub fn refusal(code: impl Into<String>) -> Self {
        Self::Refusal { code: code.into() }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum BridgeTlsResultV1 {
    CertificateEnsured {
        cert_pem_path: PathBuf,
        key_pem_path: PathBuf,
        spki_sha256_base64: String,
        created: bool,
    },
}

impl From<EnsuredCertificateV1> for BridgeTlsResultV1 {
    fn from(ensured: EnsuredCertificateV1) -> Self {
        Self::CertificateEnsured {
            cert_pem_path: ensured.cert_pem_path,
            key_pem_path: ensured.key_pem_path,
            spki_sha256_base64: ensured.spki_sha256_base64,
            created: ensured.created,
        }
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "fixed test fixtures intentionally assert successful setup and expected shapes"
)]
mod tests {
    use super::*;

    #[test]
    fn refusal_codes_cover_the_closed_vocabulary() {
        let cases = [
            (
                BridgeTlsErrorV1::RootNotAbsolute(String::new()),
                "root_not_absolute",
            ),
            (BridgeTlsErrorV1::StoreIo(String::new()), "store_io"),
            (
                BridgeTlsErrorV1::IdentityUnreadable(String::new()),
                "identity_unreadable",
            ),
            (
                BridgeTlsErrorV1::GenerateFailed(String::new()),
                "certificate_generate_failed",
            ),
        ];
        for (error, code) in cases {
            assert_eq!(error.code(), code);
        }
    }

    #[test]
    fn payload_refuses_unknown_fields() {
        let accepted: Result<EnsureCertificatePayloadV1, _> = serde_json::from_str("{}");
        assert!(accepted.is_ok());
        let refused: Result<EnsureCertificatePayloadV1, _> =
            serde_json::from_str("{\"smuggled\":true}");
        assert!(refused.is_err(), "unknown payload fields must be refused");
    }

    #[test]
    fn response_envelope_serializes_result_and_refusal_shapes() {
        let refusal = BridgeTlsResponseV1::refusal("store_io");
        assert_eq!(
            serde_json::to_string(&refusal).expect("refusal serializes"),
            "{\"type\":\"refusal\",\"code\":\"store_io\"}"
        );
        let ensured = EnsuredCertificateV1 {
            cert_pem_path: PathBuf::from("C:/state/codevalanche-bridge-tls.cert.pem"),
            key_pem_path: PathBuf::from("C:/state/codevalanche-bridge-tls.key.pem"),
            spki_sha256_base64: "A".repeat(43) + "=",
            created: true,
        };
        let response = BridgeTlsResponseV1::result(ensured.into());
        let value = serde_json::to_value(&response).expect("result serializes");
        assert_eq!(value["type"], "result");
        assert_eq!(value["result"]["kind"], "certificate_ensured");
        assert_eq!(
            value["result"]["certPemPath"],
            "C:/state/codevalanche-bridge-tls.cert.pem"
        );
        assert_eq!(
            value["result"]["keyPemPath"],
            "C:/state/codevalanche-bridge-tls.key.pem"
        );
        assert_eq!(value["result"]["created"], true);
        let fingerprint = value["result"]["spkiSha256Base64"]
            .as_str()
            .expect("fingerprint is a string");
        assert_eq!(fingerprint.len(), 44, "32 bytes of SHA-256 in base64");
    }
}
