//! The update flows run end to end against a fake update host: the real authority, the real host
//! client and wire, and a stand-in host that records the request it was given. No Node, no npm
//! runtime, no network.
use super::test_support::{
    claude_route, codex_release_route, fixture_cli_update_config, fixture_path, missing_route,
    scripted_resolver,
};
use super::*;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(unix)]
struct FakeHost {
    _directory: tempfile::TempDir,
    path: PathBuf,
    pin: String,
    captured: PathBuf,
}

#[cfg(unix)]
impl FakeHost {
    fn answering(answer: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().expect("tempdir");
        let captured = directory.path().join("captured-request.json");
        let path = directory.path().join(executable_name());
        let script = format!(
            "#!/bin/sh\ncat > '{}'\nprintf '%s' '{}'\n",
            captured.display(),
            answer
        );
        std::fs::write(&path, &script).expect("host");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("mode");
        let pin = crate::commands::authorities::pinned_satellites::sha256_hex_of_reader(&mut script.as_bytes())
            .expect("hash");
        Self {
            _directory: directory,
            path,
            pin,
            captured,
        }
    }

    fn runner(&self) -> UpdateRunner {
        let (path, pin) = (self.path.clone(), self.pin.clone());
        Arc::new(move |request| {
            transport::run_update_host_with_pin(
                Some(&path),
                request,
                Duration::from_secs(30),
                Some(&pin),
            )
        })
    }

    fn request(&self) -> Value {
        serde_json::from_slice(&std::fs::read(&self.captured).expect("request was sent"))
            .expect("request json")
    }
}

#[cfg(unix)]
#[test]
fn claude_updates_through_its_own_native_update() {
    let host = FakeHost::answering(r#"{"ok":true,"beforeVersion":"1.0.0","afterVersion":"1.1.0"}"#);
    let answers = Arc::new(Mutex::new(vec![
        claude_route("claude_native_self_update", "1.0.0", "1.1.0"),
        claude_route("claude_native_self_update", "1.1.0", "1.1.0"),
    ]));
    let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(answers),
        runner: host.runner(),
        ..fixture_cli_update_config()
    });
    let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
    // The renderer-bound validation accepts exactly this answer.
    assert!(crate::commands::cli_update::validate_response("cliUpdates.update", &answer).is_ok());
    assert_eq!(answer["ok"], json!(true), "{answer}");
    assert_eq!(answer["outcome"], json!("updated"));
    assert_eq!(answer["routeKind"], json!("claude_native_self_update"));
    assert_eq!(answer["beforeVersion"], json!("1.0.0"));
    assert_eq!(answer["afterVersion"], json!("1.1.0"));
    assert_eq!(answer["pendingRestart"], json!(false));

    let sent = host.request();
    assert_eq!(sent["operation"], json!("claude_native_self_update"));
    assert_eq!(sent["cliId"], json!("claude"));
    for key in ["npmPrefixPath", "qualifiedPins", "stateRoot", "leaseId"] {
        assert!(sent.get(key).is_none(), "a native update carries no {key}");
    }
}

#[cfg(unix)]
#[test]
fn a_native_update_the_host_refuses_is_forwarded_and_changes_nothing() {
    let host = FakeHost::answering(r#"{"ok":false,"code":"cli_update_executable_untrusted"}"#);
    let answers = Arc::new(Mutex::new(vec![claude_route(
        "claude_native_self_update",
        "1.0.0",
        "1.1.0",
    )]));
    let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(answers),
        runner: host.runner(),
        ..fixture_cli_update_config()
    });
    let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "claude" }));
    assert_eq!(answer["ok"], json!(false));
    assert_eq!(answer["error"], json!("cli_update_executable_untrusted"));
}

#[cfg(unix)]
#[test]
fn codex_updates_from_its_official_release_through_the_host_with_a_lease_and_state_root() {
    let host = FakeHost::answering(r#"{"ok":true,"beforeVersion":"1.0.0","afterVersion":"2.0.0"}"#);
    let state = tempfile::tempdir().expect("state");
    let answers = Arc::new(Mutex::new(vec![
        codex_release_route("1.0.0", "2.0.0"),
        codex_release_route("2.0.0", "2.0.0"),
    ]));
    let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(answers),
        runner: host.runner(),
        user_data_path: Some(state.path().to_path_buf()),
        ..fixture_cli_update_config()
    });
    let answer = authority.invoke("cliUpdates.update", &json!({ "cliId": "codex" }));
    // The renderer-bound validation accepts exactly this answer.
    assert!(crate::commands::cli_update::validate_response("cliUpdates.update", &answer).is_ok());
    assert_eq!(answer["ok"], json!(true), "{answer}");
    assert_eq!(answer["outcome"], json!("updated"));
    assert_eq!(answer["routeKind"], json!("codex_release_update"));
    assert_eq!(answer["afterVersion"], json!("2.0.0"));
    assert_eq!(answer["pendingRestart"], json!(false));

    let sent = host.request();
    assert_eq!(sent["operation"], json!("codex_release_update"));
    assert_eq!(sent["cliId"], json!("codex"));
    assert_eq!(sent["leaseId"], json!("fixture-lease"));
    assert_eq!(sent["stateRoot"], json!(state.path().to_string_lossy()));
    assert!(sent.get("npmPrefixPath").is_none() && sent.get("qualifiedPins").is_none());
}

