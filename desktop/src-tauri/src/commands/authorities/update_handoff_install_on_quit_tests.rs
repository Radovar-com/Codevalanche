//! Owner, 10 Oct 2026: the verified update installs when the person quits —
//! silently, with no relaunch and no elevation; never instead of asking.
//! `update_handoff_install_on_quit.rs` is the unit under test.

use tempfile::tempdir;

use super::fixtures::{download_record, stage, stage_with_record, INSTALLER_NAME};
use super::install_on_quit::*;
use super::tests::{lifecycle_config, staged_with_trusted_pins};
use super::*;

/// The application manifest NSIS embeds for `RequestExecutionLevel`.
pub fn execution_level_manifest(level: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><assembly xmlns=\"urn:schemas-microsoft-com:asm.v1\" manifestVersion=\"1.0\"><trustInfo xmlns=\"urn:schemas-microsoft-com:asm.v3\"><security><requestedPrivileges><requestedExecutionLevel level=\"{level}\" uiAccess=\"false\"/></requestedPrivileges></security></trustInfo></assembly>"
    )
}

/// A minimal PE image whose one section carries `manifest`, followed by
/// `payload` the way NSIS appends its compressed data after the image.
pub fn pe_installer(manifest: Option<&str>, payload: &[u8]) -> Vec<u8> {
    const SECTION_OFFSET: usize = 0x200;
    let raw = manifest.unwrap_or("").as_bytes();
    let raw_size = (raw.len() + 0x1FF) & !0x1FF;
    let mut bytes = vec![0u8; SECTION_OFFSET + raw_size.max(0x200)];
    bytes[0..2].copy_from_slice(b"MZ");
    bytes[0x3C..0x40].copy_from_slice(&0x40u32.to_le_bytes());
    bytes[0x40..0x44].copy_from_slice(b"PE\0\0");
    bytes[0x44..0x46].copy_from_slice(&0x014Cu16.to_le_bytes());
    bytes[0x46..0x48].copy_from_slice(&1u16.to_le_bytes());
    // SizeOfOptionalHeader = 0: the section table follows the COFF header.
    let section = 0x44 + 20;
    bytes[section..section + 8].copy_from_slice(b".rsrc\0\0\0");
    bytes[section + 16..section + 20].copy_from_slice(&(raw_size.max(0x200) as u32).to_le_bytes());
    bytes[section + 20..section + 24].copy_from_slice(&(SECTION_OFFSET as u32).to_le_bytes());
    bytes[SECTION_OFFSET..SECTION_OFFSET + raw.len()].copy_from_slice(raw);
    bytes.extend_from_slice(payload);
    bytes
}

/// An NSIS-shaped installer built with `RequestExecutionLevel user`. The
/// appended payload carries a decoy that only a scan past the image reads.
pub fn as_invoker_installer() -> Vec<u8> {
    pe_installer(
        Some(&execution_level_manifest("asInvoker")),
        b"compressed payload <requestedExecutionLevel level=\"requireAdministrator\"/>",
    )
}

type QuitAuditLog = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

fn quit_install_authority(root: &Path, signed: bool) -> (UpdateHandoffAuthority, QuitAuditLog) {
    let events: QuitAuditLog = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let audit_events = std::sync::Arc::clone(&events);
    let audit: AuditSink = std::sync::Arc::new(move |_root, entry| {
        audit_events
            .lock()
            .expect("events")
            .push(format!("{}:{}", entry.event, entry.reason));
        Ok(())
    });
    let mut config = lifecycle_config(
        root,
        std::sync::Arc::new(|_| panic!("the install at quit never drives the signed satellite")),
        audit,
        std::sync::Arc::new(|| panic!("the install at quit never quiesces: the app already stopped")),
        std::sync::Arc::new(|| panic!("the install at quit never exits the app: it is already leaving")),
    );
    if !signed {
        config.trusted_signer_pins = None;
    }
    (UpdateHandoffAuthority::new(config), events)
}

fn quit_audit_events(events: &QuitAuditLog) -> Vec<String> {
    events
        .lock()
        .expect("events")
        .iter()
        .map(|entry| entry.split(':').next().unwrap_or_default().to_owned())
        .collect()
}

