//! Durable relay metadata (SQLite, same schemas as the Node bridge):
//! - `ReplayStore` / `SqliteReplayStore`: `cloudflare/companion/replayStore.node.mjs`
//!   (`companion-relay-counters.sqlite`, table `companionCounters`).
//! - `RelayEpochs`: `CompanionRelayEpochs` of `companionRelayOwner.mjs`
//!   (`companion-relay-epochs.sqlite`, table `relayEpochs`).
//! - room id derivation: `cloudflare/companion/room.mjs`.
//! No secret or payload enters either database; only fingerprints and counters.

use super::crypto::{b64, is_hex64, is_id, sha256_hex, Direction, KeyKind, RelayDescriptor, MAX_SAFE_INTEGER};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Mutex;

pub const COMPANION_RELAY_ROOM_LABEL: &str = "Codevalanche companion relay room v2 ";

pub fn is_companion_relay_host_token(value: &str) -> bool {
    (43..=128).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Canonical 43-char base64url of exactly 32 bytes.
pub fn is_derived_companion_relay_room_id(value: &str) -> bool {
    value.len() == 43
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && b"AEIMQUYcgkosw048".contains(&value.as_bytes()[42])
}

/// roomId = base64url-no-padding(SHA-256(UTF-8(label + hostToken))).
pub fn derive_companion_relay_room_id(host_token: &str) -> Result<String, &'static str> {
    if !is_companion_relay_host_token(host_token) {
        return Err("relay_host_token_invalid");
    }
    use sha2::{Digest, Sha256};
    Ok(b64(&Sha256::digest(format!("{COMPANION_RELAY_ROOM_LABEL}{host_token}").as_bytes())))
}

/// Endpoint high-water marks: persist the send counter BEFORE sending and the
/// receive counter AFTER authentication, BEFORE any callback.
pub trait ReplayStore: Send + Sync {
    fn load(&self, room_id: &str, device_id: &str, epoch: u64, direction: Direction) -> Result<u64, String>;
    /// Monotonic commit; a sequence at or below the stored one is refused.
    fn save(&self, room_id: &str, device_id: &str, epoch: u64, direction: Direction, sequence: u64) -> Result<(), String>;
    fn close(&self) {}
}

fn counter_ok(room_id: &str, device_id: &str, epoch: u64) -> Result<(), String> {
    if !is_id(room_id) || !is_id(device_id) || epoch < 1 || epoch > MAX_SAFE_INTEGER {
        return Err("replay_counter_invalid".into());
    }
    Ok(())
}

pub struct SqliteReplayStore {
    db: Mutex<Option<Connection>>,
}

fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.pragma_update(None, "synchronous", "FULL")?;
    let _: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    Ok(db)
}

impl SqliteReplayStore {
    pub fn open(path: &Path) -> Result<Self, String> {
        if path.as_os_str().is_empty() || path.as_os_str() == ":memory:" {
            return Err("replay_persistent_path_required".into());
        }
        let db = open_db(path).map_err(|_| "replay_store_unavailable".to_string())?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS companionCounters (roomId TEXT NOT NULL,deviceId TEXT NOT NULL,epoch INTEGER NOT NULL,direction TEXT NOT NULL,sequence INTEGER NOT NULL,PRIMARY KEY(roomId,deviceId,epoch,direction))")
            .map_err(|_| "replay_store_unavailable".to_string())?;
        Ok(Self { db: Mutex::new(Some(db)) })
    }

    fn load_in(db: &Connection, room_id: &str, device_id: &str, epoch: u64, direction: Direction) -> rusqlite::Result<u64> {
        let value: Option<i64> = db
            .query_row(
                "SELECT sequence FROM companionCounters WHERE roomId=? AND deviceId=? AND epoch=? AND direction=?",
                params![room_id, device_id, epoch as i64, direction.as_str()],
                |r| r.get(0),
            )
            .optional()?;
        Ok(value.unwrap_or(0).max(0) as u64)
    }
}

