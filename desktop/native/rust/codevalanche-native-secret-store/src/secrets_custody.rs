//! OSCrypt custody: reading the secrets an installed Electron build wrote.
//!
//! This is the cryptographic half of the secrets group, and it exists in this
//! shape because of a measurement rather than a document. Electron's docs say
//! `safeStorage` uses DPAPI on Windows. The bytes it writes say Chromium
//! OSCrypt:
//!
//! ```text
//! value = "v10" ++ nonce[12] ++ AES-256-GCM(ciphertext ++ tag[16])
//! key   = <userData>/Local State -> os_crypt.encrypted_key
//!         = base64( "DPAPI" ++ CryptProtectData(aes_key[32]) )
//! ```
//!
//! DPAPI protects the KEY; AES-GCM protects the value.
//!
//! ## The cutover constraint this encodes
//!
//! The key is only findable beside the store, in the SAME user-data root, and it
//! is scoped to the Windows user. The Tauri shell has no Chromium OSCrypt of its
//! own, so it must read the very `Local State` Electron wrote. Pointed at a
//! different profile it decrypts nothing — and the failure is silent until a
//! provider call fails. That is why [`OsCryptCustody::open`] takes the user-data
//! root the shell already pins (`sidecar::resolve_codevalanche_user_data_path`)
//! and derives both paths from it, rather than accepting them separately.
//!
//! ## Failure is typed, never a guess
//!
//! Every step that can fail says which step failed. A wrong key and a corrupt
//! blob are different problems for a user — one is "you copied a profile", the
//! other is "this file is damaged" — and collapsing them into
//! `decryption_failed` makes both unactionable.

use std::path::{Path, PathBuf};

use super::secrets_store::{
    local_state_path, read_wrapped_key, SecretCustody, StoreError, OSCRYPT_PREFIX,
};

/// AES-256-GCM nonce length, as Chromium writes it.
const NONCE_LEN: usize = 12;
/// GCM authentication tag length.
const TAG_LEN: usize = 16;
/// AES-256 key length.
const KEY_LEN: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustodyError {
    /// This platform has no DPAPI. The refusal stays typed off Windows.
    UnsupportedPlatform,
    /// `Local State` was missing, unreadable, or carried no wrapped key.
    KeyUnavailable,
    /// `CryptUnprotectData` refused — usually a profile from another user or
    /// machine, which is the single most likely real-world cause.
    KeyUnwrapFailed,
    /// The unwrapped key was not 32 bytes.
    KeyMalformed,
    /// The blob did not start with `v10`.
    NotOsCryptV10,
    /// The blob was too short to hold a nonce and a tag.
    CiphertextMalformed,
    /// AES-GCM rejected the tag: wrong key, or the value was tampered with.
    DecryptionFailed,
    /// The plaintext was not UTF-8.
    PlaintextNotUtf8,
    EncryptionFailed,
}

impl CustodyError {
    pub fn code(self) -> &'static str {
        match self {
            Self::UnsupportedPlatform => "encryption_unavailable",
            Self::KeyUnavailable => "secret_custody_key_unavailable",
            Self::KeyUnwrapFailed => "secret_custody_key_unwrap_failed",
            Self::KeyMalformed => "secret_custody_key_malformed",
            Self::NotOsCryptV10 => "secret_custody_blob_not_oscrypt",
            Self::CiphertextMalformed => "secret_custody_blob_malformed",
            Self::DecryptionFailed => "decryption_failed",
            Self::PlaintextNotUtf8 => "secret_custody_plaintext_invalid",
            Self::EncryptionFailed => "encryption_failed",
        }
    }
}

/// Unwraps DPAPI-protected bytes for the current Windows user.
#[cfg(windows)]
pub fn dpapi_unprotect(wrapped: &[u8]) -> Result<Vec<u8>, CustodyError> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    let input = CRYPT_INTEGER_BLOB {
        cbData: wrapped.len() as u32,
        pbData: wrapped.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: `input` points at a live slice for the duration of the call, and
    // `output` is a zeroed blob the API fills. On success we copy the bytes out
    // and free the buffer the API allocated, exactly once.
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err(CustodyError::KeyUnwrapFailed);
    }
    let unwrapped =
        // SAFETY: the API succeeded, so `pbData` holds `cbData` initialised bytes.
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    // SAFETY: `pbData` was allocated by the API and is freed exactly once.
    unsafe { LocalFree(output.pbData as *mut core::ffi::c_void) };
    Ok(unwrapped)
}

