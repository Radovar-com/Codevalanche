//! Explicit installed-app automation, confined to a profile the product never uses.
pub mod config;
mod paths;
pub(crate) mod mission_ai;
pub(crate) mod mission_result_fault;
mod navigation_diagnostic;
use serde_json::{json, Value};
use std::{
    fs::File,
    io::Write,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
};
use tauri::{State, WebviewWindow};

static MISSION_AI: OnceLock<std::sync::Arc<mission_ai::MissionAi>> = OnceLock::new();
static CONFIG: OnceLock<Option<config::Config>> = OnceLock::new();
static LOG: OnceLock<Mutex<File>> = OnceLock::new();
static TEST: Mutex<String> = Mutex::new(String::new());
static HOME_READY_AT: AtomicU64 = AtomicU64::new(0);
pub const COMMAND_NAMES: &[&str] = &["playlist_health", "playlist_action"];

pub fn mark_interactive() {
    if enabled() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|n| n.as_millis() as u64)
            .unwrap_or(0);
        let _ = HOME_READY_AT.compare_exchange(0, now, Ordering::AcqRel, Ordering::Acquire);
    }
}

pub fn current() -> Option<&'static config::Config> {
    CONFIG.get().and_then(Option::as_ref)
}
pub(crate) fn mission_ai_port() -> Option<std::sync::Arc<dyn codevalanche_agent_runtime::ports::NativeAiPort>> {
    let owner = MISSION_AI.get()?.clone();
    Some(owner)
}

pub(crate) fn mission_quota_port() -> Option<std::sync::Arc<codevalanche_agent_runtime::runtime::quota::QuotaService>> {
    Some(mission_ai::quota(MISSION_AI.get()?))
}

pub(crate) fn mission_fixture_active() -> bool {
    MISSION_AI.get().is_some()
}

pub(crate) fn second_window_fixture_active() -> bool {
    #[cfg(all(feature = "account-idle-probe", debug_assertions))]
    if crate::fn7_auth::idle_probe::enabled() {
        return true;
    }
    mission_fixture_active()
}

pub fn enabled() -> bool {
    current().is_some()
}

pub fn project_agent_user_profile(environment: &mut std::collections::BTreeMap<String, String>) {
    if let Some(mode) = current() {
        mode.project_agent_user_profile(environment);
    }
}

/// OIDC URLs can contain credentials or state: private control transport only,
/// never the action journal, application logs, screenshots or report metadata.
pub fn capture_auth_url(url: &str) -> Result<(), String> {
    let mode = current().ok_or("playlist_mode_required")?;
    let parsed = tauri::Url::parse(url).map_err(|_| "playlist_auth_url_invalid")?;
    if url.len() > 65536
        || !(parsed.scheme() == "https"
            || (parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))))
    {
        return Err("playlist_auth_url_invalid".into());
    }
    let destination = mode.root.join("control/auth-request.json");
    paths::inspect(&destination, false)?;
    let value = json!({"pid":std::process::id(),"runId":mode.run_id,"requestId":uuid::Uuid::new_v4().to_string(),
        "createdAtEpochMs":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|t|t.as_millis() as u64).unwrap_or(0),"url":url});
    let bytes = serde_json::to_vec(&value).map_err(|_| "playlist_auth_transport_failed")?;
    codevalanche_projects::fs::write_atomic(
        &destination,
        codevalanche_projects::fs::private_stream(|file| Ok(file.write_all(&bytes)?)),
    )
    .map_err(|_| "playlist_auth_transport_failed".into())
}

