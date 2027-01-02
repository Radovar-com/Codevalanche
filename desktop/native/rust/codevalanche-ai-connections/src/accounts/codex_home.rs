//! `codevalancheDesktopCodexHome.ts` (Node commit 6d2a1f761): which Codex home
//! Codevalanche runs in.
//!
//! The official Codex CLI keeps every thread, its index and its sign-in under
//! one `CODEX_HOME`. Separate history gives Codevalanche its own durable home
//! inside its user data (`providers/codex-subscription`, where its own
//! `codex login` already writes). It is the default once that home holds a
//! usable sign-in for the account Codevalanche already runs as, unless the
//! person explicitly chose shared history (`codex-history-separation.json`).
//! That preference still selects a read source. A run uses a separate
//! app-owned write home authenticated by the native app sign-in.
use crate::configured::fsx;
use crate::{storage, trim_ecma, Context};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub const OWN_HOME_SEGMENTS: [&str; 2] = ["providers", "codex-subscription"];
pub const RUN_AUTH_SOURCE_HOME: &str = "CODEVALANCHE_DESKTOP_CODEX_RUN_AUTH_SOURCE_HOME";
pub const SEPARATION_FILE: &str = "codex-history-separation.json";
const SEPARATION_FORMAT: &str = "codevalanche.desktop.codex_history_separation.v1";

/// `path.resolve` of an absolute path: `.`/`..` and repeated or trailing
/// separators removed, without touching the file system.
pub fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                if out.parent().is_some() {
                    out.pop();
                }
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn user_data_root(ctx: &Context) -> Option<PathBuf> {
    if is_qa_profile(ctx) {
        return validated_qa_home(ctx).map(|_| ctx.user_data.clone());
    }
    let root = trim_ecma(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?);
    let root = Path::new(root);
    (!root.as_os_str().is_empty() && root.is_absolute()).then(|| lexical(root))
}

/// `resolveCodevalancheDesktopSharedCodexHome`: the CLI's own default home,
/// shared with the Codex app: `CODEX_HOME` when it is set, as the Codex CLI
/// reads it, otherwise `os.homedir()/.codex`. A test profile names its own
/// `CODEX_HOME`, so it never looks at the person's `~/.codex` (Ș4, 28 Nov 2026).
pub fn shared_home(ctx: &Context) -> Option<PathBuf> {
    if is_qa_profile(ctx) {
        return validated_qa_home(ctx);
    }
    if let Some(home) = env_home(&ctx.env) {
        let home = Path::new(home);
        return home.is_absolute().then(|| lexical(home));
    }
    let root = if cfg!(windows) {
        ctx.env("USERPROFILE").or_else(|| ctx.env("HOME"))
    } else {
        ctx.env("HOME").or_else(|| ctx.env("USERPROFILE"))
    }?;
    let root = Path::new(root);
    root.is_absolute().then(|| root.join(".codex"))
}

pub(crate) fn is_qa_profile(ctx: &Context) -> bool {
    codevalanche_harness_registry::qa_profile::agent_home(&ctx.user_data).is_some()
}

pub(crate) fn validated_qa_home(ctx: &Context) -> Option<PathBuf> {
    let home = codevalanche_harness_registry::qa_profile::codex_home(
        &ctx.user_data,
        env_home(&ctx.env).map(Path::new),
    )?;
    for (name, value) in &ctx.env {
        if (name.eq_ignore_ascii_case("CODEX_HOME")
            || name.eq_ignore_ascii_case("CODEVALANCHE_DESKTOP_CODEX_HOME")
            || name.eq_ignore_ascii_case(RUN_AUTH_SOURCE_HOME))
            && Path::new(value) != home.as_path()
        {
            return None;
        }
    }
    Some(home)
}

/// The Codex CLI is signed in on this computer, in the home the CLI itself
/// would use (`CODEX_HOME`, else `~/.codex`), and that home is not one of the
/// app's. It is only looked at: a run needs an app-owned home, so this never
/// makes Codex ready. It lets the list say "found, connect it once" instead of
/// a bare "not signed in".
pub fn cli_sign_in_outside_app(ctx: &Context) -> bool {
    let Some(home) = super::profiles::Provider::Codex.inherited_home(ctx) else {
        return false;
    };
    let home = lexical(&home);
    !comparable_path(&home).starts_with(comparable_path(&lexical(&ctx.user_data)))
        && sign_in(Some(&home)).usable
}

