//! The Codevalanche Desktop Tauri shell.
//!
//! This is the only production desktop shell after the irreversible 2026-08-30
//! cutover. The deleted Electron implementation is compatibility history only.
//!
//! Ownership inside this crate follows the fleet split: `commands/` is Agent B's
//! (the DesktopHost contract adapters), `macos/` is Agent D's (WKWebView
//! security). Everything else here - lifecycle, the loopback proxy, windows,
//! the boot documents and the application menu - is the shell.

pub mod bootstrap;
pub mod install_identity;
#[cfg(test)]
mod android_shutdown;
pub mod platform;
pub mod playlist_mode;
mod single_instance_launch;
mod boot_preparation_lifecycle;
pub mod commands;
mod contained_process;
mod default_theme;
pub mod contract;
// W6-TRAY (items 21-23): tray icon, global Quick Ask, codevalanche:// links.
pub mod desktop_integration;
// Local feature flags (phoneCompanion: the LAN pairing bridge stays dormant unless on).
pub mod feature_flags;
pub mod host_bridge;
mod real_browser;
/// PC resources (BRIEF-RESURSE.md, part A): the watch-only load sampler.
pub mod host_load;
pub mod logging;
mod main_thread_watchdog;
mod packaged_dirs;
mod production_seams;
use packaged_dirs::{packaged_native_dir, packaged_runtime_dir};
pub mod menu;
pub mod native_composition;
pub mod native_defaults;
pub mod linux_display;
pub mod native_route_extensions;
pub mod native_route_fn7;
pub mod native_live_state;
pub(crate) mod fn7_host;
/// FN-7 account authentication, beside `fn7_host` (which also builds standalone).
#[path = "fn7_host/auth/mod.rs"]
pub mod fn7_auth;
pub mod prewarm;
pub mod proxy;
// Hash/compare JSON in sorted key order; serde_json preserve_order is on here.
pub(crate) mod canonical_json;
// Lot F — F3 (D-1..D-3): what a release build refuses to take from its environment.
pub mod release_seal;
pub mod remote_features;
pub mod sidecar;
pub mod server_error_journal;
pub mod sidecar_supervisor;
pub mod update_publisher;
pub mod window;

use std::sync::Mutex;

use commands::ShellState;
use contract::MenuKeymapStore;
use tauri::Manager;

use crate::menu::{MenuActionRoute, MENU_ACTION_EVENT};
use crate::window::{BootStage, StudioWindow};

/// The label every DesktopHost command re-checks. A user-browser window or a child
/// webview cannot borrow the Studio's authority by its origin: the label has to match too.
pub const MAIN_STUDIO_LABEL: &str = "main-studio";

/// The `window.codevalancheDesktop` global, byte-compatible with the object
/// the legacy shell exposed to existing renderer code.
///
/// The renderer's contract (`lib/desktop/codevalancheDesktopHostContract.ts`) is
/// unchanged: same method names, same nesting, same argument order, same request
/// payloads. Only the transport underneath differs, so nothing in Studio has to
/// know which shell it is running in — `tests/bridge_parity.rs` proves that by
/// running both objects under node and diffing every call.
///
/// Kept in its own file so that test loads the exact same source, not a copy.
const DESKTOP_HOST_BRIDGE: &str = include_str!("desktop-host-bridge.js");

/// The bridge exactly as it is injected: placeholders substituted.
///
/// Public so `tests/bridge_parity.rs` checks the script that ships rather than
/// the template it is built from — a completeness test against the template
/// would pass while a placeholder went unsubstituted.
pub fn desktop_host_bridge_script() -> String {
    let titlebar = window::controls::titlebar_plan(std::env::consts::OS);
    let js_bool = |enabled| if enabled { "true" } else { "false" };
    DESKTOP_HOST_BRIDGE
        .replace("__MENU_ACTION_EVENT__", MENU_ACTION_EVENT)
        .replace("__PLATFORM__", std::env::consts::OS)
        .replace("__MOBILE_BRIDGE_AVAILABLE__", js_bool(commands::mobile_bridge::RUNTIME_AVAILABLE))
        .replace("__RENDERER_DRAWS_CONTROLS__", js_bool(titlebar.renderer_draws_controls))
        .replace("__STRIP_HEIGHT__", &titlebar.strip_height.to_string())
        .replace("__DRAG_REGION_ATTRIBUTE__", window::controls::DRAG_REGION_ATTRIBUTE)
        // Lot F — F3 (D-2): whether this build has developer tools at all.
        .replace(
            "__DEVELOPER_TOOLS_AVAILABLE__",
            if release_seal::developer_tools_available() {
                "true"
            } else {
                "false"
            },
        )
}

