//! Workspace metadata in the app's own project store: owner-only, while the
//! Codex sandbox keeps its working tree and the copies it is told to read.
//!
//! ## The layout, and why the store itself is never touched
//!
//! `<profile>/.creator-workspaces/<tenant>/<workspace>/` (`bootstrap.rs`, the
//! default `CODEVALANCHE_WORKSPACE_ROOT`). For a project Codevalanche made,
//! that directory IS the project: its files, `.git`, `.codex-run`, and beside
//! them `.creator`, the app's metadata — conversations, composer drafts,
//! prompt queues, snapshots, uploads. For a project the person adopted it is a
//! sidecar holding only `.creator`; the project's files live in the person's
//! own folder, which nothing here reads, names or changes. A sandboxed Codex
//! command runs IN the working tree (Codex grants its sandbox Modify on that
//! root for a workspace-write run), so the store, the tenant and the workspace
//! directory keep every entry they have. Only `.creator` becomes owner-only.
//! A store moved elsewhere by `CODEVALANCHE_WORKSPACE_ROOT`, or reached through
//! a junction, is not the app's data directory and is not looked at.
//!
//! ## The one thing under `.creator` the sandbox must still read
//!
//! `.creator/chat-attachments/native/<run>/` holds the per-run copies of the
//! files a person attached (`codevalancheDesktopNativeAttachments.ts`). Codex
//! is told each document's path and reads it with its own tool, a sandboxed
//! shell. That directory gets an explicit, protected DACL computed from the
//! workspace root's: the principals the working tree admits, capped at read
//! and execute for everybody but the owner. It is recomputed every sweep, so a
//! sandbox installed after the first sweep is admitted at the next one; and it
//! is created when absent, so the first copy written after the sweep does not
//! inherit owner-only from `.creator`. It is written BEFORE `.creator` is
//! changed, and a workspace whose copies cannot be kept readable keeps its
//! metadata as it was: losing an attachment is the failure the product
//! forbids. The uploads themselves (`cab_*`, `index.json`) become private.
//!
//! ## Cost
//!
//! A sweep with nothing to do is three in-process DACL reads per workspace and
//! no process at all. Writes happen only for a workspace that is not private
//! yet or whose copies' entries went stale. After [`SWEEP_BUDGET`] further
//! writes wait for the next boot and are reported `deferred`, so the authority
//! answers well inside the shell's 15 s request deadline.

use super::{is_owner_only, parse_saved_descriptor, state_directory, win32, Ace, AclError, Descriptor};
use serde_json::{json, Value};
use std::fs;
use std::io;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{GENERIC_ALL, GENERIC_EXECUTE, GENERIC_READ, GENERIC_WRITE};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ALL_ACCESS, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
};

/// The project store under the profile (`bootstrap.rs`).
pub const WORKSPACE_STORE: &str = ".creator-workspaces";
/// `CODEVALANCHE_WORKSPACE_INTERNAL_ROOT` (`workspaceInternalMetadataPath.ts`).
pub const METADATA: &str = ".creator";
/// `NATIVE_ATTACHMENTS_RELATIVE_ROOT` below `.creator`
/// (`codevalancheDesktopNativeAttachments.ts`).
pub const READ_COPIES: [&str; 2] = ["chat-attachments", "native"];
/// How long a sweep may keep starting writes.
pub const SWEEP_BUDGET: Duration = Duration::from_secs(8);

/// Under `auth/private-acl-state`, beside the declared directories' saves.
const STATE: &str = "workspace-metadata";
const REPARSE_POINT: u32 = 0x400;
const READ_AND_EXECUTE: u32 = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | GENERIC_READ | GENERIC_EXECUTE;
const MAX_REPORTED_FAILURES: usize = 5;

/// One workspace's `.creator`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Metadata {
    pub tenant: String,
    pub workspace: String,
    pub path: PathBuf,
}

impl Metadata {
    /// The profile-relative path a report names.
    pub fn label(&self) -> String {
        format!("{WORKSPACE_STORE}/{}/{}/{METADATA}", self.tenant, self.workspace)
    }

    /// The working tree (or sidecar) `.creator` sits in.
    fn working_root(&self) -> &Path {
        self.path.parent().unwrap_or(&self.path)
    }

    pub fn read_copies(&self) -> PathBuf {
        READ_COPIES.iter().fold(self.path.clone(), |path, name| path.join(name))
    }

