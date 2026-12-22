//! The device record and the pure registry operations.
//!
//! Port of `desktop/bridge/pairing.mjs` (`createEmptyDeviceRegistry`,
//! `enrolDevice`, `revokeDevice`, `touchDevice`, `stampDevicePlatform`, name
//! rules, device kind) plus `renameDevice`/`normalizeDeviceRename` from
//! opus/dispozitive-17d and `isUsableDeviceRecord` from server.mjs. Every
//! operation copies; a failed write leaves the live registry untouched.
use std::collections::BTreeMap;

use serde::ser::{Serialize, SerializeMap, Serializer};
use serde_json::{Number, Value};

use super::hooks::Entropy;
use super::platform::DevicePlatform;
use super::text::{is_lower_hex, js_trim, lower_hex, utf16_len};

pub const MAX_DEVICE_NAME_UTF16_UNITS: usize = 64;
pub const UNNAMED_DEVICE: &str = "unnamed device";

/// How far the in-memory `lastSeenAt` may drift past the file's before a
/// touch is worth a disk write (server.mjs `LAST_SEEN_PERSIST_INTERVAL_MS`).
pub const LAST_SEEN_PERSIST_INTERVAL_MS: i64 = 60 * 1000;

/// `isCompanionDeviceKind`, plus `pc`: another Codevalanche desktop that
/// pairs with this one (phase 2, "several PCs", 18 Dec 2026). A `pc` starts
/// waiting for the owner's approval on this PC; see [`PcAdmission`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DeviceKind {
    Browser,
    Phone,
    Legacy,
    Pc,
}

impl DeviceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Browser => "browser",
            Self::Phone => "phone",
            Self::Legacy => "legacy",
            Self::Pc => "pc",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "browser" => Some(Self::Browser),
            "phone" => Some(Self::Phone),
            "legacy" => Some(Self::Legacy),
            "pc" => Some(Self::Pc),
            _ => None,
        }
    }
}

/// The owner's decision on a device that must be approved on this PC (a
/// `pc`). Records written before approvals existed carry no field: a phone,
/// browser or legacy record without it is approved, as it always was. A `pc`
/// record is approved ONLY when it says so (fail closed).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PcAdmission {
    Pending,
    Approved,
}

impl PcAdmission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "approved" => Some(Self::Approved),
            _ => None,
        }
    }
}

/// One paired device, as `devices.json` stores it.
///
/// Fields Node never reads (a retired `scopes` list, a platform word that is
/// not one of the two) are kept in `extra` and written back unchanged.
#[derive(Clone, Debug, PartialEq)]
pub struct DeviceRecord {
    pub device_id: String,
    pub name: String,
    /// The HMAC key, 32 bytes as lower hex. Never leaves the bridge again.
    pub secret: String,
    pub created_at: Number,
    pub last_seen_at: Number,
    pub device_kind: DeviceKind,
    pub platform: Option<DevicePlatform>,
    /// `None` on every record written before approvals existed.
    pub approval: Option<PcAdmission>,
    pub extra: BTreeMap<String, Value>,
}

const KNOWN_KEYS: [&str; 8] = ["deviceId", "name", "secret", "createdAt", "lastSeenAt", "deviceKind", "platform", "approval"];

impl Serialize for DeviceRecord {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // The order `enrolDevice` mints, so a fresh file reads like Node's.
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("deviceId", &self.device_id)?;
        map.serialize_entry("name", &self.name)?;
        map.serialize_entry("secret", &self.secret)?;
        map.serialize_entry("createdAt", &self.created_at)?;
        map.serialize_entry("lastSeenAt", &self.last_seen_at)?;
        map.serialize_entry("deviceKind", self.device_kind.as_str())?;
        if let Some(platform) = self.platform {
            map.serialize_entry("platform", platform.as_str())?;
        }
        if let Some(approval) = self.approval {
            map.serialize_entry("approval", approval.as_str())?;
        }
        for (key, value) in &self.extra {
            map.serialize_entry(key, value)?;
        }
        map.end()
    }
}

