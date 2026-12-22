//! Part b of the Rust phone bridge: pairing and per-device authentication.
//!
//! Port of `desktop/bridge/pairing.mjs` (codes, nonce, request signing),
//! `pairingEnvelope.mjs` (the v3 QR envelope), `session.mjs` (the bridge's
//! upstream session token), `requestRefusals.mjs` (the refusal counter), the
//! `/pair` route of `server.mjs` and `openPairing` of `host.mjs`.
//!
//! Trust model: the operator opens a pairing window; the phone redeems the
//! 6-digit code or the QR nonce once and receives `{deviceId, deviceSecret}`;
//! every later request carries an HMAC-SHA256 over a canonical string, and a
//! write's signature is single-use.
pub mod code;
pub mod endpoints;
pub mod envelope;
pub mod pair;
pub mod pc;
pub mod refusals;
pub mod session;
pub mod signing;

pub use code::{
    evaluate_pairing_redemption, mint_pairing_code, PairingRefusal, PendingPairing, PendingPairingSecrets,
    MAX_PAIRING_FAILURES_PER_CODE, PAIRING_CODE_TTL_MS,
};
pub use endpoints::{is_virtual_adapter, lan_address_rank, resolve_lan_endpoints, InterfaceAddress};
pub use envelope::{
    build_lan_pairing_envelope, computer_host_name, derive_bridge_id, normalize_pairing_host_name, parse_pairing_envelope, spki_sha256_of_certificate,
    with_relay_qr_descriptor, EnvelopeError, ParsedEnvelope, RelayQrDescriptor, LAN_PAIRING_ENVELOPE_VERSION,
    PAIRING_HOST_NAME_MAX,
};
pub use pair::{LegacyBrowserGate, PairEnvironment, PairRequest, PairResponse, QrRelay, RelayPublic, MAX_PAIR_BODY_BYTES};
pub use pc::{
    pairing_key_envelope_text, pairing_key_from_envelope, parse_pairing_key, pc_match_number, read_device_kinds, DeviceKindGate,
    DeviceKinds, PAIRING_KEY_PREFIX, PC_MATCH_LABEL,
};
pub use refusals::{RefusalStore, RequestRefusalCounter, REQUEST_REFUSALS_SCHEMA};
pub use session::{
    build_bridge_session_claims, mint_bridge_session_token, BridgeSessionCredential, BridgeSessionToken,
    BRIDGE_SESSION_MINIMUM_SECRET_LENGTH, BRIDGE_SESSION_REFRESH_BEFORE_MS, BRIDGE_SESSION_TTL_MS,
    CODEVALANCHE_SESSION_COOKIE_NAME,
};
pub use signing::{
    build_signature_payload, device_authentication_failure, preverify_signed_request, sign_request,
    verify_signed_request, AuthRefusal, DeviceHeaders, Preverified, WriteSignatureLedger, DEVICE_ID_HEADER,
    DEVICE_SIGNATURE_HEADER, DEVICE_TIMESTAMP_HEADER, SIGNATURE_SKEW_TOLERANCE_MS, WRITE_SIGNATURE_MEMORY_MS,
};