/// `resolveCodevalancheDesktopOwnCodexHome`: null outside the desktop app.
pub fn own_home(ctx: &Context) -> Option<PathBuf> {
    if is_qa_profile(ctx) {
        return validated_qa_home(ctx);
    }
    let root = user_data_root(ctx)?;
    Some(if comparable_path(&root) == comparable_path(&lexical(&ctx.user_data)) {
        super::process::codex_subscription_home(ctx)
    } else {
        OWN_HOME_SEGMENTS.iter().fold(root, |p, s| p.join(s))
    })
}

fn plain(path: &Path, directory: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| {
        !m.file_type().is_symlink() && if directory { m.is_dir() } else { m.is_file() }
    })
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SignIn {
    pub usable: bool,
    pub account_id: Option<String>,
}

static SIGN_IN_CACHE: Mutex<Option<HashMap<PathBuf, (String, SignIn)>>> = Mutex::new(None);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `readHomeSignIn`: usable when the CLI sign-in is current, or expired but
/// renewable by the CLI itself. Cached by the file's mtime and size.
pub fn sign_in(home: Option<&Path>) -> SignIn {
    let Some(home) = home.filter(|home| plain(home, true)) else {
        return SignIn::default();
    };
    let file = home.join("auth.json");
    let Ok(meta) = fs::symlink_metadata(&file) else {
        return SignIn::default();
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return SignIn::default();
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let key = format!("{mtime}:{}", meta.len());
    let mut cache = SIGN_IN_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((cached, value)) = cache.as_ref().and_then(|c| c.get(&file)) {
        if *cached == key {
            return value.clone();
        }
    }
    let value = fs::read(&file)
        .ok()
        .and_then(|bytes| serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)).ok())
        .and_then(|doc| super::profiles::inspect_codex_auth(&doc, now_ms()))
        .filter(|state| state["ready"] == true || state["renewable"] == true)
        .map(|state| SignIn {
            usable: true,
            account_id: state["accountRef"].as_str().map(str::to_owned),
        })
        .unwrap_or_default();
    cache
        .get_or_insert_with(HashMap::new)
        .insert(file, (key, value.clone()));
    value
}

/// `hasCodevalancheDesktopOwnCodexSignIn`: the own home holds a usable sign-in
/// for the account the shared home runs as (or the shared home has none), so
/// separation never switches the person's account on its own.
pub fn own_sign_in(ctx: &Context) -> bool {
    if is_qa_profile(ctx) {
        return false;
    }
    let own = sign_in(own_home(ctx).as_deref());
    if !own.usable {
        return false;
    }
    let shared = sign_in(shared_home(ctx).as_deref());
    !shared.usable || shared.account_id == own.account_id
}

