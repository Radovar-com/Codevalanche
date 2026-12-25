//! `captureCodevalancheDesktopManagedConnectionRunGuard`
//! (`codevalancheDesktopManagedConnectionConfigurationRunGuard.ts`): what a run
//! of a native slot (Codex, Claude Code, Gemini, ZCode, the local servers and
//! the managed engine) or of a managed account captures before it starts, and
//! checks again before every prompt it sends. The captured identity is the one
//! the run was admitted under; a queued selection is never switched to a
//! sibling. API-key routes keep their own custody and get a guard that allows
//! everything.
use super::{
    fsx,
    identity::{self, Env},
    managed,
};
use crate::{accounts::profiles::{self, Provider}, Context};
use std::path::{Path, PathBuf};

/// The code a refused prompt carries (`managed_connection_new_run_unavailable`).
pub const DENIED: &str = "managed_connection_new_run_unavailable";

/// `SLOT`: the drivers that have a configured native slot.
pub fn slot_of(driver: &str) -> Option<&'static str> {
    Some(match driver {
        "codex" => "codex-primary",
        "anthropic-cli" => "claude-primary",
        "gemini" => "gemini-primary",
        "zai-plan" => "zcode-primary",
        "creator-local" => "creator-local",
        "lmstudio" => "lmstudio",
        "openai-compatible-local" => "openai-compatible-local",
        _ => return None,
    })
}

struct Bound {
    env: Env,
    slot: &'static str,
    harness: Option<&'static str>,
    profile_id: Option<String>,
    source_key: String,
    identity_file: PathBuf,
    configured: Option<String>,
}
pub struct RunGuard(Option<Bound>);

/// `resolveCodevalancheDesktop{Codex,Claude}ProfileHomeForConnection`: the
/// managed profile a connection id names, as (profile id, home).
fn profile_for(ctx: &Context, env: &Env, provider: Provider, harness: &'static str, connection: Option<&str>) -> Option<(String, PathBuf)> {
    let trimmed = crate::trim_ecma(connection?);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("cvconn_") {
        let found = identity::configured_profiles(env, harness).into_iter().find(|p| p.configured_connection_id == trimmed)?;
        return Some((found.profile_id.clone(), provider.root(ctx).join(&found.profile_id)));
    }
    // The default sign-in's own id never names a managed profile.
    if default_connection_id(ctx, provider).as_deref() == Some(trimmed) {
        return None;
    }
    profiles::guard_rows(ctx, provider)
        .into_iter()
        .find(|row| row["connectionId"] == trimmed)
        .and_then(|row| row["profileId"].as_str().map(|id| (id.to_owned(), provider.root(ctx).join(id))))
}

/// The id of the account signed in at the declared native home (Codex: `CODEX_HOME`
/// must be named; Claude: the config folder, or its parent when none is named).
pub fn default_connection_id(ctx: &Context, provider: Provider) -> Option<String> {
    let key = if provider == Provider::Codex { "CODEX_HOME" } else { "CLAUDE_CONFIG_DIR" };
    let named = ctx.env(key).map(crate::trim_ecma).filter(|v| !v.is_empty());
    let account = match provider {
        Provider::Codex => {
            let home = PathBuf::from(named?);
            let identity = profiles::codex_identity(&home, ctx.now_ms)?;
            profiles::text(&identity["accountRef"])?
        }
        Provider::Claude => {
            let home = provider.home(ctx)?;
            let metadata = if named.is_some() { home } else { home.parent()?.to_path_buf() };
            let record = profiles::read(&metadata.join(".claude.json"))?;
            profiles::text(&record["oauthAccount"]["emailAddress"])?.to_lowercase()
        }
    };
    Some(profiles::connection_id(provider.driver(), &account))
}

