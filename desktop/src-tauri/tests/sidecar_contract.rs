use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use codevalanche_desktop_shell::sidecar::{
    build_sidecar_environment, overlay_app_provided_credentials,
    resolve_codevalanche_user_data_path, ReadinessPlan, SidecarConfig, SidecarError,
};
use codevalanche_desktop_shell::update_publisher::PublisherPins;

fn config() -> SidecarConfig {
    SidecarConfig {
        app_root: PathBuf::from(r"C:\repo"),
        user_data_path: PathBuf::from(r"C:\Users\owner\AppData\Roaming\CodevalancheDesktop"),
        port: 43120,
        launch_token: "a".repeat(64),
        admission_secret: "c".repeat(64),
        session_secret: "b".repeat(64),
        session_cookie: "signed.session".into(),
        settings_path: None,
        packaged_resources: None,
        env_file_overlay: BTreeMap::new(),
        session_mode: "local-owner",
        update_publisher_pins: None,
        app_provided_credentials: Vec::new(),
    }
}

fn delta_added(env: &BTreeMap<String, String>) -> Vec<String> {
    let delta: serde_json::Value = serde_json::from_str(
        env.get("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA").expect("declared runtime delta"),
    )
    .unwrap();
    delta["added"].as_array().unwrap().iter().map(|name| name.as_str().unwrap().to_owned()).collect()
}

/// R05 / H-L5-01: a key the user exported stays theirs; only the keys the
/// store had to supply are the app's, and only those are declared. Values are
/// literal fakes.
#[test]
fn boot_store_keys_sit_under_the_user_environment_and_only_the_apps_are_declared() {
    let mut ambient = BTreeMap::from([
        ("ANTHROPIC_API_KEY".to_owned(), "fake-user-anthropic".to_owned()),
        ("PATH".to_owned(), "fake-path".to_owned()),
    ]);
    let stored = BTreeMap::from([
        ("ANTHROPIC_API_KEY".to_owned(), "fake-app-anthropic".to_owned()),
        ("OPENAI_API_KEY".to_owned(), "fake-app-openai".to_owned()),
    ]);
    let provided = overlay_app_provided_credentials(&mut ambient, stored);
    assert_eq!(provided, vec!["OPENAI_API_KEY".to_owned()]);
    assert_eq!(ambient["ANTHROPIC_API_KEY"], "fake-user-anthropic");
    assert_eq!(ambient["OPENAI_API_KEY"], "fake-app-openai");

    let mut pinned = config();
    pinned.app_provided_credentials = provided;
    let env = build_sidecar_environment(&pinned, ambient).expect("environment");
    let added = delta_added(&env);
    assert!(added.iter().any(|name| name == "OPENAI_API_KEY"));
    assert!(!added.iter().any(|name| name.eq_ignore_ascii_case("ANTHROPIC_API_KEY")));
    assert_eq!(env["ANTHROPIC_API_KEY"], "fake-user-anthropic");
    assert_eq!(env["OPENAI_API_KEY"], "fake-app-openai");
    let marker = &env["CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA"];
    assert!(!marker.contains("fake-app") && !marker.contains("fake-user"), "the delta names keys, never values");
}

#[test]
fn an_app_key_absent_from_the_user_environment_is_declared_once_and_only_if_present() {
    let mut ambient = BTreeMap::from([("PATH".to_owned(), "fake-path".to_owned())]);
    let stored = BTreeMap::from([("ANTHROPIC_API_KEY".to_owned(), "fake-app-anthropic".to_owned())]);
    let mut pinned = config();
    pinned.app_provided_credentials = overlay_app_provided_credentials(&mut ambient, stored);
    pinned.app_provided_credentials.push("ANTHROPIC_API_KEY".into());
    pinned.app_provided_credentials.push("GEMINI_API_KEY".into());
    let env = build_sidecar_environment(&pinned, ambient).expect("environment");
    let added = delta_added(&env);
    assert_eq!(added.iter().filter(|name| name.as_str() == "ANTHROPIC_API_KEY").count(), 1);
    assert!(!added.iter().any(|name| name == "GEMINI_API_KEY"), "a name that never reached the sidecar is not declared");
    assert_eq!(env["ANTHROPIC_API_KEY"], "fake-app-anthropic");
    let none = build_sidecar_environment(&config(), BTreeMap::from([
        ("ANTHROPIC_API_KEY".to_owned(), "fake-user-anthropic".to_owned()),
    ])).expect("environment");
    assert!(!delta_added(&none).iter().any(|name| name == "ANTHROPIC_API_KEY"), "no store, no app-owned key");
}

