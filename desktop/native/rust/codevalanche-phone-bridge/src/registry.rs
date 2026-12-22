//! Part b of the Rust phone bridge: the paired-device registry.
//!
//! Port of the registry half of `desktop/bridge/pairing.mjs`, the registry
//! persistence and device-management parts of `desktop/bridge/server.mjs`
//! (`loadDeviceRegistry`, `saveDeviceRegistry`, `listDevices`, `revokeDevice`,
//! `revokeAllDevices`, `renameDevice`, the throttled `lastSeenAt` save and the
//! platform stamp), the device methods of `desktop/bridge/host.mjs`, and the
//! publication path of `desktop/bridge/durable-file-io.mjs`.
//!
//! The on-disk file is the one Node writes: `devices.json`,
//! `{"version":1,"devices":[...]}` pretty-printed with two spaces, written
//! atomically and durably. Old files stay readable and nothing is ever
//! rewritten on load, so nobody gets unpaired by the switch.
pub mod durable;
pub mod hooks;
pub mod host;
pub mod live;
pub mod platform;
pub mod record;
pub mod store;
pub mod text;

pub use hooks::{
    AuditFields, Clock, DeviceAudit, DeviceConnections, Entropy, Logger, OsEntropy, PushTokenRevoker,
    RegistryEvent, RegistryObserver, RelayDescriptor, RelayDeviceKey, RelayEpochs, RelayKeyKind,
    RelayPendingKey, RegistrySaver,
};
pub use live::{
    ApproveOutcome, BridgeDevices, BridgeDevicesConfig, RegistryWriteError, RenameOutcome, RevokeAllOutcome,
    RevokeOutcome,
};
pub use platform::{read_companion_device_platform_from_user_agent, DevicePlatform};
pub use record::{
    approve_device, create_empty_device_registry, PcAdmission, enrol_device, is_usable_device_record,
    is_well_formed_device_name, normalize_device_name, normalize_device_rename,
    read_companion_device_kind, rename_device, revoke_device, stamp_device_platform, touch_device,
    DeviceKind, DeviceRecord, Enrolment, PublicDevice, Registry, LAST_SEEN_PERSIST_INTERVAL_MS,
    MAX_DEVICE_NAME_UTF16_UNITS, UNNAMED_DEVICE,
};
pub use store::{load_device_registry, parse_device_registry, registry_to_json, save_device_registry};
