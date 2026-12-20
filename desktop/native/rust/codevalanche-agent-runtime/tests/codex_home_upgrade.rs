//! The Automatic admission and contained launch using a synthetic pre-upgrade profile.
#[path = "support/codex_home_reconnect.rs"]
mod reconnect;
use reconnect::native_composition;

use codevalanche_agent_process::{AgentProcess, ProcessEvent};
use codevalanche_agent_runtime::{
    ports::LaunchMaterial,
    provider_routes::native_default::{capture, Launch, UNAVAILABLE},
};
use codevalanche_ai_connections::{
    accounts::codex_home,
    configured::{fsx, identity},
    feed::run_source::NativeRunSource,
    Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError,
};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

struct NoTransport;
impl HttpTransport for NoTransport {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("fixture".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("fixture".into())
    }
}

fn write_auth(home: &Path, fixture: &serde_json::Value, kind: &str) {
    fsx::ensure_private_directory(home).unwrap();
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(home.join("auth.json")).unwrap();
    file.write_all(fixture["auth"][kind].as_str().unwrap().as_bytes())
        .unwrap();
}

fn junction(root: &Path, path: &Path, target: &Path) {
    assert!(path.starts_with(root) && target.starts_with(root));
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, path).unwrap();
    #[cfg(windows)]
    {
        let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
        let status = std::process::Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"))
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:SOL14_LINK -Target $env:SOL14_TARGET | Out-Null"])
            .env_clear()
            .env("SystemRoot", &system)
            .env("HOME", root)
            .env("USERPROFILE", root)
            .env("TEMP", root)
            .env("TMP", root)
            .env("SOL14_LINK", path)
            .env("SOL14_TARGET", target)
            .current_dir(root)
            .status().unwrap();
        assert!(status.success());
    }
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, (SystemTime, Option<Vec<u8>>)> {
    let mut result = BTreeMap::new();
    let mut paths = vec![root.to_owned()];
    while let Some(path) = paths.pop() {
        let metadata = fs::symlink_metadata(&path).unwrap();
        let stat = fsx::lstat(&path).unwrap();
        let bytes = if stat.link {
            None
        } else if stat.dir {
            paths.extend(
                fs::read_dir(&path)
                    .unwrap()
                    .map(|entry| entry.unwrap().path()),
            );
            None
        } else {
            Some(fs::read(&path).unwrap())
        };
        result.insert(path, (metadata.modified().unwrap(), bytes));
    }
    result
}

