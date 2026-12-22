//! What this PC keeps about the PCs it is paired with.
//!
//! - `<profile>/remote-pcs/pcs.json`: who and where (bridge id, names, device
//!   id, SPKI pin, endpoints, relay route, when paired). No secret.
//! - `<profile>/remote-pcs/secrets.json`: each device secret sealed by the
//!   app's own credential custody (the OSCrypt `v10` key provider secrets use,
//!   DPAPI on Windows, the native custody on Linux that works without Secret
//!   Service). Only ciphertext touches disk; the plaintext lives in memory
//!   while a request is signed and never reaches the renderer, a log or argv.
//!
//! Conversations are not stored here or anywhere: they are read on connect
//! and held in memory only.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use codevalanche_native_secret_store::secrets_custody::OsCryptCustody;
use codevalanche_phone_bridge::pairing::RelayQrDescriptor;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const REMOTE_PCS_DIR: &str = "remote-pcs";
pub const PCS_FILE: &str = "pcs.json";
pub const SECRETS_FILE: &str = "secrets.json";
const SCHEMA: u64 = 1;

/// The relay route a paired PC answers on (part 3 uses it).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayRoute {
    pub url: String,
    pub room_id: String,
    pub epoch: u64,
}

/// Where the pairing stands, as last learned from the host.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Approval {
    /// Paired; the host has not answered Allow yet.
    Pending,
    Approved,
}

/// One paired PC, as written to `pcs.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PcRecord {
    pub bridge_id: String,
    /// The name the host gave (`hostName`, or the `/pair` reply's `host`).
    pub host_name: String,
    /// The owner's rename, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub device_id: String,
    pub spki_sha256: String,
    pub endpoints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<RelayRoute>,
    /// The host's pairing-time relay QR block (pair key), kept for part 3.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_qr: Option<RelayQrDescriptor>,
    pub paired_at: i64,
    pub approval: Approval,
    /// Local terminal state only. Missing credentials alone do not prove revocation.
    #[serde(default, skip_serializing_if = "not_revoked")]
    pub revoked: bool,
    /// A tombstone may only sign its own removal. Never reopen it as a live PC.
    #[serde(default, skip_serializing_if = "not_revoked")]
    pub removal_pending: bool,
    /// Only opaque Send/Stop identifiers and kinds. Never persist a request,
    /// folder, run id, prompt or conversation to support recovery.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) unresolved: Vec<crate::commands::PendingCommand>,
}

fn not_revoked(revoked: &bool) -> bool {
    !*revoked
}

impl PcRecord {
    /// What to call this PC on screen.
    pub fn display_name(&self) -> &str {
        self.name.as_deref().unwrap_or(&self.host_name)
    }
}

/// Seals device secrets. Production: [`OsCryptVault`]; tests may pass their own.
pub trait SecretVault: Send + Sync {
    fn seal(&self, plaintext: &str) -> Result<Vec<u8>, PcStoreFailure>;
    fn open(&self, sealed: &[u8]) -> Result<String, PcStoreFailure>;
}

/// The app's credential custody for one user-data root.
pub struct OsCryptVault {
    user_data: PathBuf,
}

impl OsCryptVault {
    pub fn new(user_data: &Path) -> Self {
        Self { user_data: user_data.to_path_buf() }
    }
}

impl SecretVault for OsCryptVault {
    fn seal(&self, plaintext: &str) -> Result<Vec<u8>, PcStoreFailure> {
        let custody = OsCryptCustody::open_or_mint(&self.user_data).map_err(|_| PcStoreFailure::CustodyUnavailable)?;
        custody.encrypt_value(plaintext).map_err(|_| PcStoreFailure::CustodyUnavailable)
    }