impl DeviceRecord {
    /// `isUsableDeviceRecord` + the load migration (`readCompanionDeviceKind`).
    /// `None` when any field the bridge later reads is unusable.
    pub fn from_json(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let device_id = object.get("deviceId")?.as_str()?;
        if !is_device_id(device_id) {
            return None;
        }
        let secret = object.get("secret")?.as_str()?;
        if !is_lower_hex(secret, 64) {
            return None;
        }
        let name = object.get("name")?.as_str()?;
        if !is_well_formed_device_name(name) {
            return None;
        }
        let raw_kind = object.get("deviceKind");
        if raw_kind.is_some_and(|kind| kind.as_str().and_then(DeviceKind::parse).is_none()) {
            return None;
        }
        let created_at = object.get("createdAt")?.as_number()?.clone();
        let last_seen_at = object.get("lastSeenAt")?.as_number()?.clone();
        let platform = object.get("platform").and_then(Value::as_str).and_then(DevicePlatform::parse);
        let device_kind = read_companion_device_kind(raw_kind, platform);
        // A word this build does not know is kept as written (in `extra`) and
        // counts as no decision: a `pc` then stays waiting (fail closed).
        let approval = object.get("approval").and_then(Value::as_str).and_then(PcAdmission::parse);
        let mut extra = BTreeMap::new();
        for (key, value) in object {
            if !KNOWN_KEYS.contains(&key.as_str())
                || (key == "platform" && platform.is_none())
                || (key == "approval" && approval.is_none())
            {
                extra.insert(key.clone(), value.clone());
            }
        }
        Some(Self {
            device_id: device_id.to_owned(),
            name: name.to_owned(),
            secret: secret.to_owned(),
            created_at,
            last_seen_at,
            device_kind,
            platform,
            approval,
            extra,
        })
    }

    /// Must the owner still approve this device on this PC? While `true`,
    /// every signed route refuses it with `device_pending_approval`.
    pub fn awaiting_approval(&self) -> bool {
        match self.approval {
            Some(PcAdmission::Approved) => false,
            Some(PcAdmission::Pending) => true,
            None => self.device_kind == DeviceKind::Pc,
        }
    }

    /// The 4-digit number both PCs show while this one waits for approval
    /// ([`crate::pairing::pc::pc_match_number`]).
    pub fn match_number(&self) -> String {
        crate::pairing::pc::pc_match_number(&self.device_id, &self.secret)
    }

    pub fn last_seen_ms(&self) -> f64 {
        self.last_seen_at.as_f64().unwrap_or(f64::NAN)
    }

    /// The record without its secret, for the desktop's device list.
    pub fn public(&self) -> PublicDevice {
        PublicDevice {
            device_id: self.device_id.clone(),
            name: self.name.clone(),
            created_at: self.created_at.clone(),
            last_seen_at: self.last_seen_at.clone(),
            device_kind: matches!(self.device_kind, DeviceKind::Phone | DeviceKind::Browser | DeviceKind::Pc)
                .then_some(self.device_kind),
            platform: self.platform,
            match_number: self.awaiting_approval().then(|| self.match_number()),
        }
    }
}

/// `listDevices()` row: NEVER the secret. `deviceKind` only when the record
/// says phone, browser or pc; `platform` only when
/// learned. A device waiting for approval adds `approval:"pending"` and its
/// 4-digit `matchNumber`; every other row is exactly what it was.
#[derive(Clone, Debug, PartialEq)]
pub struct PublicDevice {
    pub device_id: String,
    pub name: String,
    pub created_at: Number,
    pub last_seen_at: Number,
    pub device_kind: Option<DeviceKind>,
    pub platform: Option<DevicePlatform>,
    /// `Some` exactly while the device waits for the owner's approval.
    pub match_number: Option<String>,
}

