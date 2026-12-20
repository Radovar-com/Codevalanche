use super::*;
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

#[test]
fn profiles_and_install_identities_are_unchanged() {
    let path =
        |os, data, home| paths::profile(os, data, home, "creator-desktop", ".creator-desktop");
    let win = path("windows", Some(r"C:\Roaming"), Some("ignored")).unwrap();
    assert_eq!(win, Path::new(r"C:\Roaming").join("creator-desktop"));
    assert_eq!(paths::logs(&win), win.join("logs"));
    assert_eq!(paths::cache(&win), win.join("cache"));
    assert_eq!(path("windows", Some(" "), Some("ignored")), None);
    assert_eq!(
        path("macos", None, Some("/home/a")).unwrap(),
        Path::new("/home/a/Library/Application Support/creator-desktop")
    );
    assert_eq!(
        path("linux", None, Some("/home/a")).unwrap(),
        Path::new("/home/a/.creator-desktop")
    );
    assert_eq!(
        paths::profile(
            "windows",
            Some("data"),
            None,
            "creator-desktop-rehearsal",
            "ignored"
        )
        .unwrap(),
        Path::new("data/creator-desktop-rehearsal")
    );
}

#[test]
fn defaults_and_provider_search_preserve_order() {
    use DesktopPlatform::*;
    assert_eq!(pty::default_shell(Windows), "powershell");
    assert_eq!(pty::default_shell(Linux), "bash");
    assert_eq!(pty::default_shell(MacOs), "zsh");
    let env = BTreeMap::from([("PathExt".to_owned(), "cmd;EXE;.Cmd;bat".to_owned())]);
    assert_eq!(
        launch::executable_names("claude", true, &env),
        ["claude.exe", "claude.cmd", "claude.bat"]
    );
    assert_eq!(
        launch::executable_names("codex.cmd", true, &env),
        ["codex.cmd"]
    );
    assert_eq!(launch::executable_names("gemini", false, &env), ["gemini"]);
    assert_eq!(executable!("node"), CURRENT.executable_name("node"));
    assert_eq!(
        platform_triple(),
        format!("{}-{}", node_platform(), node_arch())
    );
}

#[cfg(windows)]
#[test]
fn acp_search_accepts_windows_shims_and_skips_relative_folders() {
    let dir = tempfile::tempdir().unwrap();
    let shim = dir.path().join("npm.cmd");
    std::fs::write(&shim, b"").unwrap();
    let path = format!("relative;\"{}\"", dir.path().display());
    assert_eq!(
        launch::executable_on_path("npm", Some(&path), Some(".cmd;.exe"), true),
        Some(shim)
    );
}

#[cfg(unix)]
#[test]
fn posix_search_skips_files_without_execute_access() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("node");
    std::fs::write(&file, b"").unwrap();
    let find = || launch::executable_on_path("node", dir.path().to_str(), None, false);
    assert_eq!(find(), None);
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(find(), Some(file));
}

#[cfg(all(windows, feature = "secrets"))]
#[test]
fn dpapi_reopens_the_same_local_state() {
    use secrets_custody::OsCryptCustody;
    let dir = tempfile::tempdir().unwrap();
    let encrypted = OsCryptCustody::open_or_mint(dir.path())
        .unwrap()
        .encrypt_value("test-value")
        .unwrap();
    let state = dir.path().join("Local State");
    let before = std::fs::read(&state).unwrap();
    let reopened = OsCryptCustody::open(dir.path()).unwrap();
    assert_eq!(reopened.decrypt_blob(&encrypted).unwrap(), "test-value");
    assert_eq!(before, std::fs::read(&state).unwrap());
}

