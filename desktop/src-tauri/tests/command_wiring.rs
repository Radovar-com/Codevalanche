//! The gate that keeps the four command lists from drifting apart.
//!
//! A Tauri command needs its name in FOUR places: the `#[tauri::command]` fn,
//! the `generate_handler!` block in `src/lib.rs`, the app manifest in `build.rs`,
//! and `commands.allow` in `permissions/desktop-host.toml`. Miss the handler and
//! the command does not exist. Miss either of the other two and it compiles,
//! registers, and is ACL-denied at runtime for a remote origin — a failure that
//! looks like a product bug and reads like nothing at all in the source.
//!
//! Agent A flagged this as the fleet's sharpest coordination hazard in the last
//! work unit. This file removes the need to remember: the four lists are read
//! back out of the files themselves and compared against
//! `host_bridge::all_registered_command_names()`.
//!
//! It also derives the command/subscription split from
//! `lib/desktop/codevalancheDesktopHostContract.ts`, so a method whose kind
//! changes on the contract side cannot leave the shell wiring it the old way.

use std::collections::BTreeSet;
use std::path::PathBuf;

use codevalanche_desktop_shell::host_bridge::{
    all_registered_command_names, SHELL_WIRED_COMMANDS, SUBSCRIPTION_CHANNELS, WIRED_COMMANDS,
};

fn crate_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn read(relative: &str) -> String {
    let path = crate_root().join(relative);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
}

/// Every double-quoted literal inside the first `start` … `end` region.
fn quoted_between(source: &str, start: &str, end: &str) -> Vec<String> {
    let after = source
        .split_once(start)
        .unwrap_or_else(|| panic!("marker {start:?} not found"))
        .1;
    let region = after
        .split_once(end)
        .unwrap_or_else(|| panic!("terminator {end:?} not found"))
        .0;
    let mut found = Vec::new();
    let mut rest = region;
    while let Some(open) = rest.find('"') {
        let after_open = &rest[open + 1..];
        let Some(close) = after_open.find('"') else {
            break;
        };
        found.push(after_open[..close].to_owned());
        rest = &after_open[close + 1..];
    }
    found
}

