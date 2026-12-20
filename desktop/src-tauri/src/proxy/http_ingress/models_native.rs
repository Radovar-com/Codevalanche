//! `/api/codevalanche/models` (`tryReadNativeModelsCatalog`) answered from the
//! kernel host's models catalogue, only where Node's answer cannot depend on
//! anything the shell does not hold (owner decision W9): no provider key in
//! the sidecar's environment and none written since, no discovery plan, no
//! diagnostic Node would log, and no configured-default error Node would
//! throw. Everything else relays with its reason.
//!
//! The request is the one Node's backend sends, built from the environment
//! the sidecar was spawned with and the `policy` generated from Node
//! (`scripts/astra131/generate-models-vectors.mts`). Node's environment moves
//! after spawn only through the shell's secret reload, which always follows a
//! write of the secret store; once the store is not exactly as it was when the
//! proxy started, every request relays until the shell starts again.
use super::envelope::DomainResponse;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::SystemTime,
};

const POLICY: &str = include_str!("models_policy.generated.json");
/// The provider keys whose presence the backend reports.
pub const CREDENTIAL_KEYS: [&str; 3] = ["GEMINI_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY"];
pub const ROUTING_MODE_KEY: &str = "CODEVALANCHE_AI_ROUTING_MODE";
/// `configuredDefaults`, in the backend's order.
pub const CONFIGURED_DEFAULT_KEYS: [&str; 3] = ["AI_DEFAULT_MODEL", "OPENAI_MODEL", "GEMINI_MODEL"];
const USER_DATA_DIR: &str = "CODEVALANCHE_DESKTOP_USER_DATA_DIR";
/// `secrets_store::store_path`: `<userData>/auth/creator-desktop-secrets.json`.
pub const SECRET_STORE: [&str; 2] = ["auth", "creator-desktop-secrets.json"];
const JSON_TYPE: &str = "application/json";
/// The diagnostic the catalogue gives every request without a Gemini key.
#[cfg(feature = "native-route-test-hooks")]
const MISSING_GEMINI_WARNING: &str =
    "No Gemini credential found; returning credential-filtered fallback models.";

pub struct ModelsConfig {
    /// The kernel request, or why every request relays.
    input: Result<Value, &'static str>,
    store: Option<PathBuf>,
    /// The secret store as the proxy started: its metadata, or absent.
    store_at_start: Option<StoreStamp>,
    /// Set once the store has moved: a key it held may live on in Node even
    /// after the file is gone.
    store_moved: AtomicBool,
    /// Admits that one warning as if Node logged nothing, so the harness can
    /// drive a whole native answer. Production never admits a diagnostic.
    #[cfg(feature = "native-route-test-hooks")]
    pub admit_missing_gemini_warning: bool,
}
impl ModelsConfig {
    /// Read while the proxy is built, before any authority that can write
    /// the secret store is registered.
    pub fn from_values(environment: &HashMap<&str, &str>) -> Self {
        let store = environment
            .get(USER_DATA_DIR)
            .filter(|dir| !dir.is_empty() && !dir.contains('\u{fffd}'))
            .map(|dir| {
                SECRET_STORE
                    .iter()
                    .fold(PathBuf::from(dir), |path, part| path.join(part))
            });
        let stamp = store.as_deref().map(StoreStamp::read);
        let input = match (&store, &stamp) {
            (Some(_), Some(Ok(_))) => request_input(environment),
            _ => Err("models_credentials"),
        };
        Self {
            input,
            store,
            store_at_start: stamp.and_then(Result::ok).flatten(),
            store_moved: AtomicBool::new(false),
            #[cfg(feature = "native-route-test-hooks")]
            admit_missing_gemini_warning: false,
        }
    }

    /// Why every request relays under this environment. The request never
    /// carries a Gemini key, so the catalogue's answer always carries the
    /// missing-key warning: unless that one is admitted, no frame can be
    /// answered and the kernel is not asked.
    pub fn unservable(&self) -> Option<&'static str> {
        match &self.input {
            Err(reason) => Some(reason),
            Ok(_) if !self.admits_missing_gemini_warning() => Some("models_diagnostics"),
            Ok(_) => None,
        }
    }

    /// The kernel request Node would send now, or why Node's may differ.
    pub fn input(&self) -> Result<&Value, &'static str> {
        let input = self.input.as_ref().map_err(|reason| *reason)?;
        let store = self.store.as_deref().ok_or("models_credentials")?;
        if self.store_moved.load(Ordering::Acquire) {
            return Err("models_credentials");
        }
        match StoreStamp::read(store) {
            Ok(now) if now == self.store_at_start => Ok(input),
            _ => {
                self.store_moved.store(true, Ordering::Release);
                Err("models_credentials")
            }
        }
    }

    /// Node's answer for this catalogue frame, or why Node does more.
    pub fn answer(&self, frame: &Value) -> Result<DomainResponse, &'static str> {
        // `emitDiagnostics`: each one is a line in Node's log.
        if let Some(diagnostics) = frame.get("diagnostics") {
            if !self.admitted(diagnostics) {
                return Err("models_diagnostics");
            }
        }
        if frame["kind"] == "discovery" {
            return Err("models_discovery");
        }
        if frame["kind"] == "configured_default_error" {
            return Err("models_configured_default");
        }
        let body = frame["bodyJson"].as_str().ok_or("domain_error")?;
        if frame["kind"] != "response" || frame["status"] != 200 {
            return Err("domain_error");
        }
        Ok(DomainResponse {
            status: 200,
            headers: vec![("content-type", JSON_TYPE.to_owned())],
            body: body.as_bytes().to_vec(),
        })
    }

    #[cfg(feature = "native-route-test-hooks")]
    fn admitted(&self, diagnostics: &Value) -> bool {
        self.admits_missing_gemini_warning()
            && *diagnostics == json!([{"level": "warn", "message": MISSING_GEMINI_WARNING}])
    }

    #[cfg(not(feature = "native-route-test-hooks"))]
    fn admitted(&self, _: &Value) -> bool {
        false
    }

    #[cfg(feature = "native-route-test-hooks")]
    fn admits_missing_gemini_warning(&self) -> bool {
        self.admit_missing_gemini_warning
    }

    #[cfg(not(feature = "native-route-test-hooks"))]
    fn admits_missing_gemini_warning(&self) -> bool {
        false
    }
}