// The grandchild holds a file lock. Its release proves Stop reached beyond
// the direct child, without looking up or terminating unrelated PIDs.
#[test]
fn stop_releases_the_grandchild() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::sync::mpsc;
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "tests::stop_releases_the_grandchild"]);
    if let Some(lock) = std::env::var_os("CV_PLATFORM_TEST_TREE_LOCK") {
        if std::env::var_os("CV_PLATFORM_TEST_LEAF").is_some() {
            let file = std::fs::File::open(lock).unwrap();
            file.lock().unwrap();
            writeln!(std::io::stdout(), "grandchild-locked").unwrap();
            // The test owns the write end even while terminating the process tree.
            // EOF only rescues a surviving descendant if the test itself exits.
            let (done, ended) = mpsc::channel();
            std::thread::spawn(move || {
                let _ = done.send(std::io::stdin().read(&mut [0]));
            });
            ended
                .recv_timeout(Duration::from_secs(30))
                .expect("Stop never arrived")
                .unwrap();
        } else {
            command.env("CV_PLATFORM_TEST_LEAF", "1");
            command.status().unwrap();
        }
        return;
    }
    let file = tempfile::NamedTempFile::new().unwrap();
    let mut tree =
        ProcessTree::spawn(command.env("CV_PLATFORM_TEST_TREE_LOCK", file.path())).unwrap();
    let keep_open = tree.take_stdin().unwrap();
    let output = BufReader::new(tree.take_stdout().unwrap());
    let (ready, locked) = mpsc::channel();
    std::thread::spawn(move || {
        for line in output.lines().map_while(Result::ok) {
            if line.contains("grandchild-locked") {
                let _ = ready.send(());
                break;
            }
        }
    });
    locked
        .recv_timeout(Duration::from_secs(10))
        .expect("grandchild never locked the file");
    assert!(matches!(
        file.as_file().try_lock(),
        Err(std::fs::TryLockError::WouldBlock)
    ));
    tree.terminate();
    let (released, unlocked) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = released.send(file.as_file().lock());
    });
    unlocked
        .recv_timeout(Duration::from_secs(5))
        .expect("grandchild still alive after Stop")
        .unwrap();
    drop(keep_open);
}

#[test]
fn desktop_file_handlers_and_claude_location() {
    use DesktopPlatform::*;
    for platform in [Windows, MacOs, Linux] {
        assert!(external::can_open_files(platform));
    }
    assert!(!external::can_open_files(Other));
    let dir = tempfile::tempdir().unwrap();
    let locations = paths::claude_locations(
        |key| (key == HOME_KEY).then(|| dir.path().to_str().unwrap()),
        str::cmp,
    );
    let expected = dir
        .path()
        .join(".local")
        .join("bin")
        .join(executable!("claude"));
    assert_eq!(locations.first(), Some(&expected));
    assert_eq!(paths::claude_native(dir.path()), expected);
}

#[test]
fn npm_prefix_is_distinct_from_system_path() {
    let dir = tempfile::tempdir().unwrap();
    let bin = if WINDOWS {
        dir.path().to_owned()
    } else {
        dir.path().join("bin")
    };
    std::fs::create_dir_all(&bin).unwrap();
    let launcher = bin.join(if WINDOWS { "gemini.cmd" } else { "gemini" });
    std::fs::write(&launcher, b"").unwrap();
    let env = |key: &str| (key == "npm_config_prefix").then(|| dir.path().to_str().unwrap());
    assert_eq!(launch::npm_global(env, "gemini"), Some(launcher));
    assert_eq!(launch::on_path(env, "gemini"), None);
}

#[test]
fn an_ordinary_entry_is_not_a_link() {
    let dir = tempfile::tempdir().unwrap();
    let file = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
    assert!(!paths::is_link_or_reparse(
        &dir.path().symlink_metadata().unwrap()
    ));
    assert!(!paths::is_link_or_reparse(
        &file.path().symlink_metadata().unwrap()
    ));
    #[cfg(unix)]
    {
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(file.path(), &link).unwrap();
        assert!(paths::is_link_or_reparse(&link.symlink_metadata().unwrap()));
    }
}
