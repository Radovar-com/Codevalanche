//! A scheduler entry whose automation definition is gone leaves the scheduler.
//!
//! Node's once-per-process pass (`codevalancheDesktopAutomationAuthorityRetirement.ts`,
//! #101): an entry belongs to a folder (its digest) and an automation id; the
//! same folder can be registered more than once (two accounts, a removed
//! project and a live one), so every registration of every registry root is
//! read, whether or not it is listed. An entry is retired only when its absence
//! is proven:
//!
//! - some registration names the entry's folder, and
//! - every registration of that folder was read and none defines the id, and
//! - no registration anywhere had a folder that could not be determined.
//!
//! Anything else is kept exactly as it is. A wrongly kept entry never runs
//! (deliveries start only from a definition); a wrongly retired one would be
//! recreated by the next sync of its definition, but the proof keeps that from
//! happening at all.
//!
//! The vectors are Node's own answers (`scripts/fn7/stale-authority-oracle.mts`).
use crate::*;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

const REGISTRY_FILE_MAX_BYTES: u64 = 1024 * 1024;
const DEFINITIONS_MAX_BYTES: u64 = 32 * 1024 * 1024;

/// The ids a folder's registrations define; `None` when one could not be read.
pub type DefinedIds = Option<BTreeSet<String>>;

/// What every registration in the registry defines.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Census {
    pub definitions_by_digest: BTreeMap<String, DefinedIds>,
    pub registrations: usize,
    /// Registrations (or registry folders) whose code folder could not be
    /// determined. Any one blocks every retirement.
    pub undetermined: usize,
}

enum SmallFile {
    Absent,
    Unreadable,
    Ok(Value),
}

/// Read only, bounded, and never through a link.
fn read_own_json(path: &Path, max_bytes: u64) -> SmallFile {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return SmallFile::Absent,
        Err(_) => return SmallFile::Unreadable,
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > max_bytes {
        return SmallFile::Unreadable;
    }
    let Ok(bytes) = fs::read(path) else { return SmallFile::Unreadable };
    let text = String::from_utf8_lossy(&bytes);
    match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
        Ok(value) => SmallFile::Ok(value),
        Err(_) => SmallFile::Unreadable,
    }
}

#[derive(PartialEq)]
enum Kind {
    File,
    Absent,
    Other,
}
fn own_file_kind(path: &Path) -> Kind {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => Kind::File,
        Ok(_) => Kind::Other,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Kind::Absent,
        Err(_) => Kind::Other,
    }
}

/// `readDefinedIds`: an absent file is an empty set; anything unreadable, not a
/// list, or with an entry that has no id is unknown.
fn read_defined_ids(path: &Path) -> DefinedIds {
    match read_own_json(path, DEFINITIONS_MAX_BYTES) {
        SmallFile::Absent => Some(BTreeSet::new()),
        SmallFile::Ok(Value::Array(entries)) => {
            let mut ids = BTreeSet::new();
            for entry in &entries {
                match entry.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                    Some(id) if entry.is_object() => ids.insert(id.to_owned()),
                    _ => return None,
                };
            }
            Some(ids)
        }
        _ => None,
    }
}