fn expected() -> BTreeSet<String> {
    all_registered_command_names()
        .into_iter()
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_app_manifest_enumerates_exactly_the_registered_commands() {
    let manifest: BTreeSet<String> = quoted_between(&read("build.rs"), ".commands(&[", "])")
        .into_iter()
        .collect();
    assert_eq!(
        manifest,
        expected(),
        "build.rs and the wiring table disagree"
    );
}

#[test]
fn the_permission_sets_partition_exactly_the_registered_commands() {
    let allowed: BTreeSet<String> = quoted_between(
        &read("permissions/desktop-host.toml"),
        "commands.allow = [",
        "]",
    )
    .into_iter()
    .collect();
    let playlist_allowed: BTreeSet<String> = quoted_between(
        &read("permissions/playlist-test.toml"),
        "commands.allow = [",
        "]",
    ).into_iter().collect();
    let private: BTreeSet<String> = codevalanche_desktop_shell::playlist_mode::COMMAND_NAMES
        .iter().map(|name| (*name).to_owned()).collect();
    assert_eq!(private, BTreeSet::from(["playlist_health".to_owned(), "playlist_action".to_owned()]));
    assert_eq!(playlist_allowed, private, "playlist-test must allow exactly the private test commands");
    assert!(allowed.is_disjoint(&private), "private playlist commands leaked into the production permission");
    let registered = expected();
    assert_eq!(allowed, registered.difference(&private).cloned().collect(),
        "desktop-host must retain exactly the normal production commands");
    assert_eq!(allowed.union(&playlist_allowed).cloned().collect::<BTreeSet<_>>(), registered,
        "the permission union and the wiring table disagree");
}

#[test]
fn private_playlist_commands_do_not_extend_the_desktop_host_contract() {
    let contract = read("../../lib/desktop/codevalancheDesktopHostContract.ts");
    let snapshot = read("desktop-host-contract.snapshot.json");
    let capability: serde_json::Value = serde_json::from_str(&read("capabilities/main.json")).unwrap();
    assert!(capability["permissions"].as_array().unwrap().iter().all(|permission| permission != "playlist-test"),
        "the static production capability must not grant private playlist commands");
    for name in codevalanche_desktop_shell::playlist_mode::COMMAND_NAMES {
        assert!(!contract.contains(name), "{name} leaked into the public DesktopHost contract");
        assert!(!snapshot.contains(name), "{name} leaked into the DesktopHost snapshot");
    }
}

#[test]
fn the_invoke_handler_registers_exactly_the_enumerated_commands() {
    let source = read("src/lib.rs");
    let block = source
        .split_once("tauri::generate_handler![")
        .expect("generate_handler! block")
        .1
        .split_once(']')
        .expect("generate_handler! terminator")
        .0;
    let registered: BTreeSet<String> = block
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .filter(|entry| !entry.starts_with("//"))
        .map(|entry| {
            entry
                .rsplit("::")
                .next()
                .expect("a path segment")
                .to_owned()
        })
        .collect();
    assert_eq!(
        registered,
        expected(),
        "generate_handler! and the wiring table disagree"
    );
}

#[test]
fn the_contract_decides_which_methods_are_commands_and_which_are_events() {
    // `["path", "kind", "mutability"],` rows out of the contract definition table.
    let contract = std::fs::read_to_string(
        crate_root().join("../../lib/desktop/codevalancheDesktopHostContract.ts"),
    )
    .expect("host contract");
    let table = contract
        .split_once("CODEVALANCHE_DESKTOP_HOST_CAPABILITY_DEFINITIONS = [")
        .expect("capability table")
        .1
        .split_once("] as const")
        .expect("capability table end")
        .0;

    let mut contract_commands = BTreeSet::new();
    let mut contract_subscriptions = BTreeSet::new();
    for row in table.lines() {
        let row = row.trim();
        if !row.starts_with('[') {
            continue;
        }
        let cells: Vec<&str> = row.split('"').skip(1).step_by(2).collect();
        let [path, kind, ..] = cells.as_slice() else {
            continue;
        };
        match *kind {
            "command" => contract_commands.insert((*path).to_owned()),
            "subscription" => contract_subscriptions.insert((*path).to_owned()),
            other => panic!("unknown capability kind {other:?} for {path}"),
        };
    }
    // The 76 base commands plus 3 host-load, 1 approval and 14 PC commands.
    // Private playlist commands are outside this public contract.
    assert_eq!(contract_commands.len(), 95, "contract command count moved");
    for retired in ["cliUpdates.revert", "updates.rollbackInfo", "updates.rollbackInstall"] {
        assert!(!contract_commands.contains(retired), "{retired}: no revert anywhere (owner, 11 Oct 2026)");
    }
    assert_eq!(
        contract_subscriptions.len(),
        9,
        "contract subscription count moved"
    );

    let wired: BTreeSet<String> = WIRED_COMMANDS
        .iter()
        .chain(SHELL_WIRED_COMMANDS.iter())
        .chain(codevalanche_desktop_shell::host_bridge::HOST_LOAD_WIRED_COMMANDS.iter())
        .chain(codevalanche_desktop_shell::commands::voice_synthesis::WIRED_COMMANDS.iter())
        .chain(codevalanche_desktop_shell::commands::attachment_selection::WIRED_COMMANDS.iter())
        .map(|(_, path)| (*path).to_owned())
        .collect();
    assert_eq!(
        wired, contract_commands,
        "the shell wires a different set of commands than the contract declares"
    );

    let delivered: BTreeSet<String> = SUBSCRIPTION_CHANNELS
        .iter()
        .map(|(path, _)| (*path).to_owned())
        .collect();
    assert_eq!(
        delivered, contract_subscriptions,
        "the shell delivers a different set of subscriptions than the contract declares"
    );
}

#[test]
fn no_subscription_was_given_a_command_door() {
    let manifest: BTreeSet<String> = quoted_between(&read("build.rs"), ".commands(&[", "])")
        .into_iter()
        .collect();
    for (path, _) in SUBSCRIPTION_CHANNELS {
        let would_be = codevalanche_desktop_shell::host_bridge::command_name_for_path(path);
        assert!(
            !manifest.contains(&would_be),
            "{path} is a subscription but {would_be} is an enumerated command"
        );
    }
}

#[test]
fn the_capability_grants_start_dragging_because_the_core_default_does_not() {
    // core:window:default includes allow-internal-toggle-maximize but NOT
    // allow-start-dragging. Without the explicit grant, a custom titlebar
    // maximizes on double-click and silently refuses to drag — which is exactly
    // the kind of half-working chrome that reaches a user.
    let capability = read("capabilities/main.json");
    let parsed: serde_json::Value =
        serde_json::from_str(&capability).expect("capability is valid JSON");
    let permissions: Vec<&str> = parsed["permissions"]
        .as_array()
        .expect("permissions array")
        .iter()
        .filter_map(serde_json::Value::as_str)
        .collect();
    assert!(
        permissions.contains(&"core:window:allow-start-dragging"),
        "the drag region cannot move the window without this grant"
    );
    assert!(permissions.contains(&"desktop-host"));
    assert_eq!(
        parsed["windows"].as_array().map(Vec::len),
        Some(1),
        "the capability must stay scoped to the single Studio window"
    );
    assert!(
        parsed.get("remote").is_none(),
        "a static remote wildcard would bypass the exact runtime capability",
    );
    // AND NO LOCAL CONTEXT EITHER, which was true only by omission until
    // 2026-09-03. Tauri's `local` defaults to TRUE, so this file was granting
    // every desktop-host command on the shell's own `tauri.localhost` origin —
    // where `splash.html`, `studio-skeleton.html` and `studio-fatal.html` are
    // served from. Nothing was reachable through it (those documents run no
    // script, and `authorize_studio_caller` refuses any URL that is not the
    // loopback proxy), but window-first put a document on that origin for the
    // whole cold boot instead of ~30 ms, and a grant nobody intended should not
    // be the third gate's problem. `tests/live_registration.rs` asks the
    // resolved ACL the same question directly.
    assert_eq!(
        parsed["local"],
        serde_json::json!(false),
        "the static capability must grant no execution context at all; every \
         ACL entry comes from the runtime capability bound to the proxy origin",
    );
}

#[test]
fn the_window_controls_are_enumerated_but_are_not_contract_methods() {
    let manifest: BTreeSet<String> = quoted_between(&read("build.rs"), ".commands(&[", "])")
        .into_iter()
        .collect();
    for control in codevalanche_desktop_shell::window::controls::WINDOW_CONTROL_COMMANDS {
        assert!(
            manifest.contains(*control),
            "{control} is registered but not enumerated"
        );
    }
    // The census would call them orphans, so they must not have crept into the
    // DesktopHost snapshot.
    // The snapshot moved into this crate with the 2026-08-30 Electron deletion:
    // it is the contract authority, not an Electron artifact.
    let snapshot =
        std::fs::read_to_string(crate_root().join("desktop-host-contract.snapshot.json"))
            .expect("snapshot");
    for control in codevalanche_desktop_shell::window::controls::WINDOW_CONTROL_COMMANDS {
        assert!(
            !snapshot.contains(control),
            "{control} leaked into the DesktopHost contract snapshot"
        );
    }
}

/// The sidecar recovery the HTML titlebar's `Help ▸ Restart Sidecar` row calls.
///
/// It is a SHELL operation, exactly like the three window controls: it reaches
/// `menu::restart_sidecar` and the supervisor, not an adapter, and it has no
/// descriptor in `lib/desktop/codevalancheDesktopHostContract.ts`. So it gets
/// the controls' treatment on both sides — enumerated in all three lists (the
/// three tests above already compare them against
/// `all_registered_command_names()`, which now carries it), and kept out of the
/// DesktopHost snapshot, where the census would call it an orphan.
///
/// Owner decision 2026-09-21: after the restart budget is exhausted the app
/// stays open and `shell-assets/studio-service-stopped.html` sends the user to
/// that row. On Windows the native menu is installed nowhere, so without this
/// command the document names a row that cannot exist.
#[test]
fn the_sidecar_recovery_is_enumerated_everywhere_and_is_not_a_contract_method() {
    let recovery =
        codevalanche_desktop_shell::commands::service_recovery::SERVICE_RECOVERY_COMMANDS;
    assert_eq!(recovery, &["sidecar_request_restart"]);

    let manifest: BTreeSet<String> = quoted_between(&read("build.rs"), ".commands(&[", "])")
        .into_iter()
        .collect();
    let allowed: BTreeSet<String> = quoted_between(
        &read("permissions/desktop-host.toml"),
        "commands.allow = [",
        "]",
    )
    .into_iter()
    .collect();
    let handler = read("src/lib.rs");
    let handler_block = handler
        .split_once("tauri::generate_handler![")
        .expect("generate_handler! block")
        .1
        .split_once(']')
        .expect("generate_handler! terminator")
        .0;

    for command in recovery {
        assert!(manifest.contains(*command), "{command} is not in build.rs");
        assert!(
            allowed.contains(*command),
            "{command} is not in permissions/desktop-host.toml"
        );
        assert!(
            handler_block.contains(command),
            "{command} is not in the invoke handler"
        );
        assert!(
            expected().contains(*command),
            "{command} is not in all_registered_command_names()"
        );
    }

    let snapshot =
        std::fs::read_to_string(crate_root().join("desktop-host-contract.snapshot.json"))
            .expect("snapshot");
    for command in recovery {
        assert!(
            !snapshot.contains(*command),
            "{command} leaked into the DesktopHost contract snapshot"
        );
    }
    assert!(
        !snapshot.contains("sidecar.requestRestart"),
        "the recovery must not become a DesktopHost contract path"
    );

    // The renderer half: the bridge publishes it on the one key the census
    // skips, and the only argument it can carry (L2-E) is the one-time ticket
    // the shell itself issued when it answered that the service is healthy.
    let bridge = read("src/desktop-host-bridge.js");
    assert!(
        bridge.contains("restartSidecar: (confirmation) => invokeRaw('sidecar_request_restart', typeof confirmation === 'string' ? { confirmation } : {})"),
        "the bridge must call the registered command with nothing but the person's confirmation ticket"
    );
    let controls = bridge
        .split_once("windowControls:")
        .expect("the bridge publishes the shell surface")
        .1;
    assert!(
        controls.contains("restartSidecar:"),
        "the recovery must sit on the shell surface, not under `sidecar`"
    );

    // And the guard: the command re-checks the caller the way every other
    // desktop-host command does, rather than trusting the capability manifest.
    let command_source = read("src/commands/service_recovery.rs");
    assert!(
        command_source.contains("authorize_studio_caller(&window, &state)"),
        "the command must re-check the window label and the bound origin"
    );
    assert!(
        command_source.contains("unauthorized_sender"),
        "a refused caller must get the same refusal every other command gives"
    );
}

/// The keyboard rows the shell performs itself (settings audit R2, finding 1).
///
/// On Windows no native menu is built, so the renderer's desktop-menu keyboard
/// door answers the "Desktop app" shortcut rows. Six of them — New Window,
/// Zoom In/Out, Actual Size, Full Screen, DevTools — are shell actions only
/// `menu::dispatch` performs; `menu_run_shell_action` is their door. Like the
/// sidecar recovery it is a SHELL operation: enumerated in all three lists,
/// kept out of the DesktopHost snapshot, published on `windowControls`, and
/// guarded like every other command.
#[test]
fn the_keyboard_menu_door_is_enumerated_everywhere_and_is_not_a_contract_method() {
    let door = codevalanche_desktop_shell::commands::menu_shell::MENU_SHELL_COMMANDS;
    assert_eq!(door, &["menu_run_shell_action"]);

    let manifest: BTreeSet<String> = quoted_between(&read("build.rs"), ".commands(&[", "])")
        .into_iter()
        .collect();
    let allowed: BTreeSet<String> = quoted_between(
        &read("permissions/desktop-host.toml"),
        "commands.allow = [",
        "]",
    )
    .into_iter()
    .collect();
    let handler = read("src/lib.rs");
    let handler_block = handler
        .split_once("tauri::generate_handler![")
        .expect("generate_handler! block")
        .1
        .split_once(']')
        .expect("generate_handler! terminator")
        .0;
    for command in door {
        assert!(manifest.contains(*command), "{command} is not in build.rs");
        assert!(
            allowed.contains(*command),
            "{command} is not in permissions/desktop-host.toml"
        );
        assert!(
            handler_block.contains(command),
            "{command} is not in the invoke handler"
        );
        assert!(
            expected().contains(*command),
            "{command} is not in all_registered_command_names()"
        );
    }

    let snapshot =
        std::fs::read_to_string(crate_root().join("desktop-host-contract.snapshot.json"))
            .expect("snapshot");
    for command in door {
        assert!(
            !snapshot.contains(*command),
            "{command} leaked into the DesktopHost contract snapshot"
        );
    }

    // The renderer half: published on the shell surface the census skips, and
    // the one thing that crosses is a menu item id, as a string.
    let bridge = read("src/desktop-host-bridge.js");
    let controls = bridge
        .split_once("windowControls:")
        .expect("the bridge publishes the shell surface")
        .1;
    assert!(
        controls.contains(
            "runMenuShellAction: (menuId) => invokeRaw('menu_run_shell_action', { menuId: typeof menuId === 'string' ? menuId : '' })"
        ),
        "the keyboard menu door must sit on the shell surface and carry only a menu item id"
    );

    // The guard, and the one behaviour: the native menu's own dispatch.
    let command_source = read("src/commands/menu_shell.rs");
    assert!(
        command_source.contains("authorize_studio_caller(&window, &state)"),
        "the command must re-check the window label and the bound origin"
    );
    assert!(
        command_source.contains("unauthorized_sender"),
        "a refused caller must get the same refusal every other command gives"
    );
    assert!(
        command_source
            .contains("crate::menu::dispatch(window.app_handle(), MenuActionRoute::Shell(action))"),
        "the door must run the native menu's own dispatch, not a second copy of it"
    );
}

/// The Studio page's heartbeat (window::page_watchdog): a SHELL operation like
/// the close gate, enumerated in all three lists, kept out of the DesktopHost
/// snapshot, published on `windowControls`, guarded, its state managed, and
/// reset when the Studio document is replaced.
#[test]
fn the_page_heartbeat_is_enumerated_everywhere_and_is_not_a_contract_method() {
    let beat = codevalanche_desktop_shell::window::page_watchdog::PAGE_WATCHDOG_COMMANDS;
    assert_eq!(beat, &["window_page_heartbeat"]);
    let manifest: BTreeSet<String> = quoted_between(&read("build.rs"), ".commands(&[", "])")
        .into_iter()
        .collect();
    let allowed: BTreeSet<String> = quoted_between(
        &read("permissions/desktop-host.toml"),
        "commands.allow = [",
        "]",
    )
    .into_iter()
    .collect();
    let lib = read("src/lib.rs").replace("
", "
");
    let handler_block = lib
        .split_once("tauri::generate_handler![")
        .expect("generate_handler! block")
        .1
        .split_once(']')
        .expect("generate_handler! terminator")
        .0;
    let snapshot =
        std::fs::read_to_string(crate_root().join("desktop-host-contract.snapshot.json"))
            .expect("snapshot");
    for command in beat {
        assert!(manifest.contains(*command), "{command} is not in build.rs");
        assert!(allowed.contains(*command), "{command} is not in permissions/desktop-host.toml");
        assert!(handler_block.contains(command), "{command} is not in the invoke handler");
        assert!(expected().contains(*command), "{command} is not in all_registered_command_names()");
        assert!(!snapshot.contains(*command), "{command} leaked into the DesktopHost contract snapshot");
    }
    let bridge = read("src/desktop-host-bridge.js");
    let controls = bridge
        .split_once("windowControls:")
        .expect("the bridge publishes the shell surface")
        .1;
    assert!(
        controls.contains(
            "pageHeartbeat: (note) => invokeRaw('window_page_heartbeat', { note: note && typeof note === 'object' && !Array.isArray(note) ? note : {} })"
        ),
        "the heartbeat must sit on the shell surface and carry only a plain object"
    );
    let source = read("src/window/page_watchdog.rs");
    assert!(source.contains("authorize_studio_caller(&window, &state)"));
    assert!(lib.contains(".manage(window::page_watchdog::StudioPageWatchdog::default())"));
    assert!(read("src/window/mod.rs").contains("page_watchdog::on_studio_document_replaced(&window);"));
}

/// Lot E — E5 (Q87): the Studio's answer when the shell holds a close to ask
/// about running tasks. A SHELL operation like the window controls: enumerated
/// in all three lists, kept out of the DesktopHost snapshot, published on
/// `windowControls` carrying one word, and guarded like every other command.
/// And the hold itself runs BEFORE the close's teardown, which then runs only
/// for the close that goes through.
#[test]
fn the_close_question_is_enumerated_everywhere_and_is_not_a_contract_method() {
    let gate = codevalanche_desktop_shell::window::close_gate::CLOSE_GATE_COMMANDS;
    assert_eq!(gate, &["window_close_gate"]);

    let manifest: BTreeSet<String> = quoted_between(&read("build.rs"), ".commands(&[", "])")
        .into_iter()
        .collect();
    let allowed: BTreeSet<String> = quoted_between(
        &read("permissions/desktop-host.toml"),
        "commands.allow = [",
        "]",
    )
    .into_iter()
    .collect();
    let lib = read("src/lib.rs").replace("\r\n", "\n");
    let handler_block = lib
        .split_once("tauri::generate_handler![")
        .expect("generate_handler! block")
        .1
        .split_once(']')
        .expect("generate_handler! terminator")
        .0;
    for command in gate {
        assert!(manifest.contains(*command), "{command} is not in build.rs");
        assert!(
            allowed.contains(*command),
            "{command} is not in permissions/desktop-host.toml"
        );
        assert!(
            handler_block.contains(command),
            "{command} is not in the invoke handler"
        );
        assert!(
            expected().contains(*command),
            "{command} is not in all_registered_command_names()"
        );
    }
    let snapshot =
        std::fs::read_to_string(crate_root().join("desktop-host-contract.snapshot.json"))
            .expect("snapshot");
    for command in gate {
        assert!(
            !snapshot.contains(*command),
            "{command} leaked into the DesktopHost contract snapshot"
        );
    }

    // The renderer half: on the shell surface the census skips, one word.
    let bridge = read("src/desktop-host-bridge.js");
    let controls = bridge
        .split_once("windowControls:")
        .expect("the bridge publishes the shell surface")
        .1;
    assert!(
        controls.contains(
            "closeGate: (signal) => invokeRaw('window_close_gate', { signal: typeof signal === 'string' ? signal : '' })"
        ),
        "the close question's answer must sit on the shell surface and carry only a word"
    );
    // `close` itself is unchanged: every way to close still asks the same event.
    assert!(controls.contains("close: () => invokeRaw('window_close')"));

    // The guard.
    let command_source = read("src/window/close_gate.rs");
    assert!(
        command_source.contains("authorize_studio_caller(&window, &state)"),
        "the command must re-check the window label and the bound origin"
    );
    assert!(lib.contains(".manage(window::close_gate::StudioCloseGate::default())"));

    // Close keeps the HWND alive: prevent native destruction, hide/confirm it,
    // save placement, then ask the renderer's gate. Cleanup is a later worker.
    let events = lib
        .split_once(".on_window_event(move |window, event| {")
        .expect("the window event handler")
        .1;
    let close_requested = events
        .split_once("if matches!(event, tauri::WindowEvent::Destroyed)")
        .expect("the separate OS-destruction path")
        .0;
    let position = |source: &str, needle: &str| {
        source.find(needle).unwrap_or_else(|| panic!("required close operation missing: {needle}"))
    };
    let hide = read("src/window/hide_now.rs");
    assert!(position(&hide, "window.hide().map_err(|error| error.to_string())?;")
        < position(&hide, "if window.is_visible().unwrap_or(true)"));
    assert!(position(&hide, "window.hide();") < position(&hide, "!window.is_visible()"));
    assert!(hide.contains("if gtk_hide_confirmed(&gtk)") && hide.contains("studio_close_hide_unconfirmed"));
    let ui_order = [
        "if window.label() == MAIN_STUDIO_LABEL {",
        "api.prevent_close();",
        "let result = request_studio_shutdown(",
        "window::hide_now::hide_and_confirm(window)?;",
        "window::save_studio_placement(window.app_handle(), &close_placement_profile);",
        "|| window::close_gate::hold_for_the_studio(window)",
        "return;",
    ].map(|operation| position(close_requested, operation));
    assert!(
        ui_order.windows(2).all(|pair| pair[0] < pair[1]),
        "CloseRequested must prevent destruction and hide before placement/gate, then return"
    );
    for cleanup in ["stop_everything(", "drain_for_shutdown(", "registered.shutdown()", "destroy_auxiliary_windows("] {
        assert!(!close_requested.contains(cleanup), "{cleanup} must not run synchronously on the UI close path");
    }

    let shutdown = lib.split_once("fn request_studio_shutdown(").expect("the shutdown handoff").1
        .split_once("\nfn stop_everything_for_session_end(").expect("the separate session-end path").0;
    let compact: String = shutdown.split_whitespace().collect();
    assert!(compact.contains("close.request_close(hide,hold,move||{"),
        "the handoff must pass hide, gate and cleanup as separate callbacks");
    assert!(position(shutdown, "stop_everything(&handle);") < position(shutdown, "journal.drain_for_shutdown()?;")
        && position(shutdown, "journal.drain_for_shutdown()?;") < position(shutdown, "window::close_shutdown::end_process_after_durable_close(0);"),
        "the cleanup callback must stop resources and propagate the durable barrier before exit");

    // Inspect the real coordinator too: callback argument order alone would
    // miss a worker started before the gate or an exit after failed cleanup.
    let coordinator = read("src/window/close_shutdown.rs");
    let worker_order = [
        "hide()?;", "if hold() {", "return Ok(RequestOutcome::Held);",
        ".spawn(move || {", "std::panic::catch_unwind(std::panic::AssertUnwindSafe(cleanup))",
        "if matches!(outcome, Ok(Ok(())))", "exit();",
    ].map(|operation| position(&coordinator, operation));
    assert!(worker_order.windows(2).all(|pair| pair[0] < pair[1]),
        "the real coordinator must hide and hold before spawning cleanup, then exit only on success");
}

/// A reset the app was stopped in the middle of ends before anything opens the
/// profile, and never while another window of the app still owns it.
#[test]
fn an_unfinished_reset_ends_before_the_profile_is_opened() {
    let source = std::fs::read_to_string(crate_root().join("src/lib.rs")).expect("lib.rs");
    let at = |text: &str| source.find(text).unwrap_or_else(|| panic!("{text} is gone from lib.rs"));
    let ends = at("commands::authorities::safe_reset::finish_at_start(&user_data_path);");
    // In the branch of the launch that is not handed to a running instance.
    let owner = at("if second_launch {\n        logging::info(\"second launch: handing it");
    let branch = &source[owner..ends];
    assert_eq!(branch.matches("    } else {\n").count(), 1);
    assert!(!branch.contains("\n    }\n"), "the call left the branch");
    assert!(ends < at("MenuKeymapStore::new(&user_data_path)") && ends < at("tauri::Builder::default()"));
}