#[test]
fn owner_20261010_install_on_quit_launches_the_verified_installer_once_without_relaunch_or_elevation() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    let bytes = as_invoker_installer();
    let package = stage(root.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let (authority, events) = quit_install_authority(root.path(), false);

    assert_eq!(authority.admit_install_on_quit_in("0.2.0", Some(install.path())), Ok(()));
    assert!(events.lock().expect("events").is_empty(), "an admission is not an install");
    assert_eq!(
        std::fs::read_dir(install.path()).expect("install dir").count(),
        0,
        "the write probe leaves nothing behind"
    );

    let mut launches = Vec::<QuitInstallerLaunch>::new();
    let answer = authority.install_on_quit_with("0.2.0", Some(install.path()), |launch, verified| {
        // CV-015: the verified lock is still held while the process is created.
        assert_eq!(verified.path(), package.as_path());
        #[cfg(windows)]
        {
            assert!(fs::write(&package, b"swapped").is_err(), "the installer was writable at spawn");
            assert!(
                fs::rename(&package, package.with_extension("moved")).is_err(),
                "the installer could be renamed away at spawn"
            );
        }
        launches.push(launch.clone());
        Ok(4242)
    });
    assert_eq!(
        answer,
        json!({ "ok": true, "version": "0.2.0", "audited": true, "processId": 4242 })
    );
    assert_eq!(launches.len(), 1, "launched exactly once");
    let launch = &launches[0];
    // CV-015: the installer itself, never `cmd`; an argv array; `/D=` last.
    assert_eq!(launch.program, package);
    assert_eq!(
        launch.args,
        vec![format!("/WAITPID={}", std::process::id()), "/S".to_owned()]
    );
    assert_eq!(
        launch.install_dir_argument,
        Some(format!("/D={}", install.path().display()))
    );
    assert_eq!(
        launch.arguments_line(),
        format!("/WAITPID={} /S /D={}", std::process::id(), install.path().display())
    );
    for relaunch in ["/R", "--force-run", "/ARGS", "runas", "cmd", "ping"] {
        assert!(!launch.arguments_line().contains(relaunch), "{relaunch} relaunches, elevates or shells");
    }
    assert_eq!(launch.compat_layer, Some("RunAsInvoker"), "Windows is told never to elevate");
    assert_eq!(launch.creation_flags, 0x0800_0000, "no console window flashes at quit");
    assert_eq!(
        quit_audit_events(&events),
        ["install_on_quit_authorized", "installer_spawned"],
        "the next start reconciles the outcome from installer_spawned"
    );
    let spawned = events.lock().expect("events")[1].clone();
    assert!(spawned.contains(":silent_invocation:/S /D="), "{spawned}");
    assert!(spawned.ends_with(";install_on_quit"), "{spawned}");
    assert!(resolve_staged_installer(root.path(), "0.2.0").is_ok(), "the staged update is untouched");
}

#[test]
fn owner_20261010_install_on_quit_keeps_an_elevating_installer_staged_and_launches_nothing() {
    for (label, bytes) in [
        (
            "requireAdministrator",
            pe_installer(Some(&execution_level_manifest("requireAdministrator")), b"payload"),
        ),
        (
            "highestAvailable",
            pe_installer(Some(&execution_level_manifest("highestAvailable")), b"payload"),
        ),
        ("no manifest", pe_installer(None, b"payload")),
        ("not a PE image", b"MZ not really an executable".to_vec()),
    ] {
        let root = tempdir().expect("root");
        let install = tempdir().expect("install dir");
        stage(root.path(), "0.2.0", INSTALLER_NAME, &bytes);
        let (authority, events) = quit_install_authority(root.path(), false);
        let refused = json!({ "ok": false, "error": INSTALL_ON_QUIT_ELEVATION_REQUIRED });
        assert_eq!(
            authority.admit_install_on_quit_in("0.2.0", Some(install.path())),
            Err(refused.clone()),
            "{label}"
        );
        assert_eq!(
            authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| {
                panic!("{label}: an installer that would ask for elevation was launched")
            }),
            refused,
            "{label}"
        );
        let staged = resolve_staged_installer(root.path(), "0.2.0").expect("still staged");
        assert_eq!(fs::read(&staged.package_path).expect("bytes"), bytes, "{label}");
        assert_eq!(
            quit_audit_events(&events),
            ["install_on_quit_refused", "install_on_quit_refused"],
            "{label}"
        );
    }

    // A directory this account cannot write to needs elevation as well.
    let root = tempdir().expect("root");
    stage(root.path(), "0.2.0", INSTALLER_NAME, &as_invoker_installer());
    let (authority, _) = quit_install_authority(root.path(), false);
    let unwritable = root.path().join("no-such-install-dir");
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(&unwritable), |_, _| {
            panic!("launched into a directory it cannot write")
        }),
        json!({ "ok": false, "error": INSTALL_ON_QUIT_ELEVATION_REQUIRED })
    );
}

