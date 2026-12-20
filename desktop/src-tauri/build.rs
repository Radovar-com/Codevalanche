// ---------------------------------------------------------------------------
// WHY `bundle.resources` IS ABSENT FROM tauri.conf.json  (Agent C, relocated)
//
// Agent C wrote this as a `$resourcesComment` key inside `bundle`. Tauri's config
// deserializer denies unknown fields at EVERY level — verified 2026-08-30 by
// trying the key inside `bundle` and again at the top level; both panic this
// build script, which is what took the whole crate down. JSON has no comments, so
// the prose lives here instead, at the line that actually fires. Agent C's words,
// unchanged:
//
//   "DELIBERATELY ABSENT. `tauri-build` validates every bundle.resources source
//   at CARGO BUILD TIME, and every source in the production payload is a build
//   artifact (.creator/*-package, .next/standalone, the staged Node runtime) that
//   does not exist in a fresh checkout. Declaring them here made `cargo check`,
//   `cargo test` and `cargo clippy` fail for the whole crate and blocked the
//   fleet on 2026-08-30. The complete map lives in
//   scripts/codevalanche-desktop-tauri-payload.mjs and is injected at build time
//   through the CLI's --config overlay by
//   scripts/build-codevalanche-desktop-tauri-windows.mjs, which creates and
//   populates every path it points at first. Do not move it back."
//
// Corollary for anyone editing tauri.conf.json: it cannot carry explanatory keys.
// Put the reason in this file or in the payload script, never in the config.
// ---------------------------------------------------------------------------

// Every app command is enumerated here on purpose. Spike finding #2: relying on
// Tauri's default custom-command behaviour is forbidden for a loopback HTTP Studio,
// because Tauri 2.11.1 made remote origins subject to ACL resolution and an
// unlisted command would resolve through the default path instead of the explicit
// `desktop-host` permission set.
//
// THIS LIST IS GATED, NOT TRUSTED. `tests/command_wiring.rs` parses this file,
// `permissions/desktop-host.toml` and the `generate_handler!` block in
// `src/lib.rs`, and fails unless all three name exactly the command set
// `host_bridge::all_registered_command_names()` computes. A command added to one
// of the three and forgotten in the others is a compile-green, ACL-denied
// surface; the gate is what makes "these must change together" mechanical.
//
// 62 DesktopHost commands (70 contract methods minus the 8 subscriptions),
// 5 Computer Use settings commands, and 3 window controls = 70.
/// Give the TEST binaries the ComCtl32 v6 activation context the shipped
/// executable already has.
///
/// Tauri imports `TaskDialogIndirect` and `SetWindowSubclass`, which exist only
/// in ComCtl32 version 6 — and Windows hands version 6 out only to a process
/// whose manifest asks for it by assembly identity. `tauri-build` embeds that
/// manifest into the application; a `cargo test` binary gets none, so the
/// loader binds comctl32 5.82, cannot find those entry points, and kills the
/// process with STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139) before any test runs.
///
/// It surfaced the moment `tests/live_registration.rs` began building a real
/// `App` from `generate_context!()` for the window-first capability census: the
/// census reaches code the linker used to strip, the imports appear, and the
/// whole test binary becomes unrunnable rather than failing — a red a reader
/// mistakes for a broken test.
///
/// `rustc-link-arg-tests` applies to test targets and to nothing else, so this
/// cannot reach the shipped binary, and what it declares is what the shipped
/// binary already declares for itself.
#[cfg(windows)]
fn give_test_binaries_the_common_controls_manifest() {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests-common-controls-v6.manifest");
    println!("cargo:rerun-if-changed=tests-common-controls-v6.manifest");
    println!("cargo:rustc-link-arg-tests=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg-examples=/MANIFESTINPUT:{}", manifest.display());
    println!(
        "cargo:rustc-link-arg-tests=/MANIFESTINPUT:{}",
        manifest.display()
    );
}

#[cfg(not(windows))]
fn give_test_binaries_the_common_controls_manifest() {}