#[test]
fn a_users_differently_cased_key_still_wins_over_the_store_on_windows() {
    let mut ambient = BTreeMap::from([("Anthropic_Api_Key".to_owned(), "fake-user-anthropic".to_owned())]);
    let stored = BTreeMap::from([("ANTHROPIC_API_KEY".to_owned(), "fake-app-anthropic".to_owned())]);
    let provided = overlay_app_provided_credentials(&mut ambient, stored);
    if cfg!(windows) {
        assert!(provided.is_empty());
        assert_eq!(ambient.len(), 1, "no second spelling beside the user's own");
        assert_eq!(ambient["Anthropic_Api_Key"], "fake-user-anthropic");
    } else {
        assert_eq!(provided, vec!["ANTHROPIC_API_KEY".to_owned()]);
    }
}

#[test]
fn shell_runtime_overlay_retains_the_original_user_environment() {
    let ambient = BTreeMap::from([
        ("NODE_ENV".into(), "development".into()),
        ("PORT".into(), "6040".into()),
        ("HOSTNAME".into(), "user-host".into()),
    ]);
    let env = build_sidecar_environment(&config(), ambient).expect("sidecar environment");
    assert_eq!(env.get("NODE_ENV").map(String::as_str), Some("production"));
    let delta: serde_json::Value = serde_json::from_str(env.get("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA").expect("declared runtime delta")).unwrap();
    assert_eq!(delta["v"], 1);
    assert_eq!(delta["original"]["NODE_ENV"], "development");
    assert_eq!(delta["original"]["PORT"], "6040");
    assert_eq!(delta["original"]["HOSTNAME"], "user-host");
    #[cfg(windows)]
    assert!(delta["added"].as_array().unwrap().iter().any(|value| value == "NoDefaultCurrentDirectoryInExePath"));
}

#[test]
fn embedded_publisher_pins_override_ambient_values_and_absence_removes_them() {
    let mut pinned = config();
    pinned.update_publisher_pins = Some(
        PublisherPins::new("a".repeat(64), "b".repeat(64)).expect("canonical pins"),
    );
    let hostile = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256".to_owned(), "c".repeat(64)),
        ("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256".to_owned(), "d".repeat(64)),
    ]);
    let projected = build_sidecar_environment(&pinned, hostile).expect("environment");
    assert_eq!(
        projected["CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256"],
        "a".repeat(64)
    );
    assert_eq!(
        projected["CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256"],
        "b".repeat(64)
    );

    let absent = build_sidecar_environment(&config(), BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256".to_owned(), "c".repeat(64)),
        ("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256".to_owned(), "d".repeat(64)),
    ])).expect("environment without pins");
    assert!(!absent.contains_key("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256"));
    assert!(!absent.contains_key("CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256"));
}

