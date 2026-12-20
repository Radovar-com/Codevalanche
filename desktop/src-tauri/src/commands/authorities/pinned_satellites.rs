//! CV-016 / CV-019 (security audit, 17 Oct 2026): the SHA-256 of the packaged
//! satellites this shell executes with authority over updates — the updater
//! verifier (`codevalanche-updater-verification`) and the CLI update host
//! (`codevalanche-cli-update-host`) — compiled INTO the shell.
//!
//! Before this, the verifier was trusted because it matched the manifest lying
//! beside it, and the CLI host because it had the right file name. Both files
//! live in the same install directory; replacing an executable together with
//! its sibling manifest defeated the check. A hash compiled into the shell is
//! not co-writable with the satellite: changing it means replacing the shell.
//!
//! WHERE THE HASHES COME FROM. `build.rs` stamps them at compile time from
//! `CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256` /
//! `CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256` (set by
//! `scripts/build-codevalanche-desktop-tauri-windows.mjs` from the staged
//! packages, after re-hashing each executable), falling back to the staged
//! package manifests under `.creator/`. A build with no staged satellite stamps
//! nothing, and an empty pin is a REFUSAL at run time, never a pass: a shell
//! that cannot name the bytes it would run does not run them.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use sha2::{Digest, Sha256};

/// The hash `build.rs` stamped for the updater verifier, or `None`.
pub fn compiled_updater_verifier_sha256() -> Option<&'static str> {
    pin(env!("CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256"))
}

/// The hash `build.rs` stamped for the CLI update host, or `None`.
pub fn compiled_cli_update_host_sha256() -> Option<&'static str> {
    pin(env!("CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256"))
}

fn pin(value: &'static str) -> Option<&'static str> {
    is_lowercase_sha256(value).then_some(value)
}

pub fn is_lowercase_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn sha256_hex_of_reader(reader: &mut impl Read) -> Option<String> {
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => hasher.update(&buffer[..read]),
            Err(_) => return None,
        }
    }
    Some(format!("{:x}", hasher.finalize()))
}

/// A packaged executable opened so it cannot change while it is held
/// (Windows: `FILE_SHARE_READ` only — no writer, no delete, no rename), whose
/// bytes, read through THIS handle, hash to the compiled pin. Hold it across
/// the spawn: once the process exists its image is mapped and the file can no
/// longer be overwritten.
pub struct PinnedExecutable {
    _file: File,
}

/// Why a packaged executable was not admitted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinRefusal {
    /// This build carries no pin for it.
    PinMissing,
    /// It could not be opened exclusively, or it is not one regular file.
    Unreadable,
    /// Its bytes are not the bytes this shell was built with.
    Mismatch,
}

#[cfg(windows)]
fn open_locked(path: &Path) -> std::io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt as _;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ};
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(windows))]
fn open_locked(path: &Path) -> std::io::Result<File> {
    File::open(path)
}

#[cfg(windows)]
fn is_single_regular_file(file: &File) -> bool {
    use std::os::windows::io::AsRawHandle as _;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT,
    };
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
        return false;
    }
    // SAFETY: the call succeeded, so the structure is initialized.
    let information = unsafe { information.assume_init() };
    information.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0
        && information.nNumberOfLinks == 1
}

#[cfg(not(windows))]
fn is_single_regular_file(file: &File) -> bool {
    file.metadata().is_ok_and(|metadata| metadata.is_file())
}

/// Opens `path` locked and admits it only when its bytes hash to `expected`.
pub fn open_pinned_executable(
    path: &Path,
    expected: Option<&str>,
) -> Result<PinnedExecutable, PinRefusal> {
    let expected = expected
        .filter(|pin| is_lowercase_sha256(pin))
        .ok_or(PinRefusal::PinMissing)?;
    let mut file = open_locked(path).map_err(|_| PinRefusal::Unreadable)?;
    if !is_single_regular_file(&file) {
        return Err(PinRefusal::Unreadable);
    }
    let actual = sha256_hex_of_reader(&mut file).ok_or(PinRefusal::Unreadable)?;
    if actual != expected {
        return Err(PinRefusal::Mismatch);
    }
    Ok(PinnedExecutable { _file: file })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sha256_hex(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    #[test]
    fn cv016_cv019_a_pinned_executable_is_admitted_only_with_its_exact_bytes() {
        let directory = tempdir().expect("tempdir");
        let exe = directory.path().join("satellite.exe");
        std::fs::write(&exe, b"MZ satellite").expect("write");
        let pin = sha256_hex(b"MZ satellite");
        assert!(open_pinned_executable(&exe, Some(&pin)).is_ok());

        // Replaced bytes: refused, whatever any sibling file says.
        std::fs::write(&exe, b"MZ attacker").expect("rewrite");
        assert_eq!(
            open_pinned_executable(&exe, Some(&pin)).err(),
            Some(PinRefusal::Mismatch)
        );
        // No pin compiled in: refused, never a pass.
        assert_eq!(
            open_pinned_executable(&exe, None).err(),
            Some(PinRefusal::PinMissing)
        );
        assert_eq!(
            open_pinned_executable(&exe, Some("")).err(),
            Some(PinRefusal::PinMissing)
        );
        assert_eq!(
            open_pinned_executable(&exe, Some(&pin.to_uppercase())).err(),
            Some(PinRefusal::PinMissing)
        );
        assert_eq!(
            open_pinned_executable(&directory.path().join("absent.exe"), Some(&pin)).err(),
            Some(PinRefusal::Unreadable)
        );
    }

    #[cfg(windows)]
    #[test]
    fn cv016_a_held_pinned_executable_cannot_be_rewritten_or_renamed() {
        let directory = tempdir().expect("tempdir");
        let exe = directory.path().join("satellite.exe");
        std::fs::write(&exe, b"MZ satellite").expect("write");
        let held = open_pinned_executable(&exe, Some(&sha256_hex(b"MZ satellite"))).expect("pinned");
        assert!(std::fs::write(&exe, b"MZ attacker").is_err(), "rewritten while held");
        assert!(
            std::fs::rename(&exe, directory.path().join("moved.exe")).is_err(),
            "renamed while held"
        );
        assert!(std::fs::remove_file(&exe).is_err(), "deleted while held");
        drop(held);
        assert_eq!(std::fs::read(&exe).expect("read"), b"MZ satellite");
    }

    #[test]
    fn cv016_cv019_the_stamped_pins_are_either_absent_or_well_formed() {
        // `build.rs` stamps an empty string or one lowercase SHA-256; anything
        // else would be a build that silently disabled the pin.
        for raw in [
            env!("CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256"),
            env!("CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256"),
        ] {
            assert!(raw.is_empty() || is_lowercase_sha256(raw), "{raw:?}");
        }
    }
}