/// `path.relative(profilesRoot, home)` being exactly a profile id. Windows paths
/// compare without regard to case (`path.win32.relative`), so there the home of
/// `ACCT_...` under a differently spelled root is still that profile.
pub(crate) fn profile_id_of(profiles_root: &Path, home: &Path, case_insensitive: bool) -> Option<String> {
    let mut rest = home.components();
    for expected in profiles_root.components() {
        let got = rest.next()?;
        let same = if case_insensitive { got.as_os_str().to_string_lossy().to_lowercase() == expected.as_os_str().to_string_lossy().to_lowercase() } else { got == expected };
        if !same {
            return None;
        }
    }
    let id = rest.next()?.as_os_str().to_str()?;
    let hex = id.strip_prefix("acct_")?;
    (rest.next().is_none() && hex.len() == 8 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))).then(|| id.to_owned())
}

impl RunGuard {
    /// `captureCodevalancheDesktopManagedConnectionRunGuard(environment, driverId, legacyConnectionId)`.
    /// `ctx` carries the run's environment (`ctx.env`) and the profile folder it names.
    pub fn capture(ctx: &Context, driver_id: &str, legacy_connection_id: Option<&str>) -> Self {
        let Some(slot) = slot_of(driver_id) else { return Self(None) };
        let declared = ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(crate::trim_ecma).filter(|v| !v.is_empty());
        let Some(root) = declared else { return Self(None) };
        let env = Env::new(Some(root));
        let harness = match driver_id {
            "codex" => Some("codex"),
            "anthropic-cli" => Some("claude-code"),
            _ => None,
        };
        // The accounts of this profile folder, read from the folder the environment names.
        let mut scoped = ctx.clone();
        scoped.user_data = PathBuf::from(root);
        let provider = match harness {
            Some("codex") => Some(Provider::Codex),
            Some(_) => Some(Provider::Claude),
            None => None,
        };
        let named = |key: &str| {
            // A Codex run may borrow an app-owned session without changing the source that admitted it.
            use crate::accounts::codex_home::{self, RUN_AUTH_SOURCE_HOME};
            if key == "CODEX_HOME" && ctx.env(RUN_AUTH_SOURCE_HOME).is_some() {
                return codex_home::resolve(ctx);
            }
            ctx.env(key).filter(|v| !v.is_empty()).map(PathBuf::from)
        };
        let home: Option<PathBuf> = match (provider, harness) {
            (Some(provider), Some(harness)) => profile_for(&scoped, &env, provider, harness, legacy_connection_id)
                .map(|(_, home)| home)
                .or_else(|| named(if provider == Provider::Codex { "CODEX_HOME" } else { "CLAUDE_CONFIG_DIR" })),
            _ => None,
        };
        let profiles_root = harness.map(|h| fsx::join(Path::new(root), if h == "codex" { "codex-account-profiles" } else { "claude-account-profiles" }));
        // `path.relative(profilesRoot, path.resolve(home))` being exactly a profile id.
        let profile_id = profiles_root.as_ref().zip(home.as_ref()).and_then(|(profiles_root, home)| {
            let absolute = if home.is_absolute() { home.clone() } else { std::env::current_dir().ok()?.join(home) };
            profile_id_of(profiles_root, &fsx::resolve(&absolute), cfg!(windows))
        });
        let source_key = match (&profile_id, harness) {
            (Some(profile), Some(harness)) => format!("profile:{harness}:{profile}"),
            _ => format!("slot:{slot}"),
        };
        let identity_file = match (&profile_id, &profiles_root) {
            (Some(profile), Some(profiles_root)) => fsx::join(&fsx::join(profiles_root, profile), identity::IDENTITY_FILE),
            _ => fsx::join(&fsx::join(Path::new(root), "configured-connection-identities"), &format!("{slot}.json")),
        };
        let mut bound = Bound { env, slot, harness, profile_id, source_key, identity_file, configured: None };
        bound.configured = bound.read_identity();
        Self(Some(bound))
    }

    /// The identity the run was captured under (`None`: a route with no configured source).
    pub fn configured_connection_id(&self) -> Option<&str> {
        self.0.as_ref()?.configured.as_deref()
    }

    /// `canDispatchNewPrompt`.
    pub fn can_dispatch_new_prompt(&self) -> bool {
        self.0.as_ref().is_none_or(Bound::can_dispatch)
    }

