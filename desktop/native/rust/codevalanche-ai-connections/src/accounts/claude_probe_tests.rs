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

#[cfg(windows)]
#[test]
#[ignore = "process-wide IO counters require an isolated test process"]
fn absolute_claude_selection_does_not_scan_an_unrelated_path() {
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