    fn saved_path(&self, user_data: &Path) -> PathBuf {
        state_directory(user_data)
            .join(STATE)
            .join(&self.tenant)
            .join(format!("{}.acl", self.workspace))
    }
}

pub(super) fn real_directory(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.is_dir() && metadata.file_attributes() & REPARSE_POINT == 0)
        .unwrap_or(false)
}

pub(super) fn real_subdirectories(path: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = fs::read_dir(path) else {
        return Vec::new();
    };
    let mut found: Vec<(String, PathBuf)> = entries
        .flatten()
        .map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry.path()))
        .filter(|(_, path)| real_directory(path))
        .collect();
    found.sort();
    found
}

/// Every `<store>/<tenant>/<workspace>/.creator` that is a real directory.
/// Nothing is followed: a junction at any of the four levels is skipped.
pub fn metadata_directories(user_data: &Path) -> Vec<Metadata> {
    let store = user_data.join(WORKSPACE_STORE);
    if !real_directory(&store) {
        return Vec::new();
    }
    let mut found = Vec::new();
    for (tenant, tenant_path) in real_subdirectories(&store) {
        for (workspace, workspace_path) in real_subdirectories(&tenant_path) {
            let path = workspace_path.join(METADATA);
            if real_directory(&path) {
                found.push(Metadata { tenant: tenant.clone(), workspace, path });
            }
        }
    }
    found
}

/// The access mask an SDDL rights field spells: hex, or file and generic
/// aliases. `None` for anything else, which is then never copied or compared
/// as if it were understood.
pub fn rights_mask(rights: &str) -> Option<u32> {
    if let Some(hex) = rights.strip_prefix("0x").or_else(|| rights.strip_prefix("0X")) {
        return u32::from_str_radix(hex, 16).ok();
    }
    if rights.is_empty() || rights.len() % 2 != 0 {
        return None;
    }
    let mut mask = 0u32;
    for alias in rights.as_bytes().chunks(2) {
        mask |= match alias {
            b"FA" => FILE_ALL_ACCESS,
            b"FR" => FILE_GENERIC_READ,
            b"FW" => FILE_GENERIC_WRITE,
            b"FX" => FILE_GENERIC_EXECUTE,
            b"GA" => GENERIC_ALL,
            b"GR" => GENERIC_READ,
            b"GW" => GENERIC_WRITE,
            b"GX" => GENERIC_EXECUTE,
            b"SD" => 0x0001_0000,
            b"RC" => 0x0002_0000,
            b"WD" => 0x0004_0000,
            b"WO" => 0x0008_0000,
            _ => return None,
        };
    }
    Some(mask)
}

/// Windows splits an inheritable generic ACE on a directory into an
/// effective file mask and an inherit-only generic ACE. Emit the file mask
/// directly so strict read-back verification also works on data volumes.
fn file_access_mask(mut mask: u32) -> u32 {
    for (generic, specific) in [
        (GENERIC_READ, FILE_GENERIC_READ),
        (GENERIC_EXECUTE, FILE_GENERIC_EXECUTE),
        (GENERIC_WRITE, FILE_GENERIC_WRITE),
        (GENERIC_ALL, FILE_ALL_ACCESS),
    ] {
        if mask & generic != 0 {
            mask = (mask & !generic) | specific;
        }
    }
    mask
}

fn flag_tokens(flags: &str) -> Vec<String> {
    flags
        .as_bytes()
        .chunks(2)
        .map(|token| String::from_utf8_lossy(token).to_ascii_uppercase())
        .collect()
}