pub fn initialize() -> Result<Option<File>, String> {
    let args: Vec<_> = std::env::args_os()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let app_data = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_default();
    let parsed = config::parse(&args, app_data, crate::install_identity::REHEARSAL).map_err(str::to_owned)?;
    if mission_ai::LAB_PROFILES.is_some() && parsed.as_ref().and_then(config::Config::simulated_scenario).is_none() {
        return Err("playlist_mission_lab_scenario_required".into());
    }
    CONFIG
        .set(parsed)
        .map_err(|_| "playlist_mode_already_initialized")?;
    let Some(mode) = current() else {
        return Ok(None);
    };
    use codevalanche_ai_connections::accounts::{codex_home::RUN_AUTH_SOURCE_HOME, environment::PROVIDER_CREDENTIALS};
    for name in PROVIDER_CREDENTIALS.into_iter().chain([RUN_AUTH_SOURCE_HOME]) {
        std::env::remove_var(name);
    }
    let mission = mode.simulated_scenario().map(|_| mission_ai::MissionAi::load(mode)).transpose()?;
    paths::inspect(&mode.profile, true)?;
    let lease = paths::lock_instance(&mode.root)?;
    if let Some(mission) = mission {
        MISSION_AI.set(std::sync::Arc::new(mission))
            .map_err(|_| "playlist_mission_already_initialized".to_owned())?;
    }
    paths::create_profile_dir(&mode.profile)?;
    // Legacy application fallbacks also stay in this owned namespace. Numbered
    // lanes give official agents their own homes and retain executable discovery via PATH.
    std::env::set_var("APPDATA",mode.root.join("os-roaming"));
    std::env::set_var("LOCALAPPDATA",mode.root.join("os-local"));
    let codex_home = mode.codex_home();
    paths::inspect(&mode.root.join("agent-home"), true)?;
    paths::create_profile_dir(&codex_home)?;
    paths::inspect(&codex_home, true)?;
    for (name, value) in mode.codex_environment() {
        std::env::set_var(name, value);
    }
    if let Some(home) = mode.agent_home() {
        for (name, directory) in [
            ("HOME", home.clone()),
            ("CLAUDE_CONFIG_DIR", home.join(".claude")),
            ("GEMINI_CLI_HOME", home),
        ] {
            std::env::set_var(name, directory);
        }
    }
    let action_log = mode
        .profile
        .join(format!("playlist-actions-{}.jsonl", uuid::Uuid::new_v4()));
    let file = codevalanche_fs_journal::atomic::open_with_options(&action_log, |options| {
        options.create_new(true).append(true);
    })
        .map_err(|_| "playlist_log_unavailable")?;
    LOG.set(Mutex::new(file))
        .map_err(|_| "playlist_log_unavailable")?;
    for (name, leaf) in [
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", ""),
        ("CREATOR_DESKTOP_USER_DATA_DIR", ""),
        ("CODEVALANCHE_WORKSPACE_ROOT", "projects"),
        ("CREATOR_WORKSPACE_ROOT", "projects"),
        ("CODEVALANCHE_AGENT_EVENT_LOG_ROOT", "agent-events"),
        ("CREATOR_AGENT_EVENT_LOG_ROOT", "agent-events"),
        ("CODEVALANCHE_DESKTOP_SETTINGS_PATH", "settings.json"),
        ("CREATOR_DESKTOP_SETTINGS_PATH", "settings.json"),
        ("CODEVALANCHE_DESKTOP_USAGE_STORE_PATH", "usage.json"),
        ("CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT", "audit"),
        ("CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE", "models"),
    ] {
        std::env::set_var(name, mode.profile.join(leaf));
    }
    let browser_arguments = mode.browser_arguments();
    #[cfg(all(feature = "account-idle-probe", debug_assertions))]
    let browser_arguments = format!("{browser_arguments} --mute-audio --disable-background-networking --host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.*\" --proxy-server=http://127.0.0.1:9");
    std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", browser_arguments);
    let session = json!({"schema": config::CAPABILITY, "pid": std::process::id(), "runId":mode.run_id,
        "profile": mode.profile_name,"laneCapability":config::LANE_CAPABILITY,"cdpPort":mode.cdp_port,"version":env!("CARGO_PKG_VERSION")});
    let bytes = serde_json::to_vec(&session).unwrap();
    codevalanche_projects::fs::write_atomic(
        &mode.root.join("control/session.json"),
        codevalanche_projects::fs::private_stream(|file| Ok(file.write_all(&bytes)?)),
    )
    .map_err(|_| "playlist_session_unavailable")?;
    record("launch", "native");
    Ok(Some(lease))
}

pub fn record(action: &str, screen: &str) {
    let Some(mode) = current() else { return };
    if !action
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || b"-_.:".contains(&c))
        || action.len() > 100
    {
        return;
    }
    let screen = if screen.starts_with("/studio") {
        "/studio"
    } else if screen == "native" {
        "native"
    } else {
        "other"
    };
    let Some(log) = LOG.get() else { return };
    let Ok(mut file) = log.lock() else { return };
    let Ok(test) = TEST.lock() else { return };
    let timestamp = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let value = json!({"time":timestamp,"runId":mode.run_id,"testId":*test,"screen":screen,"action":action});
    let _ = writeln!(file, "{value}");
}

pub fn initialization_script() -> String {
    if !enabled() {
        return String::new();
    }
    include_str!("initialization.js").into()
}

