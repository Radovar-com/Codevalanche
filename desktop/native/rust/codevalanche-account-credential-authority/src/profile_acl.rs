//! Owner-only permissions for the profile directories OUTSIDE `auth`.
//!
//! [`crate::harden_acl`] makes the credential FILES private: `icacls
//! /inheritance:r /grant:r <user>:(F)`, applied to the temporary file before it
//! is moved into place. Everything else the product writes under the profile
//! root inherits that root's DACL. On a machine where the Codex CLI installed
//! its Windows sandbox, that inherited DACL carries
//! `CodexSandboxUsers:(OI)(CI)(M)`, so the mobile bridge's TLS private keys,
//! the engine lock token, the agent event journal, the paired-device registry
//! and the Codex homes are all readable — and writable — by that account.
//!
//! This module applies the SAME shape to a declared list of profile
//! subdirectories, in the directory form the rest of the codebase already uses
//! for a private directory (`(OI)(CI)(F)`, inheritance removed), and keeps the
//! descriptor it replaced so the change can be undone.
//!
//! ## Three rules the audit set, kept here
//!
//! * **The profile root is never touched, and nothing is ever recursive.** A
//!   protected DACL on `%APPDATA%\creator-desktop` itself would meet Explorer,
//!   the backup service and the user, not only the sandbox account. Only the
//!   named children are changed; breaking inheritance on a child propagates to
//!   that child's own subtree, which is the intended blast radius and no more.
//!   The one nested target, each workspace's `.creator` (never the working
//!   tree around it), is [`workspaces`]'s, with the reasons there.
//! * **A directory that does not exist stays absent.** Nothing here creates a
//!   profile directory. It creates the state directory under `auth`, and only
//!   when there is a descriptor to save — `auth` is already created by
//!   [`crate::Store::write_envelope`] — and `.creator/chat-attachments/native`
//!   under an existing `.creator` (see [`workspaces`]).
//! * **Applying is not evidence of applying.** Every change is read back from
//!   the object and the call fails if the read-back is not owner-only. A
//!   policy, a redirected path or a racing writer all show up here.
//!
//! ## The entry set, and why it is only the current user
//!
//! One Allow entry, current user, `FILE_ALL_ACCESS`, `(OI)(CI)`, not
//! inherited, on a PROTECTED DACL. That is exactly what [`crate::harden_acl`]
//! leaves on a credential file and what
//! `desktop/native/rust/codevalanche-native-secret-store/src/private_acl.rs` leaves on the
//! `auth` directory. SYSTEM and Administrators are NOT granted: they are
//! entries the inherited ACL brings, and dropping them is the point — on a
//! shared or managed machine "Administrators can read it" means somebody who
//! is not the owner can read it.
//!
//! ## A process without an environment
//!
//! This code runs inside the credential authority, which the shell spawns
//! with a CLEARED environment (`env_clear()` in
//! `desktop/src-tauri/src/commands/authorities/account_auth.rs`), so nothing
//! from the desktop session reaches the process that holds credentials. Two
//! things this module used to take from the environment therefore do not
//! exist here: `PATH`, and `TMP`/`TEMP`. Without the latter the OS temporary
//! directory resolves to the Windows directory, where a user cannot write, and
//! every descriptor read failed with `profile_directory_acl_read_failed` — on
//! 0.2.7735 and 0.2.7737 the installed shell logged exactly that for every
//! declared directory, 20 s after each boot, and nothing was ever hardened.
//! So: `icacls.exe` is addressed by its absolute path in the system
//! directory, and the scratch save file is written beside the directory being
//! read, never in a location the environment chooses.

use codevalanche_process_supervisor::windows_process::{output_hidden, status_hidden, SystemTool};
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::os::windows::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