/// `readSharedChoice`: the person chose to share history with the Codex app.
pub fn shared_chosen(ctx: &Context) -> bool {
    let Some(file) = user_data_root(ctx).map(|root| root.join(SEPARATION_FILE)) else {
        return false;
    };
    if !plain(&file, false) {
        return false;
    }
    fs::read_to_string(&file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .is_some_and(|doc| doc["format"] == SEPARATION_FORMAT && doc["separated"] == false)
}

/// `isCodevalancheDesktopCodexHistorySeparated`.
pub fn separated(ctx: &Context) -> bool {
    own_sign_in(ctx) && !shared_chosen(ctx)
}

/// `readCodevalancheDesktopCodexHistorySeparation`, the GET
/// `codex/history-separation` body after `ok`.
pub fn state(ctx: &Context) -> (bool, bool, bool) {
    let shared_chosen = shared_chosen(ctx);
    // The setup row asks whether another login is needed. A different
    // usable account already answers that, without authorizing a switch.
    let signed_in = !is_qa_profile(ctx) && sign_in(own_home(ctx).as_deref()).usable;
    (shared_chosen, signed_in, signed_in && !shared_chosen && own_sign_in(ctx))
}

/// The source that admitted a run using a different session of the same account.
pub(crate) fn run_auth_source(ctx: &Context) -> Option<PathBuf> {
    let source = Path::new(ctx.env(RUN_AUTH_SOURCE_HOME)?);
    let execution = Path::new(env_home(&ctx.env)?);
    for home in [source, execution] {
        if is_copied_run_home(&ctx.user_data, home) {
            return None;
        }
        validate_write_home(&ctx.user_data, home).ok()?;
    }
    let account = ready_account(execution)?;
    (sign_in(Some(source)).account_id.as_deref() == Some(account.as_str())).then(|| lexical(source))
}

/// The source used to verify configured sign-in references. A launch may
/// have a different app-owned write home for the same authentication.
pub fn resolve(ctx: &Context) -> Option<PathBuf> {
    if is_qa_profile(ctx) {
        return validated_qa_home(ctx);
    }
    if let Some(home) = env_home(&ctx.env).map(Path::new) {
        return run_auth_source(ctx).or_else(|| home.is_absolute().then(|| lexical(home)));
    }
    if separated(ctx) {
        return own_home(ctx);
    }
    shared_home(ctx)
}

const WRITE_HOME_UNAVAILABLE: &str = "native_codex_home_unavailable";
pub const SIGN_IN_REQUIRED: &str = "codex_cli_not_signed_in";
const MAX_AUTH_BYTES: usize = 1024 * 1024;

pub(super) fn comparable_path(path: &Path) -> PathBuf {
    if cfg!(windows) {
        let path = path.to_string_lossy().to_lowercase();
        if let Some(rest) = path.strip_prefix(r"\\?\unc\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        return PathBuf::from(path.strip_prefix(r"\\?\").unwrap_or(&path));
    }
    path.to_path_buf()
}

/// The old staging directory could hold a credential copied from outside the app.
pub(crate) fn is_copied_run_home(root: &Path, home: &Path) -> bool {
    let copied = lexical(root).join("codex-run-homes");
    comparable_path(&lexical(home)).starts_with(comparable_path(&copied))
}

/// Checks a destination under the app's trusted data root without writing.
pub fn validate_write_home(app_root: &Path, home: &Path) -> Result<(), &'static str> {
    if home.components().any(|part| part == Component::ParentDir) {
        return Err(WRITE_HOME_UNAVAILABLE);
    }
    let root = lexical(app_root);
    let home = lexical(home);
    let comparable_root = comparable_path(&root);
    let comparable_home = comparable_path(&home);
    if !root.is_absolute()
        || !home.is_absolute()
        || comparable_home == comparable_root
        || !comparable_home.starts_with(&comparable_root)
        || !super::profiles::plain_path(&home)
    {
        return Err(WRITE_HOME_UNAVAILABLE);
    }
    #[cfg(windows)]
    {
        // Windows also supports case-sensitive directories. A case-equivalent
        // prefix must identify the same directory on disk when it exists.
        let ancestor = home
            .ancestors()
            .find(|p| comparable_path(p) == comparable_root)
            .ok_or(WRITE_HOME_UNAVAILABLE)?;
        match fsx::lstat(&root) {
            Ok(expected) => {
                let actual = fsx::lstat(ancestor).map_err(|_| WRITE_HOME_UNAVAILABLE)?;
                if !expected.dir
                    || expected.link
                    || (actual.dev, actual.ino) != (expected.dev, expected.ino)
                {
                    return Err(WRITE_HOME_UNAVAILABLE);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && root == ancestor => {}
            _ => return Err(WRITE_HOME_UNAVAILABLE),
        }
    }
    for ancestor in home.ancestors() {
        match fs::canonicalize(ancestor) {
            Ok(real) if real.is_dir() && comparable_path(&real) == comparable_path(ancestor) => {
                return Ok(())
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            _ => return Err(WRITE_HOME_UNAVAILABLE),
        }
    }
    Err(WRITE_HOME_UNAVAILABLE)
}

/// The Codex sandbox state folders that the Node app (`shareCodexWindowsElevatedSandboxSetup`)
/// shared into app-owned homes as junctions pointing at the person's `~/.codex`.
const LEGACY_SANDBOX_LINKS: [&str; 2] = [".sandbox", ".sandbox-secrets"];

/// Migration: retire those junctions so an existing home stays usable. Only the
/// link itself is removed, never the folder it points to, and only directly
/// under an app-owned home. Without them Codex runs with its default sandbox,
/// exactly as in a home that was never shared.
pub fn retire_legacy_sandbox_links(root: &Path, home: &Path) {
    if validate_write_home(root, home).is_err() {
        return;
    }
    for name in LEGACY_SANDBOX_LINKS {
        let link = home.join(name);
        let Ok(stat) = fsx::lstat(&link) else { continue };
        if stat.link {
            // A directory junction or link is removed as a directory entry; the target is untouched.
            let _ = fs::remove_dir(&link).or_else(|_| fs::remove_file(&link));
        }
    }
}

/// Codex on Unix gives itself per-process aliases (`apply_patch`,
/// `codex-linux-sandbox`, ...): symlinks to its own executable under
/// `<CODEX_HOME>/tmp/arg0/codex-arg0*/`, made at every start and swept by the
/// next. Codex 0.179.0 names the folder after the system (`tmp/arg0-linux`).
/// They are Codex's scratch, never credentials or settings, so a scan of the
/// home checks that the folder is a real directory and does not descend into
/// it. Without this, the first `codex login` or run on Linux made its home
/// "invalid" for every later sign-in and run. Windows gets `.bat` files there,
/// no links.
#[cfg(unix)]
pub(super) fn is_codex_alias_scratch(home: &Path, directory: &Path) -> bool {
    let aliases = home.join("tmp");
    directory == aliases.join("arg0") || directory == aliases.join(format!("arg0-{}", std::env::consts::OS))
}
#[cfg(not(unix))]
pub(super) fn is_codex_alias_scratch(_home: &Path, _directory: &Path) -> bool {
    false
}

/// Reused homes may contain links left by earlier versions. A writer needs
/// the contents checked as well as the path to the home.
pub fn validate_run_home(root: &Path, home: &Path) -> Result<(), &'static str> {
    scan_writer(root, home, |_| {})
}

// Codex atomically replaces a plugin checkout while the process is starting.
// Discard the whole walk on a disappearing entry. Only a complete, clean
// traversal may succeed, including any new entries at the destination.
fn scan_writer(root: &Path, home: &Path, mut before_stat: impl FnMut(&Path)) -> Result<(), &'static str> {
    'scan: for attempt in 0..3 {
        validate_write_home(root, home)?;
        if attempt == 0 {
            retire_legacy_sandbox_links(root, home);
        }
        let mut pending = vec![home.to_owned()];
        while let Some(directory) = pending.pop() {
            before_stat(&directory);
            let result = check_writer_directory(home, &directory, &mut pending, attempt == 0);
            if let Err(error) = result {
                #[cfg(windows)]
                if attempt < 2 && entry_retired(&error)
                    && (directory == home || (plugin_scratch(home, &directory) && plugin_git_metadata(&directory)))
                {
                    // SQLite retires journals, Git renames lock files in waves.
                    // Give a second overlapping checkout time to finish before
                    // the last full walk. Never accept the interrupted walk.
                    if directory != home && attempt == 1 {
                        wait_for_retiring_checkout(home, &directory);
                    } else {
                        std::thread::sleep(std::time::Duration::from_millis(80));
                    }
                    continue 'scan;
                }
                let missing = error.kind() == std::io::ErrorKind::NotFound;
                if missing && attempt < 2 && plugin_scratch(home, &directory) {
                    wait_for_retiring_checkout(home, &directory);
                    continue 'scan;
                }
                return Err(WRITE_HOME_UNAVAILABLE);
            }
        }
        return Ok(());
    }
    Err(WRITE_HOME_UNAVAILABLE)
}

fn plugin_scratch(home: &Path, directory: &Path) -> bool {
    let Ok(relative) = directory.strip_prefix(home.join(".tmp")) else { return false };
    if relative.as_os_str().is_empty() { return true; }
    let Some(name) = relative.iter().next().and_then(|part| part.to_str()) else { return false };
    // Before plugins-clone-* Codex probes Git in a sibling .tmp/git-XXXXXX.
    // Its removal also invalidates the walk. Never skip or trust the subtree.
    name.starts_with("plugins-clone-")
        || name.strip_prefix("git-").is_some_and(|suffix| {
            suffix.len() == 6 && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

// Codex removes thousands of files in waves. Either retry can hit another
// wave, including a second checkout. Wait only on the named checkout,
// never on the whole cache. A timeout is not evidence that the home is safe:
// in every case restart validation at the root, with the original retry cap.
fn wait_for_retiring_checkout(home: &Path, directory: &Path) {
    let temp = home.join(".tmp");
    let Some(name) = directory.strip_prefix(&temp).ok().and_then(|path| path.iter().next()) else { return };
    let checkout = temp.join(name);
    let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while std::time::Instant::now() < until {
        if !fsx::lstat(&temp).is_ok_and(|s| s.dir && !s.link)
            || !fsx::lstat(&checkout).is_ok_and(|s| s.dir && !s.link)
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

fn check_writer_directory(home: &Path, directory: &Path, pending: &mut Vec<PathBuf>, allow_new: bool) -> std::io::Result<()> {
    let stat = match fsx::lstat(directory) {
        Ok(stat) => stat,
        Err(e) if allow_new && directory == home && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if !stat.dir || stat.link {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    if is_codex_alias_scratch(home, directory) {
        return Ok(());
    }
    check_entries(fs::read_dir(directory)?, pending, Scan::Writer)
}

#[cfg(test)]
#[path = "codex_home_checkout_tests.rs"]
mod checkout_tests;

#[derive(Clone, Copy)]
pub(super) enum Scan {
    Writer,
    Auxiliary,
}

/// The auxiliary reader tolerates a disappearing cache entry. Writers
/// reject it. Neither caller descends until every entry here is checked.
pub(super) fn check_entries(entries: fs::ReadDir, pending: &mut Vec<PathBuf>, mode: Scan) -> std::io::Result<()> {
    let mut batch = Vec::new();
    for entry in entries {
        let path = entry?.path();
        #[cfg(test)]
        if matches!(mode, Scan::Auxiliary) {
            super::process::auxiliary_probe::before_entry_stat(&path);
        }
        batch.push(path);
        if batch.len() == 256 {
            check_batch(&mut batch, pending, mode)?;
        }
    }
    check_batch(&mut batch, pending, mode)
}

// A Windows handle may outlive its last directory entry (zero links) or
// fail to open during removal. Never treat a link or denial as missing
// unless a fresh no-follow lookup actually reports the path gone.
#[cfg(windows)]
fn writer_entry_error(path: &Path, error: std::io::Error) -> std::io::Error {
    writer_entry_error_after(path, error, || std::thread::sleep(std::time::Duration::from_millis(20)))
}

#[cfg(windows)]
fn writer_entry_error_after(path: &Path, error: std::io::Error, mut pause: impl FnMut()) -> std::io::Error {
    use std::io::ErrorKind::{InvalidData, NotFound, PermissionDenied};
    if !matches!(error.kind(), InvalidData | PermissionDenied) {
        return error;
    }
    // On Windows a delete-pending file can still have directory metadata
    // while CreateFile already refuses it. A denial alone never allows a
    // rescan. Require a later no-follow lookup to prove actual absence.
    let settling = error.kind() == PermissionDenied && path.ancestors().any(|dir| {
        dir.file_name().and_then(|s| s.to_str()).is_some_and(|s| s.starts_with("plugins-clone-"))
            && dir.parent().is_some_and(|p| p.ends_with(".tmp"))
    });
    for pass in 0..=4 {
        match fs::symlink_metadata(path) {
            Err(missing) if missing.kind() == NotFound => return missing,
            Ok(meta) if settling && pass < 4 && meta.is_file() && !meta.is_symlink() => {
                pause();
            }
            _ => break,
        }
    }
    error
}

#[cfg(windows)]
#[derive(Debug)]
struct EntryRetired;
#[cfg(windows)]
impl std::fmt::Display for EntryRetired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("temporary entry removed") }
}
#[cfg(windows)]
impl std::error::Error for EntryRetired {}

#[cfg(windows)]
fn entry_retired(error: &std::io::Error) -> bool {
    error.get_ref().is_some_and(|e| e.is::<EntryRetired>())
}

#[cfg(windows)]
fn plugin_git_metadata(directory: &Path) -> bool {
    if !directory.ends_with(".git") { return false; }
    let Some(checkout) = directory.parent() else { return false };
    checkout.file_name().and_then(|s| s.to_str()).is_some_and(|s| s.starts_with("plugins-clone-"))
        && checkout.parent().is_some_and(|p| p.ends_with(".tmp"))
}

// A no-follow Windows handle can name the replaced file with zero links
// while the path already names its replacement. A second pathname lookup
// cannot tell that apart from a hard link. Use the original handle's count.
#[cfg(windows)]
fn check_replaceable_entry(path: &Path) -> std::io::Result<bool> {
    use std::io::{Error, ErrorKind::{InvalidData, NotFound}};
    let gone = || Error::new(NotFound, EntryRetired);
    match fsx::entry_handle_stat(path) {
        Ok(stat) if stat.link || (!stat.dir && !stat.file) => Err(InvalidData.into()),
        Ok(stat) if stat.dir => Ok(true),
        Ok(stat) => match stat.nlink {
            0 => Err(gone()),
            1 => Ok(false),
            _ => Err(InvalidData.into()),
        },
        Err(e) => {
            let e = writer_entry_error(path, e);
            if e.kind() == NotFound { Err(gone()) } else { Err(e) }
        }
    }
}

fn check_batch(batch: &mut Vec<PathBuf>, pending: &mut Vec<PathBuf>, mode: Scan) -> std::io::Result<()> {
    let check = |paths: &[PathBuf]| -> std::io::Result<Vec<PathBuf>> {
        let mut dirs = Vec::new();
        for path in paths {
            #[cfg(windows)]
            if matches!(mode, Scan::Writer) && (matches!(
                path.extension().and_then(|ext| ext.to_str()),
                Some("sqlite-journal" | "sqlite-shm" | "sqlite-wal")
            ) || ((path.ends_with("config") || path.extension().is_some_and(|ext| ext == "lock"))
                && path.parent().is_some_and(plugin_git_metadata))) {
                if check_replaceable_entry(path)? { dirs.push(path.clone()); }
                continue;
            }
            match fsx::single_entry_is_directory(path) {
                Ok(true) => dirs.push(path.clone()),
                Ok(false) => {}
                Err(e) if matches!(mode, Scan::Auxiliary) && e.kind() == std::io::ErrorKind::NotFound => {}
                #[cfg(windows)]
                Err(e) if matches!(mode, Scan::Writer) => return Err(writer_entry_error(path, e)),
                Err(e) => return Err(e),
            }
        }
        Ok(dirs)
    };
    if cfg!(windows) && batch.len() >= 48 {
        std::thread::scope(|scope| -> std::io::Result<()> {
            let (left, right) = batch.split_at(batch.len() / 2);
            let worker = std::thread::Builder::new().spawn_scoped(scope, || check(right))?;
            let first = check(left);
            let second = worker.join().map_err(|_| std::io::ErrorKind::Other)?;
            pending.extend(first?);
            pending.extend(second?);
            Ok(())
        })?;
    } else {
        pending.extend(check(batch)?);
    }
    batch.clear();
    Ok(())
}

/// Prepare an app-owned home for a writer. Recheck its actual destination
/// after creation and again when handing it to the process.
pub fn prepare_write_home(app_root: &Path, home: &Path) -> Result<(), &'static str> {
    validate_write_home(app_root, home)?;
    fs::create_dir_all(home).map_err(|_| WRITE_HOME_UNAVAILABLE)?;
    validate_write_home(app_root, home)
}

#[cfg(all(test, windows))]
#[path = "codex_home_legacy_links_test.rs"]
mod legacy_links_test;

#[cfg(test)]
#[path = "codex_home_s4_probe_test.rs"]
mod s4_probe_test;

#[cfg(all(test, unix))]
#[path = "codex_home_arg0_test.rs"]
mod arg0_test;

#[cfg(all(test, unix, feature = "connections"))]
#[path = "codex_renew_test.rs"]
mod renew_test;

/// A generated home can retain the elevated mode selected by native setup.
#[cfg(windows)]
pub fn config_selects_elevated_sandbox(config: &Path) -> bool {
    use std::io::Read;

    const MAX_CONFIG_BYTES: u64 = 1024 * 1024;
    let Ok(file) = fsx::open_nofollow(config) else { return false };
    let Ok(stat) = fsx::fstat(&file) else { return false };
    if !stat.file || stat.link || stat.nlink != 1 || stat.size > MAX_CONFIG_BYTES {
        return false;
    }
    let mut text = String::new();
    if file.take(MAX_CONFIG_BYTES + 1).read_to_string(&mut text).is_err()
        || text.len() as u64 > MAX_CONFIG_BYTES
    {
        return false;
    }
    text.parse::<toml::Value>().ok().is_some_and(|config| {
        config.get("windows").and_then(|windows| windows.get("sandbox"))
            .and_then(toml::Value::as_str) == Some("elevated")
    })
}

/// The credential source named in the environment, with Windows' casing.
pub fn env_home(env: &BTreeMap<String, String>) -> Option<&str> {
    env.get("CODEX_HOME")
        .or_else(|| {
            cfg!(windows)
                .then(|| {
                    env.iter()
                        .find(|(key, _)| key.eq_ignore_ascii_case("CODEX_HOME"))
                        .map(|(_, value)| value)
                })
                .flatten()
        })
        .map(|value| trim_ecma(value))
        .filter(|value| !value.is_empty())
}

/// Set both home names used by the desktop and the CLI.
pub fn set_write_home(env: &mut BTreeMap<String, String>, home: &Path) -> Result<(), &'static str> {
    let home = home.to_str().ok_or("native_path_unrepresentable")?;
    env.retain(|name, _| {
        if cfg!(windows) {
            !name.eq_ignore_ascii_case(RUN_AUTH_SOURCE_HOME)
        } else {
            name != RUN_AUTH_SOURCE_HOME
        }
    });
    for key in ["CODEX_HOME", "CODEVALANCHE_DESKTOP_CODEX_HOME"] {
        if cfg!(windows) {
            env.retain(|name, _| !name.eq_ignore_ascii_case(key));
        }
        env.insert(key.to_owned(), home.to_owned());
    }
    Ok(())
}

/// Resolves the source's account against native logins already owned by the app.
pub fn write_home(ctx: &Context, source: &Path) -> Result<PathBuf, &'static str> {
    let source_account = sign_in(Some(source)).account_id.ok_or(SIGN_IN_REQUIRED)?;
    write_home_for_account(ctx, source, |account| account == source_account)
}

/// Finds a usable native app session for the selected account. The source can
/// be preferred when it is already app-owned. A terminal home is read-only.
pub fn write_home_for_account(
    ctx: &Context,
    source: &Path,
    matches_account: impl Fn(&str) -> bool,
) -> Result<PathBuf, &'static str> {
    let root = lexical(&ctx.user_data);
    let mut unavailable = SIGN_IN_REQUIRED;
    let mut usable = |home: &Path| {
        if is_copied_run_home(&root, home)
            || validate_write_home(&root, home).is_err()
            || !ready_account(home).as_deref().is_some_and(&matches_account)
        {
            return false;
        }
        match validate_run_home(&root, home) {
            Ok(()) => true,
            Err(error) => {
                unavailable = error;
                false
            }
        }
    };
    app_homes(ctx, source).find(|home| usable(home)).ok_or(unavailable)
}

/// Where a run may sign in, in order: the source, the app's own home, the saved
/// accounts. The source can be a home outside the app; the caller checks.
fn app_homes<'a>(ctx: &'a Context, source: &Path) -> impl Iterator<Item = PathBuf> + 'a {
    use super::profiles::{self, Provider};

    let saved = move || {
        profiles::list(ctx, Provider::Codex).into_iter().filter_map(move |profile| {
            let id = profile["profileId"].as_str()?;
            Some(Provider::Codex.root(ctx).join(id))
        })
    };
    let own = move || super::process::codex_subscription_home(ctx);
    std::iter::once(lexical(source))
        .chain(std::iter::once_with(own))
        .chain(std::iter::once_with(saved).flatten())
}