#[test]
fn owned_home_upgrade_continues_the_thread_present_in_a_clean_owned_profile() {
    if let Some(expected) = std::env::var_os("SOL14_UPGRADE_CHILD_HOME") {
        let home = PathBuf::from(expected);
        assert_eq!(
            std::env::var_os("CODEX_HOME").map(PathBuf::from).as_deref(),
            Some(home.as_path())
        );
        assert_eq!(
            std::env::var_os("CODEVALANCHE_DESKTOP_CODEX_HOME")
                .map(PathBuf::from)
                .as_deref(),
            Some(home.as_path())
        );
        let thread_path = home.join("sessions/thread.jsonl");
        let existing = fs::read(&thread_path).unwrap();
        assert!(
            existing == b"existing app thread\n" || existing == b"existing app thread\ncontinued\n"
        );
        let mut thread = fs::OpenOptions::new()
            .append(true)
            .open(thread_path)
            .unwrap();
        thread.write_all(b"continued\n").unwrap();
        return;
    }

    let temp =
        tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("synthetic test root"))
            .unwrap();
    let root = temp.path();
    let app = root.join("app");
    let personal = root.join("personal");
    let terminal = personal.join(".codex");
    let sandbox = terminal.join(".sandbox");
    let source = app.join("providers/codex-subscription");
    let same_account = app.join("codex-account-profiles/acct_00000001");
    let other_account = app.join("codex-account-profiles/acct_00000002");
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/codex-home-node.json"
    ))
    .unwrap();
    write_auth(&source, &fixture, "ready-a");
    write_auth(&other_account, &fixture, "ready-b");
    fs::create_dir_all(source.join("sessions")).unwrap();
    fs::write(
        source.join("sessions/older-thread.jsonl"),
        b"legacy home thread\n",
    )
    .unwrap();
    fs::create_dir_all(&sandbox).unwrap();
    fs::write(sandbox.join("sentinel"), b"terminal sandbox state").unwrap();
    fs::write(terminal.join("terminal-thread"), b"terminal history").unwrap();
    junction(root, &source.join(".sandbox"), &sandbox);
    let before = [&terminal, &source, &other_account].map(|home| snapshot(home));

    let executable = std::env::current_exe().unwrap();
    let helper =
        PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").expect("contained process helper"));
    let show = |path: &Path| path.to_str().unwrap().to_owned();
    let workspace = show(root);
    let app_text = show(&app);
    let connection =
        identity::ensure_slot(&identity::Env::new(Some(&app_text)), "codex-primary").unwrap();
    let choice = serde_json::json!({"kind":"agent_default", "connectionId":connection, "driverId":"codex", "harnessId":"codex"});
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), app_text),
        ("CODEX_HOME".into(), show(&source)),
        ("HOME".into(), show(&personal)),
        ("USERPROFILE".into(), show(&personal)),
        ("TEMP".into(), show(root)),
        ("TMP".into(), show(root)),
    ]);
    #[cfg(windows)]
    let env = {
        let mut env = env;
        env.insert("SystemRoot".into(), std::env::var("SystemRoot").unwrap());
        env
    };
    let open = || {
        Context::new(
            app.clone(),
            env.clone(),
            0,
            Arc::new(NoTransport),
            Arc::new(NoCustody),
        )
        .unwrap()
    };
    let launch = Launch {
        driver_id: "codex",
        harness_id: "codex",
        choice: &choice,
        workspace_root: &workspace,
        command: executable.to_str(),
    };
    let original = open();
    let reference = NativeRunSource::capture(&original, &connection, "codex", None).unwrap();
    // 21 Nov 2026: the Node app's shared `.sandbox` junction is retired, so a
    // home from an earlier version runs again. The person's terminal home
    // behind it is never written.
    let migrated = capture(&original, &env, &launch).unwrap();
    assert_eq!(Path::new(&migrated.env()["CODEX_HOME"]), source);
    assert!(fs::symlink_metadata(source.join(".sandbox")).is_err(), "the legacy link is retired");
    assert_eq!(snapshot(&terminal), before[0]);
    drop(migrated);
    // Any other link still makes that home unusable; a clean owned profile of
    // the same account is then the one a run uses.
    junction(root, &source.join("sessions/untrusted"), &terminal);
    let before = [&terminal, &source, &other_account].map(|home| snapshot(home));
    let original = open();
    assert_eq!(
        capture(&original, &env, &launch).err().unwrap().code,
        UNAVAILABLE
    );
    assert!(!same_account.exists());

    write_auth(&same_account, &fixture, "ready-a");
    fs::create_dir(same_account.join("sessions")).unwrap();
    let thread = same_account.join("sessions/thread.jsonl");
    fs::write(&thread, b"existing app thread\n").unwrap();
    let auth_before = snapshot(&same_account.join("auth.json"));
    let mut history = b"existing app thread\n".to_vec();
    for _ in 0..2 {
        let ctx = open();
        let lease = capture(&ctx, &env, &launch).unwrap();
        assert_eq!(lease.source_reference(), reference.source_reference());
        assert_eq!(Path::new(&lease.env()["CODEX_HOME"]), same_account);
        assert_eq!(
            codex_home::ready_account(&same_account).as_deref(),
            Some("acct-a")
        );
        lease.assert_current().unwrap();
        let mut child_env = lease.env().clone();
        child_env.insert("SOL14_UPGRADE_CHILD_HOME".into(), show(&same_account));
        let material = LaunchMaterial {
            executable: executable.clone(),
            args: vec![
                "--exact".into(),
                "owned_home_upgrade_continues_the_thread_present_in_a_clean_owned_profile".into(),
            ],
            cwd: root.to_owned(),
            environment: child_env,
        };
        let mut child = AgentProcess::spawn(material.into_launch(helper.clone())).unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut diagnostics = Vec::new();
        let exit = loop {
            assert!(Instant::now() < deadline, "fixture child did not exit");
            match child
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap()
            {
                ProcessEvent::Exit(code) => break code,
                ProcessEvent::Stdout(bytes) | ProcessEvent::Stderr(bytes) => {
                    diagnostics.extend(bytes)
                }
            }
        };
        child.stop().unwrap();
        assert!(child.closure_confirmed());
        assert_eq!(exit, 0, "{}", String::from_utf8_lossy(&diagnostics));
        lease.assert_current().unwrap();
        history.extend_from_slice(b"continued\n");
        assert_eq!(fs::read(&thread).unwrap(), history);
    }

    let ctx = open();
    let lease = capture(&ctx, &env, &launch).unwrap();
    junction(root, &same_account.join("sessions/untrusted"), &terminal);
    assert!(lease.assert_current().is_err());
    assert_eq!(snapshot(&same_account.join("auth.json")), auth_before);
    assert_eq!(
        [&terminal, &source, &other_account].map(|home| snapshot(home)),
        before
    );
}