/// Boot the shell.
///
/// THE ORDER IS THE POINT, AND IT IS NOT THE ORDER EITHER SHELL USED TO HAVE.
/// The menu AND THE STUDIO WINDOW exist before anything slow happens; the
/// sidecar comes up on a worker thread behind a window that has
/// already painted its own chrome; and the window learns the proxy origin — and
/// with it every authority the origin admits — only once there is an origin
/// that answers.
///
/// `main.cjs` and this shell before boot 4 both created the window after
/// readiness, and boot 3 measured what that costs on this machine: the first
/// frame at 4,896 ms cold, of which 4,269 ms was a window that could have been
/// on screen doing nothing but existing. The window is what the user is waiting
/// for; the runtime is what the WINDOW is waiting for, and the two waits do not
/// have to be the same wait.
///
/// What may NOT move ahead of readiness is the authority: `add_capability`, the
/// shell state, the authorities and the navigation to the proxy all still
/// happen together, in `attach_runtime`, after `bootstrap::start` returns.
pub fn run() {
    // Lot F — F3 (D-1..D-3): a release build first removes the webview's
    // debugging switches and every developer override from its own
    // environment, before anything reads it (see `release_seal`).
    let release_seal = release_seal::seal_process_environment();
    let _playlist_profile_lease = match playlist_mode::initialize() {
        Ok(lease) => lease,
        Err(error) => { crate::shell_log!(Error, "{error}"); std::process::exit(2); }
    };
    let mut app_context=tauri::generate_context!();
    if let Some(mode) = playlist_mode::current() {
        app_context.config_mut().identifier = mode.profile_name.into();
    }
    // The native owners this build turns on, decided after the seal so a
    // release takes them from the product, never from the environment.
    let native_defaults = native_defaults::apply();
    // Linux under WSL: a renderer and a display path that work on WSLg, set
    // before GTK reads the environment (see `linux_display`).
    let linux_display = linux_display::apply();
    let user_data_path = match bootstrap::resolve_user_data_path() {
        Ok(path) => path,
        Err(error) => {
            // No profile means no main.log either — stderr is all there is.
            crate::shell_log!(Error, "{error}");
            std::process::exit(1);
        }
    };
    if install_identity::REHEARSAL {
        // Every reader that falls back to %LOCALAPPDATA%\CodevalancheDesktop
        // asks this name first; a rehearsal gives it its own profile, before
        // any thread or child exists.
        std::env::set_var("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &user_data_path);
    }
    // Before main.log: a new profile is one nothing has written to yet.
    default_theme::settle_at_launch(&user_data_path);
    // main.log comes up before anything that can fail (fail-open: stderr), then the
    // boot panic hook, so even a panic before the error journal leaves its box (P28).
    logging::init_file_logging(&user_data_path);
    server_error_journal::install_boot_panic_hook(&user_data_path);
    // #173: a launch the running instance takes over (the single-instance
    // plugin hands it over and exits in `Builder::build`) is not a boot.
    let launch = if playlist_mode::enabled() {
        single_instance_launch::LaunchOutcome::Boot
    } else {
        commands::authorities::install_rollback_recovery::settle_this_launch()
    };
    if launch == single_instance_launch::LaunchOutcome::ExitBusy {
        // 1.1.70.4 Astra #8: never a second instance on the same profile.
        logging::info("another instance holds this profile and showed no window in 10 s: this launch exits", None);
        std::process::exit(0);
    }
    let second_launch = launch == single_instance_launch::LaunchOutcome::HandOver;
    if second_launch {
        logging::info("second launch: handing it to the running instance", None);
    } else {
        logging::boot_event("main.start", "ok", Some(serde_json::json!({
            "packaged": bootstrap::packaged_resources_dir().is_some(),
            "platform": electron_platform_name(),
            "appVersion": commands::authorities::resolve_packaged_current_version(bootstrap::packaged_resources_dir().as_deref()),
        })));
        // Only the app that owns the profile, and before it opens anything in it.
        commands::authorities::safe_reset::finish_at_start(&user_data_path);
    }
    // Lot F — F3: the names the seal removed (never a value), now that there is a log.
    release_seal::log(&release_seal);
    logging::info(
        "native owners enabled by this build",
        Some(serde_json::json!({ "flags": native_defaults, "linuxDisplay": linux_display })),
    );
    // Live bug #37: a launch during the install at quit waits for it instead.
    if !playlist_mode::enabled() {
    commands::authorities::install_on_quit_liveness::defer_launch_while_installing();
    // Owner 11 Oct: an interrupted update is rolled back before this build opens anything.
    commands::authorities::install_rollback_recovery::recover_interrupted_update_at_boot();
    // W6 item 3: a fresh update's start is counted; two failed starts restore the previous version.
    commands::authorities::update_boot_health::watch_boot_health_after_update(&user_data_path);
    }
    let keymap_store = MenuKeymapStore::new(&user_data_path);
    let menu_accelerators = keymap_store.accelerators();
    let bridge = commands::authorities::safe_reset::window_script(&user_data_path)
        + &default_theme::studio_scripts(&desktop_host_bridge_script(), &playlist_mode::initialization_script());
    let window_user_data = user_data_path.clone();
    // Q65: the Studio window's placement is saved once more on the way out.
    let close_placement_profile = user_data_path.clone();
    let exit_placement_profile = user_data_path.clone();
    let boot_preparations = std::sync::Arc::new(boot_preparation_lifecycle::BootPreparationLifecycle::default());
    // W6-TRAY (item 23): a link that LAUNCHED this instance. A link given to an
    // instance that is already running arrives through the single-instance
    // hand-over below instead.
    let launch_link = {
        let arguments = desktop_integration::deep_link::collect_launch_arguments(std::env::args_os());
        desktop_integration::deep_link::find_in_arguments(&arguments).map(str::to_owned)
    };
    let link_user_data = user_data_path.clone();
    let integration_user_data = user_data_path.clone();

    let builder = tauri::Builder::default();
    let builder = if playlist_mode::enabled() { builder } else { builder
        // ONE studio window, always.
        //
        // Without this, every launch -- a second click on the shortcut, the
        // Start menu, a relaunch after an update -- opened another main
        // window against the SAME profile. The two then fought over the
        // session record: one held it, the other showed "Another window has
        // this session" and, measured on 0.2.6472 on 2026-09-04, silently
        // failed the runs started from it with a bare "Run failed 0s" that
        // named neither the cause nor the fix.
        //
        // The session-ownership logic in useCodevalancheSessionAutosave is
        // right and stays as it is; it was being asked the wrong question.
        // A second launch now raises the window that already exists.
        .plugin(tauri_plugin_single_instance::init(move |app, argv, _cwd| {
            // #173: its arguments and folder are the person's; only how many.
            logging::info(
                "second launch handed to this instance",
                Some(serde_json::json!({ "arguments": argv.len().saturating_sub(1) })),
            );
            // A Studio whose Close cleanup is running stays hidden, and a link handed to it is dropped.
            if window::controls::raise_studio_for_second_launch(app) == window::controls::SecondLaunchRaise::LeaveClosing { return; }
            // W6-TRAY (item 23): `Codevalanche.exe "codevalanche://…"` while
            // the app runs. Ignored entirely when the feature is switched off.
            if let Some(link) = desktop_integration::deep_link::find_in_arguments(&argv) {
                desktop_integration::deep_link::handle(app, &link_user_data, link);
            }
        })) };
    builder
        // Native file/folder pickers for the workspace-selection authority and
        // the composer's attachment picker off Windows. Called from Rust host
        // code only, so it needs no entry in the main-studio capability; the
        // renderer cannot reach it.
        .plugin(tauri_plugin_dialog::init())
        // ITEM 12: the OS notification surface behind `notifications.publish`.
        // Called from the Rust `appShell` authority only, so it needs no entry
        // in the main-studio capability; the renderer cannot reach the plugin
        // commands and cannot choose a notification title or body.
        .plugin(tauri_plugin_notification::init())
        .manage(boot_preparations.clone())
        .manage(menu::MenuState::default())
        .manage(commands::mix_post::MixJobs::default())
        // Lot E — E5 (Q87): what a held close is waiting for (window::close_gate).
        .manage(window::close_gate::StudioCloseGate::default())
        // The Studio page's heartbeat: a frozen page is named in main.log.
        .manage(window::page_watchdog::StudioPageWatchdog::default())
        .manage(window::close_shutdown::CloseShutdown::default())
        // Empty at boot: every group refuses with `host_authority_unavailable`
        // until Agents B and E register the real authority. A shim that answered
        // from a stub would be worse than one that refuses.
        .manage(host_bridge::HostAuthorities::default())
        // W6-TRAY: what the shell hands the Studio (links, Quick Ask, New conversation).
        .manage(desktop_integration::studio_inbox::StudioInbox::default())
        .invoke_handler(tauri::generate_handler![
            host_bridge::account_auth_cancel,
            host_bridge::account_auth_get_state,
            host_bridge::account_auth_list_accounts,
            host_bridge::account_auth_sign_out,
            host_bridge::account_auth_skip,
            host_bridge::account_auth_start,
            host_bridge::account_auth_switch_account,
            host_bridge::app_icon_get,
            host_bridge::app_icon_set,
            host_bridge::app_icon_set_badge,
            commands::attachment_selection::attachment_selection_pick,
            native_composition::agents_custody::studio_custody_pending,
            native_composition::agents_custody::studio_custody_answer,
            commands::boot_report_milestone,
            playlist_mode::playlist_health,
            playlist_mode::playlist_action,
            host_bridge::cli_updates_get_state,
            host_bridge::cli_updates_install,
            host_bridge::cli_updates_update,
            real_browser::real_browser_control,
            host_bridge::computer_use_pip,
            commands::computer_use::computer_use_open_permission_settings,
            commands::computer_use::computer_use_revoke_rule,
            commands::computer_use::computer_use_status,
            commands::computer_use::computer_use_stop,
            commands::computer_use::computer_use_upsert_rule,
            host_bridge::create_workspace_folder,
            commands::host_load::host_load_snapshot,
            commands::host_load::host_load_unwatch,
            commands::host_load::host_load_watch,
            host_bridge::get_build_info,
            commands::menu_keymap_get,
            commands::menu_keymap_set,
            commands::menu_shell::menu_run_shell_action,
            host_bridge::mobile_bridge_disable,
            host_bridge::mobile_bridge_enable,
            host_bridge::mobile_bridge_get_state,
            host_bridge::mobile_bridge_list_devices,
            host_bridge::mobile_bridge_open_pairing,
            host_bridge::mobile_bridge_read_audit,
            host_bridge::mobile_bridge_rename_device,
            host_bridge::mobile_bridge_approve_device,
            host_bridge::mobile_bridge_revoke_all_devices,
            host_bridge::mobile_bridge_revoke_device,
            host_bridge::remote_pcs_answer_approval,
            host_bridge::remote_pcs_answer_question,
            host_bridge::remote_pcs_check,
            host_bridge::remote_pcs_connect,
            host_bridge::remote_pcs_discard,
            host_bridge::remote_pcs_follow_run,
            host_bridge::remote_pcs_forget,
            host_bridge::remote_pcs_list,
            host_bridge::remote_pcs_pending_commands,
            host_bridge::remote_pcs_read_conversations,
            host_bridge::remote_pcs_rename,
            host_bridge::remote_pcs_resend,
            host_bridge::remote_pcs_send,
            host_bridge::remote_pcs_start_run,
            host_bridge::remote_pcs_stop,
            host_bridge::notifications_publish,
            commands::list_workspace_editors,
            commands::open_external,
            commands::open_workspace_in_editor,
            host_bridge::pick_github_import_folder,
            host_bridge::pick_workspace_folder,
            host_bridge::power_get_status,
            host_bridge::power_open_windows_power_settings,
            host_bridge::power_publish_activity,
            host_bridge::pty_close,
            host_bridge::pty_interrupt,
            host_bridge::pty_list,
            host_bridge::pty_plan,
            host_bridge::pty_replay,
            host_bridge::pty_resize,
            host_bridge::pty_start,
            host_bridge::pty_write,
            commands::reveal_workspace,
            host_bridge::safe_reset_apply,
            host_bridge::safe_reset_preview,
            host_bridge::secrets_delete,
            host_bridge::secrets_list,
            host_bridge::secrets_set,
            host_bridge::secrets_connections_list,
            host_bridge::secrets_connection_create,
            host_bridge::secrets_connection_prepare,
            host_bridge::secrets_connection_activate,
            host_bridge::secrets_connection_discard,
            host_bridge::secrets_connection_delete,
            host_bridge::sidecar_get_state,
            commands::service_recovery::sidecar_request_restart,
            commands::diagnostic_export::diagnostic_export_save,
            host_bridge::updates_get_state,
            host_bridge::updates_install_and_restart,
            host_bridge::updates_install_on_quit,
            host_bridge::updates_observe_restart,
            host_bridge::updates_open_staged_installer,
            host_bridge::user_browser_agent,
            host_bridge::user_browser_close_tab,
            host_bridge::user_browser_create_tab,
            host_bridge::user_browser_eval_script,
            host_bridge::user_browser_navigate_tab,
            host_bridge::user_browser_traverse_history,
            host_bridge::user_browser_set_tab_bounds, host_bridge::user_browser_set_tab_cutouts,
            host_bridge::user_browser_set_tab_visibility,
            commands::mix_post::mix_post,
            commands::mix_post::mix_post_cancel,
            commands::mix_projects::mix_projects,
            commands::mix_export_host::mix_export_open,
            commands::mix_export_host::mix_export_append,
            commands::mix_export_host::mix_export_run,
            commands::mix_export_host::mix_export_read,
            commands::mix_export_host::mix_export_close,
            commands::voice_synthesis::voice_synthesis_list_voices,
            commands::voice_synthesis::voice_synthesis_speak,
            window::controls::window_close,
            window::close_gate::window_close_gate,
            window::page_watchdog::window_page_heartbeat,
            host_bridge::window_material_set,
            window::controls::window_minimize,
            window::controls::window_toggle_maximize,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            // OWNER DECISION (sitting round 1): one row of chrome, not two.
            // On Windows a Tauri app menu attaches as a native menu bar, which
            // draws its own strip above the product's HTML titlebar — the
            // stacked-rows defect the owner rejected outright. The product
            // titlebar already carries File/Edit/View/Window/Help and the
            // renderer's desktop-menu keyboard door
            // (`lib/ui/keyboard-desktop-menu.ts`, reaching the shell actions
            // through `menu_run_shell_action`) carries the keyboard shortcuts,
            // so Windows drops the native menu entirely. The renderer reads the
            // platform to decide that it must answer the rows; building a menu
            // here for another platform without teaching it would make every
            // chord run twice.
            // macOS keeps it: there the menu lives in the system bar, occupies
            // no window chrome, and IS the platform convention.
            if cfg!(target_os = "macos") {
                app.set_menu(menu::build_application_menu(&handle, &menu_accelerators)?)?;
            }

            // ── WINDOW FIRST ─────────────────────────────────────────────
            //
            // THE WINDOW IS BUILT BEFORE THE RUNTIME EXISTS, AND THE BOOT IS
            // STARTED BEFORE THE WINDOW IS BUILT. Both halves are measured.
            //
            // Boot 3 created the window only after `bootstrap::start` returned:
            // readiness at 4,269 ms, `window.created` at 4,865 ms, first paint
            // at 4,896 ms. Four and a half seconds in which the shell had
            // everything the window needs to paint its own chrome — a label, a
            // local document, a webview environment — and spent them watching
            // Node compile `next/dist`. Cold, on three paired runs, moving the
            // window in front of the runtime takes first paint from a median
            // 2,919 ms to 292 ms.
            //
            // The second half is smaller and was found the same way. Building
            // the window is ~250 ms of MAIN-THREAD work, and with it in front of
            // this spawn it pushed the whole boot out by that much:
            // `node.version-gate` moved from 789-831 ms to 1,036-1,156 ms and
            // `proxy.ready` landed a median 97 ms later cold, 323 ms later warm.
            // The two have no dependency on each other — the boot needs no
            // window and the window needs nothing from the boot — so they now
            // run at the same time, and `StudioHandoff` is the one thing they
            // share.
            //
            // Nothing the window needs comes from the bootstrap. Its label is a
            // constant, its first document ships in the bundle, its
            // initialization script is built above from constants, and its
            // profile directory was resolved before this closure ran. The proxy
            // origin is the ONE thing it does not have, and it does not have it
            // for the whole interval in which it also holds no authority: the
            // navigation policy refuses every origin until the runtime supplies
            // one, and the capability that admits DesktopHost commands is
            // installed in the same breath as that origin.
            //
            // So the ordering constraint is not "window after runtime". It is
            // "authority after origin", and that is what `attach_runtime`
            // preserves.
            let handoff = std::sync::Arc::new(window::StudioHandoff::default());

            // ITEM 14, armed before either half starts, so a failure in EITHER
            // one runs the same bounded sequence: say what happened, kill the
            // children, hold the message, exit. The bootstrap's own failure
            // used to have a hand-rolled sleep-and-exit instead.
            let fatal = fatal_teardown_controller(handle.clone(), handoff.clone());

            // No DesktopHost state is managed yet, and the window this thread
            // will find is on a local document the capability was not written
            // for. `ShellState` is installed on the main thread in
            // `attach_runtime`, before the window is pointed at the proxy.
            let boot_preparations = app
                .state::<std::sync::Arc<boot_preparation_lifecycle::BootPreparationLifecycle>>()
                .inner().clone();
            // Created ONCE before mandatory preparation (budget: `bootstrap::preparation`,
            // 60 s without progress, 180 s in all); a different attempt receives a new flag.
            let attempt = match boot_preparations.begin(bootstrap::BootPreparationScope::new(
                std::time::Duration::from_secs(60),
            )) {
                Ok(attempt) => attempt,
                Err(error) => {
                    crate::shell_log!(Error, "boot_failed:{error}");
                    fatal.trigger_detached("startup_failed");
                    return Ok(());
                }
            };
            let boot_handoff = handoff.clone();
            let boot_fatal = fatal.clone();
            let schedule_handle = handle.clone();
            let attach_handle = handle.clone();
            let failure = fatal.clone();
            let on_failure: std::sync::Arc<dyn Fn(String) + Send + Sync> = std::sync::Arc::new(move |error| {
                crate::shell_log!(Error, "boot_failed:{error}");
                // The fatal cleanup joins the preparation worker. Do not make
                // that same worker synchronously wait for its own teardown.
                failure.trigger_detached("startup_failed");
            });
            if let Err(error) = boot_preparations.spawn(
                attempt,
                move |scope| {
                    let last_stage = std::sync::Mutex::new(String::new());
                    let progress = move |stage: BootStage| {
                        let status = stage.status();
                        let Ok(mut previous) = last_stage.lock() else { return; };
                        if *previous == status { return; }
                        *previous = status.clone();
                        logging::info("boot stage", Some(serde_json::json!({ "stage": status })));
                    };
                    let runtime = bootstrap::start_for_studio(&progress, scope, Some(desktop_integration::studio_inbox::journal_verification_publisher(handle.clone())))?;
                    logging::info("sidecar_ready", Some(serde_json::json!({
                        "pid": runtime.initial_sidecar_pid,
                        "studioOrigin": runtime.allowed_origin,
                        "sessionMode": runtime.session_mode,
                    })));
                    Ok(runtime)
                },
                move |task| schedule_handle.run_on_main_thread(task).map_err(|error| error.to_string()),
                move |runtime| attach_runtime(&attach_handle, runtime, keymap_store, boot_handoff, boot_fatal),
                on_failure,
            ) {
                boot_preparations.close();
                crate::shell_log!(Error, "boot_failed:{error}");
                fatal.trigger_detached("startup_failed");
            }
            // And now the window, on the main thread, beside the boot rather
            // than in front of it.
            //
            // A failure here used to take the whole process down through
            // `build()`'s `expect` — a crash with no window, no message and no
            // teardown, which is the shape item 14 exists to remove. It gets the
            // same bounded ending as everything else instead: the children die,
            // the failure is logged, and the process exits once. A shell that
            // cannot create a webview cannot create a second one to apologise
            // with, so the operating system's own message says it
            // (`window::fatal_message`).
            if let Err(error) = window::builder_platform::once_the_last_browser_has_gone(
                || StudioWindow::create_first_frame(app.handle(), handoff.clone(), &bridge, &window_user_data),
                |delay| {
                    std::thread::sleep(delay);
                    !window::reopen_after_close::is_start_failed()
                },
                {
                    let asked = std::time::Instant::now();
                    move || asked.elapsed()
                },
            ) {
                if !window::reopen_after_close::is_start_failed() {
                    boot_preparations.close();
                    crate::shell_log!(Error, "studio_window_failed:{error}");
                    fatal.trigger_detached("studio_window_failed");
                }
            }
            // W6-TRAY (items 21, 23): beside the window, never in front of it.
            // Each one checks its own kill-switch feature and, switched off,
            // leaves the shell exactly as it was before it existed.
            if !playlist_mode::enabled() {
            desktop_integration::tray::install(app.handle(), &integration_user_data);
            if let Some(link) = launch_link.as_deref() {
                // The Studio is not loaded yet: the link waits in its inbox,
                // and the window reveals itself as every launch does.
                desktop_integration::deep_link::handle_at_launch(app.handle(), &integration_user_data, link);
            }
            let scheme_user_data = integration_user_data.clone();
            let _ = std::thread::Builder::new()
                .name("codevalanche-url-scheme".into())
                .spawn(move || desktop_integration::url_scheme::reconcile_at_start(&scheme_user_data));
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            menu::dispatch(app, MenuActionRoute::from_menu_id(event.id().as_ref()));
        })
        .on_window_event(move |window, event| {
            // Keep the live hidden WebView and event loop for the existing
            // confirmation/save/update gate and the later durable cleanup.
            // Nothing synchronous may shut authorities down on this UI thread.
            if matches!(event, tauri::WindowEvent::Focused(true)) && window.label() == MAIN_STUDIO_LABEL {
                desktop_integration::background::returned(window.app_handle());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_STUDIO_LABEL {
                    api.prevent_close();
                    let requested = std::time::Instant::now();
                    let gate_continuation = window
                        .try_state::<window::close_gate::StudioCloseGate>()
                        .and_then(|gate| gate.gate_issued_close());
                    let result = request_studio_shutdown(
                        window.app_handle(),
                        || {
                            window::hide_now::hide_and_confirm(window)?;
                            logging::info("studio close window hidden", Some(serde_json::json!({
                                "eventToHideUs": requested.elapsed().as_micros() as u64,
                                "gateContinuation": gate_continuation,
                            })));
                            // Save placement only after disappearance. The
                            // hidden window is still alive and measurable.
                            window::save_studio_placement(window.app_handle(), &close_placement_profile);
                            Ok(())
                        },
                        || window::close_gate::hold_for_the_studio(window),
                    );
                    if result.is_err() {
                        logging::warn("studio close could not start; keeping process alive", None);
                        let _ = window.show();
                    }
                    return;
                }
            }
            // An OS destruction can bypass CloseRequested. It uses the same
            // single worker; ordinary closes retain their parent HWND until
            // raw child WebViews and all authorities are cleaned up.
            if matches!(event, tauri::WindowEvent::Destroyed) && window.label() == MAIN_STUDIO_LABEL
            {
                let _ = request_studio_shutdown(window.app_handle(), || Ok(()), || false);
            }
        })
        .build(app_context)
        .unwrap_or_else(|error| { crate::shell_log!(Error, "tauri_runtime_failed:{error}"); std::process::exit(1); })
        // ExitRequested covers logoff and shutdown even when the OS skips Destroyed.
        // Flush state, release the lease and unbind the bridge in both cases.
        .run(move |app, event| {
            if let tauri::RunEvent::ExitRequested { code, api, .. } = &event {
                if let Some(close) = app.try_state::<window::close_shutdown::CloseShutdown>() {
                    if close.has_started() && !window::teardown::session_is_ending() {
                        if !close.is_complete() {
                            // Last-window destruction or another app.exit must
                            // not end the loop underneath the cleanup worker.
                            api.prevent_exit();
                            return;
                        }
                        window::close_shutdown::end_process_after_durable_close(code.unwrap_or(0) as u32);
                    }
                }
                cancel_boot_preparation(app);
                // Q65: the update restart and a session end leave here, with
                // the window still up; its placement is saved before anything
                // is torn down.
                window::save_studio_placement(app, &exit_placement_profile);
                stop_everything_for_session_end(app);
                // THE EXIT ITSELF. Measured on the owner's install 2026-09-03: the
                // dev update handoff calls , this handler tore the
                // runtime down ("session end shutdown", deadline exceeded) and the
                // process then stayed alive with no window — the sidecar supervisor
                // even restarted the sidecar eleven seconds later — so the staged
                // installer found Codevalanche.exe still running and could not
                // replace it. Teardown is not exit; leave the process here, the
                // way the window-destroyed path already does.
                std::process::exit(code.unwrap_or(0));
            }
        });
    boot_preparations.close();
    let _ = boot_preparations.join_workers();
    logging::shutdown_file_logging();
}

fn cancel_boot_preparation(app: &tauri::AppHandle) {
    if let Some(preparations) = app.try_state::<std::sync::Arc<boot_preparation_lifecycle::BootPreparationLifecycle>>() {
        preparations.close();
    }
}
/// Stop everything this launch started, in the order that matters.
///
/// THE ORDER, unchanged from the Studio's own `Destroyed` handler and repeated
/// here because it is load-bearing: the PTYs are children of this launch and
/// have to be terminated with their trees BEFORE the runtime drops, because
/// dropping the runtime closes the sidecar's job object and tears down the
/// proxy the authorities may still be writing through.
///
/// Extracted so the SESSION END runs the same sequence the window close does.
/// A logoff that reaped a different set of children than a click on the close
/// button would be two shutdowns to reason about, and only one of them ever
/// gets tested.
fn stop_everything(app: &tauri::AppHandle) {
    native_composition::agents_custody::shutdown();
    crate::bootstrap::startup_verification::shutdown();
    if let Some(preparations) = app.try_state::<std::sync::Arc<boot_preparation_lifecycle::BootPreparationLifecycle>>() {
        let report = preparations.shutdown_after(|| stop_runtime_resources(app));
        logging::info("boot preparation cleanup", Some(serde_json::json!({
            "joined": report.joined, "panicked": report.panicked,
        })));
    } else {
        stop_runtime_resources(app);
    }
    logging::flush_file_logging();
}

// No optional joins here: the preparation lifecycle owns their ordering.
/// `stopAllAndroidDevices` for the pane this process runs; waits at most as long as the sidecar POST may.
fn stop_android_devices_bounded() {
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        native_route_extensions::android_device::stop_all();
        let _ = done.send(());
    });
    let _ = finished.recv_timeout(std::time::Duration::from_millis(1500));
}