/// The DACL the read copies get: protected, the owner with full control, and
/// every principal a directory below `root` inherits from it — capped at read
/// and execute. Deny entries are kept whole. `CREATOR OWNER`, `CREATOR GROUP`
/// and `OWNER RIGHTS` are placeholders, not principals, and are not copied.
/// One entry per principal and kind: Windows merges duplicates on write (an
/// inherited read beside Codex's explicit Modify on the same group), and the
/// read-back must match what was asked for.
pub fn read_copies_dacl(root: &Descriptor, sid: &str) -> String {
    let mut entries: Vec<(bool, String, u32)> = Vec::new();
    for ace in root.aces() {
        let flags = flag_tokens(&ace.flags);
        let reaches_files_below = flags.iter().any(|flag| flag == "OI")
            && flags.iter().any(|flag| flag == "CI")
            && !flags.iter().any(|flag| flag == "NP");
        let placeholder = ["CO", "CG", "OW"].iter().any(|alias| ace.sid.eq_ignore_ascii_case(alias));
        let Some(mask) = rights_mask(&ace.rights) else {
            continue;
        };
        if !reaches_files_below || placeholder || ace.sid.eq_ignore_ascii_case(sid) {
            continue;
        }
        let deny = ace.kind.eq_ignore_ascii_case("D");
        // Cap before mapping: generic write/all must never become new grants.
        let mask = file_access_mask(if deny { mask } else { mask & READ_AND_EXECUTE });
        if !(deny || ace.kind.eq_ignore_ascii_case("A")) || mask == 0 {
            continue;
        }
        match entries.iter_mut().find(|(kind, known, _)| *kind == deny && known.eq_ignore_ascii_case(&ace.sid)) {
            Some((_, _, merged)) => *merged |= mask,
            None => entries.push((deny, ace.sid.clone(), mask)),
        }
    }
    let spell = |deny: bool| -> String {
        entries
            .iter()
            .filter(|(kind, _, _)| *kind == deny)
            .map(|(_, principal, mask)| format!("({};OICI;0x{mask:x};;;{principal})", if deny { "D" } else { "A" }))
            .collect()
    };
    format!("D:P{}(A;OICI;FA;;;{sid}){}", spell(true), spell(false))
}

type Entry = (String, Vec<String>, u32, String);

fn normalized(descriptor: &Descriptor) -> Option<(bool, Vec<Entry>)> {
    let mut entries = Vec::new();
    for ace in descriptor.aces() {
        let mut flags: Vec<String> = flag_tokens(&ace.flags).into_iter().filter(|flag| flag != "ID").collect();
        flags.sort();
        entries.push((
            ace.kind.to_ascii_uppercase(),
            flags,
            rights_mask(&ace.rights)?,
            ace.sid.to_ascii_uppercase(),
        ));
    }
    entries.sort();
    Some((descriptor.protected(), entries))
}

/// The same protection and the same entries, however each was spelled
/// (`FA` or `0x1f01ff`, in any order, inherited or not).
pub fn same_access(left: &Descriptor, right: &Descriptor) -> bool {
    matches!((normalized(left), normalized(right)), (Some(a), Some(b)) if a == b)
}

pub(super) fn owner_only_dacl(sid: &str) -> String {
    format!("D:P(A;OICI;FA;;;{sid})")
}

/// What a sweep did to one workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetadataOutcome {
    Hardened,
    AlreadyPrivate,
    /// The budget was spent before a needed write; nothing was changed.
    Deferred,
}

/// One workspace: the read copies first, then `.creator`. Returns whether the
/// copies' DACL was written as well.
pub fn harden_metadata(
    user_data: &Path,
    metadata: &Metadata,
    sid: &str,
    deadline: Instant,
) -> Result<(MetadataOutcome, bool), AclError> {
    let Some(copies_written) = keep_read_copies_readable(metadata, sid, deadline)? else {
        return Ok((MetadataOutcome::Deferred, false));
    };
    let current = win32::read_dacl(&metadata.path)?;
    if is_owner_only(&current, sid) {
        return Ok((MetadataOutcome::AlreadyPrivate, copies_written));
    }
    if Instant::now() >= deadline {
        return Ok((MetadataOutcome::Deferred, copies_written));
    }
    // The usual previous DACL is wholly inherited, and going back to it is
    // re-enabling inheritance, which needs nothing saved. Anything else is
    // saved first, once, so the restore can put it back.
    if current.protected() || !current.aces().iter().all(Ace::inherited) {
        let saved = metadata.saved_path(user_data);
        if !saved.exists() {
            write_saved_descriptor(&saved, &metadata.path, &current)?;
        }
    }
    win32::write_dacl(&metadata.path, &owner_only_dacl(sid))?;
    if is_owner_only(&win32::read_dacl(&metadata.path)?, sid) {
        Ok((MetadataOutcome::Hardened, copies_written))
    } else {
        Err(AclError::VerifyFailed)
    }
}

