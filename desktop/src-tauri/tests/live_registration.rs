//! Registration, against the real booted runtime.
//!
//! Explicit integration test. Start in an isolated environment with a fresh
//! absolute scratch path (its parent must exist), an exported Studio, staged
//! native helpers and OS key storage. This test writes and clears a synthetic
//! provider key. Linux needs a private Secret Service session.
//!
//! ```text
//! CODEVALANCHE_DESKTOP_TAURI_APP_ROOT=<resources/app> \
//! CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR=<new scratch profile> \
//! CODEVALANCHE_DESKTOP_TAURI_RESOURCES=<resources> \
//! CODEVALANCHE_LIVE_RUNTIME_DIR=<resources/runtime> \
//! cargo test --test live_registration -- --ignored --nocapture --test-threads=1
//! ```
//!
//! Phone access stays off by default. An explicitly enabled companion
//! additionally exercises the supervised LAN host and its pairing contract.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use codevalanche_desktop_shell::bootstrap;
use codevalanche_desktop_shell::commands::authorities::{
    self, account_auth, app_shell, cli_update, power, pty, security_state, user_browser,
    workspace_selection, AuthorityConfig,
};
use codevalanche_desktop_shell::host_bridge::{HostAuthorities, HostGroup, AUTHORITY_UNAVAILABLE};

#[cfg(windows)]
fn process_exists(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: PID is passed by value; null is checked, code is writable,
    // and the successfully acquired query handle is closed exactly once.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        let active = GetExitCodeProcess(handle, &mut code) != 0 && code == STILL_ACTIVE as u32;
        CloseHandle(handle);
        active
    }
}

#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    // SAFETY: signal zero queries a by-value PID without accessing caller memory.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

#[derive(Default)]
struct RecordingUserBrowserController {
    initialized: bool,
    create_error: Option<user_browser::UserBrowserRuntimeError>,
    calls: std::sync::Mutex<Vec<String>>,
    close_all_calls: std::sync::atomic::AtomicUsize,
}

impl user_browser::MainThreadUserBrowserController for RecordingUserBrowserController {
    fn is_initialized(&self) -> bool {
        self.initialized
    }

    fn invoke(
        &self,
        path: &str,
        _request: &Value,
    ) -> Result<(), user_browser::UserBrowserRuntimeError> {
        self.calls.lock().expect("calls").push(path.to_owned());
        if path == "userBrowser.createTab" {
            if let Some(error) = &self.create_error {
                return Err(error.clone());
            }
        }
        Ok(())
    }