fn stop_runtime_resources(app: &tauri::AppHandle) {
    destroy_auxiliary_windows(app);
    native_composition::agents_owners_ai::stop_engine_control(); // L5c: engine-control's /shutdown reaps engine-host and llama-server.
    if let Some(registered) = app.try_state::<commands::authorities::RegisteredAuthorities>() { registered.shutdown(); }
    if let Some(state) = app.try_state::<ShellState>() {
        // Devices belong to the native owner. Do not follow its bounded stop
        // with a second POST to a backend this payload does not start.
        stop_android_devices_bounded();
        let _ = state
            .runtime
            .lock()
            .ok()
            .and_then(|mut runtime| runtime.take());
    }
}

/// Normal Close retains the hidden window/event loop until all owned resources
/// stop and the journal acknowledges its terminal barrier. Session-end retains
/// its separate OS-mandated bound; normal Close has no forced-exit deadline.
fn request_studio_shutdown(
    app: &tauri::AppHandle,
    hide: impl FnOnce() -> Result<(), String>,
    hold: impl FnOnce() -> bool,
) -> Result<window::close_shutdown::RequestOutcome, String> {
    let close = app.state::<window::close_shutdown::CloseShutdown>().inner().clone();
    let handle = app.clone();
    let (failed_app, windowless_app) = (app.clone(), app.clone());
    close.request_close(
        hide,
        hold,
        move || {
            logging::info("studio close cleanup started", None);
            cancel_boot_preparation(&handle);
            stop_everything(&handle);
            commands::authorities::safe_reset::unless_reset(|| {
                if let Some(registered) = handle.try_state::<commands::authorities::RegisteredAuthorities>() {
                    registered.drain_terminal_for_quit()?;
                }
                if let Some(journal) = native_composition::agents::composed_journal() { journal.drain_for_shutdown()?; }
                Ok(())
            })?;
            // Owner, 10 Oct 2026: a ready update installs at quit, only after a
            // COMPLETED teardown and never at session end (`launch_install_on_quit`).
            if !window::teardown::session_is_ending() {
                if let Some(registered) = handle.try_state::<commands::authorities::RegisteredAuthorities>() {
                    logging::info("update install on quit", Some(registered.launch_install_on_quit()));
                }
            }
            logging::info("studio close durable cleanup complete", None);
            Ok(())
        },
        move || {
            logging::info("studio close exit", Some(serde_json::json!({ "path": "durable_close" })));
            logging::shutdown_file_logging();
            window::close_shutdown::end_process_after_durable_close(0);
        },
        move || {
            // A panic or failed durable barrier never becomes permission to
            // exit. Restore the still-live window for another close attempt.
            logging::warn("studio close cleanup failed; process retained", None);
            window::controls::restore_studio_after_failed_close(&failed_app)
        },
        move || window::controls::exit_without_studio(&windowless_app),
    )
}

