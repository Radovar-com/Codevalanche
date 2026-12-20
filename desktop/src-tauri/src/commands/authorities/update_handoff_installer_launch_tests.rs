//! CV-015 (security audit, 17 Oct 2026): every unsigned installer launch hashes
//! through a locked handle, hands that lock to the installer, and starts the
//! installer itself with an argv array — never a `cmd` string.
//! `update_handoff_installer_launch.rs` is the unit under test.

use tempfile::tempdir;

use super::fixtures::{stage, INSTALLER_NAME};
use super::install_on_quit_tests::as_invoker_installer;
use super::installer_launch::*;
use super::tests::{lifecycle_config, staged_with_trusted_pins};
use super::*;

fn unsigned_authority(root: &Path) -> UpdateHandoffAuthority {
    let mut config = lifecycle_config(
        root,
        std::sync::Arc::new(|_| panic!("the unsigned paths never drive the signed satellite")),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| panic!("the unsigned paths never quiesce")),
        std::sync::Arc::new(|| {}),
    );
    config.trusted_signer_pins = None;
    UpdateHandoffAuthority::new(config)
}

#[test]
fn cv015_the_unsigned_dev_install_starts_the_verified_installer_itself_under_lock() {
    let root = tempdir().expect("root");
    let bytes = as_invoker_installer();
    let package = stage(root.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let authority = unsigned_authority(root.path());
    let mut disposition = InstallDisposition::RuntimeIntact;
    let mut seen = None;
    let answer = authority.install_unsigned_dev_with_spawn("0.2.0", false, &mut disposition, |launch, verified| {
        assert_eq!(verified.path(), package.as_path());
        // The lock is held while the process is created: the file the hash
        // admitted is the file Windows maps.
        #[cfg(windows)]
        {
            assert!(fs::write(&package, b"swapped").is_err(), "writable at spawn");
            assert!(
                fs::rename(&package, package.with_extension("moved")).is_err(),
                "renamable at spawn"
            );
            assert!(fs::remove_file(&package).is_err(), "deletable at spawn");
        }
        seen = Some(launch.clone());
        Ok(4242)
    });
    assert_eq!(answer["ok"], json!(true), "{answer}");
    let launch = seen.expect("spawned once");
    assert_eq!(launch.program, package, "the installer itself, never cmd");
    assert_eq!(
        launch.args,
        vec![
            "/S".to_owned(),
            "/R".to_owned(),
            format!("/WAITPID={}", std::process::id())
        ]
    );
    let install_dir = std::env::current_exe()
        .expect("exe")
        .parent()
        .expect("dir")
        .to_path_buf();
    assert_eq!(
        launch.install_dir_argument,
        Some(format!("/D={}", install_dir.display())),
        "/D= is last, unquoted, exactly the directory"
    );
    assert!(!launch.arguments_line().contains("ping"));
    assert_eq!(fs::read(&package).expect("bytes"), bytes, "nothing was swapped");
}

#[test]
fn cv015_the_unsigned_open_starts_the_verified_installer_itself_under_lock() {
    let root = tempdir().expect("root");
    let bytes = as_invoker_installer();
    let package = stage(root.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let authority = unsigned_authority(root.path());
    let answer = authority.open_unsigned_dev_with_spawn("0.2.0", |launch, verified| {
        assert_eq!(verified.path(), package.as_path());
        #[cfg(windows)]
        assert!(fs::write(&package, b"swapped").is_err(), "writable at spawn");
        assert_eq!(launch.program, package);
        assert!(launch.args.is_empty(), "the wizard: no silent flags");
        assert_eq!(launch.install_dir_argument, None);
        Ok(4242)
    });
    assert_eq!(answer["ok"], json!(true), "{answer}");
    assert_eq!(answer["processId"], json!(4242));
}

#[test]
fn cv015_bytes_changed_after_staging_are_refused_on_every_unsigned_path() {
    let root = tempdir().expect("root");
    let bytes = as_invoker_installer();
    let package = stage(root.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let mut changed = bytes.clone();
    let last = changed.len() - 1;
    changed[last] ^= 1;
    fs::write(&package, &changed).expect("tamper");
    let authority = unsigned_authority(root.path());
    let refused = json!({ "ok": false, "error": STAGED_INSTALLER_UNTRUSTED });
    assert_eq!(
        authority.open_unsigned_dev_with_spawn("0.2.0", |_, _| panic!("tampered bytes launched")),
        refused
    );
    let mut disposition = InstallDisposition::RuntimeIntact;
    assert_eq!(
        authority.install_unsigned_dev_with_spawn("0.2.0", false, &mut disposition, |_, _| {
            panic!("tampered bytes launched")
        }),
        refused
    );
    assert_eq!(disposition, InstallDisposition::RuntimeIntact);
}

/// A file someone else holds open for writing cannot be locked, so it is not
/// evidence: the writer could change it after the hash.
#[cfg(windows)]
#[test]
fn cv015_an_installer_another_process_is_writing_is_refused() {
    let root = tempdir().expect("root");
    let bytes = as_invoker_installer();
    let package = stage(root.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let writer = fs::OpenOptions::new().write(true).open(&package).expect("writer");
    let staged = resolve_staged_installer(root.path(), "0.2.0").expect("staged");
    assert_eq!(
        lock_and_verify_staged_installer(&staged).err(),
        Some(STAGED_INSTALLER_UNTRUSTED)
    );
    drop(writer);
    assert!(lock_and_verify_staged_installer(&staged).is_ok());
}

#[test]
fn cv015_a_path_a_shell_or_nsis_could_misread_is_refused_on_every_unsigned_path() {
    let outer = tempdir().expect("outer");
    let root = outer.path().join("A&B %PATH%");
    fs::create_dir_all(&root).expect("unsafe root");
    stage(&root, "0.2.0", INSTALLER_NAME, &as_invoker_installer());
    let authority = unsigned_authority(&root);
    let refused = json!({ "ok": false, "error": INSTALLER_PATH_UNSAFE });
    assert_eq!(
        authority.open_unsigned_dev_with_spawn("0.2.0", |_, _| panic!("unsafe path launched")),
        refused
    );
    let mut disposition = InstallDisposition::RuntimeIntact;
    assert_eq!(
        authority.install_unsigned_dev_with_spawn("0.2.0", false, &mut disposition, |_, _| {
            panic!("unsafe path launched")
        }),
        refused
    );

    for unsafe_path in [
        r#"C:\x" /D=C:\evil"#,
        r"C:\A&B",
        r"C:\A|B",
        r"C:\%TEMP%",
        r"C:\bang!",
        "C:\\tab\there",
        " C:\\leading",
        "relative\\dir",
    ] {
        assert!(!is_cmd_safe_path(Path::new(unsafe_path)), "{unsafe_path:?}");
        assert_eq!(
            install_dir_argument(Path::new(unsafe_path)),
            Err(INSTALLER_PATH_UNSAFE),
            "{unsafe_path:?}"
        );
    }
    assert!(is_cmd_safe_path(&outer.path().join("p q").join("Codevalanche")));
}

/// The production spawn refuses a launch that does not name the verified file,
/// or carries a `/D=` that was not built from a safe directory.
#[test]
fn cv015_the_spawn_refuses_a_launch_that_is_not_the_verified_installer() {
    let root = tempdir().expect("root");
    stage(root.path(), "0.2.0", INSTALLER_NAME, &as_invoker_installer());
    let staged = resolve_staged_installer(root.path(), "0.2.0").expect("staged");
    let verified = lock_and_verify_staged_installer(&staged).expect("verified");
    let other = InstallerLaunch {
        program: root.path().join("other.exe"),
        args: Vec::new(),
        install_dir_argument: None,
        compat_layer: None,
        creation_flags: 0,
        liveness_event: None,
    };
    assert_eq!(
        spawn_verified_installer(&other, &verified).map_err(|error| error.kind()),
        Err(std::io::ErrorKind::InvalidInput)
    );
    let injected = InstallerLaunch {
        program: staged.package_path.clone(),
        install_dir_argument: Some(r#"/D=C:\x" & calc"#.to_owned()),
        ..other
    };
    assert_eq!(
        spawn_verified_installer(&injected, &verified).map_err(|error| error.kind()),
        Err(std::io::ErrorKind::InvalidInput)
    );
}

/// End to end on Windows: a real child holds the inherited lock, so the file
/// cannot be renamed away even after the shell's own handle closed (a running
/// image alone CAN be renamed; only the inherited deny-delete handle stops it).
#[cfg(windows)]
#[test]
fn cv015_the_started_installer_inherits_the_lock_on_its_own_image() {
    let system_root = std::path::PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
    let ping = fs::read(system_root.join("System32").join("PING.EXE")).expect("ping");
    let root = tempdir().expect("root");
    let package = stage(root.path(), "0.2.0", INSTALLER_NAME, &ping);
    let staged = resolve_staged_installer(root.path(), "0.2.0").expect("staged");
    let verified = lock_and_verify_staged_installer(&staged).expect("verified");
    let launch = InstallerLaunch {
        program: staged.package_path.clone(),
        args: vec!["-n".to_owned(), "4".to_owned(), "127.0.0.1".to_owned()],
        install_dir_argument: None,
        compat_layer: None,
        creation_flags: 0x0800_0000,
        liveness_event: None,
    };
    let process_id = spawn_verified_installer(&launch, &verified).expect("spawn");
    assert!(process_id > 0);
    drop(verified);
    let moved = package.with_extension("moved");
    assert!(
        fs::rename(&package, &moved).is_err(),
        "the running installer did not hold the lock on its image"
    );
    // Once the child is gone the file is ordinary again.
    let started = std::time::Instant::now();
    loop {
        if fs::rename(&package, &moved).is_ok() {
            break;
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(30),
            "the lock outlived the child"
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

/// The audit's regression gate: no unsigned launch path builds a command
/// interpreter line again.
#[test]
fn cv015_no_unsigned_launch_path_hands_a_string_to_cmd() {
    for (name, source) in [
        ("update_handoff.rs", include_str!("update_handoff.rs")),
        ("update_handoff_install_on_quit.rs", include_str!("update_handoff_install_on_quit.rs")),
        ("update_handoff_installer_launch.rs", include_str!("update_handoff_installer_launch.rs")),
    ] {
        // Everything before the in-file test modules (`fixtures`, `tests`).
        let source = source.replace("\r\n", "\n");
        let production = ["#[cfg(test)]\npub(crate) mod fixtures {", "#[cfg(test)]\nmod tests {"]
            .iter()
            .filter_map(|marker| source.find(marker))
            .min()
            .map_or(source.as_str(), |end| &source[..end]);
        assert!(production.len() > 1000, "{name}: production half not found");
        for banned in [
            "Command::new(\"cmd\")",
            "Command::new(\"cmd.exe\")",
            "program: \"cmd\"",
            "ping -n",
            "/c start",
        ] {
            assert!(!production.contains(banned), "{name} still contains {banned:?}");
        }
        // `raw_arg` only ever carries the validated `/D=` argument.
        for (index, _) in production.match_indices(".raw_arg(") {
            let call = &production[index..production.len().min(index + 40)];
            assert!(call.starts_with(".raw_arg(argument)"), "{name}: unexpected raw_arg: {call}");
        }
    }
}

// Moved here unchanged from update_handoff.rs (its line ceiling).
#[test]
fn lifecycle_disposition_unsigned_spawn_failure_and_success_request_exit_without_real_process()
{
    for succeeds in [false, true] {
        let directory = tempdir().unwrap();
        staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
        let exits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = exits.clone();
        let mut config = lifecycle_config(
            directory.path(),
            std::sync::Arc::new(|_| panic!("unsigned must not use signed native runner")),
            std::sync::Arc::new(|_, _| Ok(())),
            std::sync::Arc::new(|| panic!("unsigned does not quiesce explicitly")),
            std::sync::Arc::new(move || {
                seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }),
        );
        config.trusted_signer_pins = None;
        let authority = UpdateHandoffAuthority::new(config);
        let mut disposition = InstallDisposition::RuntimeIntact;
        let response = authority.install_unsigned_dev_with_spawn(
            "0.2.0",
            false,
            &mut disposition,
            |launch, _verified| {
                assert!(launch.program.is_file());
                if succeeds {
                    Ok(4242)
                } else {
                    Err(std::io::Error::other("fixture spawn refused"))
                }
            },
        );
        assert_eq!(response["ok"], succeeds);
        if !succeeds {
            assert_eq!(response["error"], "installer_launch_spawn_failed")
        }
        assert_eq!(disposition, InstallDisposition::ExitRequested);
        assert_eq!(exits.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
// Lot G — G3 (RS-02): COMPOSITION. The unsigned dev install's real answer
// goes through the DesktopHost gatekeeper (`commands/update.rs`) that every
// `updates.installAndRestart` answer crosses. It used to come out as
// `update_result_invalid`: the gatekeeper required a handoff identity and a
// pinned-signature verification this path can never produce.
#[test]
fn the_unsigned_dev_install_answer_crosses_the_desktop_host_gatekeeper() {
    let directory = tempdir().unwrap();
    staged_with_trusted_pins(directory.path(), "0.2.0", INSTALLER_NAME);
    let mut config = lifecycle_config(
        directory.path(),
        std::sync::Arc::new(|_| panic!("unsigned must not use signed native runner")),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(|| panic!("unsigned does not quiesce explicitly")),
        std::sync::Arc::new(|| {}),
    );
    config.trusted_signer_pins = None;
    let authority = UpdateHandoffAuthority::new(config);
    let mut disposition = InstallDisposition::RuntimeIntact;
    let answer = authority.install_unsigned_dev_with_spawn(
        "0.2.0",
        false,
        &mut disposition,
        |_launch, _verified| Ok(4242),
    );
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(
        crate::commands::update::validate_response_for("updates.installAndRestart", &answer, false),
        Ok(()),
        "the gatekeeper refused the answer the no-pins build gives: {answer}"
    );
    assert!(
        crate::commands::update::validate_response_for("updates.installAndRestart", &answer, true)
            .is_err(),
        "a pinned build must not accept an unsigned install"
    );
}
