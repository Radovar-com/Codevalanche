use super::*;
use crate::{HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Barrier,
};

struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("authentication status runs through the local CLI")
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        unreachable!()
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        unreachable!()
    }
}

const POSITIVE: &str = r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"first@example.test","subscriptionType":"pro"}"#;

#[cfg(target_os = "linux")]
mod linux_launchers {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn fixture() -> (tempfile::TempDir, Context, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let launcher = home.join(".local/bin/claude");
        fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        let env = BTreeMap::from([
            ("HOME".to_owned(), home.display().to_string()),
            ("PATH".to_owned(), String::new()),
        ]);
        let ctx =
            Context::new(home.join("data"), env, 0, Arc::new(Offline), Arc::new(Offline)).unwrap();
        (dir, ctx, launcher)
    }

    fn image(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"fixture never executed").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(codevalanche_platform::launch::executable_file(path));
    }

    fn check(ctx: &Context, expected: Option<&Path>) {
        let home = Provider::Claude.home(ctx).unwrap();
        let response = body(ctx, &detect(ctx, &home), false);
        assert_eq!(response["installed"], json!(expected.is_some()));
        assert_eq!(response["executable"], json!(expected));
        assert_eq!(response["signedIn"], false);
        let owned = process::owned_executable(ctx, Provider::Claude);
        assert_eq!(owned.as_ref().map(|exe| exe.path.as_path()), expected);
        if let Some(exe) = owned {
            assert_eq!(exe.base_command().get_program(), exe.path.as_os_str());
        }
    }

    #[test]
    fn the_versioned_installation_reports_and_selects_the_same_image() {
        let (_dir, ctx, launcher) = fixture();
        let target = Path::new(ctx.env("HOME").unwrap()).join(".local/share/claude/versions/1.2.3");
        image(&target);
        symlink(&target, &launcher).unwrap();
        check(&ctx, Some(&target));
    }

    #[test]
    fn the_package_launcher_selects_its_relative_native_image() {
        let (_dir, ctx, launcher) = fixture();
        let package = "lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe";
        let target = Path::new(ctx.env("HOME").unwrap())
            .join(".local")
            .join(package);
        image(&target);
        symlink(Path::new("..").join(package), &launcher).unwrap();
        check(&ctx, Some(&target));
    }

    const PACKAGE: &str = "lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe";

    fn package_path(ctx: &Context) -> PathBuf {
        Path::new(ctx.env("HOME").unwrap()).join(".local").join(PACKAGE)
    }

    #[test]
    fn keeps_custom_path_package_links_unavailable() {
        let (dir, mut ctx, _) = fixture();
        let other = dir.path().canonicalize().unwrap().join("custom");
        fs::create_dir_all(other.join("bin")).unwrap();
        image(&other.join(PACKAGE));
        symlink(Path::new("..").join(PACKAGE), other.join("bin/claude")).unwrap();
        // A named command must use the synthetic PATH even when a host also
        // has a system-wide default. Check both the link and a direct image.
        ctx.env.insert("CODEVALANCHE_CLAUDE_CLI_PATH".into(), "claude".into());
        ctx.env.insert("PATH".into(), other.join("bin").display().to_string());
        check(&ctx, None);
        let direct = other.join("direct/claude");
        image(&direct);
        ctx.env.insert("PATH".into(), other.join("direct").display().to_string());
        check(&ctx, Some(&direct));
    }

    #[test]
    fn keeps_explicit_package_link_unavailable() {
        let (_dir, mut ctx, launcher) = fixture();
        image(&package_path(&ctx));
        symlink(Path::new("..").join(PACKAGE), &launcher).unwrap();
        ctx.env.insert(
            "CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(),
            launcher.display().to_string(),
        );
        check(&ctx, None);
    }

    #[test]
    fn keeps_a_different_package_prefix_unavailable() {
        let (dir, ctx, launcher) = fixture();
        let other = dir.path().canonicalize().unwrap().join("custom").join(PACKAGE);
        image(&other);
        symlink(other, launcher).unwrap();
        check(&ctx, None);
    }

    #[test]
    fn keeps_package_scripts_and_other_packages_unavailable() {
        for name in [
            "lib/node_modules/@anthropic-ai/claude-code/cli.js",
            "lib/node_modules/other/bin/claude.exe",
        ] {
            let (_dir, ctx, launcher) = fixture();
            let prefix = Path::new(ctx.env("HOME").unwrap()).join(".local");
            image(&prefix.join(name));
            symlink(Path::new("..").join(name), launcher).unwrap();
            check(&ctx, None);
        }
    }

    #[test]
    fn keeps_a_second_launcher_unavailable() {
        let (_dir, ctx, launcher) = fixture();
        let target = package_path(&ctx);
        let other = target.with_file_name("other");
        image(&other);
        symlink(other, &target).unwrap();
        symlink(Path::new("..").join(PACKAGE), launcher).unwrap();
        check(&ctx, None);
    }

    #[test]
    fn keeps_non_executable_package_images_unavailable() {
        let (_dir, ctx, launcher) = fixture();
        let target = package_path(&ctx);
        image(&target);
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        symlink(Path::new("..").join(PACKAGE), launcher).unwrap();
        check(&ctx, None);
    }

    #[test]
    fn a_direct_installation_still_works() {
        let (_dir, ctx, launcher) = fixture();
        image(&launcher);
        check(&ctx, Some(&launcher));
    }

    #[test]
    fn unrelated_images_and_scripts_stay_unavailable() {
        for name in ["other/1.2.3", "share/claude/versions/cli.js"] {
            let (_dir, ctx, launcher) = fixture();
            let prefix = Path::new(ctx.env("HOME").unwrap()).join(".local");
            let target = prefix.join(name);
            image(&target);
            symlink(&target, &launcher).unwrap();
            check(&ctx, None);
        }
    }

    #[test]
    fn a_linked_versions_directory_stays_unavailable() {
        let (_dir, ctx, launcher) = fixture();
        let prefix = Path::new(ctx.env("HOME").unwrap()).join(".local");
        let versions = prefix.join("share/claude/versions");
        image(&prefix.join("storage/1.2.3"));
        fs::create_dir_all(versions.parent().unwrap()).unwrap();
        symlink(prefix.join("storage"), &versions).unwrap();
        symlink(versions.join("1.2.3"), &launcher).unwrap();
        check(&ctx, None);
    }

    #[test]
    fn a_version_without_execute_permission_stays_unavailable() {
        let (_dir, ctx, launcher) = fixture();
        let target = Path::new(ctx.env("HOME").unwrap()).join(".local/share/claude/versions/1.2.3");
        image(&target);
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&target, &launcher).unwrap();
        check(&ctx, None);
    }

    #[test]
    fn an_explicit_selection_cannot_turn_into_automatic_discovery() {
        let (_dir, mut ctx, launcher) = fixture();
        let target = Path::new(ctx.env("HOME").unwrap()).join(".local/share/claude/versions/1.2.3");
        image(&target);
        symlink(&target, &launcher).unwrap();
        ctx.env.insert(
            "CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(),
            launcher.display().to_string(),
        );
        check(&ctx, None);
        ctx.env.insert(
            "CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(),
            target.display().to_string(),
        );
        check(&ctx, Some(&target));
    }
}