/// A packaged `resources/` tree with every native authority the sidecar
/// resolves, minus whichever entries the caller omits.
fn staged_resources(omit: &[&str]) -> tempfile::TempDir {
    let directory = tempfile::tempdir().expect("tempdir");
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let files: [(&str, &[&str], bool); 7] = [
        ("computer-use", &["runtime", "computer-use", "codevalanche-computer-use-host"], true),
        ("engine-control", &["runtime", "engine-control", "codevalanche-engine-control"], true),
        ("engine-host", &["runtime", "engine-host", "codevalanche-engine-host"], true),
        ("downloader", &["native", "codevalanche-downloader"], true),
        ("kernel", &["runtime", "kernel-host", "codevalanche-native-host"], true),
        ("whisper", &["runtime", "whisper-server", "whisper-server"], true),
        ("whisper-manifest", &["runtime", "whisper-server", "creator-whisper-server-package.json"], false),
    ];
    for (name, segments, executable) in files {
        if omit.contains(&name) {
            continue;
        }
        let mut path = directory.path().to_path_buf();
        for (index, segment) in segments.iter().enumerate() {
            if index + 1 == segments.len() {
                path.push(if executable {
                    format!("{segment}{suffix}")
                } else {
                    (*segment).to_owned()
                });
            } else {
                path.push(segment);
            }
        }
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, b"payload").expect("write");
    }
    directory
}

/// The owner's sitting on 2026-08-30: an empty world, no sidebar, onboarding
/// firing over a rich profile, and a saved key that a run never saw. All three
/// are variables the shipped Electron sets and this shell did not.
#[test]
fn the_sidecar_is_told_where_the_workspaces_the_settings_and_the_keys_are() {
    let mut ambient = BTreeMap::new();
    ambient.insert("PATH".into(), r"C:\Windows\System32".into());
    ambient.insert("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE".into(), r"C:\retired\node.exe".into());
    let mut config = config();
    config.settings_path = Some(PathBuf::from(
        r"C:\Users\owner\AppData\Local\CodevalancheDesktop\settings.json",
    ));
    // Stored provider keys are layered into the ambient env by bootstrap
    // (resolve_boot_secret_environment), which owns that read.
    ambient.insert("ANTHROPIC_API_KEY".into(), "sk-from-the-encrypted-store".into());
    let env = build_sidecar_environment(&config, ambient).expect("environment");

    // Without this the sidecar resolves its own default and every existing
    // workspace stays unread — the "empty world" report.
    let default_workspace_root = config.user_data_path.join(".creator-workspaces");
    assert_eq!(
        env.get("CODEVALANCHE_WORKSPACE_ROOT").map(String::as_str),
        default_workspace_root.to_str(),
    );
    // Without this a profile whose settings live at the legacy path reads as a
    // brand-new install and onboarding fires.
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_SETTINGS_PATH").map(String::as_str),
        Some(r"C:\Users\owner\AppData\Local\CodevalancheDesktop\settings.json"),
    );
    // Without this a saved API key never reaches a provider.
    assert_eq!(
        env.get("ANTHROPIC_API_KEY").map(String::as_str),
        Some("sk-from-the-encrypted-store"),
    );
    // Identity the Studio reads.
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_APP_NAME").map(String::as_str),
        Some("Codevalanche"),
    );
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_PLATFORM").map(String::as_str),
        Some(if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" }),
    );
    assert!(env.contains_key("CODEVALANCHE_DESKTOP_CURRENT_VERSION"));
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE").map(String::as_str),
        None,
    );
    // Not fabricated: these come from packaged build-info this bundle does not
    // stage, and a wrong commit on a support screen is worse than none.
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_COMMIT"));
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_BUILD_LABEL"));

    // The background beat's identity, declared only in local-owner mode.
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY").map(String::as_str),
        Some("local-owner"),
    );
}