/// CV-016 / CV-019 (security audit, 17 Oct 2026): compile the SHA-256 of the
/// two packaged satellites the shell runs with authority over updates into the
/// shell itself (`src/commands/authorities/pinned_satellites.rs`), so replacing
/// a satellite together with the manifest beside it is refused.
///
/// Source, in order:
///   1. the environment variable, which
///      `scripts/build-codevalanche-desktop-tauri-windows.mjs` sets from the
///      staged package after re-hashing the executable itself;
///   2. the staged package manifest under `<repo>/.creator/`, for a plain
///      `cargo build` on a tree whose packages are staged;
///   3. nothing — an empty pin, which the shell treats as a REFUSAL.
fn stamp_satellite_pins() {
    let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");
    let windows = std::env::var_os("CARGO_CFG_WINDOWS").is_some();
    let exe = |stem: &str| {
        if windows {
            format!("{stem}.exe")
        } else {
            stem.to_owned()
        }
    };
    stamp_satellite_pin(
        "CODEVALANCHE_PINNED_UPDATER_VERIFIER_SHA256",
        &repo
            .join(".creator")
            .join("updater-verification-package")
            .join("creator-updater-verification-package.json"),
        ("exeFile", &exe("codevalanche-updater-verification")),
        "exeSha256",
    );
    stamp_satellite_pin(
        "CODEVALANCHE_PINNED_CLI_UPDATE_HOST_SHA256",
        &repo
            .join(".creator")
            .join("cli-update-package")
            .join("cli-update-manifest.json"),
        ("binary", &exe("codevalanche-cli-update-host")),
        "sha256",
    );
}

fn is_lowercase_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The string value of `"key"` in a flat JSON document the package preparers
/// write (compact or pretty). A manifest this cannot read stamps nothing.
fn json_string_field(text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let mut found = None;
    let mut from = 0;
    while let Some(at) = text[from..].find(&needle) {
        let rest = text[from + at + needle.len()..].trim_start();
        from += at + needle.len();
        let Some(rest) = rest.strip_prefix(':') else {
            continue;
        };
        let rest = rest.trim_start().strip_prefix('"')?;
        let value = &rest[..rest.find('"')?];
        if found.is_some() {
            // The same key twice is not a manifest any preparer writes.
            return None;
        }
        found = Some(value.to_owned());
    }
    found
}

fn stamp_satellite_pin(
    name: &str,
    manifest: &std::path::Path,
    (name_key, expected_name): (&str, &str),
    hash_key: &str,
) {
    println!("cargo:rerun-if-env-changed={name}");
    let from_env = std::env::var(name).ok().filter(|value| !value.is_empty());
    let value = match from_env {
        Some(value) => {
            assert!(
                is_lowercase_sha256(&value),
                "{name} must be one lowercase SHA-256, got {value:?}"
            );
            value
        }
        None if manifest.is_file() => {
            println!("cargo:rerun-if-changed={}", manifest.display());
            let text = std::fs::read_to_string(manifest).unwrap_or_default();
            match (
                json_string_field(&text, name_key),
                json_string_field(&text, hash_key),
            ) {
                (Some(file), Some(hash)) if file == expected_name && is_lowercase_sha256(&hash) => {
                    hash
                }
                _ => String::new(),
            }
        }
        None => String::new(),
    };
    println!("cargo:rustc-env={name}={value}");
}

