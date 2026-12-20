#![allow(dead_code)]
//! Shared fixtures for part b's tests.
pub mod shell_validators;

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicI64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};

use codevalanche_phone_bridge::pairing::{build_signature_payload, sign_request};
use codevalanche_phone_bridge::registry::{
    AuditFields, BridgeDevices, BridgeDevicesConfig, Clock, DeviceAudit, Entropy, Logger, RegistryEvent,
    RegistryObserver, RelayDescriptor, RelayDeviceKey, RelayEpochs, RelayKeyKind, RelayPendingKey,
};

/// Deterministic entropy: every byte is `byte`, every integer is `integer`.
pub struct FixedEntropy {
    pub byte: u8,
    pub integer: u32,
}

impl Entropy for FixedEntropy {
    fn fill(&self, bytes: &mut [u8]) {
        bytes.fill(self.byte);
    }
    fn below(&self, upper: u32) -> u32 {
        self.integer % upper
    }
}

/// Entropy that counts, so consecutive ids differ.
pub struct CountingEntropy(pub AtomicUsize);

impl Entropy for CountingEntropy {
    fn fill(&self, bytes: &mut [u8]) {
        let seed = self.0.fetch_add(1, Ordering::Relaxed);
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = (seed.wrapping_mul(31).wrapping_add(index) % 251) as u8;
        }
    }
    fn below(&self, upper: u32) -> u32 {
        (self.0.fetch_add(1, Ordering::Relaxed) as u32 * 7919) % upper
    }
}

pub struct ManualClock(pub AtomicI64);

impl ManualClock {
    pub fn new(start: i64) -> Arc<Self> {
        Arc::new(Self(AtomicI64::new(start)))
    }
    pub fn clock(self: &Arc<Self>) -> Clock {
        let this = Arc::clone(self);
        Arc::new(move || this.0.load(Ordering::SeqCst))
    }
    pub fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
    pub fn advance(&self, ms: i64) -> i64 {
        self.0.fetch_add(ms, Ordering::SeqCst) + ms
    }
}

pub fn temp_dir(label: &str) -> tempfile::TempDir {
    tempfile::Builder::new().prefix(&format!("cv-phone-bridge-b-{label}-")).tempdir().expect("temp dir")
}

#[derive(Default)]
pub struct Logs(pub Mutex<Vec<(String, serde_json::Value)>>);

impl Logs {
    pub fn logger(self: &Arc<Self>) -> Logger {
        let this = Arc::clone(self);
        Arc::new(move |message, detail| this.0.lock().unwrap().push((message.to_owned(), detail)))
    }
    pub fn messages(&self) -> Vec<String> {
        self.0.lock().unwrap().iter().map(|(message, _)| message.clone()).collect()
    }
}

#[derive(Default)]
pub struct RecordingObserver(pub Mutex<Vec<RegistryEvent>>);

impl RegistryObserver for RecordingObserver {
    fn registry_changed(&self, event: &RegistryEvent) -> bool {
        self.0.lock().unwrap().push(event.clone());
        true
    }
}

#[derive(Default)]
pub struct RecordingAudit(pub Mutex<Vec<AuditFields>>);

impl DeviceAudit for RecordingAudit {
    fn append(&self, entry: &AuditFields) -> Result<(), String> {
        self.0.lock().unwrap().push(entry.clone());
        Ok(())
    }
}

/// A stand-in for the relay epoch store: epoch 1 for every key, and a
/// `pair_` row for an open window. Records revocations.
#[derive(Default)]
pub struct FakeRelayEpochs {
    pub revoked: Mutex<Vec<String>>,
}

impl RelayEpochs for FakeRelayEpochs {
    fn descriptors(
        &self,
        room_id: &str,
        devices: &[RelayDeviceKey<'_>],
        pending: Option<RelayPendingKey<'_>>,
    ) -> Result<Vec<RelayDescriptor>, String> {
        let mut rows: Vec<RelayDescriptor> = devices
            .iter()
            .map(|device| RelayDescriptor {
                room_id: room_id.to_owned(),
                device_id: device.device_id.to_owned(),
                epoch: 3,
                key_kind: RelayKeyKind::Device,
                secret: device.secret.to_owned(),
                expires_at_ms: None,
            })
            .collect();
        if let Some(pending) = pending {
            rows.push(RelayDescriptor {
                room_id: room_id.to_owned(),
                device_id: format!("pair_{}", &pending.nonce[..48]),
                epoch: 1,
                key_kind: RelayKeyKind::Pair,
                secret: pending.nonce.to_owned(),
                expires_at_ms: Some(pending.expires_at),
            });
        }
        Ok(rows)
    }
    fn revoke(&self, device_id: &str) -> Result<(), String> {
        self.revoked.lock().unwrap().push(device_id.to_owned());
        Ok(())
    }
}

pub fn config(path: PathBuf, clock: Clock) -> BridgeDevicesConfig {
    let mut config = BridgeDevicesConfig::new(path);
    config.clock = clock;
    config.entropy = Arc::new(CountingEntropy(AtomicUsize::new(1)));
    config
}

pub fn devices(path: PathBuf, clock: Clock) -> Arc<BridgeDevices> {
    BridgeDevices::new(config(path, clock))
}

/// The three signed headers for one request, owned.
pub struct Signed {
    pub device_id: String,
    pub timestamp: String,
    pub signature: String,
}

impl Signed {
    pub fn new(device_id: &str, secret: &str, method: &str, path: &str, timestamp: i64, body: &str) -> Self {
        let timestamp = timestamp.to_string();
        Self {
            device_id: device_id.to_owned(),
            signature: sign_request(secret, &build_signature_payload(method, path, &timestamp, Some(body))),
            timestamp,
        }
    }
    pub fn headers(&self) -> codevalanche_phone_bridge::pairing::DeviceHeaders<'_> {
        codevalanche_phone_bridge::pairing::DeviceHeaders {
            device_id: Some(&self.device_id),
            timestamp: Some(&self.timestamp),
            signature: Some(&self.signature),
        }
    }
}