/// The 2026-08-30 round-2 sitting: "Workspace atomic-write Rust authority is
/// unavailable" and "No agent detected" on a build that SHIPPED those binaries.
/// The sidecar cannot see `resourcesPath` on its own, so without this projection
/// it resolves checkout paths that do not exist on an installed machine.
#[test]
fn the_packaged_native_authorities_reach_the_sidecar() {
    let resources = staged_resources(&[]);
    let mut config = config();
    config.packaged_resources = Some(resources.path().to_path_buf());
    let env = build_sidecar_environment(&config, BTreeMap::new()).expect("environment");

    // The one behind every workspace atomic write - the red banner.
    let kernel = env
        .get("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH")
        .expect("kernel host projected");
    assert!(kernel.contains("kernel-host"), "{kernel}");
    assert!(std::path::Path::new(kernel).is_file());
    // The engines behind "No agent detected".
    assert!(env.contains_key("CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE"));
    assert!(env.contains_key("CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE"));
    assert!(env.contains_key("CODEVALANCHE_DESKTOP_RUST_DOWNLOADER_EXE"));
    assert!(env.contains_key("CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_EXE"));
    // The root itself, under both names the product reads it by.
    assert!(env.contains_key("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH"));
    assert!(env.contains_key("CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_RESOURCES_PATH"));
    if cfg!(windows) {
        // `.exe` is appended to the LAST segment only, and only on Windows.
        assert!(kernel.ends_with(".exe"), "{kernel}");
        assert!(env.contains_key("CODEVALANCHE_VOICE_WHISPER_SERVER"));
    } else {
        // Windows-only payloads are skipped off Windows, never resolved.
        assert!(!env.contains_key("CODEVALANCHE_VOICE_WHISPER_SERVER"));
    }
}