fn main() {
    println!("cargo:rerun-if-env-changed=CODEVALANCHE_MISSION_LAB_PROFILES");
    if let Some(root) = std::env::var_os("CODEVALANCHE_MISSION_LAB_PROFILES") {
        assert!(
            std::env::var("CODEVALANCHE_DESKTOP_INSTALL_IDENTITY").as_deref() == Ok("rehearsal")
                && std::path::Path::new(&root).is_absolute()
                && std::path::Path::new(&root).is_dir(),
            "CODEVALANCHE_MISSION_LAB_PROFILES requires a rehearsal identity and an existing absolute profile root"
        );
    }
    // `--install-identity rehearsal` (scripts/build-codevalanche-desktop-tauri-windows.mjs):
    // a test build that keeps its own data, links and locks (`install_identity.rs`).
    println!("cargo::rustc-check-cfg=cfg(codevalanche_rehearsal_identity)");
    println!("cargo:rerun-if-env-changed=CODEVALANCHE_DESKTOP_INSTALL_IDENTITY");
    match std::env::var("CODEVALANCHE_DESKTOP_INSTALL_IDENTITY").as_deref() {
        Ok("rehearsal") => println!("cargo:rustc-cfg=codevalanche_rehearsal_identity"),
        Ok("production") | Err(_) => {}
        Ok(other) => panic!("CODEVALANCHE_DESKTOP_INSTALL_IDENTITY must be production or rehearsal, not {other}"),
    }
    give_test_binaries_the_common_controls_manifest();
    stamp_satellite_pins();
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "account_auth_cancel",
            "account_auth_get_state",
            "account_auth_list_accounts",
            "account_auth_sign_out",
            "account_auth_skip",
            "account_auth_start",
            "account_auth_switch_account",
            "app_icon_get",
            "app_icon_set",
            "app_icon_set_badge",
            "attachment_selection_pick",
            "boot_report_milestone",
            "playlist_health",
            "playlist_action",
            "cli_updates_get_state",
            "cli_updates_install",
            "cli_updates_update",
            "computer_use_pip",
            "computer_use_open_permission_settings",
            "computer_use_revoke_rule",
            "computer_use_status",
            "computer_use_stop",
            "computer_use_upsert_rule",
            "create_workspace_folder",
            "host_load_snapshot",
            "host_load_unwatch",
            "host_load_watch",
            "get_build_info",
            "list_workspace_editors",
            "menu_keymap_get",
            "menu_keymap_set",
            "menu_run_shell_action",
            "mobile_bridge_disable",
            "mobile_bridge_enable",
            "mobile_bridge_get_state",
            "mobile_bridge_list_devices",
            "mobile_bridge_open_pairing",
            "mobile_bridge_read_audit",
            "mobile_bridge_rename_device",
            "mobile_bridge_revoke_all_devices",
            "mobile_bridge_revoke_device",
            "notifications_publish",
            "open_external",
            "open_workspace_in_editor",
            "pick_github_import_folder",
            "pick_workspace_folder",
            "power_get_status",
            "power_open_windows_power_settings",
            "power_publish_activity",
            "pty_close",
            "pty_interrupt",
            "pty_list",
            "pty_plan",
            "pty_replay",
            "pty_resize",
            "pty_start",
            "pty_write",
            "reveal_workspace",
            "safe_reset_apply",
            "safe_reset_preview",
            "secrets_delete",
            "secrets_list",
            "secrets_set",
            "secrets_connections_list",
            "secrets_connection_create",
            "secrets_connection_prepare",
            "secrets_connection_activate",
            "secrets_connection_discard",
            "secrets_connection_delete",
            "sidecar_get_state",
            "sidecar_request_restart",
  "diagnostic_export_save",
            "updates_get_state",
            "updates_install_and_restart",
            "updates_install_on_quit",
            "updates_observe_restart",
            "updates_open_staged_installer",
            "user_browser_agent",
            "user_browser_close_tab",
            "user_browser_create_tab",
            "user_browser_eval_script",
            "user_browser_navigate_tab",
            "user_browser_traverse_history",
            "user_browser_set_tab_bounds",
            "user_browser_set_tab_visibility",
            "voice_synthesis_list_voices",
            "voice_synthesis_speak",
            "window_close",
            // Lot E — E5 (Q87): the Studio's answer to a held close.
            "window_close_gate",
            "window_material_set",
            "window_minimize",
            // The Studio page's heartbeat (window::page_watchdog).
            "window_page_heartbeat",
            "window_toggle_maximize",
        ]),
    ))
    .expect("failed to build the Codevalanche Tauri manifest")
}