#[test]
fn owner_20261010_install_on_quit_refuses_without_a_ready_verified_installer_or_a_safe_install_directory() {
    let install = tempdir().expect("install dir");
    let bytes = as_invoker_installer();

    let empty = tempdir().expect("empty");
    let (authority, _) = quit_install_authority(empty.path(), false);
    let missing = json!({ "ok": false, "error": STAGED_METADATA_MISSING });
    assert_eq!(authority.admit_install_on_quit_in("0.2.0", Some(install.path())), Err(missing.clone()));
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| panic!("nothing staged")),
        missing
    );

    let downloading = tempdir().expect("downloading");
    let mut record = download_record("0.2.0", INSTALLER_NAME, &bytes);
    record["phase"] = json!("downloading");
    stage_with_record(downloading.path(), "0.2.0", INSTALLER_NAME, &bytes, record);
    let (authority, _) = quit_install_authority(downloading.path(), false);
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| panic!("not ready")),
        json!({ "ok": false, "error": STAGED_NOT_READY })
    );

    // Bytes that are not the bytes the feed announced are refused at exit.
    let tampered = tempdir().expect("tampered");
    let package = stage(tampered.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let mut changed = bytes.clone();
    let last = changed.len() - 1;
    changed[last] ^= 1;
    fs::write(&package, &changed).expect("tamper");
    let (authority, _) = quit_install_authority(tampered.path(), false);
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| panic!("tampered bytes")),
        json!({ "ok": false, "error": STAGED_INSTALLER_UNTRUSTED })
    );

    let ready = tempdir().expect("ready");
    stage(ready.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let (authority, events) = quit_install_authority(ready.path(), false);
    assert_eq!(
        authority.install_on_quit_with("0.2.0", None, |_, _| panic!("no install directory")),
        json!({ "ok": false, "error": INSTALL_ON_QUIT_INSTALL_DIR_UNKNOWN })
    );
    let cmd_syntax = install.path().join("A&B %PATH%");
    fs::create_dir_all(&cmd_syntax).expect("cmd syntax dir");
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(&cmd_syntax), |_, _| panic!("cmd syntax in the path")),
        json!({ "ok": false, "error": INSTALL_ON_QUIT_PATH_UNSAFE })
    );
    // A spawn the OS refuses is audited; the app is never asked to exit.
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| {
            Err(std::io::Error::other("fixture spawn refused"))
        }),
        json!({ "ok": false, "error": "installer_launch_spawn_failed" })
    );
    assert_eq!(
        quit_audit_events(&events),
        [
            "install_on_quit_refused",
            "install_on_quit_refused",
            "install_on_quit_authorized",
            "installer_spawn_failed",
        ]
    );
}

#[test]
fn owner_20261010_install_on_quit_is_unavailable_on_the_signed_channel() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    staged_with_trusted_pins(root.path(), "0.2.0", INSTALLER_NAME);
    let (authority, _) = quit_install_authority(root.path(), true);
    let refused = json!({ "ok": false, "error": INSTALL_ON_QUIT_SIGNED_CHANNEL });
    assert_eq!(authority.admit_install_on_quit_in("0.2.0", Some(install.path())), Err(refused.clone()));
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| panic!("signed channel")),
        refused
    );
}

#[test]
fn owner_20261010_the_quit_launch_is_silent_with_no_relaunch_and_the_directory_last() {
    let root = tempdir().expect("fixture root");
    let installer = root.path().join("Codevalanche-Setup-0.2.0.exe");
    let install_dir = root.path().join("Codevalanche Install");
    let launch = quit_installer_launch(&installer, &install_dir, 4242)
        .expect("a cmd-safe directory");
    assert_eq!(
        launch,
        QuitInstallerLaunch {
            program: installer.clone(),
            args: vec!["/WAITPID=4242".to_owned(), "/S".to_owned()],
            install_dir_argument: Some(format!("/D={}", install_dir.display())),
            compat_layer: Some("RunAsInvoker"),
            creation_flags: 0x0800_0000,
            liveness_event: Some(crate::commands::authorities::install_on_quit_liveness::liveness_event_name(
                &install_dir
            )),
        }
    );
    // NSIS reads /D= only as the last, unquoted argument, even with spaces.
    assert!(launch.arguments_line().ends_with(&format!(" /S /D={}", install_dir.display())));
    for relaunch in ["/R", "--force-run", "/ARGS", "runas"] {
        assert!(!launch.arguments_line().contains(relaunch), "{relaunch}");
    }
    // Use host-absolute unsafe names so Unix exercises syntax validation too,
    // rather than rejecting every Windows fixture merely as a relative path.
    for unsafe_dir in [root.path().join("x\" /S /D=evil"), root.path().join("A&B"),
        root.path().join("%TEMP%"), PathBuf::from("relative/dir")] {
        assert_eq!(
            quit_installer_launch(&installer, &unsafe_dir, 1),
            Err(crate::commands::authorities::update_handoff::installer_launch::INSTALLER_PATH_UNSAFE),
            "{}", unsafe_dir.display()
        );
    }
}