impl Serialize for PublicDevice {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("deviceId", &self.device_id)?;
        map.serialize_entry("name", &self.name)?;
        map.serialize_entry("createdAt", &self.created_at)?;
        map.serialize_entry("lastSeenAt", &self.last_seen_at)?;
        if let Some(kind) = self.device_kind {
            map.serialize_entry("deviceKind", kind.as_str())?;
        }
        if let Some(platform) = self.platform {
            map.serialize_entry("platform", platform.as_str())?;
        }
        if let Some(match_number) = &self.match_number {
            map.serialize_entry("approval", PcAdmission::Pending.as_str())?;
            map.serialize_entry("matchNumber", match_number)?;
        }
        map.end()
    }
}

/// The persisted registry, `{"version":1,"devices":[...]}`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Registry {
    pub devices: Vec<DeviceRecord>,
}

impl Serialize for Registry {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(2))?;
        map.serialize_entry("version", &1)?;
        map.serialize_entry("devices", &self.devices)?;
        map.end()
    }
}

impl Registry {
    pub fn find(&self, device_id: &str) -> Option<&DeviceRecord> {
        self.devices.iter().find(|device| device.device_id == device_id)
    }
    pub fn contains(&self, device_id: &str) -> bool {
        self.find(device_id).is_some()
    }
}

pub fn create_empty_device_registry() -> Registry {
    Registry::default()
}

/// Exactly what `enrolDevice` mints: `dev_` + eight random bytes, lower hex.
pub fn is_device_id(value: &str) -> bool {
    value.strip_prefix("dev_").is_some_and(|digest| is_lower_hex(digest, 16))
}

/// `isUsableDeviceRecord` as a predicate.
pub fn is_usable_device_record(value: &Value) -> bool {
    DeviceRecord::from_json(value).is_some()
}

/// `isWellFormedDeviceName`: 1..64 UTF-16 units, no NUL. (A Rust string is
/// always well-formed; lone surrogates arrive here as NUL, see `text`.)
pub fn is_well_formed_device_name(value: &str) -> bool {
    let length = utf16_len(value);
    length > 0 && length <= MAX_DEVICE_NAME_UTF16_UNITS && !value.contains('\0')
}

/// `normalizeDeviceName`: the name a phone sent at pairing, trimmed and cut
/// between Unicode scalars at 64 UTF-16 units, or "unnamed device".
pub fn normalize_device_name(value: Option<&Value>) -> String {
    let Some(text) = value.and_then(Value::as_str) else {
        return UNNAMED_DEVICE.to_owned();
    };
    let trimmed = js_trim(text);
    if trimmed.is_empty() || trimmed.contains('\0') {
        return UNNAMED_DEVICE.to_owned();
    }
    let mut normalized = String::new();
    let mut units = 0;
    for scalar in trimmed.chars() {
        if units + scalar.len_utf16() > MAX_DEVICE_NAME_UTF16_UNITS {
            break;
        }
        units += scalar.len_utf16();
        normalized.push(scalar);
    }
    if normalized.is_empty() {
        UNNAMED_DEVICE.to_owned()
    } else {
        normalized
    }
}