#[test]
fn a_release_update_without_a_state_root_never_starts_the_host() {
    let answers = Arc::new(Mutex::new(vec![codex_release_route("1.0.0", "2.0.0")]));
    let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(answers),
        runner: Arc::new(|_| panic!("the host must not start")),
        ..fixture_cli_update_config()
    });
    assert_eq!(
        authority.invoke("cliUpdates.update", &json!({ "cliId": "codex" }))["error"],
        json!(NOT_RUNNABLE)
    );
}

#[test]
fn a_release_route_claimed_for_another_cli_is_not_a_route() {
    let mut stolen = codex_release_route("1.0.0", "2.0.0");
    stolen["cliId"] = json!("claude");
    stolen["route"]["cliId"] = json!("claude");
    assert!(normalize_route_snapshot(&stolen, "claude").is_none());
}

fn user_managed_route(cli_id: &str) -> Value {
    json!({
        "cliId": cli_id,
        "route": {
            "schema": ROUTE_SCHEMA,
            "cliId": cli_id,
            "kind": "unavailable",
            "routeId": format!("route-{cli_id}-user"),
            "fingerprint": "fixture-checksum",
            "selectedExecutable": { "path": null, "version": null },
            "reason": "unmanaged_install",
            "evidence": { "kind": "refusal", "detail": "fixture" },
        },
        "availability": { "kind": "update_available", "latestVersion": "9.9.9" },
    })
}

#[test]
fn gemini_and_kimi_are_the_users_to_update_so_nothing_runs_and_nothing_is_reported() {
    for cli_id in ["gemini", "kimi"] {
        let answers = Arc::new(Mutex::new(vec![user_managed_route(cli_id)]));
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(answers),
            runner: Arc::new(|_| panic!("no host is asked to change a user-managed CLI")),
            ..fixture_cli_update_config()
        });
        // Reading the state publishes nothing: the card shows no update action and no failure.
        assert_eq!(
            authority.invoke("cliUpdates.getState", &json!({ "cliId": cli_id })),
            Value::Null
        );
        assert_eq!(
            authority.invoke("cliUpdates.update", &json!({ "cliId": cli_id }))["error"],
            json!(NOT_RUNNABLE)
        );
    }
}

#[cfg(unix)]
#[test]
fn a_missing_claude_installs_through_the_official_native_installer_end_to_end() {
    let host = FakeHost::answering(r#"{"ok":true,"beforeVersion":"0.0.0","afterVersion":"2.1.9"}"#);
    let answers = Arc::new(Mutex::new(vec![
        missing_route("claude"),
        claude_route("claude_native_self_update", "2.1.9", "2.1.9"),
    ]));
    let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(answers),
        runner: host.runner(),
        claude_native_install_path: Some(PathBuf::from(fixture_path("C:\\tools\\claude.exe"))),
        ..fixture_cli_update_config()
    });
    let answer = authority.invoke("cliUpdates.install", &json!({ "cliId": "claude" }));
    assert!(crate::commands::cli_update::validate_response("cliUpdates.install", &answer).is_ok());
    assert_eq!(answer["ok"], json!(true), "{answer}");
    assert_eq!(answer["outcome"], json!("installed"));
    assert_eq!(answer["routeKind"], json!("claude_native_self_update"));
    assert_eq!(answer["beforeVersion"], Value::Null);
    assert_eq!(answer["afterVersion"], json!("2.1.9"));

    let sent = host.request();
    assert_eq!(sent["operation"], json!("claude_native_install"));
    assert_eq!(sent["cliId"], json!("claude"));
    assert_eq!(sent["executablePath"], json!(fixture_path("C:\\tools\\claude.exe")));
    for key in ["npmPrefixPath", "qualifiedPins", "stateRoot", "leaseId"] {
        assert!(sent.get(key).is_none(), "the installer takes no {key}");
    }
}