#[cfg(not(windows))]
pub fn dpapi_unprotect(_wrapped: &[u8]) -> Result<Vec<u8>, CustodyError> {
    Err(CustodyError::UnsupportedPlatform)
}

/// Wraps bytes with DPAPI for the current Windows user — the inverse of
/// [`dpapi_unprotect`].
#[cfg(windows)]
pub fn dpapi_protect(plain: &[u8]) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CRYPT_INTEGER_BLOB};

    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: mirrors `dpapi_unprotect` — `input` borrows a live slice and the
    // buffer the API allocates is copied out and freed exactly once.
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null(),
            0,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return None;
    }
    let wrapped =
        // SAFETY: the API succeeded, so `pbData` holds `cbData` initialised bytes.
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    // SAFETY: `pbData` was allocated by the API and is freed exactly once.
    unsafe { LocalFree(output.pbData as *mut core::ffi::c_void) };
    Some(wrapped)
}

/// Whether a `Local State` is already there, corrupt or not: any entry counts.
#[cfg(windows)]
fn local_state_present(path: &Path) -> Result<bool, CustodyError> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(CustodyError::KeyUnavailable),
    }
}

/// Mints the OSCrypt key a profile has never had, the way Chromium does.
///
/// ## Why this exists — it is PARITY, not a new mechanism
///
/// `Local State` is written by Chromium, so an Electron install has one from its
/// first run and every upgrading user's secrets keep working. A profile that
/// Electron never touched has none, and without it there is no key to encrypt
/// with — so on a fresh Tauri-only install `secrets.set` could only refuse.
/// Chromium mints on first use; not doing the same is the parity gap, and this
/// closes it.
///
/// ## Byte-compatible with what Chromium reads
///
/// `os_crypt.encrypted_key` = base64(`"DPAPI"` ++ `CryptProtectData(key[32])`),
/// which is exactly the shape `read_wrapped_key` parses out of a real Electron
/// profile. Measured against the owner's live profile: Chromium's own file is
/// two small keys, `os_crypt` and `uninstall_metrics`.
///
/// `os_crypt.audit_enabled` is deliberately NOT written. Chromium sets it for
/// its own auditing and treats it as absent-means-default; asserting a value
/// whose semantics were not verified would be approximating the format rather
/// than matching it. `uninstall_metrics.installation_date2` is Chromium's
/// bookkeeping and inventing an installation date would be a fabrication.
///
/// ## Never replaces a key
///
/// Returns `Ok(false)` when a `Local State` already exists — including one that
/// looks corrupt. An existing key is not ours to replace: overwriting it would
/// silently orphan every secret already encrypted under it.
#[cfg(windows)]
pub fn mint_local_state(user_data_path: &Path) -> Result<bool, CustodyError> {
    use base64::Engine as _;
    use rand::RngCore as _;

    let target = local_state_path(user_data_path);
    if local_state_present(&target)? {
        return Ok(false);
    }
    std::fs::create_dir_all(user_data_path).map_err(|_| CustodyError::KeyUnavailable)?;

    // Straight from the OS entropy source, not a seeded generator.
    let mut key = [0u8; KEY_LEN];
    rand::rngs::OsRng.fill_bytes(&mut key);
    let wrapped = dpapi_protect(&key).ok_or(CustodyError::KeyUnwrapFailed)?;
    // The key leaves this scope only in its DPAPI-wrapped form.
    key.fill(0);

    let mut prefixed = super::secrets_store::WRAPPED_KEY_PREFIX.to_vec();
    prefixed.extend_from_slice(&wrapped);
    let document = serde_json::json!({
        "os_crypt": {
            "encrypted_key": base64::engine::general_purpose::STANDARD.encode(&prefixed),
        }
    });

    // Written the same way the secret store is: to a temporary file, made
    // owner-only, and only then atomically published — so the key material is
    // never briefly readable by anyone else. Only the FILE is secured; the
    // user-data root holds the rest of the profile and is not ours to re-ACL.
    let temporary = target.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let cleanup = |error: CustodyError| {
        let _ = std::fs::remove_file(&temporary);
        error
    };
    let bytes = serde_json::to_vec(&document).map_err(|_| CustodyError::KeyUnavailable)?;
    // Exclusive create, write and sync; a torn file is removed by the door itself.
    codevalanche_fs_journal::atomic::create_new_file(&temporary, &bytes)
        .map_err(|_| CustodyError::KeyUnavailable)?;
    super::private_acl::secure_private_path(&temporary, false)
        .map_err(|_| cleanup(CustodyError::KeyUnavailable))?;

    // A no-replace move consumes the temporary name without creating a
    // second hard link, even if cleanup would fail after publication.
    match publish_local_state(&temporary, &target) {
        Ok(true) => Ok(true),
        Ok(false) => {
            let _ = std::fs::remove_file(&temporary);
            Ok(false)
        }
        Err(_) => Err(cleanup(CustodyError::KeyUnavailable)),
    }
}