/// `path.resolve` over an absolute path: no `.`, no `..`, no doubled separators.
fn resolve(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

enum Registration {
    Read { code_folder: PathBuf, ids: DefinedIds },
    /// "Delete project" finished: what the project kept is gone.
    Deleted,
    Undetermined,
}

fn read_registration(directory: &Path) -> Registration {
    if let SmallFile::Ok(marker) = read_own_json(&directory.join("registry-removed.json"), REGISTRY_FILE_MAX_BYTES) {
        if marker.is_object() && marker["appDataDeletedAt"].is_string() {
            return Registration::Deleted;
        }
    }
    let pointer = read_own_json(&directory.join(".creator").join("workspace-root.json"), REGISTRY_FILE_MAX_BYTES);
    let mut code_folder = directory.to_path_buf();
    match &pointer {
        SmallFile::Ok(value) => {
            let root_dir = value["rootDir"].as_str().map(|r| r.trim_matches(is_js_space)).unwrap_or("");
            if root_dir.is_empty() || !Path::new(root_dir).is_absolute() {
                return Registration::Undetermined;
            }
            code_folder = resolve(Path::new(root_dir));
        }
        SmallFile::Unreadable => return Registration::Undetermined,
        SmallFile::Absent => {}
    }
    let definitions = |base: &Path| read_defined_ids(&base.join(".creator").join("automations").join("automations.json"));
    let manifest = own_file_kind(&directory.join(".creator").join("workspace.json"));
    if manifest == Kind::File {
        return Registration::Read { ids: definitions(directory), code_folder };
    }
    if manifest == Kind::Absent
        && matches!(pointer, SmallFile::Ok(_))
        && own_file_kind(&code_folder.join(".creator").join("workspace.json")) == Kind::File
    {
        // Before the sidecar layout an adopted project kept its metadata in its own folder.
        return Registration::Read { ids: definitions(&code_folder), code_folder };
    }
    // No manifest where the project keeps it: what it defines cannot be proven.
    Registration::Read { code_folder, ids: None }
}

/// JavaScript's `String.prototype.trim` set.
fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// `isRegistrationName`: `cws_` and a storage resource id (one segment of
/// letters, digits, `_ . -`, at most 128, no `..`, no trailing dot).
fn is_registration_name(name: &str) -> bool {
    name.starts_with("cws_")
        && name.len() <= 128
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        && !name.contains("..")
        && !name.ends_with('.')
}

/// Every registration under every registry root, of every account: the tenant
/// folders (`<root>/<tenant>/cws_*`), their legacy nested form
/// (`<root>/<tenant>/<tenant>/cws_*`) and the legacy local form (`<root>/cws_*`).
/// Read only; links are never followed and count as undetermined.
pub fn read_census(storage_roots: &[PathBuf]) -> Census {
    let mut census = Census::default();
    fn list(directory: &Path, census: &mut Census) -> Vec<(String, fs::FileType)> {
        match fs::read_dir(directory) {
            Ok(entries) => entries
                .flatten()
                .filter_map(|entry| Some((entry.file_name().into_string().ok()?, entry.file_type().ok()?)))
                .collect(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(_) => {
                census.undetermined += 1;
                Vec::new()
            }
        }
    }
    fn visit(directory: &Path, census: &mut Census) {
        census.registrations += 1;
        match read_registration(directory) {
            Registration::Undetermined => census.undetermined += 1,
            Registration::Deleted => {}
            Registration::Read { code_folder, ids } => {
                let digest = workspace_digest(&code_folder.to_string_lossy());
                let merged = match (census.definitions_by_digest.remove(&digest), ids) {
                    (Some(None), _) | (_, None) => None,
                    (previous, Some(ids)) => Some(previous.flatten().unwrap_or_default().into_iter().chain(ids).collect()),
                };
                census.definitions_by_digest.insert(digest, merged);
            }
        }
    }
    fn visit_registrations(container: &Path, census: &mut Census) {
        for (name, kind) in list(container, census) {
            if !is_registration_name(&name) {
                continue;
            }
            if kind.is_symlink() {
                census.undetermined += 1;
            } else if kind.is_dir() {
                visit(&container.join(&name), census);
            }
        }
    }
    for root in storage_roots {
        for (name, kind) in list(root, &mut census) {
            let child = root.join(&name);
            if kind.is_symlink() {
                census.undetermined += 1;
            } else if !kind.is_dir() {
                continue;
            } else if is_registration_name(&name) {
                visit(&child, &mut census);
            } else {
                visit_registrations(&child, &mut census);
                visit_registrations(&child.join(&name), &mut census);
            }
        }
    }
    census
}

/// One scheduler entry as the pass reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub authority_id: String,
    pub automation_id: String,
    pub workspace_root_digest: String,
    pub fingerprint: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Retire,
    Defined,
    /// No registration names the entry's folder.
    UnknownOwner,
    /// A registration of the entry's folder could not be read.
    UnreadableOwner,
    /// Some registration's folder could not be determined.
    CensusIncomplete,
}

/// `judgeCodevalancheDesktopAutomationAuthority`.
pub fn judge(entry: &Entry, census: &Census) -> Verdict {
    if census.undetermined > 0 {
        return Verdict::CensusIncomplete;
    }
    match census.definitions_by_digest.get(&entry.workspace_root_digest) {
        None => Verdict::UnknownOwner,
        Some(None) => Verdict::UnreadableOwner,
        Some(Some(ids)) if ids.contains(&entry.automation_id) => Verdict::Defined,
        Some(Some(_)) => Verdict::Retire,
    }
}

/// `CodevalancheDesktopStaleAutomationAuthoritySweepReport`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Report {
    /// Removed from the scheduler (or already absent).
    pub retired: Vec<String>,
    pub failed: Vec<String>,
    pub defined: Vec<String>,
    pub unknown_owner: Vec<String>,
    pub unreadable_owner: Vec<String>,
    pub census_incomplete: Vec<String>,
    pub registrations: usize,
    pub undetermined_registrations: usize,
}