/// `Some(true)`: the copies' DACL was written; `Some(false)`: it was already
/// right; `None`: it needs writing and the budget is spent.
fn keep_read_copies_readable(
    metadata: &Metadata,
    sid: &str,
    deadline: Instant,
) -> Result<Option<bool>, AclError> {
    let desired = Descriptor {
        dacl: read_copies_dacl(&win32::read_dacl(metadata.working_root())?, sid),
    };
    let copies = metadata.read_copies();
    if real_directory(&copies)
        && win32::read_dacl(&copies).is_ok_and(|current| same_access(&current, &desired))
    {
        return Ok(Some(false));
    }
    if Instant::now() >= deadline {
        return Ok(None);
    }
    create_read_copies_directory(&metadata.path)?;
    win32::write_dacl(&copies, &desired.dacl)?;
    if same_access(&win32::read_dacl(&copies)?, &desired) {
        Ok(Some(true))
    } else {
        Err(AclError::VerifyFailed)
    }
}

/// `chat-attachments/native` under a verified `.creator`, one level at a time,
/// refusing anything at either name that is not a real directory.
fn create_read_copies_directory(metadata: &Path) -> Result<(), AclError> {
    let mut path = metadata.to_path_buf();
    for name in READ_COPIES {
        path.push(name);
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(AclError::ApplyFailed),
        }
        if !real_directory(&path) {
            return Err(AclError::NotADirectory);
        }
    }
    Ok(())
}

/// The format `icacls /save` writes (UTF-16LE: the name, then the `D:` line),
/// so [`parse_saved_descriptor`] reads both kinds of save.
pub(super) fn write_saved_descriptor(saved: &Path, directory: &Path, descriptor: &Descriptor) -> Result<(), AclError> {
    let parent = saved.parent().ok_or(AclError::SaveFailed)?;
    fs::create_dir_all(parent).map_err(|_| AclError::SaveFailed)?;
    let text = format!("{}\r\n{}\r\n", directory.display(), descriptor.dacl());
    let mut bytes = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    codevalanche_fs_journal::atomic::replace_file(saved, &bytes).map_err(|_| {
        let _ = fs::remove_file(saved);
        AclError::SaveFailed
    })
}

/// The counts the shell logs, and at most a few named failures.
#[derive(Debug, Default)]
pub struct MetadataReport {
    pub workspaces: usize,
    pub hardened: usize,
    pub already_private: usize,
    pub read_copies_written: usize,
    pub deferred: usize,
    pub failures: Vec<(String, &'static str)>,
}

impl MetadataReport {
    pub fn all_private(&self) -> bool {
        self.deferred == 0 && self.failures.is_empty()
    }