/// How long the official Codex may take to renew a sign-in when a run starts.
const RENEWAL_TIME: Duration = Duration::from_secs(30);
/// A renewal that failed is not asked again for the same file this soon.
const RENEWAL_PAUSE: Duration = Duration::from_secs(30);

/// [`write_home_for_account`] for a run about to start. When the account's only
/// app-owned sign-in has expired but can be renewed, the official Codex renews
/// it in that home first.
/// The file Codex leaves decides; no token is read or written here.
pub fn run_home_for_account(
    ctx: &Context,
    source: &Path,
    matches_account: impl Fn(&str) -> bool,
) -> Result<PathBuf, &'static str> {
    let current = write_home_for_account(ctx, source, &matches_account);
    if current != Err(SIGN_IN_REQUIRED) {
        return current;
    }
    let root = lexical(&ctx.user_data);
    let deadline = Instant::now() + RENEWAL_TIME;
    for home in app_homes(ctx, source) {
        let expired = !is_copied_run_home(&root, &home)
            && sign_in(Some(&home)).account_id.as_deref().is_some_and(&matches_account)
            && super::profiles::codex_permission_error(&home).is_none()
            && validate_run_home(&root, &home).is_ok();
        if expired {
            renew(ctx, &home, deadline);
            if ready_account(&home).as_deref().is_some_and(&matches_account) {
                return write_home_for_account(ctx, &home, &matches_account);
            }
        }
    }
    current
}