    /// The start of `send` / `adopt`: the check, the source fence, the check again.
    /// The fence is held until the returned handle is dropped.
    pub fn begin(&self) -> Result<Held, &'static str> {
        let Some(bound) = &self.0 else { return Ok(Held(None)) };
        if !bound.can_dispatch() {
            return Err(DENIED);
        }
        let fence = managed::Fence::acquire(&bound.env, &bound.source_key).map_err(|_| DENIED)?;
        if !bound.can_dispatch() {
            fence.release();
            return Err(DENIED);
        }
        Ok(Held(Some(fence)))
    }
    /// `send(write)`: the write runs under the fence.
    pub fn send<T>(&self, write: impl FnOnce() -> T) -> Result<T, &'static str> {
        let _held = self.begin()?;
        Ok(write())
    }
}

/// The source fence of a prompt in flight; released when dropped.
pub struct Held(Option<managed::Fence>);
impl Drop for Held {
    fn drop(&mut self) {
        if let Some(fence) = self.0.take() {
            fence.release();
        }
    }
}

impl Bound {
    fn read_identity(&self) -> Option<String> {
        match (&self.profile_id, self.harness) {
            (Some(profile), Some(harness)) => identity::read_account(&self.env, harness, profile),
            _ => identity::read_slot(&self.env, self.slot),
        }
    }
    fn invalid_identity(&self) -> bool {
        if self.read_identity().is_some() {
            return false;
        }
        if fs_exists(&self.identity_file) {
            return true;
        }
        self.identity_file.parent().is_some_and(|dir| fsx::lstat(dir).is_ok_and(|s| s.link))
    }
    fn can_dispatch(&self) -> bool {
        if self.invalid_identity() || self.read_identity() != self.configured {
            return false;
        }
        // n10 native rule (15 Nov 2026): an unreadable policy falls back to
        // the last readable one, so the owner's decision stands; only a policy
        // that was never readable leaves the CLI as in its terminal (logged).
        let Some(rows) = managed::read_overlay_for_runs(&self.env) else {
            eprintln!("[codevalanche] managed connection policy unreadable and never read for {}; the CLI starts as in its terminal", self.source_key);
            return true;
        };
        let Some(record) = rows.iter().find(|row| Some(row.connection_id.as_str()) == self.configured.as_deref() || row.source_key == self.source_key) else {
            // Old profiles and slots without policy metadata keep their legacy behaviour.
            return true;
        };
        Some(record.connection_id.as_str()) == self.configured.as_deref() && record.source_key == self.source_key && !record.detached && record.enabled_for_new_runs
    }
}
/// `existsSync`: follows links, so a dangling one does not exist.
fn fs_exists(path: &Path) -> bool {
    std::fs::metadata(path).is_ok()
}

#[cfg(test)]
mod prompt_fence_tests {
    use super::*;
    use std::{fs, sync::mpsc, thread, time::Duration};

    fn prompt(root: &Path, slot: &'static str) -> RunGuard {
        RunGuard(Some(Bound {
            env: Env::new(Some(root.to_str().unwrap())),
            slot,
            harness: None,
            profile_id: None,
            source_key: format!("slot:{slot}"),
            identity_file: root.join("configured-connection-identities").join(format!("{slot}.json")),
            configured: None,
        }))
    }

    #[test]
    fn independent_sources_can_hold_prompts_concurrently() {
        let temp = tempfile::tempdir().unwrap();
        let root = fsx::realpath(temp.path()).unwrap();
        let first = prompt(&root, "claude-primary").begin().unwrap();
        let second = prompt(&root, "codex-primary");
        let (sent, received) = mpsc::channel();
        let worker = thread::spawn(move || second.send(|| sent.send("written").unwrap()));
        let before_release = received.recv_timeout(Duration::from_secs(5));
        drop(first);
        worker.join().unwrap().unwrap();
        assert_eq!(before_release, Ok("written"));
    }