/// The profile subdirectories that must not be readable by another principal.
///
/// Fixed names only; `codex-*-homes` is a family and is discovered by
/// [`declared_directories`]. Every entry here is a directory the product
/// writes beside `auth`, named exactly as the writer names it:
///
/// * `agent-events-v2` — `CODEVALANCHE_AGENT_EVENT_LOG_ROOT`
///   (`desktop/src-tauri/src/sidecar.rs`);
/// * `bridge-tls` — the per-installation TLS key and certificate
///   (`desktop/src-tauri/src/commands/authorities/mobile_bridge.rs`);
/// * `codevalanche-engine` — the engine root and its `engine.lock` token
///   (`desktop/native/rust/engine-host/codevalanche-engine-control/src/main.rs`);
/// * `mobile-bridge` — `settings.json` and the paired-device registry
///   (`desktop/src-tauri/src/commands/authorities/mobile_bridge.rs`);
/// * `harness-private` — the per-run MCP configurations the harnesses own,
///   each holding a run's permission-bridge token and every MCP server's
///   `env` block (`lib/desktop/codevalancheDesktopClaudePermissionBridge.ts`,
///   `ensureCodevalancheDesktopHarnessPrivateRoot`); `0o700` is a no-op on
///   Windows, so this list is what keeps the sandbox account out of it;
/// * `pty-transcripts` — the person's own terminal scrollback (`pty.rs`, `transcript_root`),
///   secrets typed there included; live register #20: `CodexSandboxUsers` could read it.
///
/// Live defect #80 (11 Oct 2026) found these readable by that group too:
/// `claude-local-sessions` (`claudeCliLocalEngineHome.ts`: transcripts, shell
/// snapshots, session keys), `claude-account-profiles` and `codex-account-profiles`
/// (managed official-login homes), `session-recovery` (the
/// live composer draft, `sessionRecoveryRuntime.ts`), `webview2` (the Studio's
/// and the in-app browser's profiles, `window/mod.rs`), `logs` (`logging.rs`),
/// `context-os` (conversation-turn ledgers), `diagnostics` (support bundles,
/// `codevalancheDiagnosticsWriter.ts`), `audit-chain` (`sidecar.rs`), and the
/// legacy `agent-events` and `mobile-live-agent-events` journals with their
/// `events.audit.key`, unwritten since summer: made private where they are,
/// never deleted. None of them is anything a sandboxed command reads. And
/// `.tmp-private`: the staging directory a rewritten profile file is born in
/// (`durable-file-io.mjs`), created owner-only by [`profile_files`].
pub const PRIVATE_PROFILE_DIRECTORIES: &[&str] = &[
    ".tmp-private",
    "agent-events",
    "agent-events-v2",
    "audit-chain",
    "bridge-tls",
    "claude-account-profiles",
    "claude-local-sessions",
    "codevalanche-engine",
    "codex-account-profiles",
    "context-os",
    "diagnostics",
    "harness-private",
    "logs",
    "mobile-bridge",
    "mobile-live-agent-events",
    "pty-transcripts",
    "session-recovery",
    "webview2",
];

pub mod profile_files;
mod sweep;
mod win32;
pub mod workspaces;
pub use sweep::{harden_profile_directories, harden_response, restore_profile_directories, restore_response};

/// `codex-*-homes`: one directory per credential-scope family, created by
/// `lib/desktop/codexCliLocalEngineHome.ts` (`codex-local-homes`) and
/// `lib/desktop/codexCliApiKeyHome.ts` (`codex-api-key-homes`). Matched as a
/// family because a new scope family must not need a code change here to be
/// covered.
const CODEX_HOME_PREFIX: &str = "codex-";
const CODEX_HOME_SUFFIX: &str = "-homes";

/// Where the replaced descriptors live, under the already-private `auth`.
const STATE_DIRECTORY: &str = "private-acl-state";

/// `FILE_ATTRIBUTE_REPARSE_POINT`. A junction is not the directory it names.
const REPARSE_POINT: u32 = 0x400;

/// `FileSystemRights::FullControl` as `icacls /save` renders it, and the same
/// right written numerically, which some descriptors carry instead.
const FULL_CONTROL_SDDL: &str = "FA";
const FULL_CONTROL_MASK: &str = "0x1f01ff";