#[cfg(windows)]
fn windows_probe_fixture() -> (tempfile::TempDir, PathBuf, Context) {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("claude-profile");
    fs::create_dir(&home).unwrap();
    fs::write(home.join(".credentials.json"), b"initial fixture").unwrap();
    let exe = dir.path().join("claude.exe");
    fs::write(&exe, b"fixture never executed").unwrap();
    let env = BTreeMap::from([
        (
            "CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(),
            exe.display().to_string(),
        ),
        ("CLAUDE_CONFIG_DIR".to_owned(), home.display().to_string()),
    ]);
    let now = chrono::Utc::now().timestamp_millis();
    let ctx = Context::new(
        dir.path().join("data"),
        env,
        now,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    assert!(
        detect(&ctx, &home).installed,
        "fixture executable is discovered"
    );
    (dir, home, ctx)
}

/// Process-wide I/O counters also count every other test running in the same
/// process. A measuring test calls this first: in a normal run it re-runs only
/// itself in a fresh process, checks that copy passed and returns true; in that
/// copy it returns false and the test measures alone.
#[cfg(windows)]
fn passed_in_a_process_of_its_own() -> bool {
    const ALONE: &str = "CODEVALANCHE_TEST_MEASURE_ALONE";
    if std::env::var_os(ALONE).is_some() {
        return false;
    }
    let test = std::thread::current().name().expect("libtest names each test thread").to_owned();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &test, "--nocapture", "--test-threads=1"])
        .env(ALONE, "1")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{test} alone:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    true
}

