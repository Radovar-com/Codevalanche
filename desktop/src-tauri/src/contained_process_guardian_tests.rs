//! Linux: the read-only closure proof of a guardian-owned agent turn (the
//! retained Codex app-server path, `update_fn3_host::observe_retained_turn`).
//! These drive the real shipped `codevalanche-process-supervisor` guardian.
use super::*;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// The supervisor built from `desktop/native/rust` (release or debug), or the
/// one beside `FN3_AGENT_HELPER`, as the other guardian tests use.
fn supervisor() -> Option<PathBuf> {
    let name = "codevalanche-process-supervisor";
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("CODEVALANCHE_TEST_PROCESS_SUPERVISOR") {
        candidates.push(PathBuf::from(path));
    }
    if let Some(helper) = std::env::var_os("FN3_AGENT_HELPER") {
        candidates.push(PathBuf::from(helper).with_file_name(name));
    }
    let rust = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../native/rust/target");
    candidates.push(rust.join("release").join(name));
    candidates.push(rust.join("debug").join(name));
    let found = candidates.into_iter().find(|p| p.is_file());
    if found.is_none() {
        eprintln!("skipped: build codevalanche-process-supervisor (desktop/native/rust) first");
    }
    found
}

struct Turn {
    child: ContainedChild,
    root: tempfile::TempDir,
}

fn launch(helper: &std::path::Path, script: &str) -> Turn {
    let root = tempfile::tempdir().unwrap();
    let cwd = std::fs::canonicalize(root.path()).unwrap();
    let launch = serde_json::json!({
        "format": "codevalanche.agent-turn-guardian-launch/v1",
        "workspaceRoot": cwd, "custody": null,
        "attemptId": uuid::Uuid::new_v4().to_string(),
        "processIdentity": uuid::Uuid::new_v4().to_string(),
        "ownerPid": std::process::id(), "controllerPid": std::process::id(),
        "resumeRequired": true, "executable": "/bin/sh",
        "args": ["-c", script], "cwd": cwd,
    });
    let mut env = BTreeMap::new();
    env.insert("PATH".to_owned(), "/usr/bin:/bin".to_owned());
    let mut piped = create_contained_guardian_piped(helper, &launch, &env).unwrap();
    piped.child.resume().unwrap();
    Turn { child: piped.child, root }
}

fn alive(pid: libc::pid_t) -> bool {
    // A zombie still answers kill(0); read its state so only running counts.
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat.rfind(')').and_then(|end| stat[end + 1..].split_whitespace().next())
            .is_some_and(|state| state != "Z"),
        Err(_) => false,
    }
}

fn pids(path: &std::path::Path) -> Vec<libc::pid_t> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        let list: Vec<libc::pid_t> = text.split_whitespace().filter_map(|s| s.parse().ok()).collect();
        if list.len() >= 2 || Instant::now() >= deadline { return list; }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_live_descendant_keeps_the_turn_unconfirmed_even_after_the_cli_exits() {
    let Some(helper) = supervisor() else { return };
    // The CLI leaves one background child and one that escapes into its own
    // session, then exits: the tree is not empty although the root is gone.
    let mut turn = launch(&helper, "sleep 30 & echo $! >> pids; setsid sleep 30 & echo $! >> pids; exit 0");
    let identity = turn.child.identity();
    let pid = turn.child.pid;
    let descendants = pids(&turn.root.path().join("pids"));
    assert_eq!(descendants.len(), 2, "both descendants started");
    let deadline = Instant::now() + Duration::from_secs(5);
    while turn.child.exit_code().is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(turn.child.exit_code(), Some(0), "the CLI root itself has exited");
    assert_eq!(verify_named_containment_empty(identity, pid, Duration::ZERO),
        Err(ContainmentVerificationError::Unconfirmed), "a live descendant is never reported empty");
    assert_eq!(verify_named_containment_empty(identity, pid, Duration::from_millis(200)),
        Err(ContainmentVerificationError::Unconfirmed));
    assert!(descendants.iter().all(|pid| alive(*pid)), "the read-only proof never signals anything");

    // A process outside the containment (the user's own) survives Stop.
    let mut sentinel = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
    turn.child.terminate_and_confirm_empty(Duration::from_secs(5)).unwrap();
    let proof = verify_named_containment_empty(identity, pid, Duration::ZERO).unwrap();
    assert_eq!((proof.identity(), proof.root_pid()), (identity, pid));
    assert!(descendants.iter().all(|pid| !alive(*pid)), "Stop ended every contained descendant");
    assert!(alive(sentinel.id() as libc::pid_t), "Stop never touches a process outside the turn");
    let _ = sentinel.kill();
    let _ = sentinel.wait();
    drop(turn);
    assert_eq!(verify_named_containment_empty(identity, pid, Duration::ZERO),
        Err(ContainmentVerificationError::Unsupported), "a dropped owner leaves no evidence behind");
}

#[test]
fn a_turn_whose_whole_tree_ended_is_confirmed_empty_without_stopping_it() {
    let Some(helper) = supervisor() else { return };
    let turn = launch(&helper, "sleep 0.2 & exit 0");
    let identity = turn.child.identity();
    let pid = turn.child.pid;
    let proof = verify_named_containment_empty(identity, pid, Duration::from_secs(5)).unwrap();
    assert_eq!(proof.identity(), identity);
    assert_eq!(turn.child.exit_code(), Some(0), "it ended by itself with its own exit code");
}

#[test]
fn a_retained_server_that_is_still_running_stays_unconfirmed_and_untouched() {
    let Some(helper) = supervisor() else { return };
    // Codex app-server stays alive between turns: the turn's custody must not
    // fail, it must report "still running" and keep the process alive.
    let mut turn = launch(&helper, "exec sleep 30");
    let identity = turn.child.identity();
    let pid = turn.child.pid;
    for _ in 0..3 {
        assert_eq!(verify_named_containment_empty(identity, pid, Duration::ZERO),
            Err(ContainmentVerificationError::Unconfirmed));
    }
    assert!(alive(pid as libc::pid_t), "verification never stops the retained server");
    assert_eq!(verify_named_containment_empty(identity, pid + 1, Duration::ZERO),
        Err(ContainmentVerificationError::Unavailable), "another PID is not this containment");
    turn.child.terminate_and_confirm_empty(Duration::from_secs(5)).unwrap();
    assert!(!alive(pid as libc::pid_t));
}
