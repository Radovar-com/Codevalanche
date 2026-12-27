use std::collections::BTreeSet;
use std::path::PathBuf;

use codevalanche_desktop_shell::commands::computer_use::{validate_request, COMPUTER_USE_COMMANDS};
use serde_json::{json, Value};

fn crate_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn read(relative: &str) -> String {
    std::fs::read_to_string(crate_root().join(relative)).expect(relative)
}

#[test]
fn every_computer_use_command_rechecks_the_studio_caller() {
    let source = read("src/commands/computer_use.rs");
    assert!(source.contains("authorize_studio_caller"));
    for command in COMPUTER_USE_COMMANDS {
        let marker = format!("fn {command}(");
        assert!(
            source.contains(&marker),
            "missing command body for {command}"
        );
    }
}

#[test]
fn mutation_requests_accept_only_the_closed_settings_surface() {
    assert!(validate_request("status", &Value::Null).is_ok());
    assert!(validate_request(
        "open_permission_settings",
        &json!({ "permission": "screen_recording" })
    )
    .is_ok());
    assert!(validate_request(
        "open_permission_settings",
        &json!({ "permission": "accessibility" })
    )
    .is_ok());
    assert!(validate_request(
        "upsert_rule",
        &json!({ "appId": "app-1", "decision": "deny" })
    )
    .is_ok());
    assert!(validate_request("revoke_rule", &json!({ "grantId": "grant-1" })).is_ok());
    assert!(validate_request("stop", &Value::Null).is_ok());

    for hostile in [
        (
            "open_permission_settings",
            json!({ "permission": "input_monitoring" }),
        ),
        (
            "upsert_rule",
            json!({ "appId": "app-1", "decision": "allow" }),
        ),
        (
            "upsert_rule",
            json!({ "appId": "../escape", "decision": "deny" }),
        ),
        ("revoke_rule", json!({ "grantId": "" })),
        ("stop", json!({ "sessionId": "renderer-chosen" })),
    ] {
        assert!(
            validate_request(hostile.0, &hostile.1).is_err(),
            "accepted {hostile:?}"
        );
    }
}

#[test]
fn manifest_permission_and_handler_lists_include_the_exact_command_set() {
    let expected: BTreeSet<&str> = COMPUTER_USE_COMMANDS.iter().copied().collect();
    for (relative, start, end) in [
        ("build.rs", ".commands(&[", "])"),
        ("permissions/desktop-host.toml", "commands.allow = [", "]"),
        ("src/lib.rs", "tauri::generate_handler![", "]"),
    ] {
        let source = read(relative);
        let region = source
            .split_once(start)
            .expect(start)
            .1
            .split_once(end)
            .expect(end)
            .0;
        for command in &expected {
            assert!(region.contains(command), "{relative} omits {command}");
        }
    }
}

#[test]
fn any_existing_rule_can_be_removed_from_settings_whatever_its_id() {
    // Older rules carry the id the model typed, spaces included (CU-16).
    for grant_id in ["np check 1", "grant-1", "computer-use-grant-7f3a", "Notepad (always)"] {
        assert!(
            validate_request("revoke_rule", &json!({ "grantId": grant_id })).is_ok(),
            "{grant_id} must be removable"
        );
    }
    let too_long = "x".repeat(257);
    for hostile in ["", "   ", "line\nbreak", too_long.as_str()] {
        assert!(
            validate_request("revoke_rule", &json!({ "grantId": hostile })).is_err(),
            "accepted {hostile:?}"
        );
    }
    // The other mutation keeps its strict shape.
    assert!(validate_request("upsert_rule", &json!({ "appId": "app 1", "decision": "deny" })).is_err());
}

/// The proxy admits a page only with the cookie in the Studio's browser store.
/// A Computer Use window with a store of its own showed the words
/// `proxy_client_unauthorized`: no light, no Stop button, no mini-window.
#[test]
fn every_computer_use_window_opens_on_the_studio_browser_store() {
    for (file, route) in [
        ("src/window/computer_use_presence.rs", "WebviewWindowBuilder::new(app, label,"),
        ("src/commands/authorities/computer_use.rs", "WebviewWindowBuilder::new(&app, COMPUTER_USE_PIP_LABEL,"),
    ] {
        let source = read(file);
        assert_eq!(source.matches("WebviewWindowBuilder::new(").count(), 1, "{file}: a new window needs the store too");
        let (_, opened) = source.split_once(route).expect(file);
        let (_, stored) = opened.split_once("with_studio_browser_store(builder, &state.user_data_path, url)").expect(file);
        assert!(stored.contains(".build()"), "{file}");
    }
    // The window holds that cookie, so it is also kept on its page.
    assert!(read("src/window/computer_use_presence.rs").contains(".on_navigation(move |to| stays_on(&page, to))"));
}

#[test]
fn pip_uses_the_trusted_observation_page_and_never_the_renderer_url() {
    let source = read("src/commands/authorities/computer_use.rs");
    assert!(source.contains("/studio/computer-use-pip"));
    // The page the shell built is the only source it may claim.
    assert_eq!(source.matches("pip_display::shown()").count(), 2);
    assert!(read("src/commands/authorities/computer_use/pip_display.rs")
        .contains("source: \"latest_native_observation\""));
    assert!(!source.contains("get(\"url\")"));
}
