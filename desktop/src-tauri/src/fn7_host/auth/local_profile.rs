//! Which projects an account opens on this computer.
//!
//! Projects, conversations and runs never leave the computer: each identity
//! has its own partition of the local storage (Guest is `local-dev`, an
//! account is `acct-…`). Somebody who worked as Guest and then signed in used
//! to land in an empty partition, with everything they had made out of sight.
//!
//! An account that has nothing of its own here therefore opens the partition
//! Guest already filled. Nothing is moved or rewritten: run records, agent
//! worktrees and the Coordinator's tables all name the partition they were
//! written under, so the session names that partition too and carries the
//! account's own id apart (`accountSubject`).
//!
//! The choice is made once and marked inside the partition itself, by a file
//! whose name says whose it is: it moves with the storage folder and has no
//! content that could be damaged. The first account to open Guest's partition
//! keeps it, an account that already has work here keeps its own, and neither
//! changes later when projects are made or removed. Nobody opens Guest's
//! partition without that mark written.
//!
//! One thing changes the choice: going back to a version that knows no mark
//! puts the account's new work in its own partition. The account then opens
//! that one from there on, because only its own session can reach it, while
//! Guest's stays reachable as Guest. Guest's mark stays, so no other account is
//! given those projects, and the session says that they are there
//! (`guest_projects`).
use super::{store::account_tenant_id, AccountAuthority};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

pub const LOCAL_TENANT: &str = "local-dev";
pub const LOCAL_USER: &str = "local-user";
/// The claim that names the account behind a session in the local partition.
pub const ACCOUNT_SUBJECT: &str = "accountSubject";
const OWNER_MARK: &str = "account-owner.";

/// The account service's own id for a session's user: `userId`, except in the
/// local partition, where that names the partition's owner.
pub fn account_subject(claims: &serde_json::Map<String, Value>) -> Option<&str> {
    let text = |key: &str| claims.get(key).and_then(Value::as_str);
    text(ACCOUNT_SUBJECT).filter(|subject| !subject.is_empty()).or_else(|| text("userId"))
}

/// Points an account session's claims at the local partition when it is the
/// account's to open.
pub fn open_local_partition(authority: &AccountAuthority, claims: &mut Value) {
    let Some(subject) = claims["userId"].as_str().map(str::to_owned) else { return };
    // Only a session in the account's own partition: anything else is not
    // something this account could have been given by an admission.
    if claims["tenantId"].as_str() != Some(account_tenant_id(&subject).as_str()) {
        return;
    }
    let Some(storage) = authority.config.value("CODEVALANCHE_WORKSPACE_ROOT").map(str::trim).filter(|root| !root.is_empty())
    else {
        return;
    };
    if opens_local(Path::new(storage), &account_tenant_id(&subject)) {
        claims["tenantId"] = json!(LOCAL_TENANT);
        claims["userId"] = json!(LOCAL_USER);
        claims[ACCOUNT_SUBJECT] = json!(subject);
    }
}

fn opens_local(storage: &Path, account_tenant: &str) -> bool {
    // Two sign-ins at once must not both find the partition free.
    static DECIDING: Mutex<()> = Mutex::new(());
    let _deciding = DECIDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (guest, own) = (partition(storage, LOCAL_TENANT), partition(storage, account_tenant));
    let opened_before = match (owner(&guest), owner(&own)) {
        // Its own folder cannot be read now: nothing says the choice changed.
        (Ok(Some(owner)), Err(_)) if owner == account_tenant => return true,
        (Ok(Some(owner)), Ok(None)) if owner == account_tenant => true,
        (Ok(None), Ok(None)) => false,
        // Somebody else's, already decided for the account's own partition, or
        // a folder that cannot be read now and may be either.
        _ => return false,
    };
    // The places a project may be registered in (`registry_roots`): the
    // partition and an older copy of it inside itself.
    // An account that opened Guest's changes only for work that was really read:
    // the change is for good, and a file busy for a moment is no proof of it.
    if holds(&[own.join(account_tenant), own.clone()], !opened_before) {
        let _ = mark(&own, account_tenant);
        return false;
    }
    if opened_before {
        return true;
    }
    if !holds_work(&guest_places(storage)) {
        return false;
    }
    if mark(&guest, account_tenant).is_err() {
        // Without the mark a second account could open the same projects.
        crate::logging::warn("account_local_profile_not_recorded", None);
        return false;
    }
    true
}

fn partition(storage: &Path, tenant: &str) -> PathBuf {
    match storage.file_name().and_then(|name| name.to_str()) {
        Some(name) if name.eq_ignore_ascii_case(tenant) => storage.to_path_buf(),
        _ => storage.join(tenant),
    }
}

/// The places a project of Guest's may be registered in: its partition, an
/// older copy of it inside itself, and the storage root, where projects from
/// before partitions sit.
fn guest_places(storage: &Path) -> [PathBuf; 3] {
    let guest = partition(storage, LOCAL_TENANT);
    [guest.join(LOCAL_TENANT), guest, storage.to_path_buf()]
}

