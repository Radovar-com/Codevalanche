//! Install at quit (owner, 10 Oct 2026).
//!
//! The verified update installs WHEN THE PERSON QUITS: silently, never during a
//! run, with no relaunch and no elevation prompt. The quit gate arms it
//! (`updates.installOnQuit`, `update_install_on_quit.rs`), the window-destroyed
//! exit launches it after the shell's own teardown completed (`lib.rs`), and
//! this unit decides whether an installer may run at all. Builds are not
//! code-signed yet; the owner accepted the unsigned silent install at quit
//! (the feed's size and SHA-512, re-read from the bytes at exit). Anything that
//! would need elevation is skipped and the update stays staged for "Restart to
//! update".

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::installer_launch::{
    install_dir_argument, is_cmd_safe_path, lock_and_verify_staged_installer,
    spawn_verified_installer, wait_for_process_argument, InstallerLaunch, VerifiedInstaller,
};
use super::{resolve_staged_installer, staging_root, PendingAudit, StagedInstaller, UpdateHandoffAuthority};
use crate::commands::authorities::install_on_quit_liveness::liveness_event_name;

/// The signed channel's satellite has no no-relaunch, no-elevation action:
/// there the update keeps the one-click "Restart to update" path.
pub const INSTALL_ON_QUIT_SIGNED_CHANNEL: &str = "update_install_on_quit_unavailable_on_signed_channel";
/// Windows would ask for elevation: skipped, and the update stays staged.
pub const INSTALL_ON_QUIT_ELEVATION_REQUIRED: &str = "update_install_on_quit_elevation_required";
/// Without the directory this executable runs from, NSIS would pick its own.
pub const INSTALL_ON_QUIT_INSTALL_DIR_UNKNOWN: &str = "update_install_on_quit_install_dir_unknown";
/// A path `cmd` would read as syntax (`&`, `%`, quotes) is never handed to it.
pub const INSTALL_ON_QUIT_PATH_UNSAFE: &str = "update_install_on_quit_path_unsafe";
/// This version was already launched silently once and is still staged, so that
/// install did not take: it waits for the one-click "Restart to update" instead
/// of being retried on every quit.
pub const INSTALL_ON_QUIT_ALREADY_ATTEMPTED: &str = "update_install_on_quit_already_attempted";
/// Without the attempt on record the bound above could not hold.
const INSTALL_ON_QUIT_ATTEMPT_UNRECORDED: &str = "update_install_on_quit_attempt_unrecorded";
const ATTEMPT_NAME: &str = "install-on-quit-attempt.json";
const ATTEMPT_SCHEMA: &str = "codevalanche-desktop-install-on-quit-attempt-v1";

/// `CREATE_NO_WINDOW`: no console flashes on the desktop after the app closed.
const QUIT_INSTALL_CREATION_FLAGS: u32 = 0x0800_0000;
/// The installer's PE image (headers, sections, the embedded manifest) is a
/// few hundred KiB; NSIS appends its compressed payload after it. Anything
/// larger than this is not an image this check can vouch for.
const MAX_INSTALLER_IMAGE_BYTES: u64 = 16 * 1024 * 1024;

/// Exactly what the quit-time launch hands the OS (CV-015: the installer
/// itself, an argv array, never `cmd`).
pub(crate) type QuitInstallerLaunch = InstallerLaunch;

/// The silent install with NO relaunch: no `/R` (Tauri's NSIS relaunches only
/// with it) and no `--force-run` (`installer-hooks.nsh` relaunches only with
/// it). `/WAITPID=` lets PREINSTALL wait for this process to finish exiting
/// (the job the old three-second `ping` did); the installer's own PREINSTALL
/// hook still stops the exact installed process, verified, before a single
/// file is replaced (the 2/3 Sep 2026 incidents). `/D=` is last and unquoted,
/// as NSIS requires, and only ever built from a `cmd`-safe directory.
pub(crate) fn quit_installer_launch(
    installer: &Path,
    install_dir: &Path,
    shell_process_id: u32,
) -> Result<QuitInstallerLaunch, &'static str> {
    Ok(InstallerLaunch {
        program: installer.to_path_buf(),
        args: vec![wait_for_process_argument(shell_process_id), "/S".to_owned()],
        install_dir_argument: Some(install_dir_argument(install_dir)?),
        compat_layer: Some("RunAsInvoker"),
        creation_flags: QUIT_INSTALL_CREATION_FLAGS,
        liveness_event: Some(liveness_event_name(install_dir)),
    })
}