/// `CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE` in SDDL, and nothing else: an
/// extra `IO` or `NP` changes who the entry actually applies to.
const DIRECTORY_INHERIT_SDDL: &str = "OICI";

/// Why a profile directory could not be made private, or restored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AclError {
    /// The name is not a single plain component under the profile root.
    NameInvalid,
    /// The path exists but is not a real directory (a file, or a reparse point).
    NotADirectory,
    /// A declared file is a directory, a reparse point, or one of several names.
    NotAPlainFile,
    /// The current user's SID could not be read.
    SidUnavailable,
    /// The object's descriptor could not be read back.
    ReadFailed,
    /// The previous descriptor could not be stored, so the change was not made.
    SaveFailed,
    /// Windows refused the change.
    ApplyFailed,
    /// The read-back did not describe an owner-only directory.
    VerifyFailed,
    /// Nothing was ever saved for this directory, so there is nothing to undo.
    NotSaved,
    /// The saved descriptor did not come back; the directory is unchanged.
    RestoreFailed,
}

impl AclError {
    /// The stable code carried to the caller in the operation's report.
    pub fn code(self) -> &'static str {
        match self {
            AclError::NameInvalid => "profile_directory_name_invalid",
            AclError::NotADirectory => "profile_directory_not_a_directory",
            AclError::NotAPlainFile => "profile_file_not_a_plain_file",
            AclError::SidUnavailable => "current_user_sid_unavailable",
            AclError::ReadFailed => "profile_directory_acl_read_failed",
            AclError::SaveFailed => "profile_directory_acl_save_failed",
            AclError::ApplyFailed => "profile_directory_acl_apply_failed",
            AclError::VerifyFailed => "profile_directory_acl_verify_failed",
            AclError::NotSaved => "profile_directory_acl_not_saved",
            AclError::RestoreFailed => "profile_directory_acl_restore_failed",
        }
    }
}

/// What happened to one declared directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// It was inheriting, and is now owner-only. The previous descriptor is saved.
    Hardened,
    /// It was already owner-only. Nothing was written and nothing was re-saved.
    AlreadyPrivate,
    /// It does not exist. Nothing was created.
    Absent,
}

impl Outcome {
    pub fn code(self) -> &'static str {
        match self {
            Outcome::Hardened => "hardened",
            Outcome::AlreadyPrivate => "alreadyPrivate",
            Outcome::Absent => "absent",
        }
    }
}

/// One ACE of a DACL, as SDDL spells it: `A;OICIID;FA;;;S-1-5-…`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ace {
    pub kind: String,
    pub flags: String,
    pub rights: String,
    pub sid: String,
}

impl Ace {
    fn parse(body: &str) -> Option<Self> {
        let mut fields = body.split(';');
        let kind = fields.next()?.to_owned();
        let flags = fields.next()?.to_owned();
        let rights = fields.next()?.to_owned();
        // Object and inherited-object GUIDs, empty for a file-system ACE.
        fields.next()?;
        fields.next()?;
        let sid = fields.next()?.to_owned();
        Some(Self {
            kind,
            flags,
            rights,
            sid,
        })
    }

    /// `ID`: this entry came from the parent, not from this object.
    pub fn inherited(&self) -> bool {
        self.flags.contains("ID")
    }

    fn is_full_control(&self) -> bool {
        self.rights.eq_ignore_ascii_case(FULL_CONTROL_SDDL)
            || self.rights.eq_ignore_ascii_case(FULL_CONTROL_MASK)
    }
}

/// A DACL as `icacls /save` wrote it — the `D:` line, verbatim.
///
/// SDDL and not `icacls`' human listing on purpose: principal NAMES are
/// localized and the well-known ones differ per host, while SIDs and ACE flags
/// do not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Descriptor {
    dacl: String,
}

impl Descriptor {
    /// The `D:` line, for comparison and for the operator's own eyes.
    pub fn dacl(&self) -> &str {
        &self.dacl
    }

    /// `P`: no entry is inherited from the parent, now or later.
    pub fn protected(&self) -> bool {
        self.control_flags().contains('P')
    }