/// The session-end path: the same sequence, on a hard five-second bound.
///
/// Windows sends `WM_QUERYENDSESSION` / `WM_ENDSESSION` at logoff, shutdown and
/// restart, gives the application a short grace, and then terminates it. An
/// unbounded shutdown does not get more done inside that grace — it gets less,
/// because it is killed partway. The engine children are reaped either way:
/// they live in the sidecar's job object, which the OS empties when this
/// process dies (see `window::teardown::shutdown_within` and
/// `contained_process`).
fn stop_everything_for_session_end(app: &tauri::AppHandle) {
    let handle = app.clone();
    let outcome = window::teardown::shutdown_within(
        window::teardown::SESSION_END_DEADLINE,
        move || stop_everything(&handle),
    );
    logging::info(
        "session end shutdown",
        Some(serde_json::json!({
            "outcome": match outcome {
                window::teardown::ShutdownOutcome::Complete => "complete",
                window::teardown::ShutdownOutcome::DeadlineExceeded => "deadline_exceeded",
            },
            "deadlineMs": window::teardown::SESSION_END_DEADLINE.as_millis() as u64,
        })),
    );
    logging::shutdown_file_logging();
}

/// Every window this shell opens that is NOT the Studio.
///
/// ITEM 21. Tauri keeps the process alive while any window exists, so a PiP
/// that outlives the Studio is an application the user closed and cannot get
/// rid of. Listed by label rather than "everything except main-studio" so a
/// future window has to opt in deliberately - the STUDIO in particular must
/// survive this list, because it is what shows a fatal teardown its message.
const AUXILIARY_WINDOW_LABELS: &[&str] = &[
    commands::authorities::computer_use::COMPUTER_USE_PIP_LABEL,
    // W6-TRAY (item 22): the Quick Ask box is a top-level window too.
    desktop_integration::quick_ask::QUICK_ASK_LABEL,
];

