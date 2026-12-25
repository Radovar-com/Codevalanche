//! Shared shell/sidecar custody for macOS Keychain and Linux Secret Service.
//! Windows keeps its existing DPAPI/Chromium v10 implementation unchanged.
use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use std::path::Path;

const PREFIX: &[u8] = b"v20";
#[cfg(target_os = "macos")]
const APPLICATION: &str = "creator-desktop";

/// Codes that say only that the keyring gave no answer, nothing about the vault.
pub(crate) fn keyring_did_not_answer(code: &str) -> bool {
    matches!(
        code,
        "secret_custody_service_unavailable"
            | "secret_custody_service_timeout"
            | "secret_custody_unlock_dismissed"
            | "secret_custody_unlock_timeout"
            | "keychain_unavailable"
            | "local_state_read_failed"
    )
}

/// Only authenticated ciphertext is produced. Legacy Mac CBC is read-only.
pub struct NativeSecretCustody {
    key: [u8; 32],
    #[cfg(target_os = "macos")]
    legacy_password: Vec<u8>,
}
impl std::fmt::Debug for NativeSecretCustody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("NativeSecretCustody { key: <redacted> }")
    }
}
impl Drop for NativeSecretCustody {
    fn drop(&mut self) {
        self.key.fill(0);
        #[cfg(target_os = "macos")]
        self.legacy_password.fill(0);
    }
}
impl NativeSecretCustody {
    pub fn open(user_data_path: &Path, create: bool) -> Result<Self, String> {
        if !user_data_path.is_absolute() {
            return Err("secret_custody_profile_invalid".into());
        }
        #[cfg(target_os = "macos")]
        {
            use sha2::{Digest, Sha256};
            // Reuse the authority's existing generic-password identity and
            // add/find race policy; never generate a second Mac key contract.
            let password = macos_safe_storage_password(APPLICATION, create)?;
            let mut hash = Sha256::new();
            hash.update(b"codevalanche.desktop.secret-at-rest.v20\0");
            hash.update(&password);
            Ok(Self {
                key: hash.finalize().into(),
                legacy_password: password,
            })
        }
        #[cfg(all(target_os = "linux", not(test)))]
        {
            Ok(Self {
                key: linux::master_key(user_data_path, create)?,
            })
        }
        // Tests have no desktop keyring: the profile's key is a file they own,
        // and removing it is a keyring that no longer holds the key.
        #[cfg(all(target_os = "linux", test))]
        {
            tests::file_key(user_data_path, create).map(|key| Self { key })
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = create;
            Err("encryption_unavailable".into())
        }
    }
    pub fn encrypt(&self, plaintext: &str) -> Result<Vec<u8>, String> {
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|_| "encryption_failed")?;
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let sealed = cipher
            .encrypt(&nonce, plaintext.as_bytes())
            .map_err(|_| "encryption_failed")?;
        let mut blob = PREFIX.to_vec();
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&sealed);
        Ok(blob)
    }
    pub fn decrypt(&self, ciphertext: &[u8]) -> Result<String, String> {
        #[cfg(target_os = "macos")]
        if ciphertext.starts_with(b"v10") {
            let plaintext = super::macos_decrypt_with_password(&self.legacy_password, ciphertext)?;
            return String::from_utf8(plaintext).map_err(|_| "decryption_failed".into());
        }
        if !ciphertext.starts_with(PREFIX) || ciphertext.len() < PREFIX.len() + 12 + 16 {
            return Err("decryption_failed".into());
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key).map_err(|_| "decryption_failed")?;
        let plaintext = cipher
            .decrypt(Nonce::from_slice(&ciphertext[3..15]), &ciphertext[15..])
            .map_err(|_| "decryption_failed")?;
        String::from_utf8(plaintext).map_err(|_| "decryption_failed".into())
    }
}

#[cfg(target_os = "macos")]
pub(super) fn macos_safe_storage_password(
    application_name: &str,
    create: bool,
) -> Result<Vec<u8>, String> {
    use rand::RngCore as _;
    let mut keychain = super::macos_keychain::MacSafeStorageKeychain;
    super::safe_storage_password_with_keychain(application_name, create, &mut keychain, || {
        let mut random = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut random);
        STANDARD.encode(random).into_bytes()
    })
}

pub(crate) fn execute(request: super::Request) -> Result<super::Response, String> {
    let values: Vec<String> = request
        .payload
        .and_then(|value| serde_json::from_value(value).ok())
        .ok_or("secret_custody_payload_invalid")?;
    let mut output = Vec::with_capacity(values.len());
    if !values.is_empty() {
        let custody = NativeSecretCustody::open(
            &request.user_data_path,
            request.operation == "secretProtect",
        )?;
        for value in values {
            if request.operation == "secretProtect" {
                output.push(Some(STANDARD.encode(custody.encrypt(&value)?)));
            } else {
                let opened = STANDARD
                    .decode(&value)
                    .map_err(|_| "decryption_failed".to_owned())
                    .and_then(|blob| custody.decrypt(&blob));
                match opened {
                    Ok(plaintext) => output.push(Some(plaintext)),
                    Err(_) if request.operation == "secretUnprotectEach" => output.push(None),
                    Err(error) => return Err(error),
                }
            }
        }
    }
    let mut data = serde_json::Map::new();
    data.insert("values".into(), serde_json::json!(output));
    Ok(super::Response {
        ok: true,
        code: None,
        data,
    })
}

#[cfg(target_os = "linux")]
#[cfg_attr(test, allow(dead_code))]
#[path = "platform_secrets_linux.rs"]
mod linux;

/// Waits up to `timeout` for a save to need the person: `true` once custody
/// is waiting for them to unlock the system keyring (Linux Secret Service),
/// `false` when no save needs that.
pub fn wait_for_unlock_prompt(timeout: std::time::Duration) -> bool {
    #[cfg(target_os = "linux")]
    {
        linux::wait_for_unlock_prompt(timeout)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = timeout;
        false
    }
}

#[cfg(test)]
#[path = "platform_secrets_tests.rs"]
mod tests;