#[cfg(windows)]
#[test]
fn absolute_claude_selection_does_not_scan_an_unrelated_path() {
    if passed_in_a_process_of_its_own() {
        return;
    }
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessIoCounters, IO_COUNTERS};
    let (dir, _, mut ctx) = windows_probe_fixture();
    let expected = dir.path().join("claude.exe");
    let other = || {
        let mut counters = IO_COUNTERS::default();
        // SAFETY: the pseudo-handle is valid for this process and the output is writable.
        assert_ne!(unsafe { GetProcessIoCounters(GetCurrentProcess(), &mut counters) }, 0);
        counters.OtherOperationCount
    };
    let mut measure = |path: &str| {
        ctx.env.insert("PATH".into(), path.into());
        let start = std::time::Instant::now();
        let initial = other();
        for _ in 0..20 {
            let selected = process::owned_executable(&ctx, Provider::Claude).unwrap();
            assert_eq!(selected.path, expected);
        }
        let cost = other() - initial;
        let directories = path.split(';').filter(|item| !item.is_empty()).count();
        eprintln!("20 lookups, {directories} directories, {cost} IO Other, {:?}", start.elapsed());
        cost
    };
    let paths = (0..64).map(|i| {
        let path = dir.path().join(format!("bin{i}"));
        fs::create_dir(&path).unwrap();
        path.display().to_string()
    }).collect::<Vec<_>>().join(";");
    let short = measure("");
    let long = measure(&paths);
    let repeat = measure(&paths);
    let control = measure("");
    assert!(long.min(repeat) <= short.max(control) + 20, "unused PATH probes");
}

#[cfg(windows)]
#[test]
fn claude_selection_still_observes_path_order_and_current_configuration() {
    let (dir, _, mut ctx) = windows_probe_fixture();
    let first = dir.path().join("first");
    let second = dir.path().join("second");
    for folder in [&first, &second] {
        fs::create_dir(folder).unwrap();
        fs::write(folder.join("chosen.exe"), b"fixture never executed").unwrap();
    }
    let key = "CODEVALANCHE_CLAUDE_CLI_PATH";
    let select = |ctx: &Context| process::executable(ctx, Provider::Claude);
    ctx.env.insert(key.into(), "chosen.exe".into());
    ctx.env.insert("PATH".into(), format!("{};{}", first.display(), second.display()));
    assert_eq!(select(&ctx), Some(first.join("chosen.exe")));
    fs::rename(first.join("chosen.exe"), first.join("previous.exe")).unwrap();
    assert_eq!(select(&ctx), Some(second.join("chosen.exe")));
    ctx.env.insert(key.into(), first.join("chosen.exe").display().to_string());
    assert_eq!(select(&ctx), None, "missing explicit file cannot fall back to PATH");
    ctx.env.insert(key.into(), first.join("previous.exe").display().to_string());
    assert_eq!(select(&ctx), Some(first.join("previous.exe")));
}

#[cfg(windows)]
#[test]
fn logout_during_a_windows_status_timeout_does_not_restore_verified_account() {
    let (_dir, home, ctx) = windows_probe_fixture();
    let seeded = probe_for_run_using(&ctx, &home, &|_, _, _, _| Ok((true, POSITIVE.to_owned()))).0;
    assert!(seeded.signed_in());
    assert_eq!(seeded.account.as_deref(), Some("first@example.test"));
    assert_eq!(seeded.plan.as_deref(), Some("pro"));

    let mut pending = ctx.clone();
    pending.now_ms += 1;
    let stable = probe_with(&pending, &home, false, None, &|_, _, _, _| {
        Err("fixture status timeout".into())
    })
    .0;
    assert!(stable.signed_in());
    assert_eq!(stable.account, seeded.account);
    assert_eq!(stable.plan, seeded.plan);

    let mut logout = pending.clone();
    logout.now_ms += 10;
    let result = probe_with(&pending, &home, false, None, &|_, _, _, _| {
        let before_logout = detect(&logout, &home);
        assert!(before_logout.signed_in());
        assert!(record(&logout, &before_logout, "invalid", None));
        let marker = fs::read(marker_path(&logout, &home)).unwrap();
        let marker: Value = crate::json_compat::from_slice(&marker).unwrap();
        assert_eq!(marker["state"], "invalid");
        assert_eq!(detect(&logout, &home).state, "invalid");
        let after_logout = detect(&pending, &home);
        assert_eq!(after_logout.fingerprint, before_logout.fingerprint);
        assert_eq!(after_logout.state, "unverified");
        Err("fixture status timeout".into())
    })
    .0;
    assert!(
        !result.signed_in(),
        "late timeout restored stale signed-in status"
    );
    assert!(result.account.is_none());
    assert!(result.plan.is_none());
    assert_eq!(detect(&logout, &home).state, "invalid");
}