/// Destroy them. Idempotent: a label with no window is a no-op, which is what
/// makes it safe from both CloseRequested and Destroyed.
fn destroy_auxiliary_windows(app: &tauri::AppHandle) {
    window::computer_use_presence::destroy_all(app);
    for label in AUXILIARY_WINDOW_LABELS {
        if let Some(window) = app.get_webview_window(label) {
            // `destroy` and not `close`: close is a request the page may
            // refuse, and a PiP that refuses to close is precisely the defect.
            let _ = window.destroy();
        }
    }
}

fn update_quiescence_controller(
    app: tauri::AppHandle,
) -> commands::authorities::update_handoff::LifecycleQuiesce {
    use commands::authorities::update_handoff::QuiesceFailure;
    std::sync::Arc::new(move || {
        let registered = app
            .try_state::<commands::authorities::RegisteredAuthorities>()
            .ok_or_else(|| "update_quiescence_unavailable".to_owned())?;
        let state = app
            .try_state::<ShellState>()
            .ok_or_else(|| "update_quiescence_unavailable".to_owned())?;
        let before_shutdown = |reason: String| {
            if registered.shutdown_started() { QuiesceFailure::ShutdownInProgress }
            else { QuiesceFailure::BeforeShutdown(reason) }
        };
        if registered.shutdown_started() {
            return Err(QuiesceFailure::ShutdownInProgress);
        }
        registered.drain_terminal_for_update().map_err(before_shutdown)?;
        let mut runtime = state
            .runtime
            .try_lock()
            .map_err(|_| before_shutdown("update_quiescence_unavailable".to_owned()))?;
        if runtime.is_none() {
            return Err(before_shutdown("update_quiescence_unavailable".to_owned()));
        }
        // All fallible validation is complete before the first destructive
        // step. From here shutdown+take is one-way and every later failure exits.
        if !registered.shutdown() {
            return Err(QuiesceFailure::ShutdownInProgress);
        }
        let _ = runtime.take();
        drop(runtime);
        registered.drain_terminal_for_update().map_err(QuiesceFailure::AfterShutdown)
    })
}

/// The bounded fatal teardown for a launch whose runtime is already alive.
///
/// ITEM 14. Every late-boot failure in `open_studio` used to advance the splash
/// to `RuntimeFailed` and RETURN, leaving the Node sidecar, the engine hosts,
/// the PTYs and the mobile bridge running behind a splash that said "something
/// went wrong" forever. This kills them, holds the message long enough to read,
/// and exits. The splash is gone; the message is now a document in the Studio
/// window, which is on screen from ~263 ms and is therefore already there by the
/// time any of these can fire.
///
/// The tear-down closure is the SAME sequence the Studio's own `Destroyed`
/// handler runs, in the same order, and for the same reason: the PTYs are
/// children of this launch and must be terminated with their trees BEFORE the
/// runtime drops, because dropping the runtime closes the sidecar's job object.
fn fatal_teardown_controller(
    app: tauri::AppHandle,
    handoff: std::sync::Arc<window::StudioHandoff>,
) -> std::sync::Arc<window::teardown::FatalTeardown> {
    let teardown_app = app.clone();
    let exit_app = app.clone();
    let message_app = app.clone();
    let message = std::sync::Arc::new(window::fatal_message::FatalMessage::default());
    let shown = message.clone();
    std::sync::Arc::new(window::teardown::FatalTeardown::new(
        window::teardown::TeardownSteps {
            show_error: Box::new(move |code| {
                crate::shell_log!(Error, "fatal:{code}");
                // Opened again from here on, it opens once this process has left.
                window::reopen_after_close::start_failed();
                // W6 item 3: a start of a fresh update that ends here is a failed start.
                commands::authorities::update_boot_health::record_boot_fatal(code);
                // ONE SURFACE: the Studio window, on screen from ~263 ms and
                // wearing a skeleton. A skeleton left breathing over a dying
                // process is the item-14 lie in a new document, so the window is
                // navigated to the fatal document instead.
                //
                // `false` means there is no window — `create_first_frame` itself
                // failed. The operating system shows the message then, beside
                // the teardown, which still kills the children and still exits.
                if !window::show_fatal_document(&message_app, &handoff, code) {
                    crate::shell_log!(Error, "fatal_without_a_surface:{code}");
                    message.show(code);
                }
            }),
            tear_down: Box::new(move || {
                let outcome = window::teardown::shutdown_within(
                    window::teardown::SESSION_END_DEADLINE,
                    move || stop_everything(&teardown_app),
                );
                logging::info("fatal boot cleanup", Some(serde_json::json!({
                    "outcome": match outcome {
                        window::teardown::ShutdownOutcome::Complete => "complete",
                        window::teardown::ShutdownOutcome::DeadlineExceeded => "deadline_exceeded",
                    },
                })));
            }),
            hold: window::teardown::FATAL_MESSAGE_HOLD,
            exit: Box::new(move |code| {
                shown.wait(window::fatal_message::ANSWERED_WITHIN, window::reopen_after_close::is_requested);
                window::reopen_after_close::spawn_if_requested();
                logging::shutdown_file_logging();
                // `app.exit` unwinds the Tauri event loop cleanly when there is
                // one; the process exit behind it is the backstop for a failure
                // that happened before the loop was usable.
                exit_app.exit(code);
                std::process::exit(code);
            }),
        },
    ))
}

fn update_exit_controller(
    app: tauri::AppHandle,
) -> commands::authorities::update_handoff::LifecycleExit {
    let exiting = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    std::sync::Arc::new(move || {
        if !exiting.swap(true, std::sync::atomic::Ordering::AcqRel) {
            app.exit(0);
        }
    })
}