/// The pass over `entries`: the census is read after them (an entry the host
/// held when it was read had its definition written before it), and each stale
/// entry is retired under the fingerprint it was read with; `retire` answers
/// the host's refusal code. A host that does not know the entry any more
/// (`authority_not_found`) has already retired it.
pub fn sweep(entries: &[Entry], storage_roots: &[PathBuf], mut retire: impl FnMut(&Entry) -> std::result::Result<(), String>) -> Report {
    let mut report = Report::default();
    if entries.is_empty() {
        return report;
    }
    let census = read_census(storage_roots);
    report.registrations = census.registrations;
    report.undetermined_registrations = census.undetermined;
    for entry in entries {
        let id = entry.authority_id.clone();
        match judge(entry, &census) {
            Verdict::Retire => match retire(entry) {
                Ok(()) => report.retired.push(id),
                Err(code) if code == "authority_not_found" => report.retired.push(id),
                Err(_) => report.failed.push(id),
            },
            Verdict::Defined => report.defined.push(id),
            Verdict::UnknownOwner => report.unknown_owner.push(id),
            Verdict::UnreadableOwner => report.unreadable_owner.push(id),
            Verdict::CensusIncomplete => report.census_incomplete.push(id),
        }
    }
    report
}

impl AutomationDomain {
    /// The scheduler's entries as the pass reads them
    /// (`readCodevalancheDesktopAutomationAuthorityRecords`).
    pub fn authority_entries(&self) -> Result<Vec<Entry>> {
        Ok(self
            .delivery
            .read()?
            .authorities
            .iter()
            .map(|(id, record)| Entry {
                authority_id: id.clone(),
                automation_id: record.projection.automation_id.clone(),
                workspace_root_digest: record.projection.workspace_root_digest.clone(),
                fingerprint: record.projection.fingerprint.clone(),
            })
            .collect())
    }

    /// `sweepStaleCodevalancheDesktopAutomationAuthorities` over this domain's
    /// own scheduler: the host's `retire_authority`, which refuses while a
    /// delivery of the entry is running or when the entry changed since it was
    /// read.
    pub fn sweep_stale_authorities(&self, storage_roots: &[PathBuf], now_ms: i64) -> Result<Report> {
        let entries = self.authority_entries()?;
        Ok(sweep(&entries, storage_roots, |entry| {
            let id = codevalanche_automation_delivery::AuthorityIdV1::parse(&entry.authority_id).map_err(|_| "authority_not_found".to_owned())?;
            self.mutate(|authority| authority.retire_authority(&id, &entry.fingerprint, now_ms))
                .map(|_| ())
                .map_err(|error| error.code)
        }))
    }
}
