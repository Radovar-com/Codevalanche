use super::*;
use tauri::ipc::RuntimeCapability as _;

#[test]
fn the_runtime_capability_is_bound_to_one_exact_proxy_origin() {
    let origin = "http://127.42.43.44:43121";
    let tauri::utils::acl::capability::CapabilityFile::Capability(capability) =
        studio_runtime_capability(origin).build()
    else {
        panic!("runtime capability unexpectedly became a list");
    };
    assert_eq!(capability.identifier, "main-studio-runtime");
    assert!(!capability.local);
    assert_eq!(capability.windows, [MAIN_STUDIO_LABEL]);
    assert_eq!(
        capability.remote.expect("remote origin").urls,
        [origin.to_owned()]
    );
    let names: Vec<String> = capability
        .permissions
        .iter()
        .map(|entry| entry.identifier().get().to_owned())
        .collect();
    let mut expected = vec!["core:default", "core:window:allow-start-dragging", "desktop-host"];
    // Off Windows the notification plugin's own document script asks this one
    // read on every load; refused, it was an unhandled rejection per document.
    if !cfg!(windows) {
        expected.push(NOTIFICATION_PLUGIN_SELF_CHECK);
    }
    assert_eq!(names, expected);
}

#[test]
fn the_injected_bridge_carries_no_unsubstituted_placeholder() {
    let script = desktop_host_bridge_script();
    // A missed placeholder would reach the page as a syntax error or, worse,
    // as the literal string — and the bridge is injected before any Studio
    // code runs, so it would take the whole surface down with it.
    //
    // Checked by name rather than by scanning for `__`, because
    // `window.__TAURI_INTERNALS__` is a real global and a blanket scan flags it.
    for placeholder in [
        "__PLATFORM__",
        "__MENU_ACTION_EVENT__",
        "__MOBILE_BRIDGE_AVAILABLE__",
        "__RENDERER_DRAWS_CONTROLS__",
        "__STRIP_HEIGHT__",
        "__DRAG_REGION_ATTRIBUTE__",
        // Lot F — F3 (D-2)
        "__DEVELOPER_TOOLS_AVAILABLE__",
    ] {
        assert!(
            !script.contains(placeholder),
            "{placeholder} was never substituted"
        );
    }
    // And the template itself must still declare every one of them, so a
    // renamed placeholder cannot pass this test by disappearing from both.
    for placeholder in [
        "__PLATFORM__",
        "__MENU_ACTION_EVENT__",
        "__MOBILE_BRIDGE_AVAILABLE__",
        "__RENDERER_DRAWS_CONTROLS__",
        "__STRIP_HEIGHT__",
        "__DRAG_REGION_ATTRIBUTE__",
        // Lot F — F3 (D-2)
        "__DEVELOPER_TOOLS_AVAILABLE__",
    ] {
        assert!(
            DESKTOP_HOST_BRIDGE.contains(placeholder),
            "{placeholder} left the template; the substitution is now dead code"
        );
    }
}

#[test]
fn the_bridge_exposes_the_window_controls_by_their_registered_command_names() {
    let script = desktop_host_bridge_script();
    for command in window::controls::WINDOW_CONTROL_COMMANDS
        .iter()
        .chain(commands::service_recovery::SERVICE_RECOVERY_COMMANDS.iter())
        .chain(commands::menu_shell::MENU_SHELL_COMMANDS.iter())
    {
        assert!(
            script.contains(&format!("'{command}'")),
            "{command} is registered but the bridge never calls it"
        );
    }
    // The recovery sits on the one bridge key the DesktopHost census skips,
    // beside the controls, because it is a shell operation and not a
    // contract method.
    let controls = script
        .split_once("windowControls:")
        .expect("the bridge publishes the window-control surface")
        .1;
    assert!(
        controls.contains("restartSidecar:"),
        "the sidecar recovery must live on the shell surface, not on `sidecar`"
    );
    assert!(
        controls.contains("runMenuShellAction:"),
        "the keyboard menu door must live on the shell surface"
    );
    assert!(script.contains(window::controls::DRAG_REGION_ATTRIBUTE));
    assert!(script.contains(MENU_ACTION_EVENT));
}

/// ITEM 21. The Computer Use PiP is a separate top-level window, and Tauri
/// keeps the process alive while any window exists — so a PiP that outlives
/// the Studio is an application the user closed and cannot get rid of.
///
/// The list is checked rather than the destruction (which needs a live
/// event loop): what a regression would actually look like is the PiP label
/// falling out of it, or the STUDIO falling into it — the Studio has to
/// survive, because it is what shows a fatal teardown its message.
#[test]
fn every_window_that_must_die_with_the_studio_is_named() {
    assert!(AUXILIARY_WINDOW_LABELS
        .contains(&commands::authorities::computer_use::COMPUTER_USE_PIP_LABEL));
    assert!(!AUXILIARY_WINDOW_LABELS.contains(&MAIN_STUDIO_LABEL));
    // Every entry is a real label and not a typo of one.
    for label in AUXILIARY_WINDOW_LABELS {
        assert!(!label.is_empty());
        assert_eq!(label.trim(), *label);
    }
}

#[test]
fn the_bridge_tells_the_renderer_whether_to_draw_controls_at_all() {
    let script = desktop_host_bridge_script();
    let expected = window::controls::titlebar_plan(std::env::consts::OS).renderer_draws_controls;
    assert!(script.contains(&format!("rendererDrawsControls: {expected}")));
    assert!(script.contains(&format!(
        "stripHeight: {}",
        window::controls::TITLE_BAR_HEIGHT
    )));
}