/// The input `tryReadNativeModelsCatalog` builds, for an environment without
/// any provider key.
fn request_input(environment: &HashMap<&str, &str>) -> Result<Value, &'static str> {
    // Node reads these through `process.env`, which ignores case on Windows;
    // any other spelling leaves the value to Node.
    let names = CREDENTIAL_KEYS
        .iter()
        .chain(&CONFIGURED_DEFAULT_KEYS)
        .chain([&ROUTING_MODE_KEY]);
    for name in names {
        if environment
            .keys()
            .any(|key| key.eq_ignore_ascii_case(name) && key != name)
        {
            return Err("models_environment");
        }
    }
    if CREDENTIAL_KEYS
        .iter()
        .any(|key| environment.contains_key(key))
    {
        return Err("models_credentials");
    }
    let policy: Value = serde_json::from_str(POLICY).map_err(|_| "domain_error")?;
    // `units(env[key] ?? "")`: UTF-16 code units.
    let units = |key: &str| -> Vec<u16> {
        environment
            .get(key)
            .copied()
            .unwrap_or("")
            .encode_utf16()
            .collect()
    };
    let absent = json!({"rawTruthy": false, "nonWhitespace": false});
    Ok(json!({
        "routingModeUnits": units(ROUTING_MODE_KEY),
        "configuredDefaults": CONFIGURED_DEFAULT_KEYS
            .iter()
            .map(|key| json!({"key": key, "units": units(key)}))
            .collect::<Vec<_>>(),
        "credentials": {"gemini": absent, "openai": absent, "deepseek": absent},
        "policy": policy,
    }))
}

/// What a write of the secret store changes: it renames a new file over the
/// old one (`secrets_store::write_store`).
#[derive(Clone, Debug, PartialEq, Eq)]
struct StoreStamp {
    len: u64,
    modified: Option<SystemTime>,
    identity: (u64, u64),
}
impl StoreStamp {
    /// `None` when there is no store; an error when its state is unknown.
    fn read(path: &Path) -> io::Result<Option<Self>> {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        Ok(Some(Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
            identity: identity(path, &metadata)?,
        }))
    }
}

#[cfg(unix)]
fn identity(_path: &Path, metadata: &fs::Metadata) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Ok((metadata.dev(), metadata.ino()))
}

/// The volume and file index, as dev and inode are on Unix. Creation and
/// write times cannot stand in for them: a file renamed over the store within
/// one timer tick keeps both (NTFS tunnels the creation time to the new file).
#[cfg(windows)]
fn identity(path: &Path, _metadata: &fs::Metadata) -> io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle as _;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let file = fs::File::open(path)?;
    let mut information = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    // SAFETY: `file` owns a live handle; `information` is writable storage of
    // the required type.
    let read = unsafe {
        GetFileInformationByHandle(
            file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            information.as_mut_ptr(),
        )
    };
    if read == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the call succeeded, so the structure is initialized.
    let information = unsafe { information.assume_init() };
    let index =
        (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
    Ok((u64::from(information.dwVolumeSerialNumber), index))
}

#[cfg(all(test, not(feature = "native-route-test-hooks")))]
mod tests {
    use super::*;

    /// W9 as shipped: the keyless request always meets the catalogue's
    /// missing-Gemini warning, which production never admits, so models
    /// relays to Node before the kernel is asked.
    #[test]
    fn a_shipped_build_relays_every_keyless_models_request() {
        let user_data = std::env::temp_dir().join("codevalanche-models-native-unused-profile");
        let user_data = user_data.to_string_lossy().into_owned();
        let config =
            ModelsConfig::from_values(&HashMap::from([(USER_DATA_DIR, user_data.as_str())]));
        assert!(
            config.input().is_ok(),
            "the keyless request itself is built"
        );
        assert_eq!(config.unservable(), Some("models_diagnostics"));
        let frame = json!({
            "kind": "response",
            "status": 200,
            "bodyJson": "{}",
            "diagnostics": [{
                "level": "warn",
                "message": "No Gemini credential found; returning credential-filtered fallback models.",
            }],
        });
        assert_eq!(config.answer(&frame).err(), Some("models_diagnostics"));
    }
}
