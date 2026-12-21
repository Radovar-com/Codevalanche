//! Phone and pairing descriptors use the companion key derivation. An
//! approved browser supplies its own already-derived key and routing token.
use super::crypto::{derive_credentials, is_id, token_hash, unb64, CryptoError, KeyKind, RelayDescriptor};
use crate::web_remote::protocol::WebDescriptor;

#[derive(PartialEq, Eq)]
pub struct Peer {
    pub(super) room_id: String,
    pub(super) device_id: String,
    pub(super) epoch: u64,
    pub(super) key_kind: KeyKind,
    pub(super) expires_at_ms: Option<u64>,
    pub(super) route_token_hash: String,
    pub(super) key: [u8; 32],
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.key.fill(0);
    }
}

impl Peer {
    pub(crate) fn companion(d: &RelayDescriptor) -> Result<Self, CryptoError> {
        let credentials = derive_credentials(d)?;
        Ok(Self {
            room_id: d.room_id.clone(),
            device_id: d.device_id.clone(),
            epoch: d.epoch,
            key_kind: d.key_kind,
            expires_at_ms: d.expires_at_ms,
            route_token_hash: credentials.route_token_hash,
            key: credentials.key,
        })
    }

    pub(crate) fn browser(d: WebDescriptor) -> Result<Self, CryptoError> {
        let token = &d.credentials.route_token;
        if !is_id(&d.room_id) || !is_id(&d.device_id) || d.epoch == 0
            || !unb64(token).is_ok_and(|bytes| bytes.len() == 32)
            || token_hash(token) != d.credentials.route_token_hash
        {
            return Err(CryptoError::InvalidKeyDescriptor);
        }
        Ok(Self {
            room_id: d.room_id,
            device_id: d.device_id,
            epoch: u64::from(d.epoch),
            key_kind: KeyKind::Device,
            expires_at_ms: None,
            route_token_hash: d.credentials.route_token_hash.clone(),
            key: d.credentials.key,
        })
    }
}
