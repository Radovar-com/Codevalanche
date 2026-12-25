//! Linux: AES-256-GCM under the profile's key in the desktop keyring (Secret
//! Service), the custody the shell's other secrets already use. Without a
//! keyring nothing is written: the caller reports it, no file ever holds a
//! credential in the clear.
use std::path::Path;

use base64::{engine::general_purpose::STANDARD, Engine as _};

use crate::platform_secrets;

pub(super) fn encrypt_v10(user_data: &Path, _application_name: &str, plaintext: Vec<u8>) -> Result<String, String> {
    let text = String::from_utf8(plaintext).map_err(|_| "encryption_failed")?;
    let custody = platform_secrets::NativeSecretCustody::open(user_data, true)?;
    Ok(STANDARD.encode(custody.encrypt(&text)?))
}

pub(super) fn decrypt_v10(user_data: &Path, _application_name: &str, encoded: &str) -> Result<Vec<u8>, String> {
    let sealed = STANDARD.decode(encoded).map_err(|_| "decrypt_failed")?;
    let custody = platform_secrets::NativeSecretCustody::open(user_data, false)?;
    custody.decrypt(&sealed).map(String::into_bytes)
}