// Lot F — F3 (D-3): the update route of a packaged dev build is its own.
//
// `sidecar.rs:519-524` used to fill the feed and the channel with
// `or_insert_with`, so an ambient `CODEVALANCHE_DESKTOP_UPDATE_FEED_URL` (or one
// from the env-file overlay) won over the build's own feed, and an ambient
// channel over the build's own channel. A release build no longer inherits
// either (`release_seal.rs`); this pins the projection itself, in every build.
//
// A Linux build has no feed of its own, so there the hostile one must leave
// nothing behind.
fn own_feed(feed: &'static str) -> Option<&'static str> {
    (!cfg!(target_os = "linux")).then_some(feed)
}

#[test]
fn a_packaged_dev_build_always_uses_its_own_update_feed_and_channel() {
    let resources = staged_resources(&[]);
    let build_info = resources.path().join("build-info");
    std::fs::create_dir_all(&build_info).expect("mkdir build-info");
    std::fs::write(
        build_info.join("creator-desktop-build-info.json"),
        br#"{"artifactVersion":"0.2.9999","channel":"dev"}"#,
    )
    .expect("write build-info");
    let mut config = config();
    config.packaged_resources = Some(resources.path().to_path_buf());
    let hostile = BTreeMap::from([
        (
            "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL".to_owned(),
            "https://attacker.example/feed.json".to_owned(),
        ),
        ("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL".to_owned(), "stable".to_owned()),
        ("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL".to_owned(), "stable".to_owned()),
    ]);

    for (ambient, overlay) in [
        (hostile.clone(), BTreeMap::new()),
        (BTreeMap::new(), hostile.clone()),
    ] {
        let mut config = config.clone();
        config.env_file_overlay = overlay;
        let env = build_sidecar_environment(&config, ambient).expect("environment");
        assert_eq!(
            env.get("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL").map(String::as_str),
            own_feed(codevalanche_desktop_shell::sidecar::CODEVALANCHE_DEV_UPDATE_FEED_URL),
        );
        assert_eq!(
            env.get("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL").map(String::as_str),
            Some("dev"),
        );
        // The sidecar reads this one BEFORE the release channel
        // (`codevalancheDesktopUpdateFeedSource.ts:105-107`).
        assert!(!env.contains_key("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL"));
        assert_eq!(
            env.get("CODEVALANCHE_DESKTOP_CURRENT_VERSION").map(String::as_str),
            Some("0.2.9999"),
        );
    }
}

// APP-03: a packaged STABLE build (the public default) reads the stable feed,
// whatever an ambient value or the env-file overlay names; it never falls back
// to the dev feed.
#[test]
fn a_packaged_stable_build_always_uses_the_stable_feed_and_never_the_dev_one() {
    let resources = staged_resources(&[]);
    let build_info = resources.path().join("build-info");
    std::fs::create_dir_all(&build_info).expect("mkdir build-info");
    std::fs::write(
        build_info.join("creator-desktop-build-info.json"),
        br#"{"artifactVersion":"0.2.10100-stable-0123456789ab","channel":"stable"}"#,
    )
    .expect("write build-info");
    let mut config = config();
    config.packaged_resources = Some(resources.path().to_path_buf());
    let hostile = BTreeMap::from([
        (
            "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL".to_owned(),
            codevalanche_desktop_shell::sidecar::CODEVALANCHE_DEV_UPDATE_FEED_URL.to_owned(),
        ),
        ("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL".to_owned(), "dev".to_owned()),
        ("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL".to_owned(), "dev".to_owned()),
    ]);
    for (ambient, overlay) in [
        (hostile.clone(), BTreeMap::new()),
        (BTreeMap::new(), hostile.clone()),
        (BTreeMap::new(), BTreeMap::new()),
    ] {
        let mut config = config.clone();
        config.env_file_overlay = overlay;
        let env = build_sidecar_environment(&config, ambient).expect("environment");
        assert_eq!(
            env.get("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL").map(String::as_str),
            own_feed(codevalanche_desktop_shell::sidecar::CODEVALANCHE_STABLE_UPDATE_FEED_URL),
        );
        assert_eq!(
            env.get("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL").map(String::as_str),
            Some("stable"),
        );
        assert!(!env.contains_key("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL"));
    }
}

// APP-03: only the two stamped channels map to a feed; anything else (or no
// stamp) keeps delivery off instead of borrowing another channel's feed.
#[cfg(not(target_os = "linux"))]
#[test]
fn only_the_stamped_stable_or_dev_channel_selects_a_feed() {
    use codevalanche_desktop_shell::sidecar::{
        update_feed_url_for_channel, CODEVALANCHE_DEV_UPDATE_FEED_URL,
        CODEVALANCHE_STABLE_UPDATE_FEED_URL,
    };
    assert_eq!(update_feed_url_for_channel(Some("stable")), Some(CODEVALANCHE_STABLE_UPDATE_FEED_URL));
    assert_eq!(update_feed_url_for_channel(Some("dev")), Some(CODEVALANCHE_DEV_UPDATE_FEED_URL));
    for other in [None, Some(""), Some("Dev"), Some("beta"), Some("latest"), Some("alpha")] {
        assert_eq!(update_feed_url_for_channel(other), None, "{other:?}");
    }
}

// Both feeds carry the Windows installer; the first Linux package is a local
// test build, so no stamped channel turns update delivery on there.
#[cfg(target_os = "linux")]
#[test]
fn a_linux_build_never_selects_a_feed() {
    use codevalanche_desktop_shell::sidecar::update_feed_url_for_channel;
    for channel in [None, Some("stable"), Some("dev"), Some("beta")] {
        assert_eq!(update_feed_url_for_channel(channel), None, "{channel:?}");
    }
}

#[test]
fn a_missing_payload_is_reported_and_never_invented() {
    // The projection reports what it could not find rather than exporting a
    // path to a file that is not there - a variable naming a missing binary
    // would fail later and further from the cause.
    let resources = staged_resources(&["kernel", "whisper"]);
    let projection = codevalanche_desktop_shell::sidecar::project_packaged_environment(
        resources.path(),
    );
    assert!(!projection.env.contains_key("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH"));
    assert!(projection
        .missing
        .contains(&"CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH".to_owned()));
    // The ones that ARE staged still resolve, so the error can name every
    // absent authority at once instead of one per boot attempt.
    assert!(projection.env.contains_key("CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE"));
}

/// FAIL-CLOSED. The artifact is the only shipping line, so an install missing a
/// native authority refuses to boot rather than running with dead workspace
/// writes, dead engine detection and dead search — the round-2 sitting, where
/// every gate was green and the owner met red banners.
#[test]
fn a_packaged_install_missing_an_authority_refuses_to_boot() {
    let resources = staged_resources(&["kernel"]);
    let mut config = config();
    config.packaged_resources = Some(resources.path().to_path_buf());

    let error = build_sidecar_environment(&config, BTreeMap::new())
        .expect_err("a packaged install missing the kernel host must refuse");
    // The names are IN the error: a packaging gap must be diagnosable from the
    // failure alone, not from a log somebody has to go and find.
    let rendered = error.to_string();
    assert!(
        rendered.contains("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH"),
        "the refusal does not name what is missing: {rendered}"
    );
    assert!(rendered.starts_with("packaged_authority_missing:"), "{rendered}");

    // A COMPLETE payload still boots.
    let complete = staged_resources(&[]);
    config.packaged_resources = Some(complete.path().to_path_buf());
    assert!(build_sidecar_environment(&config, BTreeMap::new()).is_ok());
}

#[test]
fn a_source_checkout_is_unaffected_by_the_fail_closed_rule() {
    // No resources root: nothing is projected and nothing refuses. The four
    // hosts nobody builds in a checkout cannot brick a dev run.
    let env = build_sidecar_environment(&config(), BTreeMap::new()).expect("dev boot");
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH"));
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH"));
}

#[test]
fn the_env_file_layer_sits_under_the_ambient_environment() {
    // `{...runtimeEnvFiles.env, ...process.env}`: an exported variable still
    // wins over a file, and the shell's own pins win over both.
    let mut config = config();
    config
        .env_file_overlay
        .insert("CODEVALANCHE_FEATURE_FLAG".into(), "from-file".into());
    config
        .env_file_overlay
        .insert("PORT".into(), "1".into());
    let mut ambient = BTreeMap::new();
    ambient.insert("CODEVALANCHE_FEATURE_FLAG".into(), "from-shell".into());

    let env = build_sidecar_environment(&config, ambient).expect("environment");
    assert_eq!(
        env.get("CODEVALANCHE_FEATURE_FLAG").map(String::as_str),
        Some("from-shell"),
    );
    // And a file can never move the port the proxy is bound to.
    assert_eq!(env.get("PORT").map(String::as_str), Some("43120"));
}

#[test]
fn native_shell_does_not_project_a_legacy_api_backend() {
    let key = "CODEVALANCHE_DESKTOP_API_BACKEND";
    let ambient = BTreeMap::from([(key.to_owned(), "node".to_owned())]);
    let environment = build_sidecar_environment(&config(), ambient).expect("native runtime");
    assert!(!environment.contains_key(key), "ambient Node selection survived native bootstrap");

    let mut launch = config();
    launch.env_file_overlay.insert(key.into(), "node".into());
    let environment = build_sidecar_environment(&launch, BTreeMap::new()).expect("native runtime");
    assert!(!environment.contains_key(key), "env-file Node selection survived native bootstrap");
    assert_eq!(environment.get("NODE_ENV").map(String::as_str), Some("production"));
}

#[test]
fn an_env_file_cannot_reintroduce_node_injection_variables() {
    let mut config = config();
    for (name, value) in [
        ("NODE_OPTIONS", "--require attacker.js"),
        ("NODE_EXTRA_CA_CERTS", r"C:\attacker.pem"),
        ("NODE_REPL_EXTERNAL_MODULE", "attacker"),
        ("NODE_V8_COVERAGE", r"C:\attacker-coverage"),
        ("ELECTRON_RUN_AS_NODE", "1"),
    ] {
        config.env_file_overlay.insert(name.into(), value.into());
    }
    config
        .env_file_overlay
        .insert("CODEVALANCHE_FEATURE_FLAG".into(), "from-file".into());

    let env = build_sidecar_environment(&config, BTreeMap::new()).expect("environment");
    for forbidden in [
        "NODE_OPTIONS",
        "NODE_EXTRA_CA_CERTS",
        "NODE_REPL_EXTERNAL_MODULE",
        "NODE_V8_COVERAGE",
        "ELECTRON_RUN_AS_NODE",
    ] {
        assert!(
            !env.contains_key(forbidden),
            "env-file overlay reintroduced {forbidden}",
        );
    }
    assert_eq!(
        env.get("CODEVALANCHE_FEATURE_FLAG").map(String::as_str),
        Some("from-file"),
    );
    assert_eq!(env.get("NODE_ENV").map(String::as_str), Some("production"));
}

#[test]
fn the_accounts_branch_never_declares_a_background_identity() {
    // In `accounts` mode the identity belongs to a person and is backed by the
    // account store. Declaring one for a background beat there would be forging
    // a user session, so the key is absent and the beat refuses instead.
    let mut config = config();
    config.session_mode = "accounts";
    let env = build_sidecar_environment(&config, BTreeMap::new()).expect("environment");
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY"));
    // The identity adapter itself is set in both modes.
    assert_eq!(
        env.get("CODEVALANCHE_IDENTITY_ADAPTER").map(String::as_str),
        Some("desktop-cookie"),
    );
}

#[test]
fn an_explicit_workspace_root_wins_and_a_stored_key_never_overrides_the_shell() {
    let mut ambient = BTreeMap::new();
    // The override must be absolute under the host's Path rules. Preserve the
    // shipped Windows fixture on Windows and exercise the same override on Unix.
    let workspace_root = if cfg!(windows) { r"D:\work\roots" } else { "/work/roots" };
    ambient.insert("CODEVALANCHE_WORKSPACE_ROOT".into(), workspace_root.into());
    ambient.insert("ANTHROPIC_API_KEY".into(), "sk-from-the-shell".into());
    let config = config();

    let env = build_sidecar_environment(&config, ambient).expect("environment");
    assert_eq!(
        env.get("CODEVALANCHE_WORKSPACE_ROOT").map(String::as_str),
        Some(workspace_root),
    );
    assert_eq!(
        env.get("ANTHROPIC_API_KEY").map(String::as_str),
        Some("sk-from-the-shell"),
    );
    // A profile using its own settings.json sets no override at all.
    assert!(!env.contains_key("CODEVALANCHE_DESKTOP_SETTINGS_PATH"));
}

#[test]
fn sidecar_environment_removes_node_injection_and_authors_every_security_value() {
    let mut ambient = BTreeMap::new();
    ambient.insert("PATH".into(), r"C:\Windows\System32".into());
    ambient.insert("NODE_OPTIONS".into(), "--require attacker.js".into());
    ambient.insert("NODE_EXTRA_CA_CERTS".into(), r"C:\attacker.pem".into());
    ambient.insert("NODE_ENV".into(), "development".into());
    ambient.insert("ELECTRON_RUN_AS_NODE".into(), "1".into());

    let env = build_sidecar_environment(&config(), ambient).unwrap();
    assert_eq!(env.get("HOSTNAME").unwrap(), "127.0.0.1");
    assert_eq!(env.get("PORT").unwrap(), "43120");
    assert_eq!(env.get("NODE_ENV").unwrap(), "production");
    assert_eq!(
        env.get("CODEVALANCHE_IDENTITY_ADAPTER").unwrap(),
        "desktop-cookie"
    );
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN").unwrap(),
        &"a".repeat(64)
    );
    assert_eq!(
        env.get("CODEVALANCHE_DESKTOP_ADMISSION_SECRET").unwrap(),
        &"c".repeat(64)
    );
    assert_eq!(
        env.get("CODEVALANCHE_SESSION_SECRET").unwrap(),
        &"b".repeat(64)
    );
    assert!(!env.contains_key("NODE_OPTIONS"));
    assert!(!env.contains_key("NODE_EXTRA_CA_CERTS"));
    assert!(!env.contains_key("ELECTRON_RUN_AS_NODE"));
    assert_eq!(env.get("AI_USAGE_DIGEST_SECRET").unwrap().len(), 64);
}