    fn control_flags(&self) -> &str {
        let body = self.dacl.strip_prefix("D:").unwrap_or("");
        match body.find('(') {
            Some(index) => &body[..index],
            None => body,
        }
    }

    pub fn aces(&self) -> Vec<Ace> {
        let mut entries = Vec::new();
        let mut rest = self.dacl.as_str();
        while let Some(start) = rest.find('(') {
            let Some(length) = rest[start..].find(')') else {
                break;
            };
            if let Some(ace) = Ace::parse(&rest[start + 1..start + length]) {
                entries.push(ace);
            }
            rest = &rest[start + length + 1..];
        }
        entries
    }

    /// Whether any principal other than `sid` is named at all.
    pub fn names_other_than(&self, sid: &str) -> bool {
        self.aces()
            .iter()
            .any(|ace| !ace.sid.eq_ignore_ascii_case(sid))
    }
}

/// The target state: protected, exactly one Allow entry, current user, full
/// control, `(OI)(CI)`, not inherited.
///
/// Every clause is a way the directory could still be readable by somebody
/// else, so none of them is optional.
pub fn is_owner_only(descriptor: &Descriptor, sid: &str) -> bool {
    if !descriptor.protected() {
        return false;
    }
    let entries = descriptor.aces();
    let [ace] = entries.as_slice() else {
        return false;
    };
    ace.kind.eq_ignore_ascii_case("A")
        && ace.flags.eq_ignore_ascii_case(DIRECTORY_INHERIT_SDDL)
        && ace.is_full_control()
        && ace.sid.eq_ignore_ascii_case(sid)
}

/// The current user's SID, read as a SID and not as a name: the grant is then
/// written as `*S-1-…`, which no locale and no renamed account can redirect.
pub fn current_user_sid() -> Result<String, AclError> {
    let mut command = SystemTool::Whoami.command().map_err(|_| AclError::SidUnavailable)?;
    command.args(["/user", "/fo", "csv", "/nh"]).stderr(Stdio::null());
    let output = output_hidden(&mut command).map_err(|_| AclError::SidUnavailable)?;
    if !output.status.success() {
        return Err(AclError::SidUnavailable);
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.rsplit(',').next())
        .map(|field| field.trim().trim_matches('"').trim())
        .find(|field| field.starts_with("S-1-"))
        .map(str::to_owned)
        .ok_or(AclError::SidUnavailable)
}

/// `<profile>/auth/private-acl-state` — under the directory that is already
/// owner-only, so the saved descriptors are no more readable than the
/// credentials beside them.
pub fn state_directory(user_data: &Path) -> PathBuf {
    user_data.join("auth").join(STATE_DIRECTORY)
}

/// The file holding the descriptor this module replaced for `name`.
pub fn saved_descriptor_path(user_data: &Path, name: &str) -> PathBuf {
    state_directory(user_data).join(format!("{name}.acl"))
}