/// Residual of the 10 Oct lot: a silent install that failed (the app is still
/// the old version, the update still staged) was retried on EVERY quit. One
/// silent attempt per version; after it the update waits for the one-click
/// "Restart to update", and a spawn the OS refused was not an attempt.
#[test]
fn owner_20261010_one_silent_install_attempt_per_version_then_the_one_click_install() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    let bytes = as_invoker_installer();
    stage(root.path(), "0.2.0", INSTALLER_NAME, &bytes);
    let (authority, events) = quit_install_authority(root.path(), false);
    let refused = json!({ "ok": false, "error": "update_install_on_quit_already_attempted" });

    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| {
            Err(std::io::Error::other("fixture spawn refused"))
        }),
        json!({ "ok": false, "error": "installer_launch_spawn_failed" })
    );
    assert_eq!(authority.admit_install_on_quit_in("0.2.0", Some(install.path())), Ok(()), "a refused spawn was not an attempt");

    let mut launched = 0;
    let first = authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| {
        launched += 1;
        Ok(4242)
    });
    assert_eq!(first["ok"], json!(true));
    assert_eq!(launched, 1);

    // The next quits: the same version is never launched silently again.
    assert_eq!(authority.admit_install_on_quit_in("0.2.0", Some(install.path())), Err(refused.clone()));
    assert_eq!(
        authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| panic!("a second silent attempt")),
        refused
    );
    assert!(resolve_staged_installer(root.path(), "0.2.0").is_ok(), "still staged for the one-click install");
    assert_eq!(
        quit_audit_events(&events).last().map(String::as_str),
        Some("install_on_quit_refused"),
        "the refusal is audited"
    );

    // A newer version gets its own single attempt.
    stage(root.path(), "0.3.0", INSTALLER_NAME, &bytes);
    assert_eq!(authority.admit_install_on_quit_in("0.3.0", Some(install.path())), Ok(()));
}

/// The About page's check reads what the arm reads, and audits nothing.
#[test]
fn owner_20261010_the_install_at_quit_check_audits_nothing_and_sees_the_bound() {
    let root = tempdir().expect("root");
    let install = tempdir().expect("install dir");
    stage(root.path(), "0.2.0", INSTALLER_NAME, &as_invoker_installer());
    let (authority, events) = quit_install_authority(root.path(), false);
    assert_eq!(authority.check_install_on_quit_in("0.2.0", Some(install.path())), Ok(()));
    let elevating = tempdir().expect("elevating");
    stage(elevating.path(), "0.2.0", INSTALLER_NAME, &pe_installer(None, b"payload"));
    let (elevated, elevated_events) = quit_install_authority(elevating.path(), false);
    assert_eq!(
        elevated.check_install_on_quit_in("0.2.0", Some(install.path())),
        Err(INSTALL_ON_QUIT_ELEVATION_REQUIRED)
    );
    assert_eq!(authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| Ok(4242))["ok"], json!(true));
    assert_eq!(
        authority.check_install_on_quit_in("0.2.0", Some(install.path())),
        Err(INSTALL_ON_QUIT_ALREADY_ATTEMPTED)
    );
    assert_eq!(quit_audit_events(&events), ["install_on_quit_authorized", "installer_spawned"], "only the launch audits");
    assert!(elevated_events.lock().expect("events").is_empty());
}

