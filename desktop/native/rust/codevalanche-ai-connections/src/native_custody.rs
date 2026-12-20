//! Native access to the existing profile's encrypted provider store.
use crate::SecretCustody;
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

pub use codevalanche_platform::{private_acl, secrets_custody, secrets_store};

pub struct NativeCustody(secrets_custody::OsCryptCustody);
impl std::fmt::Debug for NativeCustody {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("NativeCustody { key: <redacted> }")
    }
}
impl NativeCustody {
    pub fn open(profile: &Path, create: bool) -> Result<Self, String> {
        if !profile.is_absolute() {
            return Err("profile_path_invalid".into());
        }
        crate::storage::read_bytes(&profile.join("Local State"), 1024 * 1024)?;
        let custody = if create {
            secrets_custody::OsCryptCustody::open_or_mint(profile)
        } else {
            secrets_custody::OsCryptCustody::open(profile)
        };
        custody.map(Self).map_err(|error| error.code().into())
    }
}
impl SecretCustody for NativeCustody {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, plaintext: &str) -> Result<Vec<u8>, String> {
        self.0
            .encrypt_value(plaintext)
            .map_err(|error| error.code().into())
    }
    fn decrypt(&self, ciphertext: &[u8]) -> Result<String, String> {
        self.0
            .decrypt_blob(ciphertext)
            .map_err(|error| error.code().into())
    }
}
pub fn read_provider_environment(profile: &Path) -> Result<BTreeMap<String, String>, String> {
    crate::storage::read_bytes(&secrets_store::store_path(profile), 32 * 1024 * 1024)?;
    let entries = secrets_store::read_store(profile).map_err(|error| error.code())?;
    if entries.is_empty() {
        return Ok(BTreeMap::new());
    }
    let custody = NativeCustody::open(profile, false)?;
    let mut environment = BTreeMap::new();
    for entry in entries {
        if let Some(name) = secrets_store::env_var_for(&entry.provider_id) {
            if let Ok(value) = custody.decrypt(entry.ciphertext()) {
                if !value.is_empty() {
                    environment.insert(name.into(), value);
                }
            }
        }
    }
    Ok(environment)
}
pub fn provider_metadata(profile: &Path) -> Result<Value, String> {
    crate::storage::read_bytes(&secrets_store::store_path(profile), 32 * 1024 * 1024)?;
    let entries = secrets_store::read_store(profile).map_err(|error| error.code())?;
    Ok(crate::json_compat::from_host(&secrets_store::list_metadata(&entries)))
}
#[cfg(all(test, windows))]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/plugins/fn2-native-custody.rs"
    ));
}