/// For an account in its own partition: whether Guest holds work this account
/// could look for. `wasOpen` when the account used to open it, `apart` when the
/// two were always separate lists. `None` when there is none, or when it is
/// another account's.
pub fn guest_projects(authority: &AccountAuthority, tenant: &str) -> Option<&'static str> {
    if !tenant.starts_with("acct-") {
        return None;
    }
    let storage = Path::new(authority.config.value("CODEVALANCHE_WORKSPACE_ROOT").map(str::trim).filter(|root| !root.is_empty())?);
    let said = match owner(&partition(storage, LOCAL_TENANT)).ok()? {
        None => "apart",
        Some(owner) if owner == tenant => "wasOpen",
        Some(_) => return None,
    };
    holds_work(&guest_places(storage)).then_some(said)
}

/// The account a partition is marked for.
fn owner(partition: &Path) -> std::io::Result<Option<String>> {
    let entries = match std::fs::read_dir(partition) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        entries => entries?,
    };
    let mut owners = Vec::new();
    for entry in entries {
        owners.extend(entry?.file_name().to_str().and_then(|name| name.strip_prefix(OWNER_MARK)).map(str::to_owned));
    }
    Ok(owners.into_iter().min())
}

fn mark(partition: &Path, account_tenant: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(partition)?;
    codevalanche_fs_journal::atomic::write_scratch_file(&partition.join(format!("{OWNER_MARK}{account_tenant}")), b"")
        .map(|_| ())
        .map_err(std::io::Error::other)
}

/// Whether a partition holds a project, or a task with a live conversation.
/// The app makes the empty Tasks home by itself, so that alone is not work;
/// what cannot be read is, because it may be somebody's.
fn holds_work(roots: &[PathBuf]) -> bool {
    holds(roots, true)
}

/// `unread`: what a folder or file that cannot be read counts as.
fn holds(roots: &[PathBuf], unread: bool) -> bool {
    roots.iter().any(|root| match std::fs::read_dir(root) {
        Ok(entries) => entries.into_iter().any(|entry| entry.map_or(unread, |entry| is_work(&entry, unread))),
        Err(error) => unread && error.kind() != std::io::ErrorKind::NotFound,
    })
}

fn is_work(entry: &std::fs::DirEntry, unread: bool) -> bool {
    if !entry.file_name().to_string_lossy().starts_with("cws_") || !entry.path().is_dir() {
        return false;
    }
    // What a project removed from the list leaves behind (`registry_deletion`).
    if entry.path().join("registry-removed.json").exists() {
        return false;
    }
    let private = entry.path().join(".creator");
    let read = |name: &str| match std::fs::read(private.join(name)) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).map(Some).map_err(|_| ()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    };
    match (read("workspace.json"), read("conversations.json")) {
        // An older project kept its manifest in its own code folder.
        (Ok(None), _) => private.join("workspace-root.json").exists(),
        (Ok(Some(manifest)), Ok(conversations)) => {
            manifest["reservedRole"].is_null()
                || conversations
                    .as_ref()
                    .and_then(|document| document["conversations"].as_array())
                    .is_some_and(|rows| rows.iter().any(|row| row["deletedAt"].is_null()))
        }
        // A project is one whatever its conversations say.
        (Ok(Some(manifest)), Err(())) => unread || manifest["reservedRole"].is_null(),
        _ => unread,
    }
}

/// Whether nobody but the session's identity has used this computer. The
/// Studio's own cache is one per installation, and this says if what it holds
/// can be somebody else's. For Guest any account's folder counts, even an empty
/// one; for an account, another account's folder or a project of Guest's.
/// `None` when the storage does not tell.
pub fn sole_local_identity(authority: &AccountAuthority, tenant: &str) -> Option<bool> {
    let is_account = |name: &str| name.starts_with("acct-");
    let storage = Path::new(authority.config.value("CODEVALANCHE_WORKSPACE_ROOT").map(str::trim).filter(|root| !root.is_empty())?);
    // A root that is itself an identity's folder does not show the others.
    let root = storage.file_name()?.to_string_lossy().to_ascii_lowercase();
    if root == LOCAL_TENANT || is_account(&root) || (tenant != LOCAL_TENANT && !is_account(tenant)) {
        return None;
    }
    let mut other_account = false;
    for entry in std::fs::read_dir(storage).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if is_account(&name) && name != tenant && std::fs::metadata(entry.path()).ok()?.is_dir() {
            other_account = true;
        }
    }
    if tenant == LOCAL_TENANT {
        return Some(!other_account);
    }
    let places = guest_places(storage);
    let unreadable = |place: &PathBuf| std::fs::read_dir(place).is_err_and(|error| error.kind() != std::io::ErrorKind::NotFound);
    if places.iter().any(unreadable) {
        return None;
    }
    Some(!other_account && !holds_work(&places))
}