/// The declared list for this profile: the fixed names, plus every existing
/// `codex-*-homes` directory. Sorted, so a report is stable.
pub fn declared_directories(user_data: &Path) -> Vec<String> {
    let mut names: Vec<String> = PRIVATE_PROFILE_DIRECTORIES
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    if let Ok(entries) = fs::read_dir(user_data) {
        for entry in entries.flatten() {
            // `file_type` does not follow a reparse point on Windows, so a
            // junction named `codex-x-homes` is not admitted as a directory.
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_codex_home_family(&name) && !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names.sort();
    names
}

fn is_codex_home_family(name: &str) -> bool {
    name.len() > CODEX_HOME_PREFIX.len() + CODEX_HOME_SUFFIX.len()
        && name.starts_with(CODEX_HOME_PREFIX)
        && name.ends_with(CODEX_HOME_SUFFIX)
}

/// Makes one declared profile directory owner-only, and proves it.
///
/// Idempotent: a directory that already reads back owner-only is left exactly
/// as it is — no `icacls` call, and above all no second save, which would
/// record the hardened descriptor as the one to go back to.
pub fn harden_directory(user_data: &Path, name: &str) -> Result<Outcome, AclError> {
    harden_directory_as(user_data, name, &current_user_sid())
}

/// [`harden_directory`] with the SID read once for a whole sweep. "Already
/// private" is read in-process ([`win32`]); `icacls` starts only for a change.
pub fn harden_directory_as(
    user_data: &Path,
    name: &str,
    sid: &Result<String, AclError>,
) -> Result<Outcome, AclError> {
    let directory = child_of(user_data, name)?;
    match fs::symlink_metadata(&directory) {
        // Absent is not a failure and not an invitation: the product creates
        // its own directories, and inventing one here would create it with the
        // wrong owner at the wrong moment.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Outcome::Absent),
        Err(_) => return Err(AclError::ReadFailed),
        Ok(metadata) => {
            if !metadata.is_dir() || metadata.file_attributes() & REPARSE_POINT != 0 {
                return Err(AclError::NotADirectory);
            }
        }
    }
    let sid = sid.clone()?;
    if win32::read_dacl(&directory).is_ok_and(|current| is_owner_only(&current, &sid))
        || is_owner_only(&read_descriptor(&directory)?, &sid)
    {
        return Ok(Outcome::AlreadyPrivate);
    }
    let saved = saved_descriptor_path(user_data, name);
    if !saved.exists() {
        if let Err(error) = save_descriptor(&directory, &saved) {
            // A partial save file would later be restored as if it were the
            // real previous descriptor.
            let _ = fs::remove_file(&saved);
            return Err(error);
        }
    }
    apply_owner_only(&directory, &sid)?;
    if is_owner_only(&read_descriptor(&directory)?, &sid) {
        Ok(Outcome::Hardened)
    } else {
        Err(AclError::VerifyFailed)
    }
}

/// Puts back the descriptor [`harden_directory`] replaced, and proves it.
///
/// Two ways back, because they are not interchangeable. A descriptor that was
/// wholly inherited is restored by re-enabling inheritance — writing those
/// entries back explicitly needs a privilege an ordinary user does not hold,
/// and `icacls /restore` answers "Not all privileges or groups referenced are
/// assigned to the caller". A descriptor that carried explicit entries is
/// restored from the saved file. Either way the result is read back and
/// compared against what was saved.
pub fn restore_directory(user_data: &Path, name: &str) -> Result<(), AclError> {
    let directory = child_of(user_data, name)?;
    if !fs::symlink_metadata(&directory)
        .map(|metadata| metadata.is_dir() && metadata.file_attributes() & REPARSE_POINT == 0)
        .unwrap_or(false)
    {
        return Err(AclError::NotADirectory);
    }
    let saved_path = saved_descriptor_path(user_data, name);
    if !saved_path.exists() {
        return Err(AclError::NotSaved);
    }
    let saved = parse_saved_descriptor(&saved_path)?;
    if !saved.protected() && saved.aces().iter().all(Ace::inherited) {
        let _ = icacls(&[directory.as_os_str(), OsStr::new("/reset")]);
    } else {
        // `/restore` matches the saved NAME under the directory it is given,
        // so it is run against the parent and touches that one child.
        let _ = icacls(&[
            user_data.as_os_str(),
            OsStr::new("/restore"),
            saved_path.as_os_str(),
        ]);
    }
    if read_descriptor(&directory)? != saved {
        return Err(AclError::RestoreFailed);
    }
    // The directory is back to inheriting: the next harden must save what is
    // there THEN, not this stale copy.
    let _ = fs::remove_file(&saved_path);
    Ok(())
}

/// `<user_data>/<name>`, where `name` is one plain component and nothing else.
fn child_of(user_data: &Path, name: &str) -> Result<PathBuf, AclError> {
    let mut components = Path::new(name).components();
    let Some(Component::Normal(single)) = components.next() else {
        return Err(AclError::NameInvalid);
    };
    if components.next().is_some() || single != OsStr::new(name) {
        return Err(AclError::NameInvalid);
    }
    Ok(user_data.join(name))
}

/// The directory's own DACL, read back from the object through a scratch save
/// file that is removed immediately.
///
/// The scratch file lives BESIDE the directory, in its parent, and not in the
/// OS temporary directory: with the authority's cleared environment that
/// directory is the Windows directory (see the module notes), and the read
/// failed there on every installed boot. The parent of a declared directory is
/// the profile root the product owns; the parent of a test directory is the
/// test's own scratch root. The file holds one SDDL line, never a secret.
pub fn read_descriptor(directory: &Path) -> Result<Descriptor, AclError> {
    let probe = directory.parent().unwrap_or(directory).join(format!(
        ".codevalanche-private-acl-{}-{}.probe",
        std::process::id(),
        rand::random::<u64>()
    ));
    let read = save_descriptor(directory, &probe).and_then(|()| parse_saved_descriptor(&probe));
    let _ = fs::remove_file(&probe);
    read.map_err(|_| AclError::ReadFailed)
}

/// `icacls <directory> /save <destination>` — the name pattern is the
/// directory itself, so exactly one object is stored and nothing recurses.
fn save_descriptor(directory: &Path, destination: &Path) -> Result<(), AclError> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|_| AclError::SaveFailed)?;
    }
    if icacls(&[
        directory.as_os_str(),
        OsStr::new("/save"),
        destination.as_os_str(),
    ]) {
        Ok(())
    } else {
        Err(AclError::SaveFailed)
    }
}