    fn open(&self, sealed: &[u8]) -> Result<String, PcStoreFailure> {
        let custody = OsCryptCustody::open(&self.user_data).map_err(|_| PcStoreFailure::CustodyUnavailable)?;
        custody.decrypt_blob(sealed).map_err(|_| PcStoreFailure::SecretUnreadable)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PcStoreFailure {
    /// The files could not be read or written.
    Io,
    /// A file is not in a format this build reads (it is left as it is).
    Malformed,
    /// No credential custody on this machine (the secret is not written).
    CustodyUnavailable,
    /// A sealed secret would not open (another user's profile, damage).
    SecretUnreadable,
}

/// The two files under `<profile>/remote-pcs`.
pub struct RemotePcStore {
    dir: PathBuf,
    vault: Box<dyn SecretVault>,
}

impl RemotePcStore {
    pub fn new(profile_dir: &Path, vault: Box<dyn SecretVault>) -> Self {
        Self { dir: profile_dir.join(REMOTE_PCS_DIR), vault }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn read_json(&self, file: &str) -> Result<Option<Value>, PcStoreFailure> {
        match std::fs::read(self.dir.join(file)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| PcStoreFailure::Malformed),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(PcStoreFailure::Io),
        }
    }

    fn write_json(&self, file: &str, value: &Value, private: bool) -> Result<(), PcStoreFailure> {
        std::fs::create_dir_all(&self.dir).map_err(|_| PcStoreFailure::Io)?;
        let mut text = serde_json::to_string_pretty(value).map_err(|_| PcStoreFailure::Malformed)?;
        text.push('\n');
        let target = self.dir.join(file);
        let written = if private {
            codevalanche_fs_journal::atomic::replace_private_file(&target, text.as_bytes())
        } else {
            codevalanche_fs_journal::atomic::replace_file(&target, text.as_bytes())
        };
        written.map_err(|_| PcStoreFailure::Io)
    }

    pub fn list(&self) -> Result<Vec<PcRecord>, PcStoreFailure> {
        let Some(document) = self.read_json(PCS_FILE)? else { return Ok(Vec::new()) };
        let pcs = document.get("pcs").cloned().unwrap_or(Value::Array(Vec::new()));
        serde_json::from_value(pcs).map_err(|_| PcStoreFailure::Malformed)
    }

    pub fn find(&self, bridge_id: &str) -> Result<Option<PcRecord>, PcStoreFailure> {
        Ok(self.list()?.into_iter().find(|record| record.bridge_id == bridge_id))
    }

    fn write_list(&self, pcs: &[PcRecord]) -> Result<(), PcStoreFailure> {
        self.write_json(PCS_FILE, &json!({ "v": SCHEMA, "pcs": pcs }), false)
    }

    fn secrets(&self) -> Result<BTreeMap<String, String>, PcStoreFailure> {
        let Some(document) = self.read_json(SECRETS_FILE)? else { return Ok(BTreeMap::new()) };
        serde_json::from_value(document.get("secrets").cloned().unwrap_or(json!({}))).map_err(|_| PcStoreFailure::Malformed)
    }

    fn write_secrets(&self, secrets: &BTreeMap<String, String>) -> Result<(), PcStoreFailure> {
        self.write_json(SECRETS_FILE, &json!({ "v": SCHEMA, "secrets": secrets }), true)
    }

    /// Insert or replace (by bridge id) a PC and its sealed secret. A second
    /// pairing with the same PC replaces the first (its old device is gone
    /// on the host the moment it is revoked there; here it is simply dropped).
    pub fn save(&self, record: &PcRecord, device_secret: &str) -> Result<(), PcStoreFailure> {
        let sealed = self.vault.seal(device_secret)?;
        let mut secrets = self.secrets()?;
        let mut pcs = self.list()?;
        if let Some(old) = pcs.iter().find(|old| old.bridge_id == record.bridge_id) {
            secrets.remove(&old.device_id);
        }
        secrets.insert(record.device_id.clone(), base64::engine::general_purpose::STANDARD.encode(sealed));
        // Secret first: a record never points at a secret that is not there.
        self.write_secrets(&secrets)?;
        pcs.retain(|old| old.bridge_id != record.bridge_id);
        pcs.push(record.clone());
        self.write_list(&pcs)
    }

    pub fn update(&self, record: &PcRecord) -> Result<(), PcStoreFailure> {
        let mut pcs = self.list()?;
        if let Some(slot) = pcs.iter_mut().find(|old| old.bridge_id == record.bridge_id && old.device_id == record.device_id) {
            // A status read started before a write must not erase the marker
            // when its older snapshot comes back after the write.
            let unresolved = std::mem::take(&mut slot.unresolved);
            *slot = record.clone();
            if !record.revoked && !record.removal_pending {
                slot.unresolved = unresolved;
            }
            self.write_list(&pcs)?;
        }
        Ok(())
    }

    /// Only this operation changes the markers on an active pairing. Fail
    /// closed if the record disappeared or belongs to a different device.
    pub(crate) fn update_unresolved(&self, record: &PcRecord) -> Result<(), PcStoreFailure> {
        let mut pcs = self.list()?;
        let slot = pcs.iter_mut().find(|pc| pc.bridge_id == record.bridge_id && pc.device_id == record.device_id)
            .ok_or(PcStoreFailure::Io)?;
        slot.unresolved.clone_from(&record.unresolved);
        self.write_list(&pcs)
    }

    /// The device secret, opened from custody, or `None` once forgotten.
    pub fn device_secret(&self, device_id: &str) -> Result<Option<String>, PcStoreFailure> {
        let Some(encoded) = self.secrets()?.remove(device_id) else { return Ok(None) };
        let sealed = base64::engine::general_purpose::STANDARD.decode(encoded).map_err(|_| PcStoreFailure::Malformed)?;
        self.vault.open(&sealed).map(Some)
    }

    /// Drop a device secret (revoked, refused) and keep the record.
    pub fn forget_secret(&self, device_id: &str) -> Result<(), PcStoreFailure> {
        let mut secrets = self.secrets()?;
        if secrets.remove(device_id).is_some() {
            self.write_secrets(&secrets)?;
        }
        Ok(())
    }

    /// Drop a PC and its secret.
    pub fn remove(&self, bridge_id: &str) -> Result<(), PcStoreFailure> {
        let mut pcs = self.list()?;
        let Some(index) = pcs.iter().position(|old| old.bridge_id == bridge_id) else { return Ok(()) };
        let removed = pcs.remove(index);
        self.forget_secret(&removed.device_id)?;
        self.write_list(&pcs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(bridge_id: &str, device_id: &str) -> PcRecord {
        PcRecord {
            bridge_id: bridge_id.into(),
            host_name: "Birou".into(),
            name: None,
            device_id: device_id.into(),
            spki_sha256: "pin".into(),
            endpoints: vec!["https://192.168.1.20:7788".into()],
            relay: None,
            relay_qr: None,
            paired_at: 1,
            approval: Approval::Pending,
            revoked: false,
            removal_pending: false,
            unresolved: Vec::new(),
        }
    }

    #[test]
    fn command_markers_survive_a_stale_row_update_but_never_a_new_pairing() {
        let profile = tempfile::tempdir().unwrap();
        let store = RemotePcStore::new(profile.path(), Box::new(OsCryptVault::new(profile.path())));
        let mut old = record("b1", "dev_1");
        old.approval = Approval::Approved;
        store.save(&old, &"cd".repeat(32)).unwrap();
        let mut current = old.clone();
        current.unresolved.push(crate::PendingCommand { command_id: crate::new_command_id(), kind: crate::CommandKind::Stop });
        store.update_unresolved(&current).unwrap();
        store.update(&old).unwrap();
        assert_eq!(store.find("b1").unwrap().unwrap().unresolved, current.unresolved);
        store.save(&record("b1", "dev_2"), &"ab".repeat(32)).unwrap();
        assert!(store.update_unresolved(&current).is_err());
        assert!(store.find("b1").unwrap().unwrap().unresolved.is_empty());
    }

    #[test]
    fn the_secret_is_sealed_by_the_apps_custody_and_never_written_in_clear() {
        let profile = tempfile::tempdir().unwrap();
        let store = RemotePcStore::new(profile.path(), Box::new(OsCryptVault::new(profile.path())));
        let secret = "ab".repeat(32);
        store.save(&record("b1", "dev_1"), &secret).unwrap();
        assert_eq!(store.device_secret("dev_1").unwrap().as_deref(), Some(secret.as_str()));
        for file in [PCS_FILE, SECRETS_FILE] {
            let text = std::fs::read_to_string(store.dir().join(file)).unwrap();
            assert!(!text.contains(&secret), "{file} holds the device secret in clear");
        }
        let metadata = std::fs::read_to_string(store.dir().join(PCS_FILE)).unwrap();
        assert!(!metadata.contains("secret"));
        assert!(!metadata.contains("unresolved"));
        assert!(!metadata.contains("revoked"), "ordinary records keep the earlier format");
        assert!(!store.find("b1").unwrap().unwrap().revoked);

        // Pairing the same PC again replaces the old device and its secret.
        store.save(&record("b1", "dev_2"), &"cd".repeat(32)).unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        assert_eq!(store.device_secret("dev_1").unwrap(), None);
        let mut previous = record("b1", "dev_1");
        previous.revoked = true;
        store.update(&previous).unwrap();
        assert!(!store.find("b1").unwrap().unwrap().revoked, "a late revoke cannot replace a new pairing");

        store.forget_secret("dev_2").unwrap();
        assert_eq!(store.device_secret("dev_2").unwrap(), None);
        assert_eq!(store.list().unwrap()[0].device_id, "dev_2", "a forgotten secret keeps the record");
        store.remove("b1").unwrap();
        assert!(store.list().unwrap().is_empty());
    }
}