fn authorize(window: &WebviewWindow, state: &crate::commands::ShellState) -> Result<(), String> {
    let mode = current().ok_or("playlist_mode_required")?;
    if state.user_data_path != mode.profile {
        return Err("playlist_profile_mismatch".into());
    }
    crate::contract::authorize_main_studio_caller(
        window.label(),
        window
            .url()
            .map_err(|_| "playlist_window_unavailable")?
            .as_str(),
        &state.allowed_origin,
    )
    .map_err(|_| "playlist_caller_refused".into())
}

#[tauri::command]
pub async fn playlist_action(
    window: WebviewWindow,
    state: State<'_, crate::commands::ShellState>,
    action: String,
    screen: String,
    test_id: Option<String>,
    diagnostic: Option<Value>,
) -> Result<Value, String> {
    authorize(&window, &state)?;
    if let Some(receipt) = diagnostic {
        let safe = navigation_diagnostic::admit(receipt).ok_or("playlist_navigation_diagnostic_invalid")?;
        crate::logging::info("playlist.boot.navigation", Some(safe));
        return Ok(json!({"ok":true}));
    }
    if let Some(id) = test_id {
        if id.len() < 4 || !id.starts_with('T') || !id[1..].bytes().all(|c| c.is_ascii_digit()) {
            return Err("playlist_test_id_invalid".into());
        }
        *TEST.lock().map_err(|_| "playlist_log_unavailable")? = id;
    }
    record(&action, &screen);
    Ok(json!({"ok":true}))
}

#[tauri::command]
pub async fn playlist_health(
    window: WebviewWindow,
    state: State<'_, crate::commands::ShellState>,
    authorities: State<'_, crate::host_bridge::HostAuthorities>,
) -> Result<Value, String> {
    authorize(&window, &state)?;
    let mode = current().ok_or("playlist_mode_required")?;
    let fixture = mission_fixture_active();
    let account = if fixture { None } else { authorities.get(crate::host_bridge::HostGroup::AccountAuth) };
    let logged_in = if let Some(account) = account {
        tauri::async_runtime::spawn_blocking(move || {
            let value = account("accountAuth.getState", &Value::Null);
            value["ok"] == true && value["state"]["user"].is_object()
        })
        .await
        .ok()
    } else {
        None
    };
    let node = state
        .runtime
        .lock()
        .ok()
        .and_then(|runtime| runtime.as_ref().map(|runtime| runtime.sidecar_pid() != 0));
    let runs = crate::native_composition::agents::composed_journal()
        .and_then(|store| store.list_runs_for_wire().ok())
        .map(|runs| {
            runs.into_iter()
                .filter(|run| {
                    serde_json::from_str::<Value>(&run.json_stringify())
                        .ok()
                        .is_some_and(|v| {
                            matches!(
                                v["status"].as_str(),
                                Some("running" | "queued" | "waiting_approval" | "waiting_user")
                            )
                        })
                })
                .count()
        });
    let owner = crate::native_composition::agents_owners_ai::composed_connections();
    let profile = state.user_data_path.clone();
    let (codex_found, claude_found) = if fixture { (true, false) } else { tauri::async_runtime::spawn_blocking(move || {
        let Some(owner) = owner else { return (false, false) };
        let snapshot = owner.snapshot();
        let same_profile = dunce::canonicalize(&snapshot.context.user_data).ok()
            .zip(dunce::canonicalize(&profile).ok()).is_some_and(|(left,right)| left == right);
        if !same_profile || !snapshot.is_current() { return (false,false); }
        // Use the actors' actual executable authorities, not the launcher's PATH.
        let codex = codevalanche_ai_connections::qualification::resolve_trusted_codex(&snapshot.context);
        let claude = codevalanche_ai_connections::accounts::process::owned_executable(
            &snapshot.context, codevalanche_ai_connections::accounts::profiles::Provider::Claude);
        if !snapshot.is_current() { return (false,false); }
        (codex.is_ok(), claude.is_some())
    }).await.unwrap_or((false,false)) };
    Ok(
        json!({"schema":config::CAPABILITY,"testMode":true,"profile":mode.profile_name,"runId":mode.run_id,"pid":std::process::id(),"version":env!("CARGO_PKG_VERSION"),
        "started":true,"loggedIn":logged_in,"rustActive":crate::native_composition::agents::runtime_composed(),"nodeRunning":node,"activeRuns":runs,"homeReadyAtEpochMs": match HOME_READY_AT.load(Ordering::Acquire) {0=>None,n=>Some(n)},
        "visible":window.is_visible().ok(),"codexFound":codex_found,"claudeFound":claude_found,
        "missionScenario":mode.mission_scenario,"chaosScenario":mode.chaos_scenario,
        "missionCliIdentity":fixture.then_some(mission_ai::IDENTITY)}),
    )
}