#[test]
fn sidecar_environment_fails_closed_without_runtime_scoped_secrets() {
    let mut invalid = config();
    invalid.launch_token.clear();
    assert_eq!(
        build_sidecar_environment(&invalid, BTreeMap::new()),
        Err(SidecarError::LaunchTokenMissing)
    );

    let mut invalid = config();
    invalid.admission_secret.clear();
    assert_eq!(
        build_sidecar_environment(&invalid, BTreeMap::new()),
        Err(SidecarError::AdmissionSecretInvalid)
    );
}

// The spike's `proxy_replaces_browser_credentials_with_the_runtime_scoped_authority`
// exercised a `BTreeMap`-shaped header builder that no longer runs: the hardened
// proxy re-authors a real `HeaderMap` and its own tests
// (`proxy::tests::a_forging_page_loses_every_credential_header_it_supplied`) plus
// `tests/proxy_transport.rs` cover the same claim against the code paths that
// actually serve requests.

#[test]
fn readiness_plan_matches_the_existing_bounded_poll_contract() {
    let plan =
        ReadinessPlan::new(43120, Duration::from_secs(60), Duration::from_millis(500)).unwrap();
    assert_eq!(plan.health_url, "http://127.0.0.1:43120/api/health");
    assert_eq!(plan.max_attempts, 120);
    assert!(plan.accepts_status(200));
    assert!(!plan.accepts_status(302));
    assert!(!plan.accepts_status(503));
}