/// `<userData>/updates/install-on-quit-attempt.json`: the last version the quit
/// launched silently. Only an exact version match refuses.
fn attempted_silently(user_data_path: &Path, version: &str) -> bool {
    fs::read_to_string(staging_root(user_data_path).join(ATTEMPT_NAME))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .is_some_and(|record| record["schema"] == ATTEMPT_SCHEMA && record["version"] == version)
}

fn record_silent_attempt(user_data_path: &Path, version: &str) -> std::io::Result<()> {
    let root = staging_root(user_data_path);
    fs::create_dir_all(&root)?;
    codevalanche_fs_journal::atomic::replace_file(
        &root.join(ATTEMPT_NAME),
        json!({ "schema": ATTEMPT_SCHEMA, "version": version }).to_string().as_bytes(),
    )
    .map_err(std::io::Error::other)
}

fn forget_silent_attempt(user_data_path: &Path) {
    let _ = fs::remove_file(staging_root(user_data_path).join(ATTEMPT_NAME));
}

/// The end of the PE image (the furthest section's raw data), or `None` when
/// the header is not one this check can read.
fn pe_image_end(header: &[u8]) -> Option<u64> {
    let u16_at = |offset: usize| header.get(offset..offset + 2).map(|b| u16::from_le_bytes([b[0], b[1]]));
    let u32_at = |offset: usize| {
        header
            .get(offset..offset + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    if header.get(0..2)? != b"MZ" {
        return None;
    }
    let pe = usize::try_from(u32_at(0x3C)?).ok()?;
    if header.get(pe..pe.checked_add(4)?)? != b"PE\0\0" {
        return None;
    }
    let coff = pe + 4;
    let sections = usize::from(u16_at(coff + 2)?);
    let table = coff + 20 + usize::from(u16_at(coff + 16)?);
    if sections == 0 || sections > 96 {
        return None;
    }
    let mut end = 0u64;
    for index in 0..sections {
        let entry = table + index * 40;
        let size = u64::from(u32_at(entry + 16)?);
        let pointer = u64::from(u32_at(entry + 20)?);
        end = end.max(pointer.checked_add(size)?);
    }
    (end > 0).then_some(end)
}

/// Every `requestedExecutionLevel` the image declares, as written.
fn manifest_execution_levels(image: &[u8]) -> Vec<String> {
    const TAG: &[u8] = b"requestedExecutionLevel";
    let mut levels = Vec::new();
    let mut from = 0;
    while let Some(found) = image[from..].windows(TAG.len()).position(|window| window == TAG) {
        let at = from + found;
        let start = at + TAG.len();
        // A closing tag (`</requestedExecutionLevel>`, any namespace prefix)
        // declares nothing.
        let opening = image[at.saturating_sub(64)..at].iter().rposition(|&b| b == b'<');
        if opening.is_some_and(|open| image.get(at.saturating_sub(64) + open + 1) == Some(&b'/')) {
            from = start;
            continue;
        }
        let rest = &image[start..image.len().min(start + 512)];
        let element = &rest[..rest.iter().position(|&b| b == b'>').unwrap_or(rest.len())];
        let level = element
            .windows(5)
            .position(|window| window == b"level")
            .and_then(|at| {
                let after = &element[at + 5..];
                let after = &after[after.iter().position(|b| !b.is_ascii_whitespace())?..];
                let after = after.strip_prefix(b"=")?;
                let after = &after[after.iter().position(|b| !b.is_ascii_whitespace())?..];
                let quote = *after.first().filter(|q| **q == b'"' || **q == b'\'')?;
                let value = &after[1..];
                let close = value.iter().position(|b| *b == quote)?;
                std::str::from_utf8(&value[..close]).ok().map(str::to_owned)
            })
            .unwrap_or_default();
        levels.push(level);
        from = start;
    }
    levels
}

/// Whether running this installer would make Windows ask for elevation. An
/// image whose manifest is missing, unreadable or anything but `asInvoker`
/// counts as "yes": installer detection prompts for a `*-setup.exe` with no
/// manifest. Only the image is read, never the payload appended after it.
fn installer_requests_elevation(installer: &Path) -> bool {
    use std::io::{Seek, SeekFrom};
    let Ok(mut file) = File::open(installer) else {
        return true;
    };
    let mut header = Vec::with_capacity(4096);
    if (&mut file).take(4096).read_to_end(&mut header).is_err() {
        return true;
    }
    let Some(end) = pe_image_end(&header).filter(|end| *end <= MAX_INSTALLER_IMAGE_BYTES) else {
        return true;
    };
    let mut image = Vec::new();
    if file.seek(SeekFrom::Start(0)).is_err()
        || file.take(end).read_to_end(&mut image).is_err()
        || image.len() as u64 != end
    {
        return true;
    }
    let levels = manifest_execution_levels(&image);
    levels.is_empty() || levels.iter().any(|level| level != "asInvoker")
}

/// Whether this account can write where the installer would write. Probed
/// with a file that is created exclusively and removed at once.
fn install_dir_accepts_writes(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".codevalanche-install-on-quit-{}.probe", std::process::id()));
    match codevalanche_fs_journal::atomic::create_new_file(&probe, b"") {
        Ok(()) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// The directory this executable runs from: where the update must land.
fn current_install_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
}

impl UpdateHandoffAuthority {
    /// Arm time: everything except the byte hash, which runs at exit.
    pub(crate) fn admit_install_on_quit(&self, version: &str) -> Result<(), Value> {
        self.admit_install_on_quit_in(version, current_install_dir().as_deref())
    }

    pub(crate) fn admit_install_on_quit_in(
        &self,
        version: &str,
        install_dir: Option<&Path>,
    ) -> Result<(), Value> {
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.quit_install_preflight(version, install_dir, false)
            .map(|_| ())
            .map_err(|(reason, staged)| {
                self.audit_failure("install_on_quit_refused", staged.as_ref(), version, reason, Value::Null)
            })
    }

    /// The About page and the sidebar: could this version install at quit?
    /// Nothing is armed and nothing is audited; the bytes are read at exit.
    pub(crate) fn check_install_on_quit(&self, version: &str) -> Result<(), &'static str> {
        self.check_install_on_quit_in(version, current_install_dir().as_deref())
    }

    pub(crate) fn check_install_on_quit_in(
        &self,
        version: &str,
        install_dir: Option<&Path>,
    ) -> Result<(), &'static str> {
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.quit_install_preflight(version, install_dir, false)
            .map(|_| ())
            .map_err(|(reason, _)| reason)
    }

    #[allow(clippy::type_complexity)]
    fn quit_install_preflight(
        &self,
        version: &str,
        install_dir: Option<&Path>,
        verify_bytes: bool,
    ) -> Result<(StagedInstaller, PathBuf, Option<VerifiedInstaller>), (&'static str, Option<StagedInstaller>)> {
        if self.config.trusted_signer_pins.is_some() {
            return Err((INSTALL_ON_QUIT_SIGNED_CHANNEL, None));
        }
        let staged = resolve_staged_installer(&self.config.user_data_path, version)
            .map_err(|reason| (reason, None))?;
        if attempted_silently(&self.config.user_data_path, version) {
            return Err((INSTALL_ON_QUIT_ALREADY_ATTEMPTED, Some(staged)));
        }
        // CV-015: at exit the bytes are hashed through the handle that stays
        // locked until the installer itself holds it (`installer_launch`).
        let verified = if verify_bytes {
            match lock_and_verify_staged_installer(&staged) {
                Ok(verified) => Some(verified),
                Err(reason) => return Err((reason, Some(staged))),
            }
        } else {
            None
        };
        let Some(install_dir) = install_dir else {
            return Err((INSTALL_ON_QUIT_INSTALL_DIR_UNKNOWN, Some(staged)));
        };
        if !is_cmd_safe_path(&staged.package_path) || !is_cmd_safe_path(install_dir) {
            return Err((INSTALL_ON_QUIT_PATH_UNSAFE, Some(staged)));
        }
        if installer_requests_elevation(&staged.package_path) || !install_dir_accepts_writes(install_dir) {
            return Err((INSTALL_ON_QUIT_ELEVATION_REQUIRED, Some(staged)));
        }
        Ok((staged, install_dir.to_path_buf(), verified))
    }

    /// Exit time, after the shell's teardown finished: re-verify everything,
    /// bytes included, and start the silent installer once. Never quiesces and
    /// never asks the app to exit: it is already leaving.
    pub(crate) fn install_on_quit(&self, version: &str) -> Value {
        self.install_on_quit_with(version, current_install_dir().as_deref(), spawn_verified_installer)
    }

    pub(crate) fn install_on_quit_with(
        &self,
        version: &str,
        install_dir: Option<&Path>,
        spawn: impl FnOnce(&QuitInstallerLaunch, &VerifiedInstaller) -> std::io::Result<u64>,
    ) -> Value {
        let _operation = self
            .operation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (staged, install_dir, verified) = match self.quit_install_preflight(version, install_dir, true) {
            Ok((staged, install_dir, Some(verified))) => (staged, install_dir, verified),
            Ok((staged, _, None)) => {
                return self.audit_failure(
                    "install_on_quit_refused",
                    Some(&staged),
                    version,
                    super::STAGED_INSTALLER_UNTRUSTED,
                    Value::Null,
                )
            }
            Err((reason, staged)) => {
                return self.audit_failure("install_on_quit_refused", staged.as_ref(), version, reason, Value::Null)
            }
        };
        let launch = match quit_installer_launch(verified.path(), &install_dir, std::process::id()) {
            Ok(launch) => launch,
            Err(_) => {
                return self.audit_failure(
                    "install_on_quit_refused",
                    Some(&staged),
                    version,
                    INSTALL_ON_QUIT_PATH_UNSAFE,
                    Value::Null,
                )
            }
        };
        let verification = json!({
            "mode": "sha512_unsigned_dev",
            "checks": { "size": "pass", "sha512": "pass", "authenticode": "not_evaluated" },
            "detail": super::unpinned_verification_detail(
                &self.config.current_version,
                "silent install at quit, no relaunch, no elevation",
            ),
        });
        let invocation = format!(
            "silent_invocation:/S /D={};install_on_quit",
            install_dir.to_string_lossy()
        );
        if self
            .audit(PendingAudit {
                event: "install_on_quit_authorized",
                staged: Some(&staged),
                version,
                reason: &invocation,
                verification: verification.clone(),
                identity: Value::Null,
                process_id: None,
            })
            .is_err()
        {
            return json!({ "ok": false, "error": "staged_installer_audit_write_failed" });
        }
        if record_silent_attempt(&self.config.user_data_path, version).is_err() {
            return self.audit_failure(
                "install_on_quit_refused",
                Some(&staged),
                version,
                INSTALL_ON_QUIT_ATTEMPT_UNRECORDED,
                verification,
            );
        }
        if let Err(reason) = super::publisher_allows_installer(&staged) {
            forget_silent_attempt(&self.config.user_data_path);
            return self.audit_failure("install_on_quit_refused", Some(&staged), version, reason, verification);
        }
        let process_id = match spawn(&launch, &verified) {
            Ok(process_id) => process_id,
            Err(_) => {
                // Nothing ran: the next quit may still try this version once.
                forget_silent_attempt(&self.config.user_data_path);
                return self.audit_failure(
                    "installer_spawn_failed",
                    Some(&staged),
                    version,
                    "installer_launch_spawn_failed",
                    verification,
                )
            }
        };
        // Our copy of the lock closes here; the installer holds its inherited one.
        drop(verified);
        // `installer_spawned` is what the next start reconciles into an
        // `install_outcome` (`reconcile_install_outcome`).
        let audited = self
            .audit(PendingAudit {
                event: "installer_spawned",
                staged: Some(&staged),
                version,
                reason: &invocation,
                verification,
                identity: Value::Null,
                process_id: Some(process_id),
            })
            .is_ok();
        json!({ "ok": true, "version": version, "audited": audited, "processId": process_id })
    }
}
