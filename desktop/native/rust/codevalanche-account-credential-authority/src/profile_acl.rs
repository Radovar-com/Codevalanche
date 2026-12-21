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
    /// `icacls` refused the change.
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
    /// A `D:` line as Windows wrote it, with the accounts of this machine's own
    /// domain spelled as SIDs. SDDL abbreviates some of them (the built-in
    /// Administrator is `LA`), and every check here compares an entry with the
    /// `S-1-…` SID the process runs as; universal aliases such as `BU` stay.
    fn from_system(dacl: String) -> Self {
        let mut expanded = String::with_capacity(dacl.len());
        let mut rest = dacl.as_str();
        while let Some(start) = rest.find('(') {
            let Some(length) = rest[start..].find(')') else {
                break;
            };
            let body = &rest[start + 1..start + length];
            let (head, alias) = body.rsplit_once(';').unwrap_or(("", body));
            let literal = (alias.len() == 2 && alias.bytes().all(|b| b.is_ascii_uppercase()))
                .then(|| win32::literal_sid(alias))
                .flatten()
                .filter(|sid| sid.starts_with("S-1-5-21-"));
            expanded.push_str(&rest[..start + 1]);
            match literal {
                Some(sid) => {
                    expanded.push_str(head);
                    expanded.push(';');
                    expanded.push_str(&sid);
                }
                None => expanded.push_str(body),
            }
            expanded.push(')');
            rest = &rest[start + length + 1..];
        }
        expanded.push_str(rest);
        Self { dacl: expanded }
    }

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
        .find(|line| line.starts_with("D:"))
        .map(|dacl| Descriptor::from_system(dacl.to_owned()))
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