impl ReplayStore for SqliteReplayStore {
    fn load(&self, room_id: &str, device_id: &str, epoch: u64, direction: Direction) -> Result<u64, String> {
        counter_ok(room_id, device_id, epoch)?;
        let guard = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let db = guard.as_ref().ok_or("replay_store_closed")?;
        Self::load_in(db, room_id, device_id, epoch, direction).map_err(|_| "replay_store_unavailable".into())
    }

    fn save(&self, room_id: &str, device_id: &str, epoch: u64, direction: Direction, sequence: u64) -> Result<(), String> {
        counter_ok(room_id, device_id, epoch)?;
        if sequence < 1 || sequence > MAX_SAFE_INTEGER {
            return Err("replay_counter_invalid".into());
        }
        let mut guard = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let db = guard.as_mut().ok_or("replay_store_closed")?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|_| "replay_store_unavailable")?;
        if sequence <= Self::load_in(&tx, room_id, device_id, epoch, direction).map_err(|_| "replay_store_unavailable")? {
            return Err("replay_counter_regression".into());
        }
        tx.execute(
            "INSERT OR REPLACE INTO companionCounters VALUES (?,?,?,?,?)",
            params![room_id, device_id, epoch as i64, direction.as_str(), sequence as i64],
        )
        .map_err(|_| "replay_store_unavailable")?;
        tx.commit().map_err(|_| "replay_store_unavailable".into())
    }

    fn close(&self) {
        let mut guard = self.db.lock().unwrap_or_else(|e| e.into_inner());
        guard.take();
    }
}

/// The bridge's current paired device as the epochs store needs it.
#[derive(Clone)]
pub struct EpochDevice {
    pub device_id: String,
    pub secret: String,
}

/// The relay refuses a pair key expiring more than 300 s after ITS clock and
/// the pairing window is exactly 300 s, so a desktop clock slightly ahead made
/// registration fail (1008 relay_message_refused). The relay key ends this much
/// BEFORE the verifier window: a fixed offset, never relative to now, so the
/// registered expiry is identical on every sync (else epoch_conflict).
pub const RELAY_PAIR_KEY_EXPIRY_SLACK_MS: u64 = 30_000;

/// The open QR (its nonce and absolute deadline in ms).
#[derive(Clone)]
pub struct EpochPending {
    pub nonce: String,
    pub expires_at: u64,
}

/// Durable key/epoch mapping. Only fingerprints and counters are stored.
pub struct RelayEpochs {
    db: Mutex<Option<Connection>>,
}

fn now_ms() -> u64 {
    crate::audit::now_ms()
}

/// `pair_` + 48 hex of the QR route digest.
pub fn pair_device_id(room_id: &str, nonce: &str) -> String {
    let digest = sha256_hex(serde_json::to_string(&["Codevalanche companion QR route v1", room_id, nonce]).unwrap().as_bytes());
    format!("pair_{}", &digest[..48])
}

impl RelayEpochs {
    pub fn open(path: &Path) -> Result<Self, String> {
        let db = open_db(path).map_err(|_| "companion_relay_epochs_unavailable".to_string())?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS relayEpochs(roomId TEXT NOT NULL,deviceId TEXT NOT NULL,kind TEXT NOT NULL,fingerprint TEXT NOT NULL,epoch INTEGER NOT NULL,active INTEGER NOT NULL,PRIMARY KEY(roomId,deviceId))")
            .map_err(|_| "companion_relay_epochs_unavailable".to_string())?;
        Ok(Self { db: Mutex::new(Some(db)) })
    }

