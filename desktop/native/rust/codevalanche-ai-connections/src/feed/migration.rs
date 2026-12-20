//! The identity migration the feed starts in the background: a managed account
//! home or a native slot seen in the answer without a configured identity gets
//! one. It owns identity metadata only; it neither signs in nor probes a vendor,
//! and it never delays the first cached model answer (`startIdentityMigration`).
use crate::configured::fsx;
use crate::configured::identity::{self, Env};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Default)]
struct State {
    signature: String,
    pending: bool,
    unresolved_accounts: usize,
    unresolved_slots: usize,
}
type Cell = Arc<Mutex<State>>;
fn cells() -> &'static Mutex<HashMap<String, Cell>> {
    static CELLS: OnceLock<Mutex<HashMap<String, Cell>>> = OnceLock::new();
    CELLS.get_or_init(Default::default)
}
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn profile_ok(profile: &str) -> bool {
    profile.strip_prefix("acct_").is_some_and(|h| h.len() == 8 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}
/// `managedLocator`: the user-data root, the harness root and the home are all real directories.
fn locator(harness: &str, profile: &str, env: &Env) -> Option<(PathBuf, PathBuf, PathBuf)> {
    let folder = identity::HARNESSES.iter().find(|(h, _)| *h == harness)?.1;
    if !profile_ok(profile) {
        return None;
    }
    let user_data = env.absolute()?;
    let root = fsx::join(&user_data, folder);
    let home = fsx::join(&root, profile);
    [&user_data, &root, &home].iter().all(|d| fsx::real_directory(d)).then(|| {
        let file = fsx::join(&home, identity::IDENTITY_FILE);
        (root, home, file)
    })
}

/// `ensureCodevalancheDesktopAccountConfiguredIdentity`.
pub fn ensure_account(env: &Env, harness: &str, profile: &str) -> Option<String> {
    let (root, home, _) = locator(harness, profile, env)?;
    fsx::ensure_private_directory(&root).ok()?;
    fsx::ensure_private_directory(&home).ok()?;
    let (_, _, file) = locator(harness, profile, env)?;
    if let Some(existing) = identity::read_account(env, harness, profile) {
        return Some(existing);
    }
    if std::fs::symlink_metadata(&file).is_ok() {
        return None;
    }
    let id = format!("cvconn_{}", uuid::Uuid::new_v4());
    let temp = home.join(format!("{}.tmp.{}.{}", identity::IDENTITY_FILE, std::process::id(), uuid::Uuid::new_v4()));
    let publish = || -> Option<()> {
        let mut staged = fsx::create_exclusive(&temp).ok()?;
        staged.write_all(format!("{{\"schemaVersion\":1,\"harnessId\":\"{harness}\",\"profileId\":\"{profile}\",\"configuredConnectionId\":\"{id}\"}}\n").as_bytes()).ok()?;
        staged.sync_all().ok()?;
        drop(staged);
        locator(harness, profile, env)?;
        codevalanche_fs_journal::atomic::link_new(&temp, &file).ok()?;
        std::fs::remove_file(&temp).ok()?;
        Some(())
    };
    let _ = publish();
    let _ = std::fs::remove_file(&temp);
    identity::read_account(env, harness, profile)
}

/// `startIdentityMigration`: whether a migration is (still) running for this root,
/// or `None` when there is nothing to migrate.
pub fn start(root: &str, mut missing: Vec<String>, mut slots: Vec<&'static str>, env: Env, retry: bool, homes: Vec<(&'static str, String)>) -> Option<bool> {
    if missing.is_empty() && slots.is_empty() {
        return None;
    }
    missing.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    slots.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let signature = format!("{missing:?}{slots:?}");
    let cell = lock(cells()).entry(root.to_owned()).or_default().clone();
    {
        let mut state = lock(&cell);
        let previous_exists = !state.signature.is_empty();
        let retry_failed = retry && previous_exists && (state.unresolved_accounts > 0 || state.unresolved_slots > 0);
        if state.pending || (previous_exists && state.signature == signature && !retry_failed) {
            return Some(state.pending);
        }
        *state = State { signature, pending: true, unresolved_accounts: 0, unresolved_slots: 0 };
    }
    let (missing_count, slot_count) = (missing.len(), slots.len());
    std::thread::spawn(move || {
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let accounts = homes.iter().filter(|(harness, profile)| ensure_account(&env, harness, profile).is_none()).count();
            let unresolved = slots.iter().filter(|slot| identity::ensure_slot(&env, slot).is_none()).count();
            (accounts, unresolved)
        }));
        let mut state = lock(&cell);
        (state.unresolved_accounts, state.unresolved_slots) = outcome.unwrap_or((missing_count, slot_count));
        state.pending = false;
    });
    Some(true)
}