#[cfg(windows)]
fn publish_local_state(temporary: &Path, target: &Path) -> std::io::Result<bool> {
    // No replace: a concurrently installed key is preserved.
    match codevalanche_fs_journal::atomic::move_entry_no_replace(temporary, target) {
        Ok(()) => Ok(true),
        Err(error) if matches!(error.raw_os_error(), Some(80 | 183)) => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(not(windows))]
pub fn mint_local_state(_user_data_path: &Path) -> Result<bool, CustodyError> {
    Err(CustodyError::UnsupportedPlatform)
}

/// Test seam: the production mint, so the tests exercise the real path.
#[cfg(all(windows, any(test, feature = "test-support")))]
pub fn write_test_local_state(user_data_path: &Path) -> Option<()> {
    mint_local_state(user_data_path).ok().map(|_| ())
}

/// The AES key for one user-data root.
///
/// Held in memory for the life of the shell, like Electron holds it. It is never
/// logged, never serialized, and never leaves this module.
pub struct OsCryptCustody {
    key: [u8; KEY_LEN],
    native:
        Option<codevalanche_account_credential_authority::platform_secrets::NativeSecretCustody>,
}

impl std::fmt::Debug for OsCryptCustody {
    /// The key must not reach a log line through a stray `{:?}`.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("OsCryptCustody { key: <redacted> }")
    }
}

impl OsCryptCustody {
    /// Opens custody for the user-data root the shell already pins.
    ///
    /// Both the store and `Local State` are derived from this one root — see the
    /// module header for why they must not be supplied separately.
    pub fn open(user_data_path: &Path) -> Result<Self, CustodyError> {
        if let Some(native) = crate::platform::secrets::open_native(user_data_path, false) {
            return native
                .map(|native| Self {
                    key: [0; KEY_LEN],
                    native: Some(native),
                })
                .map_err(|_| CustodyError::KeyUnavailable);
        }
        crate::platform::PlatformAdapter::require_secret_custody(
            crate::platform::DesktopPlatform::current(),
        )
        .map_err(|_| CustodyError::UnsupportedPlatform)?;
        let wrapped = read_wrapped_key(user_data_path).map_err(|error| match error {
            StoreError::ReadFailed => CustodyError::KeyUnavailable,
            _ => CustodyError::KeyUnavailable,
        })?;
        let unwrapped = dpapi_unprotect(&wrapped)?;
        let key: [u8; KEY_LEN] = unwrapped
            .as_slice()
            .try_into()
            .map_err(|_| CustodyError::KeyMalformed)?;
        Ok(Self { key, native: None })
    }

