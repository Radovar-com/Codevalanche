//! Live bug #37 (10 Oct 2026): a launch during the install at quit waits for
//! it instead of being killed by it. `install_on_quit_liveness.rs` is the unit
//! under test.

use std::path::Path;

use super::*;

/// The event is inheritable by design, so a process another of these tests
/// spawns while one is held would keep it alive: they run one at a time.
#[cfg(windows)]
static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(windows)]
fn serial() -> std::sync::MutexGuard<'static, ()> {
    SERIAL.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(windows)]
fn quiet_chain(raw: &str) -> std::process::Child {
    use std::os::windows::process::CommandExt as _;
    std::process::Command::new("cmd")
        .raw_arg(raw)
        .creation_flags(0x0800_0000)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("chain")
}

fn unique_event(label: &str) -> String {
    format!(
        "Local\\Codevalanche.InstallOnQuit.test-{label}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default()
    )
}

#[test]
fn live_bug_37_one_event_name_per_install_directory() {
    let name = liveness_event_name(Path::new(r"C:\Users\p\AppData\Local\Codevalanche"));
    let suffix = name.strip_prefix("Local\\Codevalanche.InstallOnQuit.").expect("prefix");
    assert_eq!(suffix.len(), 32);
    assert!(suffix.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()), "{suffix}");
    for same in [r"c:\users\p\appdata\local\codevalanche", r"C:\Users\p\AppData\Local\Codevalanche\"] {
        assert_eq!(liveness_event_name(Path::new(same)), name, "{same}");
    }
    assert_ne!(liveness_event_name(Path::new(r"D:\Apps\Codevalanche")), name);
}

#[test]
fn live_bug_37_the_waiter_is_hidden_never_elevates_and_gives_up_at_its_ceiling() {
    let launch = deferred_launch(
        Path::new(r"C:\Windows"),
        "Local\\Codevalanche.InstallOnQuit.0123",
        Path::new(r"C:\Users\p\AppData\Local\Codevalanche\Codevalanche.exe"),
        Path::new(r"C:\Users\p\AppData\Local\Temp"),
    );
    assert_eq!(
        launch.program,
        Path::new(r"C:\Windows").join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    );
    assert_eq!(launch.current_dir, Path::new(r"C:\Users\p\AppData\Local\Temp"), "never inside the install dir");
    let joined = launch.args.join(" ");
    for required in ["-NoProfile", "-NonInteractive", "-WindowStyle Hidden", "TryOpenExisting", "Start-Process -FilePath $exe"] {
        assert!(joined.contains(required), "{required}");
    }
    assert!(joined.contains(&format!("AddMinutes({RELAUNCH_WAIT_CEILING_MINUTES})")));
    for elevation in ["RunAs", "-Verb", "runas"] {
        assert!(!joined.contains(elevation), "{elevation}");
    }
    assert!(!joined.contains('"'), "values travel in the environment, never through quoting");
    assert_eq!(
        launch.env,
        vec![
            ("CODEVALANCHE_INSTALL_ON_QUIT_EVENT", "Local\\Codevalanche.InstallOnQuit.0123".to_owned()),
            (
                "CODEVALANCHE_INSTALL_ON_QUIT_RELAUNCH",
                r"C:\Users\p\AppData\Local\Codevalanche\Codevalanche.exe".to_owned()
            ),
        ]
    );
}

#[cfg(windows)]
#[test]
fn live_bug_37_the_event_lives_exactly_as_long_as_its_holders_and_a_second_install_is_refused() {
    let _serial = serial();
    let name = unique_event("hold");
    assert!(!install_on_quit_running(&name), "nothing running yet");
    let hold = hold_liveness(&name).expect("hold");
    assert!(install_on_quit_running(&name));
    let second = hold_liveness(&name).err().expect("a second install at quit is refused");
    assert_eq!(second.kind(), std::io::ErrorKind::AlreadyExists);
    assert!(install_on_quit_running(&name), "the refusal does not close the first hold");
    drop(hold);
    assert!(!install_on_quit_running(&name), "the OS destroyed it with its last handle");
}

/// The installer chain inherits the event: the quitting app's own handle
/// closes at once, and the chain keeps the event alive until it exits.
#[cfg(windows)]
#[test]
fn live_bug_37_the_installer_chain_keeps_the_event_alive_after_the_app_let_go() {
    let _serial = serial();
    let name = unique_event("chain");
    let hold = hold_liveness(&name).expect("hold");
    let mut chain = quiet_chain("/d /c ping -n 3 127.0.0.1 >nul & ping -n 1 127.0.0.1 >nul");
    drop(hold);
    assert!(install_on_quit_running(&name), "the chain holds it after the app closed its handle");
    assert!(chain.wait().expect("wait").success());
    assert!(!install_on_quit_running(&name), "gone with the chain's last process");
}

/// The deferred launch end to end: the waiter starts the app only once the
/// install has ended. `rundll32.exe` with no arguments stands in for the app:
/// it exits at once and shows nothing.
#[cfg(windows)]
#[test]
fn live_bug_37_a_deferred_launch_starts_the_app_once_the_install_ended() {
    let _serial = serial();
    let name = unique_event("waiter");
    // The quitting app: the chain inherits the event and the app lets go. The
    // relaunched app holds no copy, so neither does the waiter it starts.
    let hold = hold_liveness(&name).expect("hold");
    let mut chain = quiet_chain("/d /c ping -n 6 127.0.0.1 >nul");
    drop(hold);
    let system_root = std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
    let launch = deferred_launch(
        &system_root,
        &name,
        &system_root.join(r"System32\rundll32.exe"),
        &std::env::temp_dir(),
    );
    let mut command = std::process::Command::new(&launch.program);
    command.args(&launch.args).current_dir(&launch.current_dir);
    for (key, value) in &launch.env {
        command.env(key, value);
    }
    let mut waiter = {
        use std::os::windows::process::CommandExt as _;
        command
            .creation_flags(0x0800_0000)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("waiter")
    };
    std::thread::sleep(std::time::Duration::from_millis(2_000));
    assert!(waiter.try_wait().expect("poll").is_none(), "nothing starts while the install runs");
    assert!(chain.wait().expect("chain").success());
    let started = std::time::Instant::now();
    let status = loop {
        if let Some(status) = waiter.try_wait().expect("poll") {
            break status;
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(20), "the waiter did not notice the end");
        std::thread::sleep(std::time::Duration::from_millis(100));
    };
    assert_eq!(status.code(), Some(0), "Start-Process ran: the app was started once");
}