    fn close_all(&self) {
        self.close_all_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    fn close_all_tabs(&self) {
        self.calls
            .lock()
            .expect("calls")
            .push("close_all_tabs".to_owned());
    }
}

fn create_tab_request() -> Value {
    json!({
        "workspaceId": "workspace-1",
        "tabId": "tab-1",
        "url": "about:blank",
        "bounds": { "x": 0, "y": 0, "width": 800, "height": 600 },
        "visible": true,
    })
}

fn invoke_or_refuse(authorities: &HostAuthorities, path: &str, request: &Value) -> Value {
    authorities
        .get(HostGroup::UserBrowser)
        .map(|invoke| invoke(path, request))
        .unwrap_or_else(|| json!({ "ok": false, "error": AUTHORITY_UNAVAILABLE }))
}

fn headless_config_with_user_browser(
    user_data_path: PathBuf,
    user_browser: user_browser::UserBrowserRuntime,
) -> AuthorityConfig {
    let profile_root = user_data_path.clone();
    AuthorityConfig {
        user_data_path,
        packaged_native_dir: None,
        packaged_runtime_dir: None,
        packaged_resources_dir: None,
        // This configuration exists to exercise UserBrowser registration in
        // isolation. MobileBridge is still constructed and registered, but it
        // receives no Node/application root and therefore fails closed without
        // starting a child process.
        node_executable: None,
        app_root: None,
        proxy_origin: "http://127.0.0.1:0".to_owned(),
        sidecar_origin: "http://127.0.0.1:0".to_owned(),
        launch_token: "launch-token-for-tests".to_owned(),
        account_auth_admission_secret: "c".repeat(64),
        // The LAN bridge's own session secret. None here: this configuration
        // exercises UserBrowser registration, and the bridge is deliberately
        // constructed without a Node root so it fails closed.
        bridge_session_secret: None,
        session_jar: Arc::new(
            codevalanche_desktop_shell::proxy::cookies::SessionCookieJar::new(
                codevalanche_desktop_shell::proxy::cookies::SessionAuthority::Accounts,
            ),
        ),
        home_dir: None,
        frame_sink: pty::null_frame_sink(),
        power_event_sink: power::null_event_sink(),
        account_auth_state_sink: account_auth::null_state_sink(),
        cli_update_progress_sink: cli_update::null_progress_sink(),
        folder_picker: Box::new(workspace_selection::UnavailablePicker),
        sidecar_state: security_state::unknown_sidecar_state(),
        uri_opener: None,
        computer_use_pip: Arc::new(
            |_, _| json!({ "ok": false, "error": "computer_use_pip_not_available_headless" }),
        ),
        user_browser,
        update_trusted_signer_pins: None,
        update_verifier_sha256: None,
        update_quiesce: Arc::new(|| Ok(())),
        update_exit: Arc::new(|| {}),
        notification_presenter: app_shell::unavailable_presenter(),
        studio_focused: app_shell::assume_unfocused(),
        // No window and no native icon surface in a headless harness: a set
        // persists and says it applied nothing, which is the truth.
        app_badge_applier: codevalanche_desktop_shell::window::app_badge::unavailable_applier(),
        app_icon_applier: codevalanche_desktop_shell::window::app_icon::unsupported_platform_applier(),
        settings_path: profile_root.join("settings.json"),
        workspace_roots: Arc::new(authorities::workspace_roots::WorkspaceRootRegistry::new(
            profile_root.join(".creator-workspaces"),
        )),
    }
}

#[test]
fn an_uninitialized_user_browser_controller_stays_unregistered_and_refuses_stably() {
    let authorities = HostAuthorities::default();
    let controller = Arc::new(RecordingUserBrowserController::default());
    let runtime = user_browser::UserBrowserRuntime::new(controller);

    runtime.register(&authorities);

    assert!(!runtime.capability().is_available());
    assert!(authorities.get(HostGroup::UserBrowser).is_none());
    assert_eq!(
        invoke_or_refuse(&authorities, "userBrowser.createTab", &create_tab_request()),
        json!({ "ok": false, "error": "host_authority_unavailable" })
    );
}

#[test]
fn an_initialized_controller_registers_one_authority_and_proves_capability_on_create() {
    let authorities = HostAuthorities::default();
    let controller = Arc::new(RecordingUserBrowserController {
        initialized: true,
        ..Default::default()
    });
    let runtime = user_browser::UserBrowserRuntime::new(controller);

    runtime.register(&authorities);

    assert_eq!(
        authorities
            .registered_groups()
            .into_iter()
            .filter(|group| *group == HostGroup::UserBrowser)
            .count(),
        1
    );
    assert!(!runtime.capability().is_available());
    assert_eq!(
        invoke_or_refuse(&authorities, "userBrowser.createTab", &create_tab_request()),
        json!({ "ok": true })
    );
    assert!(runtime.capability().is_available());
}

#[test]
fn policy_hook_failure_keeps_capability_false_and_returns_a_typed_refusal() {
    let authorities = HostAuthorities::default();
    let controller = Arc::new(RecordingUserBrowserController {
        initialized: true,
        create_error: Some(user_browser::UserBrowserRuntimeError::PolicyHookFailed),
        ..Default::default()
    });
    let runtime = user_browser::UserBrowserRuntime::new(controller);
    runtime.register(&authorities);

    assert_eq!(
        invoke_or_refuse(&authorities, "userBrowser.createTab", &create_tab_request()),
        json!({ "ok": false, "error": "user_browser_operation_failed" })
    );
    assert!(!runtime.capability().is_available());
}

#[test]
fn registered_authority_shutdown_is_terminal_idempotent_and_closes_every_tab() {
    let directory = tempfile::tempdir().expect("tempdir");
    let authorities = HostAuthorities::default();
    let controller = Arc::new(RecordingUserBrowserController {
        initialized: true,
        ..Default::default()
    });
    let runtime = user_browser::UserBrowserRuntime::new(controller.clone());
    let registered = authorities::register_all(
        &authorities,
        headless_config_with_user_browser(directory.path().to_path_buf(), runtime.clone()),
    );

    registered.shutdown();
    registered.shutdown();

    assert_eq!(
        invoke_or_refuse(&authorities, "userBrowser.createTab", &create_tab_request()),
        json!({ "ok": false, "error": "host_authority_unavailable" })
    );

    assert_eq!(
        controller
            .close_all_calls
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert!(!runtime.capability().is_available());
}

/// Builds the same configuration `open_studio` builds, minus the two seams that
/// genuinely need a window (the dialog and the event emitters).
fn config_like_the_shell(runtime: &bootstrap::BootstrapRuntime) -> AuthorityConfig {
    let diagnostic = runtime.diagnostic_state();
    let exit_code = runtime.sidecar_exit_code();
    AuthorityConfig {
        user_data_path: runtime.user_data_path.clone(),
        packaged_native_dir: None,
        packaged_runtime_dir: std::env::var_os("CODEVALANCHE_LIVE_RUNTIME_DIR").map(PathBuf::from),
        packaged_resources_dir: bootstrap::packaged_resources_dir(),
        // The REAL pair the bootstrap resolved, so the mobile bridge starts the
        // way it starts in the shell rather than being handed nothing.
        node_executable: runtime.node_executable.clone(),
        app_root: Some(runtime.app_root.clone()),
        proxy_origin: runtime.allowed_origin.clone(),
        sidecar_origin: runtime.sidecar_origin.clone(),
        launch_token: runtime.launch_token.clone(),
        account_auth_admission_secret: runtime.admission_secret.clone(),
        // The REAL secret the bootstrap minted, like every other field here:
        // the point of this configuration is to be the one the shell builds.
        bridge_session_secret: runtime.bridge_session_secret.clone(),
        session_jar: Arc::clone(&runtime.jar),
        home_dir: None,
        frame_sink: pty::null_frame_sink(),
        power_event_sink: power::null_event_sink(),
        account_auth_state_sink: account_auth::null_state_sink(),
        cli_update_progress_sink: cli_update::null_progress_sink(),
        folder_picker: Box::new(workspace_selection::UnavailablePicker),
        sidecar_state: Arc::new(move || {
            security_state::sidecar_diagnostic_frame(
                diagnostic.proxy_state == "authenticated",
                exit_code,
                diagnostic.proxy_state,
                diagnostic.identity_mode,
                diagnostic.session_state,
            )
        }),
        uri_opener: None,
        computer_use_pip: Arc::new(
            |_, _| json!({ "ok": false, "error": "computer_use_pip_not_available_headless" }),
        ),
        user_browser: user_browser::UserBrowserRuntime::unavailable(),
        update_trusted_signer_pins: None,
        update_verifier_sha256: None,
        update_quiesce: Arc::new(|| Ok(())),
        update_exit: Arc::new(|| {}),
        notification_presenter: app_shell::unavailable_presenter(),
        studio_focused: app_shell::assume_unfocused(),
        // No window and no native icon surface in a headless harness: a set
        // persists and says it applied nothing, which is the truth.
        app_badge_applier: codevalanche_desktop_shell::window::app_badge::unavailable_applier(),
        app_icon_applier:
            codevalanche_desktop_shell::window::app_icon::unsupported_platform_applier(),
        // The roots the booted runtime is ACTUALLY using, exactly as
        // `open_studio` reads them.
        settings_path: runtime.settings_path.clone(),
        workspace_roots: Arc::new(authorities::workspace_roots::WorkspaceRootRegistry::new(
            runtime.workspace_storage_root.clone(),
        )),
    }
}

// Never let an explicit or accidental --ignored run fall back to the installed profile.
fn create_scratch_profile(path: Option<PathBuf>) -> std::io::Result<PathBuf> {
    let path = path.filter(|p| p.is_absolute()).ok_or_else(|| {
        std::io::Error::other("set an absolute scratch CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR")
    })?;
    std::fs::create_dir(&path)?;
    Ok(path)
}

#[test]
fn live_boot_requires_a_new_absolute_profile() {
    let parent = tempfile::tempdir().unwrap();
    let child = parent.path().join("scratch");
    assert!(create_scratch_profile(None).is_err());
    assert!(create_scratch_profile(Some("relative".into())).is_err());
    assert_eq!(create_scratch_profile(Some(child.clone())).unwrap(), child);
    assert!(create_scratch_profile(Some(child)).is_err());
}

#[test]
#[ignore = "boots the native runtime and writes a synthetic key in a new scratch profile"]
fn every_registered_group_answers_for_itself_against_the_real_runtime() {
    let profile =
        create_scratch_profile(std::env::var_os(bootstrap::USER_DATA_ENV).map(PathBuf::from))
            .expect("an unused scratch profile is required");
    assert_eq!(bootstrap::resolve_user_data_path().unwrap(), profile);
    codevalanche_desktop_shell::native_defaults::apply();
    let phone_enabled =
        codevalanche_desktop_shell::feature_flags::is_phone_companion_enabled(&profile);
    let scope = bootstrap::BootPreparationScope::new(std::time::Duration::from_secs(60));
    let runtime = bootstrap::start(&|stage| println!("[boot] {}", stage.status()), &scope)
        .expect("bootstrap");
    assert_eq!(runtime.user_data_path, profile);
    assert!(runtime.sidecar_exit_code().is_none());
    assert!(runtime.node_executable.is_none());
    assert_eq!(runtime.sidecar_pid(), 0);
    let origin = url::Url::parse(&runtime.allowed_origin).unwrap();
    let address = std::net::SocketAddr::new(
        origin.host_str().unwrap().parse().unwrap(),
        origin.port().unwrap(),
    );
    assert!(address.ip().is_loopback());
    println!(
        "[boot] SERVICE_START pid={} host={} port={}",
        std::process::id(), address.ip(), address.port()
    );

    let authorities = HostAuthorities::default();
    let registered = authorities::register_all(&authorities, config_like_the_shell(&runtime));
    let groups: Vec<&str> = authorities
        .registered_groups()
        .iter()
        .map(|group| group.name())
        .collect();
    println!("authorities_registered {groups:?}");

    // ── the point of the unit ─────────────────────────────────────────────
    //
    // Before this change every one of these answered `host_authority_unavailable`
    // from the shim, without an authority ever being consulted.
    for group in [
        HostGroup::AccountAuth,
        HostGroup::CliUpdate,
        HostGroup::MobileBridge,
        HostGroup::Platform,
        HostGroup::Power,
        HostGroup::Pty,
        HostGroup::SecurityState,
        HostGroup::Update,
        HostGroup::WorkspaceSelection,
    ] {
        assert!(
            authorities.get(group).is_some(),
            "{} is still unregistered",
            group.name()
        );
    }

    // Persist the current preference in the scratch profile.
    let platform = authorities.get(HostGroup::Platform).expect("platform");
    let icon = platform("appIcon.get", &Value::Null);
    println!("appIcon.get -> {icon}");
    let icon_id = icon["iconId"].as_str().expect("iconId").to_owned();
    assert!(["default", "light", "midnight"].contains(&icon_id.as_str()));
    let icon_set = platform("appIcon.set", &json!({ "iconId": icon_id }));
    assert_eq!(icon_set["ok"], json!(true), "the icon set was not accepted");
    assert_eq!(
        icon_set["iconId"],
        json!(icon_id),
        "the icon did not round-trip"
    );
    if std::env::var_os(bootstrap::RESOURCES_ENV).is_some() {
        let build_info = platform("getBuildInfo", &Value::Null);
        assert!(
            build_info["version"]
                .as_str()
                .is_some_and(|version| !version.is_empty()),
            "the staged build identity did not resolve: {build_info}"
        );
    }

    let security = authorities.get(HostGroup::SecurityState).expect("security");

    // Diagnostics are a registration snapshot. Verify an actual response below.
    let sidecar = security("sidecar.getState", &Value::Null);
    println!("sidecar.getState -> {sidecar}");
    assert_eq!(sidecar["status"], json!("healthy"));
    assert_eq!(sidecar["restartAttempt"], json!(0));

    assert_eq!(sidecar["proxyState"], "authenticated");
    let secrets = security("secrets.list", &Value::Null);
    println!("secrets.list -> ok={} ", secrets["ok"]);
    assert_eq!(secrets["ok"], json!(true));
    assert_eq!(secrets["secrets"].as_array().unwrap().len(), 0);
    // Metadata only — no key material, in any encoding.
    let rendered = secrets.to_string();
    for forbidden in ["\"value\"", "\"secret\"", "\"apiKey\"", "\"plaintext\""] {
        assert!(!rendered.contains(forbidden), "{forbidden} in secrets.list");
    }

    use authorities::{
        connections_store::ConnectionStore, secrets_custody::OsCryptCustody, secrets_store,
    };
    let connections =
        codevalanche_desktop_shell::native_route_extensions::connections_runtime::authority_for(
            &profile,
            &runtime.launch_token,
        );
    let provider = "anthropic";
    let alias = "codevalanche-secret://anthropic";
    let probe_value = format!("sk-live-probe-{}", std::process::id());
    let saved = security(
        "secrets.set",
        &json!({ "providerId": "anthropic", "value": probe_value }),
    );
    {
        assert!(
            saved["ok"] == true,
            "cannot save a synthetic key using OS storage"
        );
        #[cfg(windows)]
        assert!(profile.join("Local State").is_file(), "missing OSCrypt key");
        assert!(saved["ref"]["uri"] == alias);
        let custody = OsCryptCustody::open(&profile).expect("reopen OS key storage");
        let store_snapshot = || {
            let entries = secrets_store::read_store(&profile).expect("read store");
            let resolved = secrets_store::resolve_secret_environment(&entries, &custody);
            assert!(resolved.errors.is_empty());
            resolved.env
        };
        let lease = connections
            .capture(alias, provider)
            .unwrap()
            .expect("active connection");
        assert!(connections
            .read_credential(&lease)
            .is_ok_and(|value| value == probe_value));
        assert!(store_snapshot().values().any(|value| value == &probe_value));
        // The value is never echoed back, in any field.
        assert!(!saved.to_string().contains(&probe_value));

        let store = runtime
            .user_data_path
            .join("auth")
            .join("creator-desktop-secrets.json");
        let raw = std::fs::read_to_string(&store).expect("store");
        assert!(
            !raw.contains(&probe_value),
            "the value was written in clear"
        );

        // Owner-only, read back off the file itself rather than re-applied.
        #[cfg(windows)]
        {
            use codevalanche_desktop_shell::commands::authorities::private_acl::{
                inspect_path, is_owner_only, CurrentUserSid,
            };
            let sid = CurrentUserSid::open().expect("sid");
            let inspection = inspect_path(&store).expect("inspect");
            assert!(
                is_owner_only(&inspection, &sid.text, false),
                "the live store is not owner-only"
            );
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let info = std::fs::symlink_metadata(&store).unwrap();
            assert!(info.is_file() && info.nlink() == 1);
            assert_eq!(info.mode() & 0o777, 0o600);
            assert_eq!(info.uid(), std::fs::metadata(&profile).unwrap().uid());
        }

        // It lists as metadata, and the value still never comes back.
        let listed = security("secrets.list", &Value::Null);
        assert!(listed["secrets"]
            .as_array()
            .expect("secrets")
            .iter()
            .any(|entry| entry["providerId"] == json!("anthropic")));
        assert!(!listed.to_string().contains(&probe_value));

        // Cleaned up: the probe key does not outlive the test.
        let deleted = security("secrets.delete", &json!("anthropic"));
        assert!(deleted["ok"] == true && deleted["runtimeState"] == "ready");
        let cleared = security("secrets.list", &Value::Null);
        assert!(cleared["ok"] == true && cleared["secrets"].as_array().unwrap().is_empty());
        // Clearing the default provider leaves its configuration, never the key.
        assert!(!ConnectionStore::load(&profile)
            .unwrap()
            .has_encrypted_material());
        assert!(!std::fs::read_to_string(&store)
            .unwrap()
            .contains(&probe_value));
        assert!(store_snapshot().is_empty());
        assert!(matches!(
            connections.read_credential(&lease),
            Err("connection_run_lease_stale")
        ));
        assert!(matches!(
            connections.capture(alias, provider),
            Err("connection_credential_missing")
        ));
        println!("[boot] synthetic key cleared and old access revoked");
    }

    // Read through the authenticated proxy, even without a browser window.
    let response = authorities::sidecar_http::request_json(
        &runtime.allowed_origin,
        "/api/codevalanche/workspaces",
        None,
        Some(std::time::Duration::from_secs(30)),
    )
    .expect("workspace service");
    assert_eq!(response.status, 200);
    let body = response.body.expect("workspace JSON");
    assert!(body["ok"] == true && body["workspaces"].is_array());
    if let Ok(id) = std::env::var("CODEVALANCHE_LIVE_WORKSPACE_ID") {
        assert!(body["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["id"] == id));
    }
    println!("[boot] workspace list HTTP 200");

    let update = authorities.get(HostGroup::Update).expect("update");
    let state = update("updates.getState", &Value::Null);
    assert!(
        state["status"].is_string()
            && state["enabled"].is_boolean()
            && state["currentVersion"]
                .as_str()
                .is_some_and(|s| !s.is_empty()),
        "invalid update state"
    );
    let mobile = authorities.get(HostGroup::MobileBridge).expect("mobile");
    let bridge = if phone_enabled {
        Some(check_enabled_bridge(&authorities, &registered))
    } else {
        for command in ["mobileBridge.getState", "mobileBridge.openPairing"] {
            let denied = mobile(command, &Value::Null);
            assert!(denied["ok"] == false);
            assert_eq!(
                denied["error"],
                codevalanche_desktop_shell::feature_flags::FEATURE_DISABLED_ERROR
            );
            assert!(denied.get("qrPayload").is_none());
        }
        assert!(registered.mobile_bridge_host_pid().is_none());
        println!("[boot] phone access refused, no supervised host");
        None
    };

    for route in [
        "/api/codevalanche-desktop/providers/inventory?fresh=1",
        "/api/codevalanche-desktop/settings",
    ] {
        let reply = authorities::sidecar_http::request_json(
            &runtime.allowed_origin,
            route,
            None,
            Some(std::time::Duration::from_secs(45)),
        )
        .expect("native route");
        println!("[boot] {route} HTTP {}", reply.status);
        assert_eq!(reply.status, 200);
        assert!(reply.body.is_some_and(|body| body["ok"] == true));
    }

    // ── the picker, which must not be mistaken for a cancellation ─────────
    let workspace = authorities
        .get(HostGroup::WorkspaceSelection)
        .expect("workspace");
    let picked = workspace("pickWorkspaceFolder", &Value::Null);
    println!("pickWorkspaceFolder -> {picked}");
    assert_eq!(picked["error"], json!("workspace_picker_unavailable"));

    // ── host-backed groups, when the packaged payload is staged ───────────
    let power_answer =
        authorities.get(HostGroup::Power).expect("power")("power.getStatus", &Value::Null);
    println!(
        "[boot] power available={}",
        power_answer["authorityAvailable"]
    );
    assert_ne!(power_answer["error"], json!(AUTHORITY_UNAVAILABLE));
    if std::env::var_os("CODEVALANCHE_LIVE_RUNTIME_DIR").is_some() {
        #[cfg(not(windows))]
        {
            // The Linux payload explicitly excludes the Windows power host.
            assert_eq!(power_answer["authorityAvailable"], false);
            assert_eq!(power_answer["ok"], false);
            assert_eq!(power_answer["error"], "host_unavailable");
        }
        #[cfg(windows)]
        check_windows_power(&power_answer);

        let accounts = authorities.get(HostGroup::AccountAuth).expect("account")(
            "accountAuth.listAccounts",
            &Value::Null,
        );
        assert_ne!(accounts["reason"], json!(AUTHORITY_UNAVAILABLE));
        assert_ne!(accounts["error"], json!(AUTHORITY_UNAVAILABLE));
    }

    registered.shutdown();
    if let Some((pid, port)) = bridge {
        check_bridge_stopped(pid, port);
    }
    drop(registered);
    drop(authorities);
    drop(runtime);
    assert!(
        std::net::TcpStream::connect_timeout(&address, std::time::Duration::from_secs(1)).is_err()
    );
    println!("[boot] native listener closed");
}

#[cfg(windows)]
fn check_windows_power(power_answer: &Value) {
    assert_eq!(
        power_answer["authorityAvailable"],
        json!(true),
        "the staged power host was not resolved from the packaged layout"
    );
    assert_eq!(power_answer["ok"], json!(true), "{power_answer}");
    // Nothing is held, and nothing claims to be. A scratch profile has no
    // settings file, so the reason is `setting_off` rather than
    // `no_qualifying_work`: the decision checks the SETTING FIRST, so a user
    // who turned it off is never told the reason was something else.
    assert_eq!(power_answer["status"]["held"], json!(false));
    assert_ne!(power_answer["holdReason"], json!("holding"));
    assert!(
        ["setting_off", "no_qualifying_work"]
            .contains(&power_answer["holdReason"].as_str().unwrap_or_default()),
        "unexpected hold reason {}",
        power_answer["holdReason"]
    );
    // The disclaimers arrived from the real host as VALUES, not assumptions.
    assert_eq!(power_answer["status"]["preventsIdleSleep"], json!(true));
    assert_eq!(power_answer["status"]["overridesManualSleep"], json!(false));
    assert_eq!(
        power_answer["status"]["executesWhileSuspended"],
        json!(false)
    );
}

fn check_enabled_bridge(
    authorities: &HostAuthorities,
    registered: &authorities::RegisteredAuthorities,
) -> (u32, u16) {
    // ── the mobile bridge, brought up by the shell it belongs to ──────────
    //
    // The class of proof this exists for: the Connections page was dead on Tauri
    // because nothing started a bridge, and a green unit suite said nothing
    // about it. This drives the real authority — a real certificate from the
    // real satellite, a real socket, a real pairing envelope — and reads what a
    // phone's scanner would have to parse.
    let mobile = authorities.get(HostGroup::MobileBridge).expect("mobile");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
    let mut bridge_state = mobile("mobileBridge.getState", &Value::Null);
    while bridge_state["status"] == json!("starting") && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(500));
        bridge_state = mobile("mobileBridge.getState", &Value::Null);
    }
    assert_ne!(
        bridge_state["error"],
        json!(AUTHORITY_UNAVAILABLE),
        "the mobile bridge is registered but answered as if it were not"
    );
    assert_ne!(
        bridge_state["status"],
        json!("starting"),
        "the bridge never finished starting: {bridge_state}"
    );
    // The closed envelope the renderer's validator enforces. A missing key here
    // is a state the Studio would refuse to render at all.
    for key in [
        "ok",
        "status",
        "port",
        "endpoints",
        "deviceCount",
        "lastAuditAt",
        "transport",
        "boundHost",
        "pairing",
    ] {
        assert!(bridge_state.get(key).is_some(), "getState has no {key}");
    }
    assert_eq!(bridge_state["transport"], json!("lan"));
    // A paired phone is a full remote: no writes switch is reported.
    assert!(bridge_state.get("writes").is_none(), "{bridge_state}");

    assert_eq!(bridge_state["status"], json!("ready"), "{bridge_state}");
    assert_eq!(
        bridge_state["pairing"],
        json!("available"),
        "{bridge_state}"
    );
    assert_eq!(
        bridge_state["boundHost"],
        json!("0.0.0.0"),
        "{bridge_state}"
    );
    let bridge_pid = registered
        .mobile_bridge_host_pid()
        .expect("a ready bridge has one supervised host PID");
    assert!(
        process_exists(bridge_pid),
        "bridge host PID {bridge_pid} is not live"
    );
    {
        // A bridge that can pair is bound to the LAN with an identity to pin;
        // one that cannot says so. The two must agree — a loopback bridge
        // advertising `available` would send the operator to scan a code no
        // phone can redeem.
        let devices = mobile("mobileBridge.listDevices", &Value::Null);
        assert_eq!(devices["ok"], json!(true), "{devices}");
        assert!(devices["devices"].is_array());
        // The registry holds a per-device secret and it has never crossed here.
        let rendered = devices.to_string();
        for forbidden in ["\"secret\"", "\"deviceSecret\""] {
            assert!(!rendered.contains(forbidden), "{forbidden} in listDevices");
        }

        let paired = mobile("mobileBridge.openPairing", &Value::Null);
        println!(
            "mobileBridge.openPairing -> ok={} error={}",
            paired["ok"], paired["error"]
        );
        assert!(paired["ok"] == true);
        // What the phone actually scans. Parsed here rather than trusted,
        // because the whole pairing depends on the phone being able to.
        let envelope: Value =
            serde_json::from_str(paired["qrPayload"].as_str().expect("qrPayload is a string"))
                .expect("the QR payload is not JSON a scanner could parse");
        assert_eq!(envelope["v"], json!(3), "envelope version drifted");
        assert!(
            envelope["tls"]["spkiSha256"]
                .as_str()
                .is_some_and(|pin| pin.len() == 44 && pin.ends_with('=')),
            "the envelope carries no pin the phone can compare"
        );
        assert!(
            envelope["nonce"].as_str().is_some_and(
                |nonce| nonce.len() == 64 && nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
            ),
            "the envelope nonce is not the shape the redemption expects"
        );
        assert!(
            envelope["code"].as_str().is_some_and(
                |code| code.len() == 6 && code.bytes().all(|byte| byte.is_ascii_digit())
            ),
            "the envelope code is not the six digits shown on screen"
        );
        let endpoints = envelope["endpoints"].as_array().expect("endpoints");
        assert!(!endpoints.is_empty(), "the envelope advertises nowhere");
        for endpoint in endpoints {
            let endpoint = endpoint.as_str().unwrap_or_default();
            assert!(
                endpoint.starts_with("https://"),
                "a phone was told to connect in the clear: {endpoint}"
            );
        }
        println!("  pairing envelope: v3, {} endpoint(s)", endpoints.len());

        let audit = mobile("mobileBridge.readAudit", &json!({ "limit": 5 }));
        assert!(
            audit["ok"] == json!(true) || audit["error"].is_string(),
            "the audit read answered nothing recognisable: {audit}"
        );
    }

    (bridge_pid, bridge_state["port"].as_u64().unwrap() as u16)
}

fn check_bridge_stopped(bridge_pid: u32, bridge_port: u16) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline
        && (process_exists(bridge_pid)
            || std::net::TcpStream::connect(("127.0.0.1", bridge_port)).is_ok())
    {
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(
        !process_exists(bridge_pid),
        "bridge host PID {bridge_pid} survived shutdown"
    );
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", bridge_port)).is_err(),
        "bridge port {bridge_port} survived shutdown"
    );
}

// ===========================================================================
// WINDOW FIRST: the capability arrives AFTER the window, and the IPC path has
// to survive that.
// ===========================================================================
//
// ## What changed, and why it needed its own proof
//
// The Studio window used to be created after `bootstrap::start` returned, so
// `add_capability` — which binds `main-studio-runtime` to the one loopback
// origin the proxy answers on — always ran BEFORE the window existed. Boot 3
// measured what that ordering costs the user (first frame at 4,896 ms cold) and
// declined to change it for exactly one reason, written down in its own report:
// moving `add_capability` after window creation was unproven.
//
// It is proven here rather than argued. The mechanism is that Tauri resolves a
// command's ACL at INVOKE time, out of `AppManager::runtime_authority` — a
// `Mutex<RuntimeAuthority>` that `add_capability` mutates — and bakes nothing
// about it into a webview when the webview is built. But "the source reads that
// way" is the class of claim this repository does not accept, so the test builds
// a REAL `App` from `generate_context!()` (the real capability file, the real
// `desktop-host` permission set, the real resolved ACL), creates the Studio
// window on the skeleton the way the shell now does, and asks EVERY registered
// command whether it gets through — before the capability and after it.
//
// The runtime is a `MockRuntime`, so no OS window is created and nothing here
// touches the owner's display or profile. What is real is the part the change is
// about: the ACL, the capability, the window label, the origin and the invoke
// path.

use codevalanche_desktop_shell::host_bridge::all_registered_command_names;
use codevalanche_desktop_shell::MAIN_STUDIO_LABEL;
use tauri::test::{mock_builder, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::Manager as _;

/// The origin a launch would bind. Any loopback address works; the point is
/// that it is the one and only origin the capability names.
const CENSUS_PROXY_ORIGIN: &str = "http://127.42.43.44:43121";

/// The local origin the shell's own documents — the skeleton and the fatal
/// document — are served from. Neither may reach a DesktopHost command.
fn shell_document_origin() -> &'static str {
    if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
}

fn census_app() -> tauri::App<MockRuntime> {
    mock_builder()
        // Every command name resolves to the same answer, because what is under
        // test is whether the request REACHES a handler at all. The shim bodies
        // are exercised against the real runtime by the ignored test above, and
        // the handler list is pinned to this one by `tests/command_wiring.rs`.
        .invoke_handler(|invoke: tauri::ipc::Invoke<MockRuntime>| {
            invoke
                .resolver
                .respond(Ok(tauri::ipc::InvokeResponseBody::Json(
                    "\"reached-the-handler\"".to_owned(),
                )));
            true
        })
        .build(tauri::generate_context!())
        .expect("the shell's own context")
}

/// The Studio window, created the way `create_first_frame` creates it: on the
/// shell's own local document, with no origin bound and no capability yet.
fn studio_window_before_the_runtime(app: &tauri::App<MockRuntime>) -> tauri::WebviewWindow<MockRuntime> {
    tauri::WebviewWindowBuilder::new(
        app,
        MAIN_STUDIO_LABEL,
        tauri::WebviewUrl::App(codevalanche_desktop_shell::window::STUDIO_SKELETON_DOCUMENT.into()),
    )
    .build()
    .expect("studio window")
}

fn install_runtime_capability(app: &tauri::App<MockRuntime>) {
    app.handle()
        .add_capability(codevalanche_desktop_shell::studio_runtime_capability(
            CENSUS_PROXY_ORIGIN,
        ))
        .expect("the runtime capability installs on a window that already exists");
}

fn ask(window: &tauri::WebviewWindow<MockRuntime>, command: &str, origin: &str) -> Result<(), String> {
    tauri::test::get_ipc_response(
        window,
        InvokeRequest {
            cmd: command.to_owned(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: origin.parse().expect("origin"),
            body: tauri::ipc::InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_owned(),
        },
    )
    .map(|_| ())
    .map_err(|error| error.to_string())
}

/// THE REGRESSION THIS EXISTS TO CATCH.
///
/// If `add_capability` ever stopped taking effect on a window that already
/// exists — a Tauri change, a reordering in `attach_runtime`, a capability that
/// names the wrong label — every DesktopHost call in the product would refuse
/// and the Studio would come up as a shell with no host: no PTY, no mobile
/// bridge, no notifications, no updates, no account switch, no window controls.
/// That is a defect a user finds, not a test, unless a test asks the question in
/// this order.
#[test]
fn every_registered_command_is_denied_before_binding_and_only_public_commands_are_admitted_after() {
    assert!(!codevalanche_desktop_shell::playlist_mode::enabled());
    let app = census_app();
    let window = studio_window_before_the_runtime(&app);
    let commands = all_registered_command_names();
    assert!(
        commands.len() > 60,
        "the census enumerated only {} commands; it is reading the wrong list",
        commands.len()
    );

    // ── before ────────────────────────────────────────────────────────────
    //
    // The window exists and wears the Studio's label. The proxy origin it will
    // eventually be bound to does not exist yet, and nothing may be reachable
    // from it — this is the several-second window that window-first opens.
    for command in &commands {
        assert!(
            ask(&window, command, CENSUS_PROXY_ORIGIN).is_err(),
            "{command} was reachable from {CENSUS_PROXY_ORIGIN} before the \
             runtime capability was installed"
        );
        let caption = codevalanche_desktop_shell::window::controls::WINDOW_CONTROL_COMMANDS
            .contains(command);
        assert_eq!(
            ask(&window, command, shell_document_origin()).is_ok(), caption,
            "only the three caption actions may be locally reachable before boot: {command}"
        );
    }

    // ── the one line boot 3 would not move ────────────────────────────────
    install_runtime_capability(&app);

    // ── after ─────────────────────────────────────────────────────────────
    let mut private_denials = Vec::new();
    for command in &commands {
        let response = ask(&window, command, CENSUS_PROXY_ORIGIN);
        if codevalanche_desktop_shell::playlist_mode::COMMAND_NAMES.contains(command) {
            let refusal = response.expect_err("the normal Studio must not have playlist authority");
            let reason: String = serde_json::from_str(&refusal).expect("a Tauri ACL refusal");
            if cfg!(debug_assertions) {
                let prefix = format!("{command} not allowed. Permissions associated with this command: ");
                let permissions = reason.strip_prefix(&prefix).expect("command-specific ACL refusal");
                assert!(permissions.split(", ").any(|name| name == "playlist-test"), "{reason}");
            } else {
                assert_eq!(reason, format!("Command {command} not allowed by ACL"));
            }
            private_denials.push(*command);
        } else if let Err(refusal) = response {
            panic!(
                "{command} is still refused by the ACL after the runtime \
                 capability was installed on an already-created window: {refusal}"
            );
        }
    }
    private_denials.sort_unstable();
    assert_eq!(private_denials, ["playlist_action", "playlist_health"]);
    println!(
        "capability-after-window census: {} initially denied, {} admitted, {} private denials",
        commands.len(), commands.len() - private_denials.len(), private_denials.len()
    );
}

/// The capability is bound to ONE origin, and installing it late does not widen
/// it.
///
/// Under window-first the window spends seconds on a local document before the
/// origin exists, and lands on another one if the boot fails. If the late
/// capability admitted that local origin the skeleton and the fatal document
/// would be holding the Studio's authority, which is exactly what the
/// `.local(false)` clause refuses.
#[test]
fn the_late_capability_admits_the_proxy_origin_and_nothing_else() {
    let app = census_app();
    let window = studio_window_before_the_runtime(&app);
    install_runtime_capability(&app);

    // One command from each authority group plus the window controls, so a
    // group that lost its permission entry is caught rather than one command.
    let probes = [
        "pty_start",
        "mobile_bridge_get_state",
        "notifications_publish",
        "updates_get_state",
        "account_auth_start",
        "secrets_list",
        "power_get_status",
        "user_browser_create_tab",
        "cli_updates_get_state",
        "pick_workspace_folder",
        "app_icon_get",
        "computer_use_status",
        "real_browser_control",
        "menu_keymap_get",
        // The renderer's door into the boot timeline. It carries no secret and
        // no side effect outside `main.log`, which is exactly why it needs the
        // same origin gate: a milestone reported from the shell's own local
        // document, or from a user-browser tab, would be a boot that nobody
        // booted.
        "boot_report_milestone",
        "mix_post",
        "mix_post_cancel",
        "mix_projects",
        "mix_export_open",
        "mix_export_append",
        "mix_export_run",
        "mix_export_read",
        "mix_export_close",
        "window_minimize",
    ];
    for command in probes {
        assert!(
            ask(&window, command, CENSUS_PROXY_ORIGIN).is_ok(),
            "{command} is not reachable from the bound proxy origin"
        );
        let caption = codevalanche_desktop_shell::window::controls::WINDOW_CONTROL_COMMANDS
            .contains(&command);
        assert_eq!(
            ask(&window, command, shell_document_origin()).is_ok(), caption,
            "local authority must remain caption-only after runtime binding: {command}"
        );
        for foreign in [
            // One port off, one scheme off, one host off, and a remote origin.
            "http://127.42.43.44:43122",
            "https://127.42.43.44:43121",
            "http://127.0.0.1:43121",
            "https://evil.example",
        ] {
            assert!(
                ask(&window, command, foreign).is_err(),
                "{command} was reachable from {foreign}"
            );
        }
    }
}

/// The label is the other half of the gate, and window-first does not change it.
///
/// A second window — the Computer Use PiP, a user-browser window — carrying the
/// proxy origin still gets nothing, because the capability names one window.
#[test]
fn a_second_window_on_the_proxy_origin_holds_no_studio_authority() {
    let app = census_app();
    let _studio = studio_window_before_the_runtime(&app);
    let other = tauri::WebviewWindowBuilder::new(
        &app,
        "not-the-studio",
        tauri::WebviewUrl::App(codevalanche_desktop_shell::window::STUDIO_SKELETON_DOCUMENT.into()),
    )
    .build()
    .expect("second window");
    install_runtime_capability(&app);

    for command in all_registered_command_names() {
        assert!(
            ask(&other, command, CENSUS_PROXY_ORIGIN).is_err(),
            "{command} was reachable from a window that is not {MAIN_STUDIO_LABEL}"
        );
    }
}

/// The notification plugin's document script (tauri-plugin-notification
/// `init-iife.js`) asks `is_permission_granted` on every Studio document off
/// Windows, with no `catch`. Refused by the ACL, that was one unhandled
/// promise rejection per document in the Linux 1.1.85.2 build ("studio page
/// error", two at boot and one after "Get started"). The runtime capability
/// grants that one read off Windows and nothing else of the plugin: the
/// renderer still cannot show a notification or ask the OS for permission.
#[test]
fn the_notification_plugin_self_check_is_the_only_plugin_command_the_studio_reaches() {
    let app = mock_builder()
        .plugin(tauri_plugin_notification::init())
        .build(tauri::generate_context!())
        .expect("the shell's own context with the notification plugin");
    let window = studio_window_before_the_runtime(&app);
    let check = "plugin:notification|is_permission_granted";
    assert!(
        ask(&window, check, CENSUS_PROXY_ORIGIN).is_err(),
        "nothing of the plugin is reachable before the runtime capability"
    );
    install_runtime_capability(&app);

    assert_eq!(
        ask(&window, check, CENSUS_PROXY_ORIGIN).is_ok(),
        !cfg!(windows),
        "the plugin's own document script needs this read off Windows only (Windows never calls it)"
    );
    for command in [
        "plugin:notification|notify",
        "plugin:notification|request_permission",
        "plugin:notification|register_listener",
        "plugin:notification|register_action_types",
        "plugin:notification|remove_active",
    ] {
        assert!(
            ask(&window, command, CENSUS_PROXY_ORIGIN).is_err(),
            "{command} must stay out of the renderer's reach"
        );
    }
    for origin in [shell_document_origin(), "http://127.42.43.44:43122", "https://evil.example"] {
        assert!(
            ask(&window, check, origin).is_err(),
            "the self-check was reachable from {origin}"
        );
    }
}
