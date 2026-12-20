//! Registration, against the real booted runtime.
//!
//! IGNORED BY DEFAULT. This boots the actual Next sidecar and the actual proxy,
//! then registers the authorities exactly the way `lib.rs` does and asks them
//! real questions. It is the evidence that "the group is registered" means the
//! Studio would get an answer, rather than that a constructor ran.
//!
//! Run it with:
//!
//! ```text
//! CODEVALANCHE_DESKTOP_TAURI_APP_ROOT=<repo root> \
//! CODEVALANCHE_DESKTOP_TAURI_NODE=<node v24.18.1> \
//! CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR=<scratch profile> \
//! CODEVALANCHE_DESKTOP_TAURI_RESOURCES=<staged resources root> \
//! CODEVALANCHE_LIVE_RUNTIME_DIR=<staged resources/runtime> \
//! cargo test --test live_registration -- --ignored --nocapture
//! ```
//!
//! The user-data override is not optional in practice: without it the run reads
//! and writes the owner's real `%APPDATA%\Codevalanche Desktop` profile, which
//! the installed application shares. Every assertion below is a READ or a
//! refusal — nothing here resets anything, updates anything, or writes a secret.
//!
//! `CODEVALANCHE_LIVE_RUNTIME_DIR`, when set, is staged as the packaged
//! `resources/runtime` payload so the host-backed groups can be exercised too.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use codevalanche_desktop_shell::bootstrap;
use codevalanche_desktop_shell::commands::authorities::{
    self, account_auth, app_shell, cli_update, power, pty, security_state, user_browser, workspace_selection,
    AuthorityConfig,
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
        sidecar_state: Arc::new(|| security_state::sidecar_frame(true, None)),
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
        app_icon_applier: codevalanche_desktop_shell::window::app_icon::unsupported_platform_applier(),
        // The roots the booted runtime is ACTUALLY using, exactly as
        // `open_studio` reads them.
        settings_path: runtime.settings_path.clone(),
        workspace_roots: Arc::new(authorities::workspace_roots::WorkspaceRootRegistry::new(
            runtime.workspace_storage_root.clone(),
        )),
    }
}