/// `normalizeDeviceRename`: the OWNER's rename is
/// refused rather than cut. Trimmed; 1..64 UTF-16 units; no control
/// characters and no bidirectional overrides or isolates.
pub fn normalize_device_rename(value: &Value) -> Result<String, &'static str> {
    let Some(text) = value.as_str() else {
        return Err("device_name_invalid");
    };
    let name = js_trim(text);
    if !is_well_formed_device_name(name)
        || name.chars().any(|character| {
            character.is_control() || matches!(character, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err("device_name_invalid");
    }
    Ok(name.to_owned())
}

/// `readCompanionDeviceKind`: the recorded kind, else phone when a real
/// platform was recorded, else legacy. Never browser by inference.
pub fn read_companion_device_kind(raw_kind: Option<&Value>, platform: Option<DevicePlatform>) -> DeviceKind {
    if let Some(kind) = raw_kind.and_then(Value::as_str).and_then(DeviceKind::parse) {
        return kind;
    }
    if platform.is_some() {
        DeviceKind::Phone
    } else {
        DeviceKind::Legacy
    }
}

/// The result of `enrolDevice`: the new registry and the secret handed back
/// exactly once.
#[derive(Clone, Debug)]
pub struct Enrolment {
    pub registry: Registry,
    pub device_id: String,
    pub device_secret: String,
}

/// `enrolDevice`. Copies; the input registry is never touched.
pub fn enrol_device(
    registry: &Registry,
    name: Option<&Value>,
    platform: Option<DevicePlatform>,
    device_kind: Option<DeviceKind>,
    now: i64,
    entropy: &dyn Entropy,
) -> Enrolment {
    let mut id_bytes = [0u8; 8];
    entropy.fill(&mut id_bytes);
    let mut secret_bytes = [0u8; 32];
    entropy.fill(&mut secret_bytes);
    let device_id = format!("dev_{}", lower_hex(&id_bytes));
    let device_secret = lower_hex(&secret_bytes);
    let device = DeviceRecord {
        device_id: device_id.clone(),
        name: normalize_device_name(name),
        secret: device_secret.clone(),
        created_at: Number::from(now),
        last_seen_at: Number::from(now),
        device_kind: device_kind.unwrap_or(if platform.is_some() { DeviceKind::Phone } else { DeviceKind::Legacy }),
        platform,
        // A PC waits for the owner's approval on this PC; nothing else does.
        approval: (device_kind == Some(DeviceKind::Pc)).then_some(PcAdmission::Pending),
        extra: BTreeMap::new(),
    };
    let mut next = registry.clone();
    next.devices.push(device);
    Enrolment { registry: next, device_id, device_secret }
}

/// The owner allowed a waiting device. `None` when the id is unknown; an
/// already approved device is returned unchanged.
pub fn approve_device(registry: &Registry, device_id: &str) -> Option<Registry> {
    if !registry.contains(device_id) {
        return None;
    }
    let mut next = registry.clone();
    for device in &mut next.devices {
        if device.device_id == device_id && device.awaiting_approval() {
            device.approval = Some(PcAdmission::Approved);
            device.extra.remove("approval");
        }
    }
    Some(next)
}

/// `revokeDevice`: the device is gone; its next signed request fails.
pub fn revoke_device(registry: &Registry, device_id: &str) -> Registry {
    Registry { devices: registry.devices.iter().filter(|device| device.device_id != device_id).cloned().collect() }
}

/// `renameDevice`. `None` when the id is unknown.
pub fn rename_device(registry: &Registry, device_id: &str, name: &str) -> Option<Registry> {
    if !registry.contains(device_id) {
        return None;
    }
    let mut next = registry.clone();
    for device in &mut next.devices {
        if device.device_id == device_id {
            device.name = name.to_owned();
        }
    }
    Some(next)
}

/// `stampDevicePlatform`. `override`: the phone said it outright (push
/// registration), which wins; a User-Agent only fills an unknown platform.
/// `None` when nothing changes, so the caller can skip a write.
pub fn stamp_device_platform(
    registry: &Registry,
    device_id: &str,
    platform: Option<DevicePlatform>,
    override_known: bool,
) -> Option<Registry> {
    let platform = platform?;
    let device = registry.find(device_id)?;
    if device.platform == Some(platform) || (!override_known && device.platform.is_some()) {
        return None;
    }
    let mut next = registry.clone();
    for device in &mut next.devices {
        if device.device_id == device_id {
            device.platform = Some(platform);
            device.extra.remove("platform");
        }
    }
    Some(next)
}

/// `touchDevice`: stamp a successful request onto the record.
pub fn touch_device(registry: &Registry, device_id: &str, now: i64) -> Registry {
    let mut next = registry.clone();
    for device in &mut next.devices {
        if device.device_id == device_id {
            device.last_seen_at = Number::from(now);
        }
    }
    next
}