    fn issue(tx: &Connection, room_id: &str, device_id: &str, kind: KeyKind, secret: &str) -> Result<RelayDescriptor, String> {
        let fingerprint = sha256_hex(serde_json::to_string(&[kind.as_str(), secret]).unwrap().as_bytes());
        let old: Option<(String, String, i64, i64)> = tx
            .query_row(
                "SELECT kind,fingerprint,epoch,active FROM relayEpochs WHERE roomId=? AND deviceId=?",
                params![room_id, device_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|_| "companion_relay_registry_invalid")?;
        let epoch = match old {
            Some((old_kind, old_fp, epoch, active)) if active == 1 && old_kind == kind.as_str() && old_fp == fingerprint => epoch,
            Some((_, _, epoch, _)) => epoch + 1,
            None => 1,
        };
        if epoch < 1 || epoch as u64 > MAX_SAFE_INTEGER {
            return Err("companion_relay_epoch_invalid".into());
        }
        tx.execute(
            "INSERT OR REPLACE INTO relayEpochs VALUES(?,?,?,?,?,1)",
            params![room_id, device_id, kind.as_str(), fingerprint, epoch],
        )
        .map_err(|_| "companion_relay_registry_invalid")?;
        Ok(RelayDescriptor { room_id: room_id.into(), device_id: device_id.into(), epoch: epoch as u64, key_kind: kind, secret: secret.into(), expires_at_ms: None })
    }

    /// Descriptors of the current devices plus the live QR; devices that left
    /// are tombstoned (active=0) so a return gets a strictly greater epoch.
    pub fn descriptors(&self, room_id: &str, devices: &[EpochDevice], pending: Option<&EpochPending>) -> Result<Vec<RelayDescriptor>, String> {
        if !is_id(room_id) || devices.len() > 255 {
            return Err("companion_relay_registry_invalid".into());
        }
        let mut guard = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let db = guard.as_mut().ok_or("companion_relay_epochs_closed")?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|_| "companion_relay_registry_invalid")?;
        let mut rows = Vec::new();
        let mut active = std::collections::HashSet::new();
        for device in devices {
            if !is_id(&device.device_id) || active.contains(&device.device_id) || !is_hex64(&device.secret) {
                return Err("companion_relay_registry_invalid".into());
            }
            active.insert(device.device_id.clone());
            rows.push(Self::issue(&tx, room_id, &device.device_id, KeyKind::Device, &device.secret)?);
        }
        if let Some(pending) = pending.filter(|p| p.expires_at > now_ms()) {
            if !is_hex64(&pending.nonce) || pending.expires_at > MAX_SAFE_INTEGER {
                return Err("companion_relay_registry_invalid".into());
            }
            let device_id = pair_device_id(room_id, &pending.nonce);
            active.insert(device_id.clone());
            let mut row = Self::issue(&tx, room_id, &device_id, KeyKind::Pair, &pending.nonce)?;
            row.expires_at_ms = Some(pending.expires_at.saturating_sub(RELAY_PAIR_KEY_EXPIRY_SLACK_MS));
            rows.push(row);
        }
        let current: Vec<String> = {
            let mut statement = tx.prepare("SELECT deviceId FROM relayEpochs WHERE roomId=? AND active=1").map_err(|_| "companion_relay_registry_invalid")?;
            let ids = statement
                .query_map(params![room_id], |r| r.get(0))
                .map_err(|_| "companion_relay_registry_invalid")?
                .collect::<Result<Vec<String>, _>>()
                .map_err(|_| "companion_relay_registry_invalid")?;
            ids
        };
        for id in current.into_iter().filter(|id| !active.contains(id)) {
            tx.execute("UPDATE relayEpochs SET active=0 WHERE roomId=? AND deviceId=?", params![room_id, id])
                .map_err(|_| "companion_relay_registry_invalid")?;
        }
        tx.commit().map_err(|_| "companion_relay_registry_invalid")?;
        Ok(rows)
    }

    pub fn revoke(&self, device_id: &str) -> Result<(), String> {
        if !is_id(device_id) {
            return Err("companion_relay_registry_invalid".into());
        }
        let guard = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let db = guard.as_ref().ok_or("companion_relay_epochs_closed")?;
        db.execute("UPDATE relayEpochs SET active=0 WHERE deviceId=?", params![device_id]).map_err(|_| "companion_relay_registry_invalid")?;
        Ok(())
    }

    pub fn close(&self) {
        self.db.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}