/// Reads a descriptor `icacls /save` wrote: UTF-16LE, the object name on one
/// line and its SDDL on the next.
pub fn parse_saved_descriptor(path: &Path) -> Result<Descriptor, AclError> {
    let bytes = fs::read(path).map_err(|_| AclError::ReadFailed)?;
    let text = decode_utf16le(&bytes).ok_or(AclError::ReadFailed)?;
    text.lines()
        .map(str::trim)
        // The line before it is the folder's path, which starts the same way on drive D.
        .find(|line| line.starts_with("D:") && !line[2..].starts_with(['\\', '/']))
        .map(|dacl| Descriptor {
            dacl: win32::expand_domain_aliases(dacl),
        })
        .ok_or(AclError::ReadFailed)
}

fn decode_utf16le(bytes: &[u8]) -> Option<String> {
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let mut units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    if units.first() == Some(&0xFEFF) {
        units.remove(0);
    }
    String::from_utf16(&units).ok()
}

/// Replaces the whole entry set, in-process. `icacls /inheritance:r /grant:r`
/// removes what is inherited and replaces this user's own entry, and leaves
/// every other principal's explicit one: a directory born under a parent with
/// nothing to inherit carries SYSTEM and Administrators as entries of its own,
/// and could then never read back as owner-only.
fn apply_owner_only(directory: &Path, sid: &str) -> Result<(), AclError> {
    win32::write_dacl(directory, &workspaces::owner_only_dacl(sid))
}

/// The system ACL tool path for diagnostics, with its executable name when
/// the OS path is unavailable. Launches require the absolute system path.
pub fn icacls_executable() -> PathBuf {
    SystemTool::Icacls.executable().unwrap_or_else(|_| PathBuf::from("icacls.exe"))
}

fn icacls(arguments: &[&OsStr]) -> bool {
    let Ok(mut command) = SystemTool::Icacls.command() else {
        return false;
    };
    command
        .args(arguments)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    status_hidden(&mut command).is_ok_and(|status| status.success())
}

/// `icacls <path>` as the operator reads it. Diagnostics and tests only: the
/// decisions above are taken on SDDL, which is not localized.
pub fn icacls_listing(path: &Path) -> Option<String> {
    let mut command = SystemTool::Icacls.command().ok()?;
    command.arg(path).stderr(Stdio::null());
    let output = output_hidden(&mut command).ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
mod coverage_tests;

#[cfg(test)]
#[path = "profile_acl_tests.rs"]
mod tests;