    /// Opens custody, minting the profile's OSCrypt key if it has never had one.
    ///
    /// For the ENCRYPT path only. Reads deliberately use [`Self::open`]: a
    /// profile with no key has no secrets to read, and answering a read by
    /// creating key material would be a side effect nobody asked for.
    ///
    /// A profile that already has a `Local State` is opened, never re-minted —
    /// so this is a no-op for every upgrading user, whose key Electron wrote.
    pub fn open_or_mint(user_data_path: &Path) -> Result<Self, CustodyError> {
        if let Some(native) = crate::platform::secrets::open_native(user_data_path, true) {
            return native
                .map(|native| Self {
                    key: [0; KEY_LEN],
                    native: Some(native),
                })
                .map_err(|_| CustodyError::KeyUnavailable);
        }
        match Self::open(user_data_path) {
            Ok(custody) => Ok(custody),
            Err(error) => {
                // Only a MISSING key is minted. A key that exists but will not
                // unwrap (another user's profile, a corrupt blob) is a state to
                // report, not to overwrite.
                if local_state_path(user_data_path).exists() {
                    return Err(error);
                }
                mint_local_state(user_data_path)?;
                Self::open(user_data_path)
            }
        }
    }

    /// The `Local State` this custody would read. Reported so an operator can
    /// see WHICH profile the shell is decrypting against.
    pub fn key_source(user_data_path: &Path) -> PathBuf {
        local_state_path(user_data_path)
    }

    pub fn decrypt_blob(&self, blob: &[u8]) -> Result<String, CustodyError> {
        if let Some(native) = &self.native {
            return native
                .decrypt(blob)
                .map_err(|_| CustodyError::DecryptionFailed);
        }
        use aes_gcm::aead::{Aead, KeyInit};
        use aes_gcm::{Aes256Gcm, Nonce};

        if !blob.starts_with(OSCRYPT_PREFIX) {
            return Err(CustodyError::NotOsCryptV10);
        }
        let body = &blob[OSCRYPT_PREFIX.len()..];
        if body.len() < NONCE_LEN + TAG_LEN {
            return Err(CustodyError::CiphertextMalformed);
        }
        let (nonce, sealed) = body.split_at(NONCE_LEN);
        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|_| CustodyError::KeyMalformed)?;
        let plaintext = cipher
            .decrypt(Nonce::from_slice(nonce), sealed)
            .map_err(|_| CustodyError::DecryptionFailed)?;
        String::from_utf8(plaintext).map_err(|_| CustodyError::PlaintextNotUtf8)
    }

    /// Produces a blob an installed Electron build can read back.
    ///
    /// Same key, same `v10` framing, fresh random nonce per value — reusing a
    /// nonce under one AES-GCM key is a catastrophic break, so it comes from the
    /// OS RNG every time and is never derived from the plaintext.
    pub fn encrypt_value(&self, plaintext: &str) -> Result<Vec<u8>, CustodyError> {
        if let Some(native) = &self.native {
            return native
                .encrypt(plaintext)
                .map_err(|_| CustodyError::EncryptionFailed);
        }
        use aes_gcm::aead::{Aead, KeyInit, OsRng};
        use aes_gcm::{AeadCore, Aes256Gcm, Nonce};

        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|_| CustodyError::KeyMalformed)?;
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let sealed = cipher
            .encrypt(Nonce::from_slice(&nonce), plaintext.as_bytes())
            .map_err(|_| CustodyError::EncryptionFailed)?;
        let mut blob = Vec::with_capacity(OSCRYPT_PREFIX.len() + NONCE_LEN + sealed.len());
        blob.extend_from_slice(OSCRYPT_PREFIX);
        blob.extend_from_slice(&nonce);
        blob.extend_from_slice(&sealed);
        Ok(blob)
    }
}

impl SecretCustody for OsCryptCustody {
    fn decrypt(&self, ciphertext: &[u8]) -> Option<String> {
        self.decrypt_blob(ciphertext).ok()
    }

    fn encrypt(&self, plaintext: &str) -> Option<Vec<u8>> {
        self.encrypt_value(plaintext).ok()
    }
}

#[cfg(test)]
#[path = "secrets_custody_tests.rs"]
mod tests;