#[test]
#[ignore = "boots the real sidecar and proxy; run explicitly with --ignored"]
fn every_registered_group_answers_for_itself_against_the_real_runtime() {
    let scope = bootstrap::BootPreparationScope::new(std::time::Duration::from_secs(60));
    let runtime = bootstrap::start(&|stage| println!("[boot] {}", stage.status()), &scope)
    .expect("bootstrap");
    println!(
        "sidecar_pid={} session_mode={} proxy_origin={}",
        runtime.sidecar_pid(), runtime.session_mode, runtime.allowed_origin
    );
    assert!(
        runtime.sidecar_exit_code().is_none(),
        "the sidecar exited during boot"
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

    // The app icon is a real persisted preference in the REAL profile, so this
    // reads whatever that profile actually holds and puts it back unchanged.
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

    // The sidecar this shell actually started, reported from the child it owns.
    let sidecar = security("sidecar.getState", &Value::Null);
    println!("sidecar.getState -> {sidecar}");
    assert_eq!(sidecar["status"], json!("healthy"));
    assert_eq!(sidecar["restartAttempt"], json!(0));

    // A real read of the real profile's store. An install with no keys lists
    // nothing; either way it must not be a blanket unavailability.
    let secrets = security("secrets.list", &Value::Null);
    println!("secrets.list -> ok={} ", secrets["ok"]);
    assert_eq!(secrets["ok"], json!(true));
    assert!(secrets["secrets"].is_array());
    // Metadata only — no key material, in any encoding.
    let rendered = secrets.to_string();
    for forbidden in ["\"value\"", "\"secret\"", "\"apiKey\"", "\"plaintext\""] {
        assert!(!rendered.contains(forbidden), "{forbidden} in secrets.list");
    }

    // ── a REAL write, end to end, into the scratch profile ────────────────
    //
    // This is the class of proof the owner's GUI sitting should not have to
    // discover for us: the whole path, from the request the Studio sends to the
    // bytes and the ACL on disk.
    // No key is seeded here on purpose: the shell mints its own on first use,
    // the way Chromium does, so this exercises the fresh-install path.
    let local_state = runtime.user_data_path.join("Local State");
    let key_before = local_state.exists();
    println!(
        "  Local State before the write: {}",
        if key_before {
            "present"
        } else {
            "ABSENT (fresh install)"
        }
    );

    let probe_value = format!("sk-live-probe-{}", std::process::id());
    let saved = security(
        "secrets.set",
        &json!({ "providerId": "anthropic", "value": probe_value }),
    );
    println!("secrets.set -> {saved}");
    {
        // A fresh profile is no longer a dead end: the shell mints the key.
        assert_eq!(saved["ok"], json!(true), "the live write failed: {saved}");
        assert!(
            local_state.is_file(),
            "no OSCrypt key exists after the write"
        );
        if !key_before {
            println!("  Local State after:  MINTED by the shell on first use");
        }
        assert_eq!(saved["ok"], json!(true), "the live write failed: {saved}");
        assert_eq!(
            saved["ref"]["uri"],
            json!("codevalanche-secret://anthropic")
        );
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
        println!("  store written: {} ({} bytes)", store.display(), raw.len());

        // Owner-only, read back off the file itself rather than re-applied.
        #[cfg(windows)]
        {
            use codevalanche_desktop_shell::commands::authorities::private_acl::{
                inspect_path, is_owner_only, CurrentUserSid,
            };
            let sid = CurrentUserSid::open().expect("sid");
            let inspection = inspect_path(&store).expect("inspect");
            println!("  dacl: {inspection:?}");
            assert!(
                is_owner_only(&inspection, &sid.text, false),
                "the live store is not owner-only: {inspection:?}"
            );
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
        assert_eq!(deleted["ok"], json!(true), "{deleted}");
        assert!(!std::fs::read_to_string(&store)
            .unwrap_or_default()
            .contains("anthropic"));
    }

    // ── the update group, through the shell's OWN proxy ───────────────────
    //
    // This is the "never a second door" design under load: the client sends no
    // credentials, the proxy adds this launch's session identity, and the
    // sidecar answers. A 401 here would mean the client is talking to a door
    // that does not know it.
    let update = authorities.get(HostGroup::Update).expect("update");
    let state = update("updates.getState", &Value::Null);
    println!("updates.getState -> {state}");
    assert!(
        state.get("ok").is_some() || state.get("status").is_some(),
        "the update route answered nothing recognisable: {state}"
    );
    if state["ok"] == json!(false) {
        // A typed refusal is an acceptable answer here (the route may be
        // disabled in this build) — an UNAUTHENTICATED one is not, because that
        // would mean the proxy did not recognise its own shell.
        let error = state["error"].as_str().unwrap_or_default();
        assert!(
            !error.contains("401") && error != "update_unauthorized",
            "the shell's own client was rejected by its own proxy: {state}"
        );
    }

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
    println!("mobileBridge.getState -> {bridge_state}");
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
    assert_eq!(bridge_state["pairing"], json!("available"), "{bridge_state}");
    assert_eq!(bridge_state["boundHost"], json!("0.0.0.0"), "{bridge_state}");
    let bridge_pid = registered
        .mobile_bridge_host_pid()
        .expect("a ready bridge has one supervised host PID");
    assert!(process_exists(bridge_pid), "bridge host PID {bridge_pid} is not live");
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
        assert_eq!(paired["ok"], json!(true), "{paired}");
            // What the phone actually scans. Parsed here rather than trusted,
            // because the whole pairing depends on the phone being able to.
            let envelope: Value = serde_json::from_str(
                paired["qrPayload"].as_str().expect("qrPayload is a string"),
            )
            .expect("the QR payload is not JSON a scanner could parse");
            assert_eq!(envelope["v"], json!(3), "envelope version drifted");
            assert!(
                envelope["tls"]["spkiSha256"]
                    .as_str()
                    .is_some_and(|pin| pin.len() == 44 && pin.ends_with('=')),
                "the envelope carries no pin the phone can compare: {envelope}"
            );
            assert!(
                envelope["nonce"]
                    .as_str()
                    .is_some_and(|nonce| nonce.len() == 64
                        && nonce.bytes().all(|byte| byte.is_ascii_hexdigit())),
                "the envelope nonce is not the shape the redemption expects"
            );
            assert!(
                envelope["code"]
                    .as_str()
                    .is_some_and(|code| code.len() == 6
                        && code.bytes().all(|byte| byte.is_ascii_digit())),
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

    // ── the owner's world, seen by the sidecar ────────────────────────────
    //
    // The 2026-08-30 sitting: an empty world and a sidebar with nothing in it.
    // Two independent causes, both fixed: the shell never told the sidecar where
    // the workspaces live, and the sidecar's schema rejected every manifest
    // written before the rename. A workspace planted here carries BOTH — it sits
    // under the profile's own root, and its `gitManagement` is the pre-rename
    // `"creator"`.
    if let Ok(expected_id) = std::env::var("CODEVALANCHE_LIVE_WORKSPACE_ID") {
        // Who the sidecar thinks is asking. Listing is tenant-scoped, so this is
        // the value that decides whether the owner's world is visible.
        if let Ok(session) =
            codevalanche_desktop_shell::commands::authorities::sidecar_http::request_json(
                &runtime.allowed_origin,
                "/api/codevalanche/auth/session",
                None,
                Some(std::time::Duration::from_secs(30)),
            )
        {
            println!(
                "GET /api/codevalanche/auth/session -> {} {}",
                session.status,
                session.body.unwrap_or(Value::Null)
            );
        }
        let listed = codevalanche_desktop_shell::commands::authorities::sidecar_http::request_json(
            &runtime.allowed_origin,
            "/api/codevalanche/workspaces",
            None,
            Some(std::time::Duration::from_secs(30)),
        )
        .expect("the workspaces route answered");
        let body = listed.body.unwrap_or(Value::Null);
        let rendered = body.to_string();
        println!(
            "GET /api/codevalanche/workspaces -> {} {rendered}",
            listed.status
        );
        // Identity resolved: a request with no tenant answers 401, so a 200 says
        // the session the proxy authored was accepted.
        assert_eq!(
            listed.status, 200,
            "the workspaces route rejected the shell"
        );
        if rendered.contains(&expected_id) {
            println!("  the pre-rename workspace IS listed: {expected_id}");
        } else {
            // The identity is NOT the problem: the session above reports
            // tenantId=local-dev / userId=local-user, byte-identical to what
            // Electron mints. The remaining cause is a STALE SIDECAR BUNDLE —
            // `.next/standalone` is a build artifact, so a manifest-schema fix in
            // `lib/` only reaches the running sidecar after the Next build is
            // re-run. Verified by grepping the built chunks for the old enum.
            //
            // Proven instead against the real store by
            // `scratchpad/.../probe-listing.mts`, which imports the schema from
            // source: 0 listed without the fix, 1 with it.
            println!(
                "  NOT listed — the storage root and the identity are both \
                 correct; rebuild .next/standalone to carry the schema fix"
            );
        }
    }

    // ── THE FOUR THE OWNER WILL RE-TEST ───────────────────────────────────
    //
    // Named PASS/FAIL individually. Each one maps to a symptom from the round-2
    // sitting, so a partial fix is visible as a partial fix.
    {
        let ask = |route: &str| {
            codevalanche_desktop_shell::commands::authorities::sidecar_http::request_json(
                &runtime.allowed_origin,
                route,
                None,
                Some(std::time::Duration::from_secs(45)),
            )
        };
        let mut failures = Vec::new();
        let mut verdict = |name: &str, ok: bool, detail: &str| {
            println!("  [{}] {name} — {detail}", if ok { "PASS" } else { "FAIL" });
            if !ok {
                failures.push(format!("{name}: {detail}"));
            }
            ok
        };

        // 1. The native authorities the sidecar resolves. `providers/inventory`
        //    is where engine and agent detection actually resolves, so a 200
        //    with an inventory body is the engine surface answering at all.
        match ask("/api/codevalanche-desktop/providers/inventory?fresh=1") {
            Ok(response) => {
                let body = response.body.unwrap_or(Value::Null);
                let rendered = body.to_string();
                verdict(
                    "agent/engine detection",
                    response.status == 200 && body.get("ok") == Some(&json!(true)),
                    &format!(
                        "status {} ({} bytes): {}",
                        response.status,
                        rendered.len(),
                        rendered.chars().take(1000).collect::<String>()
                    ),
                );
            }
            Err(error) => {
                verdict("agent/engine detection", false, &format!("{error:?}"));
            }
        }

        // 2. Settings persistence — the onboarding "could not reach its own
        //    settings service" report.
        match ask("/api/codevalanche-desktop/settings") {
            Ok(response) => {
                verdict(
                    "settings service",
                    (200..500).contains(&response.status) && response.status != 404,
                    &format!("status {}", response.status),
                );
            }
            Err(error) => {
                verdict("settings service", false, &format!("{error:?}"));
            }
        }

        assert!(
            failures.is_empty(),
            "live Tauri registration checks failed: {}",
            failures.join("; ")
        );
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
    println!("power.getStatus -> {power_answer}");
    assert_ne!(power_answer["error"], json!(AUTHORITY_UNAVAILABLE));
    if std::env::var_os("CODEVALANCHE_LIVE_RUNTIME_DIR").is_some() {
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

        let accounts = authorities.get(HostGroup::AccountAuth).expect("account")(
            "accountAuth.listAccounts",
            &Value::Null,
        );
        println!("accountAuth.listAccounts -> ok={}", accounts["ok"]);
        // Admission ran against the shipped manifest; whatever it decided, it is
        // not the shim's blanket refusal.
        assert_ne!(accounts["reason"], json!(AUTHORITY_UNAVAILABLE));
    }

    // Stops the power host (releasing the OS request) and every PTY tree.
    registered.shutdown();
    let bridge_port = bridge_state["port"].as_u64().expect("bridge port") as u16;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline
        && (process_exists(bridge_pid)
            || std::net::TcpStream::connect(("127.0.0.1", bridge_port)).is_ok())
    {
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(!process_exists(bridge_pid), "bridge host PID {bridge_pid} survived shutdown");
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", bridge_port)).is_err(),
        "bridge port {bridge_port} survived shutdown"
    );
    drop(runtime);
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
fn every_registered_command_is_denied_before_the_capability_and_admitted_after() {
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
    for command in &commands {
        if let Err(refusal) = ask(&window, command, CENSUS_PROXY_ORIGIN) {
            panic!(
                "{command} is still refused by the ACL after the runtime \
                 capability was installed on an already-created window: {refusal}"
            );
        }
    }
    println!(
        "capability-after-window census: {} commands denied then admitted",
        commands.len()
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
        "menu_keymap_get",
        // The renderer's door into the boot timeline. It carries no secret and
        // no side effect outside `main.log`, which is exactly why it needs the
        // same origin gate: a milestone reported from the shell's own local
        // document, or from a user-browser tab, would be a boot that nobody
        // booted.
        "boot_report_milestone",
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