    #[test]
    fn a_source_change_waits_for_its_own_prompt() {
        let temp = tempfile::tempdir().unwrap();
        let root = fsx::realpath(temp.path()).unwrap();
        let env = Env::new(Some(root.to_str().unwrap()));
        let first = prompt(&root, "claude-primary").begin().unwrap();
        let change = || managed::acquire_source_fence(&env, "slot:claude-primary");
        assert_eq!(change().err(), Some("managed_configuration_pending"));
        drop(first);
        change().unwrap().release();
    }

    fn interrupt_release(root: &Path, guard: &RunGuard) -> PathBuf {
        let held = guard.begin().unwrap();
        let lock = fs::read_dir(root).unwrap().map(|e| e.unwrap().path())
            .find(|p| p.extension().is_some_and(|ext| ext == "lock")).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // Another reader temporarily denies delete sharing.
            let reader = fs::OpenOptions::new().read(true).share_mode(3).open(&lock).unwrap();
            drop(held);
            drop(reader);
        }
        #[cfg(unix)]
        {
            // The real directory is temporarily unavailable at release.
            let away = root.with_file_name("away");
            fs::rename(root, &away).unwrap();
            drop(held);
            fs::rename(&away, root).unwrap();
        }
        assert!(lock.exists());
        lock
    }

    #[test]
    fn a_transient_release_error_does_not_block_the_next_prompt() {
        let temp = tempfile::tempdir().unwrap();
        let root = fsx::realpath(temp.path()).unwrap().join("profile");
        fs::create_dir(&root).unwrap();
        let guard = prompt(&root, "claude-primary");
        let lock = interrupt_release(&root, &guard);
        assert_eq!(guard.send(|| "written"), Ok("written"));
        assert!(!lock.try_exists().unwrap());
    }

    #[test]
    fn a_replaced_source_lock_is_preserved() {
        let temp = tempfile::tempdir().unwrap();
        let root = fsx::realpath(temp.path()).unwrap().join("profile");
        fs::create_dir(&root).unwrap();
        let guard = prompt(&root, "claude-primary");
        let lock = interrupt_release(&root, &guard);
        fs::rename(&lock, root.join("retired")).unwrap();
        let replacement = fsx::open_owned_lock(&lock).unwrap();
        let before = fs::read(&lock).unwrap();
        assert_eq!(guard.send(|| "written"), Err(DENIED));
        assert_eq!(fs::read(&lock).unwrap(), before);
        drop(replacement);
    }
}

#[cfg(test)]
mod profile_id {
    use super::profile_id_of;
    use std::path::Path;

    /// (root, home, case-insensitive, the profile id).
    const ROWS: &[(&str, &str, bool, Option<&str>)] = &[
        ("/u/claude-account-profiles", "/u/claude-account-profiles/acct_0000000b", false, Some("acct_0000000b")),
        ("/u/claude-account-profiles", "/u/claude-account-profiles/acct_0000000b", true, Some("acct_0000000b")),
        // Another spelling of the root or of the id: the same profile only where paths ignore case.
        ("/U/Claude-Account-Profiles", "/u/claude-account-profiles/acct_0000000b", false, None),
        ("/U/Claude-Account-Profiles", "/u/claude-account-profiles/acct_0000000b", true, Some("acct_0000000b")),
        // The id itself is matched exactly (`/^acct_[a-f0-9]{8}$/`), whatever the platform.
        ("/u/p", "/u/p/ACCT_0000000B", true, None),
        ("/u/p", "/u/p/acct_0000000B", true, None),
        // Not a direct child, not an id, not under the root, the root itself.
        ("/u/p", "/u/p/acct_0000000b/nested", false, None),
        ("/u/p", "/u/p/acct_0000000", false, None),
        ("/u/p", "/u/p/other", false, None),
        ("/u/p", "/u/q/acct_0000000b", false, None),
        ("/u/p", "/u/p", false, None),
        ("/u/p", "/u", false, None),
    ];

    #[test]
    fn a_home_is_a_profile_only_when_it_is_exactly_one_id_below_the_profiles_folder() {
        for (root, home, insensitive, expected) in ROWS {
            assert_eq!(profile_id_of(Path::new(root), Path::new(home), *insensitive).as_deref(), *expected, "{root} {home} {insensitive}");
        }
    }
}