fn apply_owner_only(directory: &Path, sid: &str) -> Result<(), AclError> {
    let grant = format!("*{sid}:(OI)(CI)(F)");
    if icacls(&[
        directory.as_os_str(),
        OsStr::new("/inheritance:r"),
        OsStr::new("/grant:r"),
        OsStr::new(grant.as_str()),
    ]) {
        Ok(())
    } else {
        Err(AclError::ApplyFailed)
    }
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
mod alias_tests;

#[cfg(test)]
mod tests {
    use super::*;

    /// Everyone. Always resolvable, never this user, and it is granted an
    /// INHERITABLE read on the synthetic profile root so the child directories
    /// have something to lose — the stand-in for `CodexSandboxUsers` on a host
    /// that does not have the Codex sandbox installed.
    const FOREIGN_SID: &str = "S-1-1-0";
    /// The two spellings `icacls /save` uses for it: the well-known SDDL alias
    /// and the literal SID. Which one appears is not ours to choose.
    const FOREIGN_SPELLINGS: [&str; 2] = ["WD", FOREIGN_SID];

    /// Whether the foreign principal is named in this descriptor at all.
    fn names_foreign(descriptor: &Descriptor) -> bool {
        descriptor.aces().iter().any(|ace| {
            FOREIGN_SPELLINGS
                .iter()
                .any(|spelling| ace.sid.eq_ignore_ascii_case(spelling))
        })
    }

    struct Scratch(PathBuf);

    impl Scratch {
        /// A synthetic profile root under the OS temporary directory. Nothing
        /// in these tests reads or writes the real profile.
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "codevalanche-profile-acl-{label}-{}-{}",
                std::process::id(),
                rand::random::<u64>()
            ));
            fs::create_dir_all(&path).expect("synthetic profile root");
            // The inheritable foreign entry every child then inherits.
            assert!(
                icacls(&[
                    path.as_os_str(),
                    OsStr::new("/grant"),
                    OsStr::new(&format!("*{FOREIGN_SID}:(OI)(CI)(RX)")),
                ]),
                "could not seed the synthetic profile with an inheritable entry",
            );
            Self(path)
        }

        fn directory(&self, name: &str) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(&path).expect("synthetic profile directory");
            path
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const CLEARED_ENVIRONMENT_CHILD_VARIABLE: &str = "CODEVALANCHE_ACL_CLEARED_ENVIRONMENT_CHILD";
    const CLEARED_ENVIRONMENT_CHILD_MARKER: &str = "descriptor-read-without-environment";

    /// The authority runs with a cleared environment: no `PATH`, no
    /// `TMP`/`TEMP`. This re-runs the test binary that way, on one child test,
    /// and requires the descriptor read to succeed there. Before the scratch
    /// file moved beside the directory, the read went to the Windows directory
    /// and failed, which is what the installed shell logged on every boot.
    #[test]
    fn reads_a_descriptor_with_a_cleared_environment() {
        let scratch = Scratch::new("cleared-environment");
        let directory = scratch.directory("agent-events-v2");
        let status = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .env_clear()
            .env(CLEARED_ENVIRONMENT_CHILD_VARIABLE, &directory)
            .args([
                "--exact",
                "profile_acl::tests::cleared_environment_child",
                "--nocapture",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("child test process");
        assert!(
            status.success(),
            "the descriptor could not be read from a process without an environment"
        );
        assert!(
            directory.join(CLEARED_ENVIRONMENT_CHILD_MARKER).is_file(),
            "the child did not perform the read"
        );
    }

    /// The child half of the test above. Without the parent's variable it does
    /// nothing, so a normal run passes it trivially.
    #[test]
    fn cleared_environment_child() {
        let Some(directory) = std::env::var_os(CLEARED_ENVIRONMENT_CHILD_VARIABLE) else {
            return;
        };
        assert!(std::env::var_os("PATH").is_none(), "the parent did not clear the environment");
        let directory = PathBuf::from(directory);
        let descriptor = read_descriptor(&directory).expect("descriptor without an environment");
        assert!(descriptor.dacl.starts_with("D:"), "not a DACL: {}", descriptor.dacl);
        assert!(icacls_executable().is_absolute());
        fs::write(directory.join(CLEARED_ENVIRONMENT_CHILD_MARKER), descriptor.dacl)
            .expect("marker");
    }

    #[test]
    fn icacls_is_addressed_in_the_system_directory() {
        let executable = icacls_executable();
        assert!(executable.is_absolute(), "{}", executable.display());
        assert!(executable.is_file(), "{}", executable.display());
        assert!(executable
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("icacls.exe")));
    }

    /// Whether this host has the Codex sandbox group at all. When it does, the
    /// inherited entry is in the "before" listing and its removal is asserted
    /// directly; when it does not, the Everyone stand-in carries the same
    /// proof and the test says which case it ran.
    fn sandbox_group_in(listing: &str) -> bool {
        listing.contains("CodexSandboxUsers")
    }

    #[test]
    fn a_hardened_directory_names_only_this_user_and_inherits_nothing() {
        let scratch = Scratch::new("hardened");
        let directory = scratch.directory("bridge-tls");
        let sid = current_user_sid().expect("current user sid");

        let before = read_descriptor(&directory).expect("descriptor before");
        let before_listing = icacls_listing(&directory).expect("listing before");
        assert!(
            names_foreign(&before),
            "the synthetic profile did not inherit the foreign entry: {before:?}",
        );
        assert!(
            before.aces().iter().any(Ace::inherited),
            "nothing was inherited before hardening: {before:?}",
        );
        let sandbox_account_present = sandbox_group_in(&before_listing);
        println!(
            "profile-acl test host: CodexSandboxUsers {}",
            if sandbox_account_present {
                "PRESENT in the inherited DACL; its removal is asserted directly"
            } else {
                "ABSENT on this host; the inheritance break and the entry set are \
                 proven through the Everyone stand-in instead"
            }
        );

        assert_eq!(
            harden_directory(&scratch.0, "bridge-tls"),
            Ok(Outcome::Hardened),
            "sid {sid}; descriptor after: {:?}; listing after: {:?}",
            read_descriptor(&directory),
            icacls_listing(&directory),
        );

        // (a) The operator's own view: no sandbox entry, nothing inherited.
        let listing = icacls_listing(&directory).expect("listing after");
        assert!(
            !listing.contains("CodexSandboxUsers"),
            "the sandbox account survived hardening: {listing}",
        );
        assert!(
            !listing.contains("(I)"),
            "an inherited entry survived hardening: {listing}",
        );
        if sandbox_account_present {
            assert!(
                sandbox_group_in(&before_listing) && !sandbox_group_in(&listing),
                "the sandbox account was present before and must be gone after",
            );
        }

        // The same claim on the descriptor itself, where nothing is localized.
        let after = read_descriptor(&directory).expect("descriptor after");
        assert!(after.protected(), "the DACL is not protected: {after:?}");
        assert!(
            !after.names_other_than(&sid),
            "another principal is still named: {after:?}",
        );
        assert!(
            !after.aces().iter().any(Ace::inherited),
            "an inherited entry survived: {after:?}",
        );
        assert!(
            is_owner_only(&after, &sid),
            "the entry set is not the owner-only one: {after:?}",
        );
    }

    #[test]
    fn hardening_propagates_to_what_is_already_inside_the_directory() {
        let scratch = Scratch::new("subtree");
        let directory = scratch.directory("mobile-bridge");
        let inner = directory.join("devices");
        fs::create_dir_all(&inner).expect("inner directory");
        assert!(
            names_foreign(&read_descriptor(&inner).expect("inner before")),
            "the inner directory did not inherit the foreign entry",
        );

        assert_eq!(
            harden_directory(&scratch.0, "mobile-bridge"),
            Ok(Outcome::Hardened)
        );

        let inner_after = read_descriptor(&inner).expect("inner after");
        assert!(
            !names_foreign(&inner_after),
            "content written before the change kept the foreign entry: {inner_after:?}",
        );
    }

    #[test]
    fn re_applying_changes_nothing_and_keeps_the_first_saved_descriptor() {
        let scratch = Scratch::new("idempotent");
        let directory = scratch.directory("codevalanche-engine");
        let original = read_descriptor(&directory).expect("descriptor before");

        assert_eq!(
            harden_directory(&scratch.0, "codevalanche-engine"),
            Ok(Outcome::Hardened)
        );
        let first = read_descriptor(&directory).expect("descriptor after first");
        let saved_path = saved_descriptor_path(&scratch.0, "codevalanche-engine");
        let saved_after_first = fs::read(&saved_path).expect("saved descriptor");

        // (b) Second call: already private, so nothing is written at all.
        assert_eq!(
            harden_directory(&scratch.0, "codevalanche-engine"),
            Ok(Outcome::AlreadyPrivate)
        );
        assert_eq!(
            read_descriptor(&directory).expect("descriptor after second"),
            first,
            "a second apply changed the descriptor",
        );
        assert_eq!(
            fs::read(&saved_path).expect("saved descriptor after second"),
            saved_after_first,
            "the second apply overwrote the saved descriptor",
        );
        assert_eq!(
            parse_saved_descriptor(&saved_path).expect("saved descriptor parses"),
            original,
            "what was saved is not the descriptor that was replaced",
        );
    }

    #[test]
    fn restoring_brings_back_the_descriptor_that_was_replaced() {
        let scratch = Scratch::new("restore");
        let directory = scratch.directory("agent-events-v2");
        let original = read_descriptor(&directory).expect("descriptor before");
        assert!(
            names_foreign(&original),
            "nothing to restore: the foreign entry was not there to begin with",
        );

        assert_eq!(
            harden_directory(&scratch.0, "agent-events-v2"),
            Ok(Outcome::Hardened)
        );
        assert_ne!(
            read_descriptor(&directory).expect("descriptor hardened"),
            original
        );

        // (c) The original entry set, exactly.
        assert_eq!(restore_directory(&scratch.0, "agent-events-v2"), Ok(()));
        assert_eq!(
            read_descriptor(&directory).expect("descriptor restored"),
            original,
            "the restored descriptor is not the one that was replaced",
        );
        assert!(
            !saved_descriptor_path(&scratch.0, "agent-events-v2").exists(),
            "a stale saved descriptor survived the restore",
        );
        assert_eq!(
            restore_directory(&scratch.0, "agent-events-v2"),
            Err(AclError::NotSaved),
            "a second restore must not claim to have undone anything",
        );
    }

    #[test]
    fn an_absent_directory_is_not_created_and_its_parent_is_not_touched() {
        let scratch = Scratch::new("absent");
        let parent_before = read_descriptor(&scratch.0).expect("parent before");

        // (d) Every declared name is absent in this profile.
        for name in PRIVATE_PROFILE_DIRECTORIES {
            assert_eq!(
                harden_directory(&scratch.0, name),
                Ok(Outcome::Absent),
                "{name} was not reported absent",
            );
            assert!(
                !scratch.0.join(name).exists(),
                "{name} was created by a call that should have done nothing",
            );
        }
        assert_eq!(
            read_descriptor(&scratch.0).expect("parent after"),
            parent_before,
            "the profile root's own descriptor changed",
        );
        assert!(
            !state_directory(&scratch.0).exists(),
            "the state directory was created although nothing was saved",
        );
        assert!(
            !scratch.0.join("auth").exists(),
            "auth was created although nothing was saved",
        );
    }

    #[test]
    fn the_profile_root_itself_is_never_hardened() {
        let scratch = Scratch::new("root");
        scratch.directory("bridge-tls");
        scratch.directory("codex-local-homes");
        let root_before = read_descriptor(&scratch.0).expect("root before");

        let report = harden_profile_directories(&scratch.0);
        assert!(
            report
                .iter()
                .any(|(name, outcome)| name == "bridge-tls" && outcome == &Ok(Outcome::Hardened)),
            "the sweep did not harden the directory that exists: {report:?}",
        );

        let root_after = read_descriptor(&scratch.0).expect("root after");
        assert_eq!(
            root_after, root_before,
            "the sweep changed the profile root's own descriptor",
        );
        assert!(
            names_foreign(&root_after),
            "the profile root lost an entry the user's other software relies on",
        );
    }

    #[test]
    fn every_codex_home_family_directory_is_declared_and_nothing_else_is() {
        let scratch = Scratch::new("codex-homes");
        scratch.directory("codex-local-homes");
        scratch.directory("codex-api-key-homes");
        scratch.directory("codex-account-profiles");
        scratch.directory("codex-unrelated");
        scratch.directory("other-homes");
        fs::write(scratch.0.join("codex-threads.json"), b"{}").expect("unrelated file");

        let declared = declared_directories(&scratch.0);
        for expected in [
            "agent-events-v2",
            "bridge-tls",
            "codevalanche-engine",
            "codex-api-key-homes",
            "codex-account-profiles",
            "codex-local-homes",
            "mobile-bridge",
            "pty-transcripts",
        ] {
            assert!(
                declared.iter().any(|name| name == expected),
                "{expected} is not declared: {declared:?}",
            );
        }
        for unexpected in ["codex-unrelated", "other-homes", "codex-threads.json"] {
            assert!(
                !declared.iter().any(|name| name == unexpected),
                "{unexpected} must not be declared: {declared:?}",
            );
        }
        let report = harden_profile_directories(&scratch.0);
        for family in ["codex-local-homes", "codex-api-key-homes", "codex-account-profiles"] {
            assert!(
                report
                    .iter()
                    .any(|(name, outcome)| name == family && outcome == &Ok(Outcome::Hardened)),
                "{family} was not hardened: {report:?}",
            );
            let listing = icacls_listing(&scratch.0.join(family)).expect("listing");
            assert!(!listing.contains("CodexSandboxUsers"), "{listing}");
            assert!(!listing.contains("(I)"), "{listing}");
        }
    }

    #[test]
    fn a_name_that_leaves_the_profile_is_refused_before_anything_is_read() {
        let scratch = Scratch::new("escape");
        for name in [
            "..",
            "../auth",
            r"..\auth",
            r"C:\Windows",
            "bridge-tls/keys",
            "",
        ] {
            assert_eq!(
                harden_directory(&scratch.0, name),
                Err(AclError::NameInvalid),
                "{name} was not refused",
            );
        }
    }

    #[test]
    fn a_file_or_a_reparse_point_standing_in_for_a_directory_is_refused() {
        let scratch = Scratch::new("not-a-directory");
        fs::write(scratch.0.join("bridge-tls"), b"not a directory").expect("decoy file");
        assert_eq!(
            harden_directory(&scratch.0, "bridge-tls"),
            Err(AclError::NotADirectory),
        );
    }

    #[test]
    fn the_report_names_every_declared_directory_and_its_outcome() {
        let scratch = Scratch::new("report");
        scratch.directory("bridge-tls");
        let response = harden_response(&scratch.0);
        assert!(response.ok);
        assert_eq!(response.data["allPrivate"], serde_json::json!(true));
        let directories = response.data["directories"]
            .as_array()
            .expect("directories array")
            .clone();
        assert_eq!(directories.len(), declared_directories(&scratch.0).len());
        assert!(directories.iter().any(|entry| {
            entry["name"] == serde_json::json!("bridge-tls")
                && entry["outcome"] == serde_json::json!("hardened")
        }));
        assert!(directories.iter().any(|entry| {
            entry["name"] == serde_json::json!("mobile-bridge")
                && entry["outcome"] == serde_json::json!("absent")
        }));
    }

    #[test]
    fn the_owner_only_shape_rejects_every_way_a_directory_stays_shared() {
        let sid = "S-1-5-21-1-2-3-1001";
        let private = Descriptor {
            dacl: format!("D:PAI(A;OICI;FA;;;{sid})"),
        };
        assert!(is_owner_only(&private, sid));

        for shared in [
            // Not protected: the parent can put entries back at any moment.
            format!("D:AI(A;OICI;FA;;;{sid})"),
            // A second principal.
            format!("D:PAI(A;OICI;FA;;;{sid})(A;OICI;0x1200a9;;;S-1-1-0)"),
            // Somebody else's directory.
            "D:PAI(A;OICI;FA;;;S-1-1-0)".to_owned(),
            // Read instead of full control.
            format!("D:PAI(A;OICI;0x1200a9;;;{sid})"),
            // Inherit-only: the entry does not apply to the directory itself.
            format!("D:PAI(A;OICIIO;FA;;;{sid})"),
            // Still inherited, so still tied to the parent's entry set.
            format!("D:PAI(A;OICIID;FA;;;{sid})"),
            // No entry at all is a different object than the one asked for.
            "D:PAI".to_owned(),
        ] {
            assert!(
                !is_owner_only(
                    &Descriptor {
                        dacl: shared.clone()
                    },
                    sid
                ),
                "{shared} was accepted as owner-only",
            );
        }
    }
}