fn service_refusal_after_native_admission(refusal: &str) {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let root = tempdir().unwrap();
    let install = tempdir().unwrap();
    let fixture = root.path().join("installer-fixture.exe");
    fs::write(&fixture, as_invoker_installer()).unwrap();
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let service = manifest.parent().unwrap().parent().unwrap()
        .join("lib/desktop/updates/codevalancheDesktopUpdateService.ts");
    let mut child = Command::new("node")
        .arg("--experimental-strip-types")
        .arg(manifest.join("tests/update_service_halt_harness.mjs"))
        .arg(root.path()).arg(service).arg(fixture).arg(refusal)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit())
        .spawn().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "ready");
    let (authority, _) = quit_install_authority(root.path(), false);
    assert_eq!(authority.admit_install_on_quit_in("0.2.0", Some(install.path())), Ok(()));
    child.stdin.take().unwrap().write_all(b"halt\n").unwrap();
    line.clear();
    output.read_line(&mut line).unwrap();
    assert!(child.wait().unwrap().success(), "service failed: {line}");
    let observation: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(observation["answer"]["error"], refusal);
    if refusal == "update_halted_by_publisher" {
        let answer = authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| {
            panic!("a previously admitted intent launched the withdrawn installer")
        });
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(answer["error"], PUBLISHER_HALTED, "{answer}");
        // A fresh authority models the next shell start, with no service memory.
        let (restarted, _) = quit_install_authority(root.path(), false);
        assert_eq!(restarted.check_install_on_quit_in("0.2.0", Some(install.path())), Err(PUBLISHER_HALTED));
        assert_eq!(resolve_staged_installer(root.path(), "0.2.0"), Err(PUBLISHER_HALTED));
        let signed = UpdateHandoffAuthority::new(lifecycle_config(
            root.path(),
            std::sync::Arc::new(|_| panic!("withdrawn update reached verifier")),
            std::sync::Arc::new(|_, _| Ok(())),
            std::sync::Arc::new(|| panic!("withdrawn update quiesced")),
            std::sync::Arc::new(|| panic!("withdrawn update exited")),
        ));
        assert_eq!(signed.install("0.2.0", false)["error"], PUBLISHER_HALTED);
        assert_eq!(signed.open("0.2.0")["error"], PUBLISHER_HALTED);
    } else {
        assert!(resolve_staged_installer(root.path(), "0.2.0").is_ok());
        assert_eq!(authority.check_install_on_quit_in("0.2.0", Some(install.path())), Ok(()));
    }
}

#[test]
fn publisher_halt_revokes_previously_admitted_native_install_after_sidecar_exit() {
    service_refusal_after_native_admission("update_halted_by_publisher");
}

#[test]
fn unreachable_feed_preserves_previously_admitted_native_install() {
    service_refusal_after_native_admission("update_feed_unreachable");
}

#[test]
fn publisher_halt_during_signed_quiescence_revokes_the_prepared_handoff() {
    let root = tempdir().unwrap();
    staged_with_trusted_pins(root.path(), "0.2.0", INSTALLER_NAME);
    let staging = staging_root(root.path());
    let authority = UpdateHandoffAuthority::new(lifecycle_config(
        root.path(),
        std::sync::Arc::new(|_| panic!("prepared handoff ignored halt during quiescence")),
        std::sync::Arc::new(|_, _| Ok(())),
        std::sync::Arc::new(move || {
            fs::write(staging.join(PUBLISHER_HALT_NAME), b"{\"reason\":\"update_halted_by_publisher\"}").unwrap();
            Ok(())
        }),
        std::sync::Arc::new(|| {}),
    ));
    let outcome = authority.install_with_disposition("0.2.0", false);
    assert_eq!(outcome.response["ok"], false);
    assert_eq!(outcome.response["error"], PUBLISHER_HALTED);
    assert_eq!(outcome.disposition, InstallDisposition::ExitRequested);
}

#[test]
fn publisher_halt_during_unsigned_authorization_revokes_all_prepared_launches() {
    for action in ["open", "restart", "quit"] {
        let root = tempdir().unwrap();
        let install = tempdir().unwrap();
        stage(root.path(), "0.2.0", INSTALLER_NAME, &as_invoker_installer());
        let staging = staging_root(root.path());
        let mut config = lifecycle_config(
            root.path(),
            std::sync::Arc::new(|_| panic!("unsigned used verifier")),
            std::sync::Arc::new(move |_, entry| {
                if entry.event.ends_with("authorized") {
                    fs::write(staging.join(PUBLISHER_HALT_NAME), b"halt").unwrap();
                }
                Ok(())
            }),
            std::sync::Arc::new(|| panic!("unsigned quiesced")),
            std::sync::Arc::new(|| panic!("withdrawn unsigned installer exited")),
        );
        config.trusted_signer_pins = None;
        let authority = UpdateHandoffAuthority::new(config);
        let answer = match action {
            "open" => authority.open_unsigned_dev_with_spawn("0.2.0", |_, _| panic!("withdrawn open spawned")),
            "restart" => authority.install_unsigned_dev_with_spawn("0.2.0", false, &mut InstallDisposition::RuntimeIntact, |_, _| panic!("withdrawn restart spawned")),
            "quit" => authority.install_on_quit_with("0.2.0", Some(install.path()), |_, _| panic!("withdrawn quit spawned")),
            _ => unreachable!(),
        };
        assert_eq!(answer["ok"], false, "{action}: {answer}");
        assert_eq!(answer["error"], PUBLISHER_HALTED, "{action}: {answer}");
    }
}
