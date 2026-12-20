//! The configured connection identities Node keeps beside the profile: one file
//! per native slot (`configured-connection-identities/<slot>.json`) and one per
//! managed account home (`<harness>-account-profiles/acct_*/codevalanche-connection.json`).
//! Reads are pure observation; only the slot `ensure` ever creates a file.
use super::{
    fsx::{self, Stat},
    schema::instance_id_str,
};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

/// Locators only. Registration in this list never means a source is configured.
pub const SLOTS: [&str; 8] = [
    "codex-primary",
    "claude-primary",
    "gemini-primary",
    "zcode-primary",
    "kimi-primary",
    "creator-local",
    "lmstudio",
    "openai-compatible-local",
];
const STORE_DIRECTORY: &str = "configured-connection-identities";
pub const IDENTITY_FILE: &str = "codevalanche-connection.json";

/// `env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()`.
#[derive(Clone, Debug)]
pub struct Env {
    user_data: Option<String>,
}
impl Env {
    pub fn new(value: Option<&str>) -> Self {
        Self { user_data: value.map(|v| crate::trim_ecma(v).to_owned()) }
    }
    pub fn declared(&self) -> Option<&str> {
        self.user_data.as_deref().filter(|v| !v.is_empty())
    }
    /// The declared root when it is absolute (`path.isAbsolute`).
    pub fn absolute(&self) -> Option<PathBuf> {
        self.declared().map(PathBuf::from).filter(|p| p.is_absolute())
    }
}

/// A declared app root, never a renderer-supplied filename or fallback home.
fn store_root(env: &Env, allow_missing: bool) -> Option<PathBuf> {
    let user_data = env.absolute()?;
    if !fsx::real_directory(&user_data) {
        return None;
    }
    let root = fsx::join(&user_data, STORE_DIRECTORY);
    if fsx::real_directory(&root) {
        return Some(root);
    }
    if allow_missing && matches!(fsx::exists(&root), Ok(false)) {
        return Some(root);
    }
    None
}

/// A single-link file of at most 4096 bytes holding exactly the keys of a
/// closed identity record; the record's fields are checked by the caller.
fn read_record(file: &Path, keys: &str) -> Option<super::ojson::J> {
    let value = fsx::read_json_file(file, 4096).ok()?;
    let super::ojson::J::Obj(_) = &value else { return None };
    let mut names: Vec<&str> = value.entries().iter().map(|(k, _)| *k).collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    (names.join(",") == keys).then_some(value)
}
fn is_one(value: Option<&super::ojson::J>) -> bool {
    matches!(value, Some(super::ojson::J::Num(n)) if *n == 1.0)
}

/// `readConfiguredNativeSlotIdentity`: pure observation.
pub fn read_slot(env: &Env, slot: &str) -> Option<String> {
    if !SLOTS.contains(&slot) {
        return None;
    }
    let root = store_root(env, false)?;
    let file = root.join(format!("{slot}.json"));
    let record = read_record(&file, "configuredConnectionId,schemaVersion,slot")?;
    if !is_one(record.get("schemaVersion")) || record.get("slot").and_then(|v| v.as_str()) != Some(slot) {
        return None;
    }
    let id = record.get("configuredConnectionId")?.as_str().filter(|v| instance_id_str(v))?.to_owned();
    // Same store root after the read.
    (store_root(env, false).as_deref() == Some(root.as_path())).then_some(id)
}

fn sync_directory(root: &Path) {
    if let Ok(directory) = fs::File::open(root) {
        let _ = directory.sync_all();
    }
}

fn new_identity() -> String {
    format!("cvconn_{}", uuid::Uuid::new_v4())
}