/// Off Windows an installed Claude Code has no update route, only its path and version.
#[cfg(unix)]
#[test]
fn a_claude_installed_off_windows_is_confirmed_by_its_path_and_version() {
    let host = FakeHost::answering(r#"{"ok":true,"beforeVersion":"0.0.0","afterVersion":"2.1.9"}"#);
    let install = |path: &str, version: &str, reason: &str| {
        let mut after = missing_route("claude");
        after["route"]["reason"] = json!(reason);
        after["route"]["selectedExecutable"] = json!({"path": fixture_path(path), "version": version});
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(Arc::new(Mutex::new(vec![missing_route("claude"), after]))),
            runner: host.runner(),
            claude_native_install_path: Some(PathBuf::from(fixture_path("C:\\tools\\claude.exe"))),
            ..fixture_cli_update_config()
        });
        authority.invoke("cliUpdates.install", &json!({ "cliId": "claude" }))
    };
    let answer = install("C:\\tools\\claude.exe", "2.1.9", "unsupported_platform");
    assert!(crate::commands::cli_update::validate_response("cliUpdates.install", &answer).is_ok());
    assert_eq!(answer["outcome"], json!("installed"), "{answer}");
    assert_eq!(answer["afterVersion"], json!("2.1.9"));
    for (path, version, reason, expected) in [
        ("C:\\other\\claude.exe", "2.1.9", "unsupported_platform", RECHECK_ROUTE_CHANGED),
        ("C:\\tools\\claude.exe", "2.1.9", "version_mismatch", RECHECK_ROUTE_CHANGED),
        ("C:\\tools\\claude.exe", "2.0.0", "unsupported_platform", RECHECK_VERSION_STALE),
    ] {
        assert_eq!(install(path, version, reason)["error"], json!(expected));
    }
}

#[cfg(unix)]
#[test]
fn an_install_the_disk_does_not_confirm_is_refused() {
    let host = FakeHost::answering(r#"{"ok":true,"beforeVersion":"0.0.0","afterVersion":"2.1.9"}"#);
    // The route afterwards names another version, then another program.
    let mut elsewhere = claude_route("claude_native_self_update", "2.1.9", "2.1.9");
    elsewhere["route"]["selectedExecutable"]["path"] = json!(fixture_path("C:\\other\\claude.exe"));
    for (after, expected) in [
        (claude_route("claude_native_self_update", "2.0.0", "2.0.0"), RECHECK_VERSION_STALE),
        (elsewhere, RECHECK_ROUTE_CHANGED),
        (missing_route("claude"), RECHECK_ROUTE_CHANGED),
    ] {
        let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
            resolve_route: scripted_resolver(Arc::new(Mutex::new(vec![missing_route("claude"), after]))),
            runner: host.runner(),
            claude_native_install_path: Some(PathBuf::from(fixture_path("C:\\tools\\claude.exe"))),
            ..fixture_cli_update_config()
        });
        assert_eq!(
            authority.invoke("cliUpdates.install", &json!({ "cliId": "claude" }))["error"],
            json!(expected)
        );
    }
}

#[test]
fn an_installed_claude_or_a_missing_install_location_never_starts_the_installer() {
    let never: UpdateRunner = Arc::new(|_| panic!("the installer must not start"));
    let installed = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(Arc::new(Mutex::new(vec![claude_route(
            "claude_native_self_update",
            "1.0.0",
            "1.0.0",
        )]))),
        runner: never.clone(),
        claude_native_install_path: Some(PathBuf::from(fixture_path("C:\\tools\\claude.exe"))),
        ..fixture_cli_update_config()
    });
    assert_eq!(
        installed.invoke("cliUpdates.install", &json!({ "cliId": "claude" }))["error"],
        json!(NOT_RUNNABLE)
    );
    let nowhere = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        resolve_route: scripted_resolver(Arc::new(Mutex::new(vec![missing_route("claude")]))),
        runner: never,
        ..fixture_cli_update_config()
    });
    assert_eq!(
        nowhere.invoke("cliUpdates.install", &json!({ "cliId": "claude" }))["error"],
        json!(NOT_RUNNABLE)
    );
}

#[test]
fn gemini_and_kimi_have_no_install_to_run() {
    let authority = CliUpdateAuthorityImpl::new(CliUpdateConfig {
        runner: Arc::new(|_| panic!("nothing is installed for a user-managed CLI")),
        ..fixture_cli_update_config()
    });
    for cli_id in ["gemini", "kimi", "codex"] {
        let answer = authority.invoke("cliUpdates.install", &json!({ "cliId": cli_id }));
        assert_eq!(answer["error"], json!(NOT_RUNNABLE), "{cli_id}");
    }
}

#[cfg(windows)]
#[test]
fn a_variable_reaches_the_updater_however_windows_spells_it() {
    let source = BTreeMap::from([("SYSTEMROOT".to_owned(), "C:\\Windows".to_owned())]);
    let env = build_host_env(&source, "claude_native_self_update");
    assert_eq!(env.get("SystemRoot").map(String::as_str), Some("C:\\Windows"));
}