#[cfg(windows)]
#[test]
fn four_concurrent_windows_runs_share_one_fresh_proof_after_rotation() {
    let (dir, home, ctx) = windows_probe_fixture();
    let credential = home.join(".credentials.json");
    let before = fingerprint(&credential).unwrap();
    let calls = AtomicUsize::new(0);
    // The cache correctly refuses a proof from a later clock. Let the
    // earliest caller acquire the flight before releasing its three peers.
    let ready = Barrier::new(4);
    let status = |_: &Context, _: &Path, _: &Path, _: Option<&Path>| {
        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            ready.wait();
            fs::write(&credential, b"rotated credential fixture").unwrap();
        }
        Ok((true, POSITIVE.to_owned()))
    };
    let outcomes = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..4)
            .rev()
            .map(|index| {
                let mut context = ctx.clone();
                context.now_ms += index;
                let (ready, home, status) = (&ready, &home, &status);
                scope.spawn(move || {
                    if index != 0 { ready.wait(); }
                    probe_for_run_using(&context, home, status).0
                })
            })
            .collect();
        workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>()
    });
    let after = fingerprint(&credential).unwrap();
    let accepted = outcomes
        .iter()
        .filter(|proof| {
            proof.signed_in()
                && proof.fingerprint.as_deref() == Some(after.as_str())
                && proof.account.as_deref() == Some("first@example.test")
        })
        .count();
    println!(
        "attempts={} verified_fresh={accepted}/4",
        calls.load(Ordering::SeqCst)
    );
    assert_ne!(before, after);
    assert_eq!(accepted, 4);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "one invalidated check and one shared valid check"
    );

    let mut later = ctx.clone();
    later.now_ms += 10;
    assert!(record(&later, &detect(&later, &home), "invalid", None));
    let signed_out = |_: &Context, _: &Path, _: &Path, _: Option<&Path>| {
        calls.fetch_add(1, Ordering::SeqCst);
        Ok((true, r#"{"loggedIn":false}"#.to_owned()))
    };
    let rejected = probe_for_run_using(&later, &home, &signed_out).0;
    assert!(!rejected.signed_in());
    assert!(rejected.account.is_none());
    assert_eq!(
        calls.load(Ordering::SeqCst),
        3,
        "logout invalidates the cache"
    );

    let other_home = dir.path().join("other-claude-profile");
    fs::create_dir(&other_home).unwrap();
    fs::write(
        other_home.join(".credentials.json"),
        b"other credential fixture",
    )
    .unwrap();
    let mut other = later.clone();
    other.user_data = dir.path().join("second-data");
    other
        .env
        .insert("CLAUDE_CONFIG_DIR".into(), other_home.display().to_string());
    let other_status = |_: &Context, _: &Path, _: &Path, _: Option<&Path>| {
        Ok((true, POSITIVE.replace("first@", "second@")))
    };
    let other_proof = probe_for_run_using(&other, &other_home, &other_status).0;
    assert!(other_proof.signed_in());
    assert_eq!(other_proof.account.as_deref(), Some("second@example.test"));
    assert_ne!(other_proof.fingerprint.as_deref(), Some(after.as_str()));
}

/// The default folder with a fake Claude Code in it, as the app and the terminal share it.
fn shared_default_home(root: &Path) -> (std::path::PathBuf, Context) {
    let home = root.join(".claude");
    fs::create_dir(&home).unwrap();
    let exe = root.join(if cfg!(windows) { "claude.exe" } else { "claude" });
    fs::write(&exe, b"inert fixture").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let env = BTreeMap::from([
        ("CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(), exe.display().to_string()),
        ("HOME".to_owned(), root.display().to_string()),
        ("USERPROFILE".to_owned(), root.display().to_string()),
        ("CLAUDE_CONFIG_DIR".to_owned(), home.display().to_string()),
    ]);
    let ctx = Context::new(root.join("data"), env, 1_800_000_000_000, Arc::new(Offline), Arc::new(Offline)).unwrap();
    (home, ctx)
}

/// What Claude Code 2.1.358 writes was read from the real program: a sign-in
/// touches the login and only its own `.claude.json`, with `profileFetchedAt`.
#[test]
fn the_newest_sign_in_decides_whether_the_terminal_changed_the_account() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let (home, ctx) = shared_default_home(root);
    let mut login = 0;
    let mut sign_in = |folder: &Path, name: &str, at: Option<u64>| {
        login += 1;
        fs::write(home.join(".credentials.json"), format!("login fixture {login}")).unwrap();
        let mut account = serde_json::json!({"emailAddress": format!("{name}@example.test")});
        if let Some(at) = at {
            account["profileFetchedAt"] = at.into();
        }
        fs::write(folder.join(".claude.json"), serde_json::json!({"oauthAccount": account}).to_string()).unwrap();
    };
    let signed_in = || {
        let status = probe_with(&ctx, &home, true, None, &|_, _, _, _| Ok((true, POSITIVE.to_owned()))).0;
        assert_eq!(detect(&ctx, &home).signed_in(), status.signed_in());
        status.signed_in()
    };
    // The terminal used another account once; then the person signs in from the
    // app. The two files stay different, also across an update of the app.
    sign_in(root, "terminal", Some(1_000));
    sign_in(&home, "first", Some(2_000));
    assert!(signed_in(), "a sign-in made in the app holds");
    // The terminal signs in again, to the very same account as before.
    sign_in(root, "terminal", Some(3_000));
    assert!(!signed_in(), "the login is now the terminal's");
    // Signing in again from the app is the way out, each time.
    sign_in(&home, "first", Some(4_000));
    assert!(signed_in(), "a new sign-in from the app holds");
    // A record from before Claude Code stamped them is the older one. Where
    // neither says when, no newer sign-in is known: an update of the app asks
    // nobody whose account works to sign in again. The next one is stamped.
    sign_in(root, "terminal", None);
    assert!(signed_in());
    sign_in(&home, "first", None);
    assert!(signed_in());
    sign_in(root, "terminal", Some(5_000));
    assert!(!signed_in());
    sign_in(&home, "first", Some(5_000));
    assert!(!signed_in(), "the same instant decides nothing");
}

#[test]
fn conflicting_default_identities_do_not_confirm_a_stale_account() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let home = root.join(".claude");
    fs::create_dir(&home).unwrap();
    let credential = home.join(".credentials.json");
    fs::write(&credential, b"initial fixture").unwrap();
    let exe = root.join(if cfg!(windows) { "claude.exe" } else { "claude" });
    fs::write(&exe, b"inert fixture").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let env = BTreeMap::from([
        ("CODEVALANCHE_CLAUDE_CLI_PATH".to_owned(), exe.display().to_string()),
        ("HOME".to_owned(), root.display().to_string()),
        ("USERPROFILE".to_owned(), root.display().to_string()),
        ("CLAUDE_CONFIG_DIR".to_owned(), home.display().to_string()),
    ]);
    let ctx = Context::new(root.join("data"), env, 1_800_000_000_000, Arc::new(Offline), Arc::new(Offline)).unwrap();
    let local = home.join(".claude.json");
    let terminal = root.join(".claude.json");
    let first = r#"{"oauthAccount":{"emailAddress":"first@example.test"}}"#;
    // The terminal's new sign-in, stamped as every sign-in of Claude Code is.
    let second = r#"{"oauthAccount":{"emailAddress":"another@example.test","profileFetchedAt":2000}}"#;
    fs::write(&local, first).unwrap();
    fs::write(&terminal, first).unwrap();
    let check = |answer: &str| {
        let status = probe_with(&ctx, &home, true, None, &|_, _, _, _| Ok((true, answer.to_owned()))).0;
        body(&ctx, &status, false)
    };
    assert_eq!(check(POSITIVE)["accountRef"], "first@example.test");
    fs::write(&terminal, second).unwrap();
    let cached = check(POSITIVE);
    assert_eq!(cached["signedIn"], false);
    assert!(cached["accountRef"].is_null());
    assert!(!detect(&ctx, &home).signed_in());
    fs::write(&credential, b"replacement fixture").unwrap();
    let stale = check(POSITIVE);
    assert_eq!(stale["signedIn"], false);
    assert!(stale["connectionId"].is_null());
    fs::write(&local, second).unwrap();
    let recovered = check(&POSITIVE.replace("first@", "another@"));
    assert_eq!(recovered["signedIn"], true);
    assert_eq!(recovered["accountRef"], "another@example.test");
}

#[cfg(windows)]
#[test]
fn an_older_request_clock_cannot_reuse_a_newer_claude_proof() {
    let (_dir, home, mut ctx) = windows_probe_fixture();
    let calls = AtomicUsize::new(0);
    let status = |_: &Context, _: &Path, _: &Path, _: Option<&Path>| {
        calls.fetch_add(1, Ordering::SeqCst);
        Ok((true, POSITIVE.to_owned()))
    };
    assert!(probe_for_run_using(&ctx, &home, &status).0.signed_in());
    ctx.now_ms -= 1;
    assert!(probe_for_run_using(&ctx, &home, &status).0.signed_in());
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