fn ensure_slot_file(slot: &str, env: &Env, root: &Path) -> Option<String> {
    if let Some(existing) = read_slot(env, slot) {
        return Some(existing);
    }
    let file = root.join(format!("{slot}.json"));
    // Anything already at the name (a link, a stranger's file) is not ours to replace.
    match fs::symlink_metadata(&file) {
        Ok(_) => return None,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let temp = root.join(format!("{slot}.json.tmp.{}.{}", std::process::id(), uuid::Uuid::new_v4()));
    let publish = || -> Option<()> {
        let mut staged = fsx::create_exclusive(&temp).ok()?;
        let record = format!("{{\"schemaVersion\":1,\"slot\":\"{slot}\",\"configuredConnectionId\":\"{}\"}}\n", new_identity());
        staged.write_all(record.as_bytes()).ok()?;
        staged.sync_all().ok()?;
        drop(staged);
        if store_root(env, false).as_deref() != Some(root) {
            return None;
        }
        // Publish complete bytes exclusively; never replace another owner's ID.
        codevalanche_fs_journal::atomic::link_new(&temp, &file).ok()?;
        fs::remove_file(&temp).ok()?;
        sync_directory(root);
        Some(())
    };
    let _ = publish();
    let _ = fs::remove_file(&temp);
    read_slot(env, slot)
}

/// `ensureConfiguredNativeSlotIdentities([slot])`: the identity, or `None` when unresolved.
pub fn ensure_slot(env: &Env, slot: &str) -> Option<String> {
    if !SLOTS.contains(&slot) {
        return None;
    }
    let root = store_root(env, true)?;
    fsx::ensure_private_directory(&root).ok()?;
    if store_root(env, false).as_deref() != Some(root.as_path()) {
        return None;
    }
    let mut identity = ensure_slot_file(slot, env, &root);
    // A second process can see complete bytes between exclusive publication
    // and unlink of its staging name. Wait briefly, keeping linked files inert.
    for _ in 0..25 {
        if identity.is_some() {
            break;
        }
        let pending: Option<Stat> = fsx::lstat(&root.join(format!("{slot}.json"))).ok();
        match pending {
            Some(p) if p.file && !p.link && p.nlink >= 2 => {}
            _ => break,
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
        identity = read_slot(env, slot);
    }
    identity
}

/// The two managed account harnesses and where their homes live.
pub const HARNESSES: [(&str, &str); 2] = [("codex", "codex-account-profiles"), ("claude-code", "claude-account-profiles")];

fn profile_id(value: &str) -> bool {
    value.strip_prefix("acct_").is_some_and(|rest| rest.len() == 8 && rest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// `managedLocator`: the user-data root, the harness root and the home are all real directories.
fn managed_locator(harness: &str, profile: &str, env: &Env) -> Option<(PathBuf, PathBuf, PathBuf)> {
    let root_name = HARNESSES.iter().find(|(h, _)| *h == harness)?.1;
    if !profile_id(profile) {
        return None;
    }
    let user_data = env.absolute()?;
    let root = fsx::join(&user_data, root_name);
    let home = fsx::join(&root, profile);
    for directory in [&user_data, &root, &home] {
        if !fsx::real_directory(directory) {
            return None;
        }
    }
    let file = fsx::join(&home, IDENTITY_FILE);
    Some((root, home, file))
}

/// `readCodevalancheDesktopAccountConfiguredIdentity`: invalid, unknown and
/// foreign metadata stays unresolved.
pub fn read_account(env: &Env, harness: &str, profile: &str) -> Option<String> {
    let (_, _, file) = managed_locator(harness, profile, env)?;
    let record = read_record(&file, "configuredConnectionId,harnessId,profileId,schemaVersion")?;
    if !is_one(record.get("schemaVersion"))
        || record.get("harnessId").and_then(|v| v.as_str()) != Some(harness)
        || record.get("profileId").and_then(|v| v.as_str()) != Some(profile)
    {
        return None;
    }
    let id = record.get("configuredConnectionId")?.as_str().filter(|v| instance_id_str(v))?.to_owned();
    managed_locator(harness, profile, env)?;
    Some(id)
}

/// `ensureCodevalancheDesktopAccountConfiguredIdentity`: the identity of a managed profile, minted once.
pub fn ensure_account(env: &Env, harness: &str, profile: &str) -> Option<String> {
    let (root, home, _) = managed_locator(harness, profile, env)?;
    fsx::ensure_private_directory(&root).ok()?;
    fsx::ensure_private_directory(&home).ok()?;
    let (_, _, file) = managed_locator(harness, profile, env)?;
    if let Some(existing) = read_account(env, harness, profile) {
        return Some(existing);
    }
    match fs::symlink_metadata(&file) {
        Ok(_) => return None,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let mut name = file.as_os_str().to_owned();
    name.push(format!(".tmp.{}.{}", std::process::id(), uuid::Uuid::new_v4()));
    let temp = PathBuf::from(name);
    let publish = || -> Option<()> {
        let mut staged = fsx::create_exclusive(&temp).ok()?;
        let record = format!("{{\"schemaVersion\":1,\"harnessId\":\"{harness}\",\"profileId\":\"{profile}\",\"configuredConnectionId\":\"{}\"}}\n", new_identity());
        staged.write_all(record.as_bytes()).ok()?;
        staged.sync_all().ok()?;
        drop(staged);
        managed_locator(harness, profile, env)?;
        // An exclusive hard-link publishes complete bytes without replacing an incumbent.
        codevalanche_fs_journal::atomic::link_new(&temp, &file).ok()?;
        fs::remove_file(&temp).ok()?;
        Some(())
    };
    let _ = publish();
    let _ = fs::remove_file(&temp);
    read_account(env, harness, profile)
}

/// One managed account profile that has a configured identity.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfiguredProfile {
    pub configured_connection_id: String,
    pub profile_id: String,
    pub harness_id: &'static str,
}

/// The profiles of one harness that carry a configured identity, in the order
/// `readdirSync(root).sort()` lists them.
pub fn configured_profiles(env: &Env, harness: &'static str) -> Vec<ConfiguredProfile> {
    let Some(root_name) = HARNESSES.iter().find(|(h, _)| *h == harness).map(|(_, r)| *r) else { return Vec::new() };
    let Some(user_data) = env.absolute() else { return Vec::new() };
    let root = fsx::join(&user_data, root_name);
    // `isCodevalancheDesktopAccountProfileDirectory(root)`.
    if !fsx::lstat(&root).is_ok_and(|s| s.dir && !s.link) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(&root) else { return Vec::new() };
    let mut names: Vec<String> = entries.filter_map(|e| e.ok()).filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
        .into_iter()
        .filter(|name| profile_id(name))
        .filter(|name| fsx::lstat(&fsx::join(&root, name)).is_ok_and(|s| s.dir && !s.link))
        .filter_map(|name| {
            read_account(env, harness, &name).map(|id| ConfiguredProfile {
                configured_connection_id: id,
                profile_id: name,
                harness_id: harness,
            })
        })
        .collect()
}