/// Asks the official Codex once per home at a time: two renewals of one
/// sign-in would spend its refresh token twice.
fn renew(ctx: &Context, home: &Path, deadline: Instant) {
    type Attempt = Arc<Mutex<Option<(String, Instant)>>>;
    static ATTEMPTS: Mutex<BTreeMap<PathBuf, Attempt>> = Mutex::new(BTreeMap::new());
    let attempt = ATTEMPTS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(comparable_path(home))
        .or_default()
        .clone();
    let mut failed = attempt.lock().unwrap_or_else(|p| p.into_inner());
    if ready_account(home).is_some() {
        return;
    }
    let file = home.join("auth.json");
    let before = super::claude::fingerprint(&file).unwrap_or_default();
    if failed.as_ref().is_some_and(|(auth, at)| *auth == before && at.elapsed() < RENEWAL_PAUSE) {
        return;
    }
    let left = deadline.saturating_duration_since(Instant::now()).as_millis() as u64;
    if left == 0 {
        return;
    }
    let Some(executable) = super::process::owned_executable(ctx, super::profiles::Provider::Codex) else { return };
    let _ = crate::codex_metadata::request(
        ctx,
        &executable.path,
        home,
        "account/read",
        serde_json::json!({"refreshToken": true}),
        left,
    );
    *failed = ready_account(home)
        .is_none()
        .then(|| (super::claude::fingerprint(&file).unwrap_or_default(), Instant::now()));
}

/// The account a home's sign-in runs as when it is current (`ready`), read
/// without the stat checks the composition's identity owner adds.
pub fn ready_account(home: &Path) -> Option<String> {
    if super::profiles::codex_permission_error(home).is_some() {
        return None;
    }
    let bytes = storage::read_bytes(&home.join("auth.json"), MAX_AUTH_BYTES).ok()??;
    match super::profiles::inspect_codex_auth_bytes(&bytes, now_ms()) {
        super::profiles::CodexAuthState::Ready { account_id } => Some(account_id),
        _ => None,
    }
}