#[test]
fn user_data_path_keeps_the_shipped_windows_and_macos_profile_locations() {
    // The shipped Electron app derives userData from package.json `name`
    // ("creator-desktop"; there is no productName in the packaged manifest).
    // Measured on the owner's live install 2026-08-30: %APPDATA%\creator-desktop
    // is the profile that is actually written today. Any other value here
    // orphans every existing profile on upgrade.
    let windows = resolve_codevalanche_user_data_path(
        "windows",
        Some(r"C:\Users\owner\AppData\Roaming"),
        Some(r"C:\Users\owner"),
    )
    .unwrap();
    assert_eq!(
        windows,
        PathBuf::from(r"C:\Users\owner\AppData\Roaming").join("creator-desktop")
    );

    let macos = resolve_codevalanche_user_data_path("macos", None, Some("/Users/owner")).unwrap();
    assert_eq!(
        macos,
        PathBuf::from("/Users/owner/Library/Application Support/creator-desktop")
    );
}

/// S2-UPDATE: a new build follows the feed published under the Radovar-com
/// organization, never the personal account.
/// APP-03: stable owns `releases/latest`; the dev feed moved to its rolling
/// `update-feed-dev` prerelease so a dev publish never moves the stable feed.
#[test]
fn the_dev_update_feed_is_published_under_the_radovar_organization() {
    use codevalanche_desktop_shell::sidecar::{
        CODEVALANCHE_DEV_UPDATE_FEED_URL, CODEVALANCHE_STABLE_UPDATE_FEED_URL,
    };
    assert_eq!(
        CODEVALANCHE_STABLE_UPDATE_FEED_URL,
        if cfg!(all(windows, target_arch = "aarch64")) {
            "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest/download/codevalanche-desktop-update-feed-stable-arm64.json"
        } else {
            "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest/download/codevalanche-desktop-update-feed-stable.json"
        }
    );
    assert!(CODEVALANCHE_DEV_UPDATE_FEED_URL
        .starts_with("https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/update-feed-dev/"));
    let suffix = if cfg!(all(windows, target_arch = "aarch64")) {
        "/codevalanche-desktop-update-feed-dev-arm64.json"
    } else {
        "/codevalanche-desktop-update-feed-dev.json"
    };
    assert!(CODEVALANCHE_DEV_UPDATE_FEED_URL.ends_with(suffix));
    assert!(!CODEVALANCHE_DEV_UPDATE_FEED_URL.contains("/latest/"));
    for url in [CODEVALANCHE_DEV_UPDATE_FEED_URL, CODEVALANCHE_STABLE_UPDATE_FEED_URL] {
        assert!(!url.contains("example-dev"), "{url}");
    }
}