    pub fn to_json(&self) -> Value {
        json!({
            "workspaces": self.workspaces,
            "hardened": self.hardened,
            "alreadyPrivate": self.already_private,
            "readCopiesWritten": self.read_copies_written,
            "deferred": self.deferred,
            "failed": self.failures.len(),
            "failures": failure_list(&self.failures),
        })
    }
}

fn failure_list(failures: &[(String, &'static str)]) -> Vec<Value> {
    failures
        .iter()
        .take(MAX_REPORTED_FAILURES)
        .map(|(path, error)| json!({ "path": path, "error": error }))
        .collect()
}

/// Every workspace of the profile, in order.
pub fn harden_all(user_data: &Path, sid: &Result<String, AclError>, deadline: Instant) -> MetadataReport {
    let mut report = MetadataReport::default();
    for metadata in metadata_directories(user_data) {
        report.workspaces += 1;
        match sid.clone().and_then(|sid| harden_metadata(user_data, &metadata, &sid, deadline)) {
            Ok((state, copies_written)) => {
                report.read_copies_written += usize::from(copies_written);
                match state {
                    MetadataOutcome::Hardened => report.hardened += 1,
                    MetadataOutcome::AlreadyPrivate => report.already_private += 1,
                    MetadataOutcome::Deferred => report.deferred += 1,
                }
            }
            Err(error) => report.failures.push((metadata.label(), error.code())),
        }
    }
    report
}

/// The explicit half of a DACL, with its protection: what a restore writes.
pub(super) fn explicit_part(descriptor: &Descriptor) -> String {
    let control = if descriptor.protected() { "P" } else { "" };
    let entries: String = descriptor
        .aces()
        .iter()
        .filter(|ace| !ace.inherited())
        .map(|ace| format!("({};{};{};;;{})", ace.kind, ace.flags, ace.rights, ace.sid))
        .collect();
    format!("D:{control}{entries}")
}

/// The owner's way back for one workspace: `.creator` to what was saved, or to
/// plain inheritance; the read copies to plain inheritance. `Ok(false)` when
/// there was nothing to undo.
pub fn restore_metadata(
    user_data: &Path,
    metadata: &Metadata,
    sid: &Result<String, AclError>,
) -> Result<bool, AclError> {
    let mut changed = false;
    let saved_path = metadata.saved_path(user_data);
    if saved_path.exists() {
        let saved = parse_saved_descriptor(&saved_path)?;
        win32::write_dacl(&metadata.path, &explicit_part(&saved))?;
        let now = win32::read_dacl(&metadata.path)?;
        let wanted = Descriptor { dacl: explicit_part(&saved) };
        if !same_access(&Descriptor { dacl: explicit_part(&now) }, &wanted) {
            return Err(AclError::RestoreFailed);
        }
        let _ = fs::remove_file(&saved_path);
        changed = true;
    } else if is_owner_only(&win32::read_dacl(&metadata.path)?, &sid.clone()?) {
        changed |= reset_to_inheritance(&metadata.path)?;
    }
    let copies = metadata.read_copies();
    if real_directory(&copies) && win32::read_dacl(&copies)?.protected() {
        changed |= reset_to_inheritance(&copies)?;
    }
    Ok(changed)
}

fn reset_to_inheritance(directory: &Path) -> Result<bool, AclError> {
    win32::write_dacl(directory, "D:")?;
    if win32::read_dacl(directory)?.protected() {
        return Err(AclError::RestoreFailed);
    }
    Ok(true)
}

/// The restore's counts, in the same shape as the sweep's.
#[derive(Debug, Default)]
pub struct MetadataRestore {
    pub restored: usize,
    pub untouched: usize,
    pub failures: Vec<(String, &'static str)>,
}

impl MetadataRestore {
    pub fn to_json(&self) -> Value {
        json!({
            "restored": self.restored,
            "untouched": self.untouched,
            "failed": self.failures.len(),
            "failures": failure_list(&self.failures),
        })
    }
}

pub fn restore_all(user_data: &Path) -> MetadataRestore {
    let sid = super::current_user_sid();
    let mut report = MetadataRestore::default();
    for metadata in metadata_directories(user_data) {
        match restore_metadata(user_data, &metadata, &sid) {
            Ok(true) => report.restored += 1,
            Ok(false) => report.untouched += 1,
            Err(error) => report.failures.push((metadata.label(), error.code())),
        }
    }
    report
}

/// The dry run: what a sweep would make private and what it leaves on
/// purpose, one line per path, reading DACLs and writing nothing.
pub fn plan(user_data: &Path, sid: &str) -> Vec<(String, String)> {
    let mut lines = Vec::new();
    let store = user_data.join(WORKSPACE_STORE);
    if !real_directory(&store) {
        return lines;
    }
    lines.push((WORKSPACE_STORE.to_owned(), "left: the store above every working tree".to_owned()));
    for (tenant, tenant_path) in real_subdirectories(&store) {
        lines.push((format!("{WORKSPACE_STORE}/{tenant}"), "left: the store above every working tree".to_owned()));
        for (workspace, workspace_path) in real_subdirectories(&tenant_path) {
            let root = format!("{WORKSPACE_STORE}/{tenant}/{workspace}");
            let metadata = Metadata { tenant: tenant.clone(), workspace, path: workspace_path.join(METADATA) };
            if !real_directory(&metadata.path) {
                lines.push((root, "left: no metadata here".to_owned()));
                continue;
            }
            lines.push((root, "left: the working tree (or sidecar) the Codex sandbox uses".to_owned()));
            let private = win32::read_dacl(&metadata.path).is_ok_and(|d| is_owner_only(&d, sid));
            lines.push((metadata.label(), if private { "private already" } else { "make owner-only" }.to_owned()));
            let desired = win32::read_dacl(metadata.working_root())
                .map(|root| Descriptor { dacl: read_copies_dacl(&root, sid) });
            let copies = metadata.read_copies();
            let state = match (real_directory(&copies), desired) {
                (_, Err(error)) => format!("unreadable working tree: {}", error.code()),
                (false, Ok(_)) => "read copies: create, readable like the working tree".to_owned(),
                (true, Ok(desired)) if win32::read_dacl(&copies).is_ok_and(|d| same_access(&d, &desired)) => {
                    "read copies: readable like the working tree already".to_owned()
                }
                (true, Ok(_)) => "read copies: rewrite, readable like the working tree".to_owned(),
            };
            lines.push((format!("{}/{}", metadata.label(), READ_COPIES.join("/")), state));
        }
    }
    lines
}

#[cfg(test)]
mod tests;