/// The user's home directory — the one root outside the profile a safe reset may
/// consider, matching `allowedExternalRoots: [app.getPath('home')]`.
fn home_dir() -> Option<std::path::PathBuf> {
    ["USERPROFILE", "HOME"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(std::path::PathBuf::from)
        .find(|candidate| candidate.is_absolute() && candidate.is_dir())
}

/// The runtime half of the Studio capability: `main-studio-runtime`, bound to
/// the one loopback origin this launch's proxy answers on.
///
/// Public so `tests/live_registration.rs` installs THE capability the shell
/// installs, on a real `App`, after the window already exists — which is the
/// ordering window-first introduced and the thing boot 3 declined to take on
/// the grounds that it was unproven.
pub fn studio_runtime_capability(allowed_origin: &str) -> tauri::ipc::CapabilityBuilder {
    let capability = tauri::ipc::CapabilityBuilder::new("main-studio-runtime")
        .local(false)
        .window(MAIN_STUDIO_LABEL)
        .remote(allowed_origin.to_owned())
        .permission("core:default")
        .permission("core:window:allow-start-dragging")
        .permission("desktop-host");
    let capability = if cfg!(windows) {
        capability
    } else {
        capability.permission(NOTIFICATION_PLUGIN_SELF_CHECK)
    };
    if playlist_mode::enabled() { capability.permission("playlist-test") } else { capability }
}

/// THE ONE PLUGIN COMMAND THE STUDIO PAGE MAY REACH, AND ONLY OFF WINDOWS.
///
/// Measured on the Linux 1.1.85.2 build (17 Dec 2026): every Studio document
/// logged "studio page error {unhandledrejection}" (two at boot, one more after
/// "Get started"), and a diagnostic build that kept the reason read
/// "Command plugin:notification|is_permission_granted not allowed by ACL".
/// The page never called it. `tauri-plugin-notification` (2.7.0,
/// `src/init-iife.js`) injects a script into every document that replaces
/// `window.Notification` and, unless `__TEMPLATE_windows__` is true, asks
/// `is_permission_granted` once, with no `catch`. On Windows the template is
/// true and the call is never made, which is why Windows never logged it.
///
/// Granting that one read is what Windows already gets for free: the desktop
/// plugin answers a constant `Granted` (`desktop.rs` `permission_state`), so it
/// tells the page nothing about the computer. `notify`, `request_permission`
/// and every other plugin command stay refused: the renderer still cannot
/// choose a notification title or body (`notifications_publish`, ITEM 12).
pub const NOTIFICATION_PLUGIN_SELF_CHECK: &str = "notification:allow-is-permission-granted";

/// Put the owner's 2026-09-21 decision on the actual window.
///
/// Both destinations are the SAME URL — the startup URL on the proxy origin
/// the Studio has been on since the boot. That is the whole trick, and it is
/// why nothing in the navigation policy had to move: while the service is
/// stopped the local server answers that navigation with the service-stopped
/// page (`proxy::service_stopped_page`), and once a manual restart has made it
/// answer again the very same navigation lands on the Studio. Recovery is not a
/// special path; it is the boot navigation, issued a second time.
///
/// Called from the supervisor's threads as well as the main one.
/// `WebviewWindow::navigate` posts to the window's own loop, so it is the one
/// window operation that does not have to be marshalled first.
fn apply_service_surface(
    app: &tauri::AppHandle,
    startup_url: &tauri::Url,
    action: window::ServiceStoppedAction,
) {
    match action {
        window::ServiceStoppedAction::Nothing => {}
        window::ServiceStoppedAction::ShowNotice => {
            logging::warn(
                "background service stopped; the window stays open",
                Some(serde_json::json!({ "surface": "service-stopped" })),
            );
            if !window::navigate_studio(app, startup_url.clone()) {
                crate::shell_log!(Error, "service_stopped_surface_no_window");
            }
        }
        window::ServiceStoppedAction::Recover => {
            logging::info(
                "background service answered again; returning to the workspace",
                Some(serde_json::json!({ "surface": "studio" })),
            );
            if !window::navigate_studio(app, startup_url.clone()) {
                crate::shell_log!(Error, "service_recovery_no_window");
            }
        }
    }
}

/// Install the shell state and point the already-open Studio window at it.
///
/// ## The order, and the one thing that moved
///
/// This used to be `open_studio` and it ended by CREATING the window. It now
/// ends by NAVIGATING one that has been on screen since ~263 ms. Everything
/// between the two ends is unchanged and in the same order, because the order
/// is the security property: the capability is bound to the origin, the state
/// and the authorities come up behind it, and only then does the window learn
/// the origin at all. A document that arrives on the proxy origin therefore
/// finds a fully wired host — never a bridge whose every call refuses because
/// it beat the authorities to the window.
///
/// `add_capability` after window creation is safe, and not by assumption:
/// Tauri resolves a command's ACL at INVOKE time out of
/// `AppManager::runtime_authority`, a `Mutex<RuntimeAuthority>` that
/// `add_capability` mutates; nothing about the resolution is baked into a
/// webview when it is built. `tests/live_registration.rs` proves it on a real
/// `App` rather than on that reading: the window is created first, every
/// registered host command is denied by the ACL, the capability is added, and
/// every one of them is admitted.
///
/// Main thread only: window operations are not thread-safe on Windows.
fn attach_runtime(
    app: &tauri::AppHandle,
    runtime: bootstrap::BootstrapRuntime,
    keymap_store: MenuKeymapStore,
    // The window's own state, shared rather than owned: this closure was handed
    // to the boot thread BEFORE the window was built, so it cannot carry a
    // `StudioWindow`. It finds the window by label, the way the rest of the
    // shell does.
    handoff: std::sync::Arc<window::StudioHandoff>,
    fatal: std::sync::Arc<window::teardown::FatalTeardown>,
) {
    main_thread_watchdog::start(app.clone(), runtime.engine_link());
    let allowed_origin = runtime.allowed_origin.clone();
    let startup_url = runtime.startup_url.clone();
    let sidecar_origin = runtime.sidecar_origin.clone();
    let session_jar = std::sync::Arc::clone(&runtime.jar);
    let user_data_path = runtime.user_data_path.clone();
    let terminal_app = app.clone();
    let terminal_jar = session_jar.clone();
    if let Some(inbox) = app.try_state::<desktop_integration::studio_inbox::StudioInbox>() { inbox.bind_session(session_jar.clone()); }
    proxy::terminal::register(&allowed_origin, std::sync::Arc::new(move |value,epoch| {
        let app = terminal_app.clone();
        let handle = app.clone();
        let jar = terminal_jar.clone();
        app.run_on_main_thread(move || {
            let _named = main_thread_watchdog::running("terminal.conversation");
            if !proxy::terminal::session_current(&jar,epoch) { return; }
            let workspace_id = value["workspaceId"].as_str().unwrap_or_default().to_owned();
            let conversation_id = value["conversationId"].as_str().unwrap_or_default().to_owned();
            let message = if let Some(text) = value["text"].as_str() {
                desktop_integration::studio_inbox::InboxMessage::TerminalConversation { workspace_id, conversation_id, text: text.to_owned(), session_context: epoch }
            } else {
                desktop_integration::studio_inbox::InboxMessage::Open { href: commands::authorities::app_shell::studio_href(&workspace_id, &conversation_id) }
            };
            desktop_integration::show_studio(&handle);
            desktop_integration::studio_inbox::deliver(&handle, message);
        }).is_ok()
    }));

    // ONE registry for the whole shell: the PTY admits workspace roots against
    // it, the workspace pickers widen it, and `ShellState` contains the two
    // path-taking shell commands with it. It is built around the storage root
    // the SIDECAR was actually given, so nothing here is a second guess at
    // where the workspaces live.
    let workspace_roots = std::sync::Arc::new(
        commands::authorities::workspace_roots::WorkspaceRootRegistry::new(
            runtime.workspace_storage_root.clone(),
        ),
    );
    let settings_path = runtime.settings_path.clone();
    let quick_ask_settings_path = settings_path.clone();
    let app_root = runtime.app_root.clone();
    let node_executable = runtime.node_executable.clone();
    let launch_token = runtime.launch_token.clone();
    let bridge_session_secret = runtime.bridge_session_secret.clone();
    let account_auth_admission_secret = runtime.admission_secret.clone();
    let update_publisher_pins = runtime.update_publisher_pins.clone();
    let node_demand = runtime.node_demand();
    // ITEM 14. From here on the runtime is ALIVE - a sidecar, engine children,
    // and shortly a set of registered authorities. Every failure below used to
    // return, leaving all of it running behind a splash that never moved. The
    // splash is gone; the surface is the Studio window's own fatal document.
    //
    // `trigger_detached` and not `trigger`: this function runs ON the main
    // thread, and `trigger` holds the message for four seconds. Called inline
    // it would block the event loop that has to deliver the navigation to the
    // fatal document — so the user would get four seconds of skeleton and then
    // a silent exit. See `FatalTeardown::trigger_detached`.
    let Ok(startup_url) = tauri::Url::parse(&startup_url) else {
        fatal.trigger_detached("studio_url_invalid");
        return;
    };
    let capability = studio_runtime_capability(&allowed_origin);
    if let Err(error) = app.add_capability(capability) {
        crate::shell_log!(Error, "studio_capability_failed:{error}");
        fatal.trigger_detached("studio_capability_failed");
        return;
    }
    // THE DECLARED SUBSCRIPTION, FINALLY WIRED.
    //
    // `sidecar.onEvent` has been in the contract and in the injected bridge
    // since the cutover and nothing ever published to it
    // (`HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 11), so a crash and a recovery
    // were both invisible to the Studio. Attached BEFORE the runtime is moved
    // into `ShellState`, and before the window that reads it is created, so no
    // transition can happen in a gap where nobody is listening.
    let sidecar_channel = host_bridge::subscription_channel("sidecar.onEvent")
        .expect("sidecar.onEvent is a declared subscription");

    // THE SURFACE THE OWNER DECIDED ON, 2026-09-21. See
    // `window::ServiceStoppedSurface` for the decision and for why the two
    // clocks below share one piece of state.
    let service_surface = std::sync::Arc::new(window::ServiceStoppedSurface::default());
    let sidecar_emitter = host_bridge::subscription_emitter(app.clone(), sidecar_channel);
    let events_surface = service_surface.clone();
    let events_app = app.clone();
    let events_url = startup_url.clone();
    let sidecar_events_wired = runtime.attach_sidecar_event_sink(std::sync::Arc::new(
        move |frame: serde_json::Value| {
            // The subscription first: what the Studio is told must not depend
            // on what the shell then does with its own window.
            let phase = frame
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned();
            sidecar_emitter(frame);
            apply_service_surface(
                &events_app,
                &events_url,
                events_surface.observe_phase(&phase),
            );
        },
    ));

    // F-11, AS THE OWNER REDECIDED IT ON 2026-09-21.
    //
    // The supervisor restarts the sidecar three times inside its window and
    // then stops. Before F-11, "stops" meant the shell kept running with zero
    // sidecar processes and a port refusing connections — an open window over a
    // dead application, with only `main.log` saying so, which is what the
    // 2026-09-03 acceptance run measured on the built binary. F-11 answered
    // that with the bounded fatal teardown: a message, the children, four
    // seconds, `exit`.
    //
    // THE EXIT IS GONE, AND ONLY THE EXIT. What F-11 was right about — the
    // window must not sit silently over an application that cannot answer —
    // still holds and is still what happens. What it was wrong about is the
    // ending: closing the application four seconds later takes the window away
    // from a reader mid-sentence, and takes away the one affordance that can
    // actually recover it (Help ▸ Restart Sidecar) at the exact moment it
    // becomes useful. So the window STAYS, the local server answers a
    // navigation with a page that says so in the product's own words, and the
    // user decides.
    //
    // NOTHING ABOUT STAYING OPEN IS UNSAFE, which is the only reason the
    // auto-exit could go. The children F-11 killed are killed by the same
    // teardown when the window closes — `CloseRequested` destroys the auxiliary
    // windows and shuts the authorities down, `Destroyed` drops the runtime and
    // closes the job object the sidecar tree lives in — and closing the window
    // is what the page tells the user to do if a restart does not help. The
    // `FatalTeardown` itself is untouched and still owns every BOOT failure
    // above; it is no longer what a spent restart budget runs.
    //
    // Wired HERE, next to the event sink, for the same reason: this is the
    // first moment there is somewhere to show a message. The supervisor fires
    // the handler on this call if it has ALREADY given up, so a sidecar that
    // died between boot and this line does not slip through.
    let terminal_surface = service_surface.clone();
    let terminal_app = app.clone();
    let terminal_url = startup_url.clone();
    let sidecar_terminal_wired = runtime.attach_sidecar_terminal_handler(std::sync::Arc::new(
        move |snapshot: crate::sidecar_supervisor::SidecarStatusSnapshot| {
            crate::shell_log!(
                Error,
                "sidecar_terminal:{}:attempt={}/{}",
                snapshot.reason.as_str(),
                snapshot.restart_attempt,
                snapshot.max_restarts
            );
            apply_service_surface(
                &terminal_app,
                &terminal_url,
                terminal_surface.on_service_stopped(),
            );
        },
    ));

    // W6-TRAY: the inbox now knows which documents are the Studio's.
    if let Some(inbox) = app.try_state::<desktop_integration::studio_inbox::StudioInbox>() {
        inbox.bind_runtime(&allowed_origin, runtime.journal_verification.clone());
    }
    app.manage(ShellState {
        allowed_origin: allowed_origin.clone(),
        keymap_store,
        runtime: Mutex::new(Some(runtime)),
        workspace_roots: workspace_roots.clone(),
        user_data_path: user_data_path.clone(),
    });
    app.manage(
        commands::authorities::computer_use::ComputerUseAuthorityState::new(allowed_origin.clone()),
    );

    // THE STOPPED PAGE'S OWN CONTROL, WIRED TO THE ONE RECOVERY.
    //
    // The page the local server answers a navigation with while the service is
    // gone carries a link, because on Windows the menu it used to point at is
    // drawn by the workspace page and is therefore not on screen at the exact
    // moment the page is. That link lands on `proxy::SERVICE_RESTART_PATH`,
    // which the proxy answers itself — and this is the line that tells it what
    // "answer" means.
    //
    // `menu::restart_sidecar` and NOT a second recovery: it is the same
    // function the native Help row and the titlebar's command both run, so the
    // three surfaces cannot drift into three behaviours. It reads `ShellState`,
    // which is why this sits below `app.manage` rather than beside the surface
    // it belongs to.
    //
    // Nothing renderer-facing was added: no command, no manifest entry, no
    // access-control rule. The reachability argument for the path itself is on
    // `proxy::SERVICE_RESTART_PATH`.
    let restart_app = app.clone();
    proxy::register_service_restart(
        &allowed_origin,
        std::sync::Arc::new(move || menu::restart_sidecar(&restart_app)),
    );

    // The authorities come up AFTER ShellState, because they are what the shims
    // delegate into and a shim that authorizes against a missing state would
    // panic rather than refuse. Groups without an implementation stay
    // unregistered and keep answering `host_authority_unavailable`.
    let pty_channel = host_bridge::subscription_channel("pty.subscribe")
        .expect("pty.subscribe is a declared subscription");
    let power_channel = host_bridge::subscription_channel("power.onEvent")
        .expect("power.onEvent is a declared subscription");
    let cli_update_channel = host_bridge::subscription_channel("cliUpdates.onProgress")
        .expect("cliUpdates.onProgress is a declared subscription");
    let account_auth_channel = host_bridge::subscription_channel("accountAuth.onState")
        .expect("accountAuth.onState is a declared subscription");
    let user_browser_channel = host_bridge::subscription_channel("userBrowser.onUserBrowserEvent")
        .expect("userBrowser.onUserBrowserEvent is a declared subscription");
    let user_browser_runtime = commands::authorities::user_browser::production_runtime(
        app.clone(),
        user_data_path.clone(),
        settings_path.clone(), // Lot G — G3 (N1): Settings > Browser > Downloads
        host_bridge::subscription_emitter(app.clone(), user_browser_channel),
    );
    // The Studio window's page-load callback closes every native user-browser
    // child when its document is replaced (see `StudioHandoff::on_document_replaced`).
    // Installed here because this is the first moment the runtime it closes
    // through exists; the window itself was built before it.
    handoff.on_document_replaced({
        let runtime = user_browser_runtime.clone();
        std::sync::Arc::new(move || runtime.close_all_tabs())
    });

    // The sidecar's state is READ from the runtime the shell already owns. The
    // lock is taken for the length of one read and nothing else locks it except
    // shutdown, which runs after the authorities are stopped.
    let state_handle = app.clone();
    let sidecar_state: commands::authorities::security_state::SidecarStateReader =
        std::sync::Arc::new(move || {
            let Some(state) = state_handle.try_state::<ShellState>() else {
                return commands::authorities::security_state::sidecar_frame(false, None);
            };
            let observed = state.runtime.lock().ok().map(|runtime| {
                runtime.as_ref().map(|runtime| {
                    (
                        runtime.sidecar_status(),
                        runtime.sidecar_exit_code(),
                        runtime.diagnostic_state(),
                    )
                })
            });
            match observed {
                // Supervised: the restart facts come from the supervisor, which
                // is the only thing that knows them.
                Some(Some((Some(status), _, diagnostic))) => {
                    commands::authorities::security_state::supervised_sidecar_frame(
                        status,
                        diagnostic.proxy_state,
                        diagnostic.identity_mode,
                        diagnostic.session_state,
                    )
                }
                // Running, with the child's own exit code (None while alive).
                Some(Some((None, exit_code, diagnostic))) => {
                    commands::authorities::security_state::sidecar_diagnostic_frame(
                        true,
                        exit_code,
                        diagnostic.proxy_state,
                        diagnostic.identity_mode,
                        diagnostic.session_state,
                    )
                }
                // The runtime was taken at shutdown, or its lock is poisoned.
                // Either way this shell is going down and says so.
                _ => commands::authorities::security_state::sidecar_frame(false, None),
            }
        });

    let node_demand_jar = session_jar.clone();
    let registered = commands::authorities::register_all(
        app.state::<host_bridge::HostAuthorities>().inner(),
        commands::authorities::AuthorityConfig {
            user_data_path: user_data_path.clone(),
            packaged_native_dir: packaged_native_dir(),
            packaged_runtime_dir: packaged_runtime_dir(),
            packaged_resources_dir: bootstrap::packaged_resources_dir(),
            // The bridge host runs on the sidecar's own Node, from the same
            // application root: one resolved runtime, not two.
            node_executable,
            app_root: Some(app_root),
            proxy_origin: allowed_origin.clone(),
            sidecar_origin,
            launch_token,
            account_auth_admission_secret,
            bridge_session_secret,
            session_jar,
            home_dir: home_dir(),
            // Scoped to the Studio window, not broadcast: see
            // `host_bridge::subscription_emitter`.
            frame_sink: host_bridge::subscription_emitter(app.clone(), pty_channel),
            power_event_sink: host_bridge::subscription_emitter(app.clone(), power_channel),
            account_auth_state_sink: window::controls::raising_after_sign_in(
                app,
                host_bridge::subscription_emitter(app.clone(), account_auth_channel),
            ),
            cli_update_progress_sink: host_bridge::subscription_emitter(
                app.clone(),
                cli_update_channel,
            ),
            // The production dialog. It needs an `AppHandle`, which is why the
            // picker is built here rather than inside `register_all`.
            folder_picker: Box::new(
                commands::authorities::workspace_selection::TauriFolderPicker::new(app.clone()),
            ),
            sidecar_state,
            uri_opener: production_seams::uri_opener(),
            computer_use_pip: {
                // CU-PRESENCE-26n: the desktop light and Stop pill load their
                // pages from the same origin as the mini-window.
                window::computer_use_presence::install(app.clone(), allowed_origin.clone());
                commands::authorities::computer_use::native_observation_pip_controller(
                    app.clone(),
                    allowed_origin.clone(),
                )
            },
            user_browser: user_browser_runtime,
            update_trusted_signer_pins: update_publisher_pins,
            update_verifier_sha256: commands::authorities::pinned_satellites::compiled_updater_verifier_sha256()
                .map(str::to_owned),
            update_quiesce: update_quiescence_controller(app.clone()),
            update_exit: update_exit_controller(app.clone()),
            // The roots the running product is actually using, resolved once by
            // the bootstrap and handed to the sidecar in the same breath. Safe
            // Reset and the PTY admission both read THESE (item 15,
            // AUDIT-API-SURFACE §4) rather than recomputing them.
            workspace_roots: workspace_roots.clone(),
            settings_path,
            // No approval surface for an interactive shell (owner decision,
            // 7 Oct 2026: no "Start a terminal?" modal). See `pty_plan`'s docs.
            // ITEM 19: a real native icon surface, resolved from the staged
            // icons BY ID. The renderer never supplies a path.
            app_badge_applier: window::app_badge::window_badge_applier(app.clone(), MAIN_STUDIO_LABEL),
            app_icon_applier: window::app_icon::window_icon_applier(
                app.clone(),
                window::app_icon::app_icon_directory(),
            ),
            notification_presenter: commands::authorities::app_shell::notification_taps::presenter(
                app.clone(), node_demand_jar.clone(),
            ),
            studio_focused: production_seams::focus_reader(app.clone()),
        },
    );
    // W6-TRAY (item 21): the tray's "agent working" state is the power
    // authority's activity snapshot, pushed after each of its reconciles.
    registered.configure_node_demand(node_demand, node_demand_jar);
    registered.observe_agent_activity(desktop_integration::tray::activity_observer(app.clone()));
    // W6-TRAY (item 22): the global Quick Ask shortcut, once there is a Studio
    // origin for the box to show.
    {
        let press_app = app.clone();
        desktop_integration::shortcut::start(
            quick_ask_settings_path,
            user_data_path.clone(),
            std::sync::Arc::new(move || {
                let toggle_app = press_app.clone();
                let _ = press_app.run_on_main_thread(move || {
                    desktop_integration::quick_ask::toggle(&toggle_app)
                });
            }),
        );
    }
    let backend_lifecycle_wired = app.state::<ShellState>().runtime.lock().ok().is_some_and(|runtime|
        runtime.as_ref().is_some_and(|runtime| runtime.attach_backend_lifecycle_observer(registered.backend_lifecycle_observer())));
    // No Node sidecar ⇒ no sidecar bootstrap ⇒ the native runtime registers its own
    // backend generation, or every agent run is refused `backend_lifecycle_not_ready`.
    if !backend_lifecycle_wired {
        match registered.register_native_backend_generation() {
            Ok(_) => logging::info("native_backend_generation_registered", None),
            Err(error) => logging::warn(
                "native_backend_generation_failed",
                Some(serde_json::json!({ "error": error })),
            ),
        }
    }
    logging::info(
        "authorities_registered",
        Some(serde_json::json!({
            "groups": app
                .state::<host_bridge::HostAuthorities>()
                .registered_groups()
                .iter()
                .map(|group| group.name())
                .collect::<Vec<_>>(),
            "userBrowserCapability": registered.user_browser_capability().is_available(),
            "sidecarEvents": sidecar_events_wired,
            "sidecarTerminalTeardown": sidecar_terminal_wired,
            "backendLifecycle": backend_lifecycle_wired,
        })),
    );
    app.manage(registered);

    // ITEM 14, THE FAILURE THAT LOOKS LIKE SUCCESS: the window navigates to
    // `/studio`, the reveal happens on `PageLoadEvent::Finished`, and nothing
    // was watching for that event never arriving.
    //
    // ARMED HERE RATHER THAN AT `window.created`, which is where it used to
    // live and where under window-first it would be wrong: the window now
    // exists ~4 s before there is a `/studio` to ask for, so a deadline started
    // there would be measuring the sidecar's boot on top of the page load. It
    // watches the flag the window's own page-load callback sets, which is why
    // the flag is created with the window and the watchdog around it — see
    // `StudioLoadWatchdog::watching`.
    //
    // Armed BEFORE the navigation below, so a page that fails instantly is
    // still covered.
    let _watchdog = window::teardown::StudioLoadWatchdog::watching(
        handoff.load_flag(),
        window::teardown::STUDIO_LOAD_DEADLINE,
        {
            let fatal = fatal.clone();
            move || fatal.trigger("studio_load_timeout")
        },
    );
    // ITEM 19, the half a user notices: the persisted choice goes back on the
    // window it was chosen for. Without this every launch wore the bundled tile
    // while Settings kept showing the selection.
    if let Some(registered) = app.try_state::<commands::authorities::RegisteredAuthorities>() {
        registered.restore_app_icon();
    }
    // AND ONLY NOW THE ORIGIN. The capability is installed, the state is
    // managed, the authorities are registered and the subscriptions are wired,
    // so the first `/studio` document finds all of it. Until this line the
    // window's navigation policy had no origin to admit and refused every one.
    //
    // If the skeleton is already on screen — it is, by about 4 s, on every cold
    // boot measured — this issues the navigation immediately. If it is not, the
    // destination is parked and the skeleton's own page-load callback issues it
    // the moment the first frame lands, so the swap is never blank → Studio.
    if !window::bind_studio_runtime(app, &handoff, &allowed_origin, startup_url) {
        // There is no window. `create_first_frame` failed in `setup` and its own
        // teardown is already running — this is the second observer of the same
        // failure, and `trigger_detached` is one-shot, so it does not start a
        // second one. Stated rather than left to fall through into a shell with
        // a live sidecar and nothing on screen.
        crate::shell_log!(Error, "studio_window_missing_at_bind");
        fatal.trigger_detached("studio_window_failed");
    }
}

/// The `process.platform` value Electron would report for this build, so the
/// `boot.main.start` line carries the same vocabulary on both shells.
fn electron_platform_name() -> &'static str {
    codevalanche_platform::node_platform()
}

#[cfg(test)]
#[path = "desktop_shell_bridge_tests.rs"]
mod bridge_tests;

#[cfg(test)]
#[path = "n10_maintainer_rules_reguli_tests.rs"]
mod n10_maintainer_rules_reguli_tests;
