//! The menu and the shell's own boot documents stay consistent across the surviving surfaces.
//!
//! This used to read `desktop/electron/application-menu.cjs` and `main.cjs` and
//! diff them against the Tauri side. The 2026-08-30 cutover deleted those, so the
//! Electron menu is gone as a second party. What remains are the LIVING menu
//! surfaces:
//!
//!   * the Rust native menu (`application_menu_template`), read at RUNTIME as
//!     typed structs — no source parsing;
//!   * the renderer's HTML titlebar menu
//!     (`app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx`), which is
//!     what a Windows user sees since the native menu bar was dropped there; and
//!   * the renderer keymap (`lib/ui/keyboard-shortcut-catalog.ts`), which owns the
//!     rebindable accelerators.
//!
//! These tests pin the CONSISTENCY between them — a native menu action the
//! renderer cannot dispatch, an accelerator that drifted from the keymap, a
//! shared item labelled two different ways. They deliberately DO NOT assert the
//! surfaces are identical: `about` and `check-for-updates` are handled inside the
//! titlebar and never reach the native template, and `reload-browser-page` /
//! `toggle-file-tree` are native/shortcut-only — those are intended differences,
//! not drift.
//!
//! Renderer literals are extracted by quoted-literal scanning, the same posture
//! the old `.cjs` reader took, so a reformat that changed nothing about the
//! contract does not break the test.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use codevalanche_desktop_shell::menu::{
    application_menu_template, DesktopRendererAction, MenuAction, PredefinedRole, ShellAction,
};
use codevalanche_desktop_shell::proxy::{SERVICE_RESTART_PATH, SERVICE_STOPPED_DOCUMENT};
use codevalanche_desktop_shell::window::{
    chrome_background_for_theme, BootStage, STUDIO_FATAL_DOCUMENT, STUDIO_SKELETON_DOCUMENT,
};

/// A repository-relative source file, read for the renderer-side expectations.
fn read_repo_file(relative: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join(relative);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
}

const TITLEBAR: &str = "app/studio/_components/CodevalancheStudioDesktopTitleBar.tsx";
const KEYMAP: &str = "lib/ui/keyboard-shortcut-catalog.ts";
const DESKTOP_MENU_KEYS: &str = "lib/ui/keyboard-desktop-menu.ts";

/// The shell's own documents, which is what the splash pins below now read.
///
/// THE SPLASH IS GONE (boot 4: with it, the Studio's first frame landed at a
/// median 493 ms cold; without it, 263 ms — the splash's own webview was
/// 230 ms of main-thread work in front of the window). What was worth pinning
/// about it was never the card: it was that a document the shell shows during
/// a boot must reach nothing off the machine, must carry an exact CSP, and must
/// paint without a round trip. Those two documents inherited the job, so they
/// inherited the tests rather than losing them.
fn shell_document_path(document: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("shell-assets")
        .join(document)
}

/// Every document the shell can put on screen by itself, by name.
///
/// The third one joined on 2026-09-21 with the owner's decision that a spent
/// restart budget leaves the application OPEN: the loopback proxy answers a
/// navigation with `studio-service-stopped.html` while nothing is listening
/// behind it. It is served rather than navigated to, so it never touches the
/// navigation policy — but it is shown at the same kind of moment as the fatal
/// document, with the local runtime already gone, so it inherits the same two
/// rules: reach nothing off the machine, and run nothing.
const SHELL_DOCUMENTS: &[&str] = &[
    STUDIO_SKELETON_DOCUMENT,
    STUDIO_FATAL_DOCUMENT,
    SERVICE_STOPPED_DOCUMENT,
];

/// The quoted string immediately after `prefix` on one line, if present.
fn quoted_after(line: &str, prefix: &str) -> Option<String> {
    let start = line.find(prefix)? + prefix.len();
    let rest = &line[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_owned())
}

/// The renderer's `CodevalancheStudioDesktopMenuAction` union members — every
/// action the Studio can dispatch.
fn renderer_action_union() -> BTreeSet<String> {
    let source = read_repo_file(TITLEBAR);
    let start = source
        .find("export type CodevalancheStudioDesktopMenuAction")
        .expect("the action union type is declared");
    // The union runs to the first blank line after the declaration.
    let block_end = source[start..]
        .find("\n\n")
        .map(|offset| start + offset)
        .unwrap_or(source.len());
    let block = &source[start..block_end];
    let mut members = BTreeSet::new();
    let mut rest = block;
    while let Some(open) = rest.find('"') {
        let after = &rest[open + 1..];
        let Some(close) = after.find('"') else { break };
        members.insert(after[..close].to_owned());
        rest = &after[close + 1..];
    }
    assert!(members.len() >= 15, "the union parser lost the declaration");
    members
}

/// The name an action travels under, read from the frame the shell sends.
fn sent_name(action: DesktopRendererAction) -> String {
    let frame = serde_json::to_value(action).expect("a menu action serialises");
    frame.as_str().expect("a menu action is one word").to_owned()
}

/// `action -> label` for every item in the HTML titlebar menu groups.
fn titlebar_action_labels() -> BTreeMap<String, String> {
    let source = read_repo_file(TITLEBAR);
    let mut map = BTreeMap::new();
    for line in source.lines() {
        if let (Some(label), Some(action)) = (
            quoted_after(line, "label: \""),
            quoted_after(line, "action: \""),
        ) {
            map.insert(action, label);
        }
    }
    assert!(
        map.len() >= 8,
        "the titlebar parser found too few menu items"
    );
    map
}

/// The rows of ONE titlebar menu group, in the order the group table lists them.
///
/// Same quoted-literal posture as `titlebar_action_labels`, with the two shapes
/// the table uses told apart by the line they sit on: a group header carries a
/// bare `label: "…"`, an item row carries `label: "…"` and `action: "…"`
/// together, and a separator carries `kind: "separator"`. Separators are
/// reported as `--` so a test can pin where they fall, which is the half
/// `titlebar_action_labels` throws away.
fn titlebar_group_rows(group: &str) -> Vec<String> {
    let source = read_repo_file(TITLEBAR);
    let mut rows = Vec::new();
    let mut inside = false;
    for line in source.lines() {
        let item = line.contains("kind: \"item\"");
        let label = quoted_after(line, "label: \"");
        if !item {
            if let Some(header) = label {
                // A group header ends the previous group and may open this one.
                inside = header == group;
                continue;
            }
            if inside && line.contains("kind: \"separator\"") {
                rows.push("--".to_owned());
            }
            continue;
        }
        if inside {
            if let Some(label) = label {
                rows.push(label);
            }
        }
    }
    assert!(
        !rows.is_empty(),
        "the titlebar has no {group} group, or its rows moved off one line each"
    );
    rows
}

/// `row_id -> shipped accelerator` from the keymap's `desktop-menu` provenance.
///
/// Read each native menu row's canonical chord from the TypeScript registry.
/// Bound the scan at the next row so a missing chord cannot borrow its neighbor.
fn keymap_menu_accelerators() -> BTreeMap<String, String> {
    let source = read_repo_file(KEYMAP);
    let mut map = BTreeMap::new();
    let mut cursor = 0;
    while let Some(offset) = source[cursor..].find("id: \"menu-") {
        let id_start = cursor + offset + "id: \"".len();
        let Some(rel_end) = source[id_start..].find('"') else {
            break;
        };
        let row = source[id_start..id_start + rel_end].to_owned();
        let after = id_start + rel_end;
        let next_row = source[after..]
            .find("id: \"menu-")
            .map(|position| after + position)
            .unwrap_or(source.len());
        let window = &source[after..next_row];
        // Read the canonical chord rather than the old duplicated provenance
        // string. The Rust projection is generated from this same row.
        if let Some(start) = window.find("chords: [chord(") {
            let args = &window[start + "chords: [chord(".len()..];
            let end = args.find(')').expect("a menu chord has a closing parenthesis");
            let tokens: Vec<&str> = args[..end]
                .split('"')
                .enumerate()
                .filter_map(|(index, value)| (index % 2 == 1).then_some(value))
                .collect();
            if let Some((key, modifiers)) = tokens.split_first() {
                let mut parts: Vec<&str> = modifiers.iter().map(|modifier| match *modifier {
                    "mod" => "CmdOrCtrl",
                    "ctrl" => "Ctrl",
                    "alt" => "Alt",
                    "shift" => "Shift",
                    other => panic!("unknown keyboard modifier {other}"),
                }).collect();
                parts.push(key);
                map.insert(row, parts.join("+"));
            }
        }
        cursor = after;
    }
    assert!(
        map.len() >= 15,
        "the keymap parser found too few desktop-menu rows"
    );
    map
}

#[test]
fn every_native_menu_action_is_one_the_renderer_can_dispatch() {
    // The native menu (macOS) fires renderer actions; the union is what the Studio
    // knows how to handle. A native item firing an unknown action is a dead menu
    // entry. The reverse is allowed: `about` / `check-for-updates` are handled in
    // the titlebar itself and never reach the native template.
    let union = renderer_action_union();
    let mut orphans = Vec::new();
    for section in application_menu_template("macos") {
        for item in section.items {
            if let MenuAction::Renderer(action) = item.action {
                let action = sent_name(action);
                if !union.contains(&action) {
                    orphans.push(action);
                }
            }
        }
    }
    assert!(
        orphans.is_empty(),
        "native menu actions the renderer cannot dispatch: {orphans:?}"
    );
}

#[test]
fn every_shipped_accelerator_matches_the_keymap_provenance() {
    // Compare the compiled generated projection with the canonical TS chords.
    // shortcuts:check also refuses a stale projection before the Node suite.
    let keymap = keymap_menu_accelerators();
    let mut mismatches = Vec::new();
    let mut checked = 0;
    for section in application_menu_template("windows") {
        for item in section.items {
            if let (Some(row), Some(accelerator)) = (item.row_id, item.shipped_accelerator) {
                checked += 1;
                match keymap.get(row) {
                    Some(recorded) if recorded == accelerator => {}
                    Some(recorded) => mismatches.push(format!(
                        "{row}: template ships {accelerator}, keymap records {recorded}"
                    )),
                    None => mismatches.push(format!("{row}: absent from {KEYMAP}")),
                }
            }
        }
    }
    assert!(
        checked >= 15,
        "too few rebindable rows exercised: {checked}"
    );
    assert!(
        mismatches.is_empty(),
        "accelerator drift between the native menu and the keymap:\n{}",
        mismatches.join("\n")
    );
}

#[test]
fn a_menu_item_on_both_surfaces_carries_the_same_label() {
    // A user on macOS (native menu) and on Windows (HTML titlebar) must see the
    // same item labelled the same way. Only SHARED actions are compared, so an
    // item that lives on one surface only is not a mismatch.
    let titlebar = titlebar_action_labels();
    let mut mismatches = Vec::new();
    let mut shared = 0;
    for section in application_menu_template("windows") {
        for item in section.items {
            if let MenuAction::Renderer(action) = item.action {
                let action = sent_name(action);
                if let Some(titlebar_label) = titlebar.get(&action) {
                    shared += 1;
                    if titlebar_label != item.label {
                        mismatches.push(format!(
                            "{action}: native '{}' vs titlebar '{titlebar_label}'",
                            item.label
                        ));
                    }
                }
            }
        }
    }
    assert!(
        shared >= 8,
        "too few shared menu items to be meaningful: {shared}"
    );
    assert!(
        mismatches.is_empty(),
        "the same menu item is labelled two ways:\n{}",
        mismatches.join("\n")
    );
}

/// H92: the Windows template has a way OUT of the application, and it is not
/// muda's predefined quit role.
///
/// The defect the integrator verified on the installed 0.2.7763 was that File
/// offered New Chat / Open Folder / Settings and nothing else, so the caption X
/// was the only way to close the app. The cause is in `src/lib.rs` — the native
/// menu is installed on macOS only, and the surface a Windows user sees is the
/// HTML titlebar — but the template had a second defect waiting behind it: the
/// exit row was `PredefinedRole::Quit`, and muda answers that on Windows with
/// `PostQuitMessage(0)` (muda 0.19.3 `src/platform_impl/windows/mod.rs:1223`),
/// which ends tao's message loop without ever sending `WM_CLOSE`
/// (tao 0.35.3 `src/platform_impl/windows/event_loop.rs:256`). The shell's
/// orderly teardown hangs off `CloseRequested` and `Destroyed`, so the row
/// would have skipped it. It is a shell action now, and it closes the window.
#[test]
fn the_windows_file_menu_ends_in_an_exit_that_takes_the_orderly_path() {
    let file = application_menu_template("windows")
        .into_iter()
        .find(|section| section.label == "File")
        .expect("the Windows template has a File menu");

    let order: Vec<&str> = file.items.iter().map(|item| item.id).collect();
    let settings = order
        .iter()
        .position(|id| *id == "menu-settings")
        .expect("File keeps the settings item");
    let separator = order
        .iter()
        .position(|id| *id == "file-sep-2")
        .expect("File keeps the separator after settings");
    let exit = order
        .iter()
        .position(|id| *id == "menu-exit")
        .expect("File must offer a way out of the application");
    assert!(
        settings < separator && separator < exit,
        "Exit must come after the settings item and its separator: {order:?}"
    );
    assert_eq!(exit, order.len() - 1, "Exit is the last row of File");

    let item = &file.items[exit];
    assert_eq!(item.label, "Exit");
    assert_eq!(item.shipped_accelerator, Some("Alt+F4"));
    assert_eq!(
        item.action,
        MenuAction::Shell(ShellAction::ExitApplication),
        "Exit must run the shell's own close, not a predefined role"
    );
    assert_eq!(item.predefined, None);

    // And no row anywhere in the Windows template routes through the
    // predefined quit role, which is the thing that would skip the teardown.
    for section in application_menu_template("windows") {
        for item in section.items {
            assert_ne!(
                item.predefined,
                Some(PredefinedRole::Quit),
                "{} would post WM_QUIT and skip the orderly close",
                item.id
            );
        }
    }
}

/// H92, THE OTHER HALF: the surface a Windows user can actually reach.
///
/// The test above pins the Rust template, which on Windows is installed
/// nowhere — `src/lib.rs` sets the native menu on macOS only (owner decision:
/// one row of chrome, not two). What a Windows user opens is the HTML titlebar,
/// so an Exit that exists only in the template is an Exit nobody can click.
/// This pins the same row on the surface that ships it, in the same place: last
/// in File, behind its own separator, after Settings.
///
/// The label is compared against the template's rather than asserted twice.
/// `a_menu_item_on_both_surfaces_carries_the_same_label` cannot cover this row —
/// it compares `MenuAction::Renderer` items, and Exit is a shell action on both
/// surfaces — so without this the two spellings could drift.
///
/// The Help group is pinned exactly by its own test below, which landed with
/// the route that row was waiting for; the loose check kept here is the cheap
/// guard that none of the three original rows leaves while File is being read.
#[test]
fn the_titlebar_file_group_ends_in_the_same_exit_row_the_template_ships() {
    let file = titlebar_group_rows("File");
    assert_eq!(
        file,
        vec!["New Chat", "Open Folder", "--", "Settings", "--", "Exit"],
        "the titlebar's File group must end in a separator and Exit"
    );

    let exit = application_menu_template("windows")
        .into_iter()
        .find(|section| section.label == "File")
        .expect("the Windows template has a File menu")
        .items
        .into_iter()
        .find(|item| item.id == "menu-exit")
        .expect("the Windows template carries the exit row");
    assert_eq!(
        Some(exit.label),
        file.last().map(String::as_str),
        "the same row is spelled two ways on the two surfaces"
    );

    let help = titlebar_group_rows("Help");
    for row in ["Provide Feedback", "Check for Updates", "About Codevalanche"] {
        assert!(
            help.iter().any(|item| item == row),
            "the titlebar's Help group lost {row}: {help:?}"
        );
    }
}

/// H92's other half: the row `studio-service-stopped.html` sends the user to
/// now exists on the surface a Windows user actually sees.
///
/// Owner decision 2026-09-21 (approved): a spent restart budget leaves the
/// application OPEN, and the served page says "Restart it from
/// Help ▸ Restart Sidecar, or close and reopen the app." The native template
/// has carried `help-restart-sidecar` since lane T, but on Windows the template
/// is installed nowhere (`src/lib.rs`: `if cfg!(target_os = "macos")`) and the
/// HTML titlebar IS the menu — so the document named a row a Windows user could
/// not find. The shell now registers `sidecar_request_restart`, which runs
/// `menu::restart_sidecar` (the function `ShellAction::RestartSidecar` runs),
/// and the titlebar carries the row.
///
/// Three things are pinned together because separating them is how the promise
/// and the affordance drifted apart in the first place: the titlebar's exact
/// Help order, the LABEL compared against the template's rather than asserted
/// twice (`a_menu_item_on_both_surfaces_carries_the_same_label` cannot cover it
/// — it compares `MenuAction::Renderer` rows and this is a shell action on both
/// surfaces), and the document that names the row.
#[test]
fn the_titlebar_help_group_carries_the_restart_row_the_template_and_the_document_name() {
    let help = titlebar_group_rows("Help");
    assert_eq!(
        help,
        vec![
            "Keyboard Shortcuts",
            "Provide Feedback",
            "Check for Updates",
            "Restart Sidecar",
            "--",
            "About Codevalanche",
        ],
        "the titlebar's Help group must offer the restart between updates and about"
    );

    let restart = application_menu_template("windows")
        .into_iter()
        .find(|section| section.label == "Help")
        .expect("the Windows template has a Help menu")
        .items
        .into_iter()
        .find(|item| item.id == "help-restart-sidecar")
        .expect("the Windows template carries the restart row");
    assert_eq!(
        restart.action,
        MenuAction::Shell(ShellAction::RestartSidecar),
        "the template row must still be the shell action the command reuses"
    );
    assert_eq!(
        Some(restart.label),
        help.get(3).map(String::as_str),
        "the same row is spelled two ways on the two surfaces"
    );
    assert!(
        restart.shipped_accelerator.is_none() && restart.row_id.is_none(),
        "a recovery affordance ships no chord and owns no rebindable row"
    );

    // The renderer dispatches it, and it is a member of the action union the
    // Studio knows — a row whose action nothing handles is a dead row.
    let titlebar = titlebar_action_labels();
    assert_eq!(
        titlebar.get("restart-sidecar").map(String::as_str),
        Some("Restart Sidecar")
    );
    assert!(renderer_action_union().contains("restart-sidecar"));

    // And the document that sends the user here still names this row.
    let stopped = std::fs::read_to_string(shell_document_path(SERVICE_STOPPED_DOCUMENT))
        .expect("the service-stopped document");
    assert!(
        stopped.contains("Restart Sidecar"),
        "the page that promises the row stopped naming it"
    );

    // ADDED 2026-09-21, SECOND ROUND. The row is not the page's ONLY way out
    // any more, and it could not be: the navigation that puts this page on
    // screen replaces the titlebar with it, so on Windows the row named above
    // is not on screen at the moment the page names it. The page carries its
    // own control to the path the shell answers itself, and the row stays as
    // the other way of doing the same thing.
    assert!(
        stopped.contains(&format!("href=\"{SERVICE_RESTART_PATH}\"")),
        "the page must carry its own control as well as naming the row"
    );
}

#[test]
fn the_top_level_menus_keep_their_order() {
    let template: Vec<&str> = application_menu_template("windows")
        .iter()
        .map(|section| section.label)
        .collect();
    assert_eq!(template, vec!["File", "Edit", "View", "Window", "Help"]);
}

#[test]
fn the_shell_ships_the_documents_it_can_show_by_itself() {
    for document in SHELL_DOCUMENTS {
        let body = std::fs::read_to_string(shell_document_path(document))
            .unwrap_or_else(|error| panic!("{document} unreadable: {error}"));
        assert!(
            body.len() > 1_000,
            "{document} is suspiciously small ({} bytes)",
            body.len()
        );
        assert!(
            body.contains("<!DOCTYPE html"),
            "{document} is not an HTML document"
        );
        assert!(
            body.contains("Codevalanche"),
            "{document} no longer identifies the product"
        );
    }
}

/// THE THIRD END OF THE BOOT SWAP: the Studio itself. Its first frame is the
/// boot cover, painted `var(--ui-bg-page)`, i.e. the two tokens below; the
/// window module pins the skeleton to the native chrome. The shell used to
/// paint an older navy, so a launch went navy, then the Studio's near-black.
/// Read from the Studio's own stylesheet so neither side can drift alone.
#[test]
fn the_native_chrome_is_the_studios_own_page_background_in_both_themes() {
    let css = read_repo_file("app/globals.css");
    let declared = |property: &str| -> String {
        let prefix = format!("{property}:");
        css.lines()
            .find_map(|line| line.trim().strip_prefix(prefix.as_str()))
            .map(|value| value.trim().trim_end_matches(';').trim().to_ascii_lowercase())
            .unwrap_or_else(|| panic!("app/globals.css no longer declares {property}"))
    };
    for page in [
        "--ui-bg-page: var(--codevalanche-light-background);",
        "--ui-bg-page: var(--codevalanche-dark-background);",
    ] {
        assert!(css.contains(page), "the Studio's page background is no longer {page:?}");
    }
    for (theme, token) in [
        (Some(tauri::Theme::Dark), "--codevalanche-dark-background"),
        (Some(tauri::Theme::Light), "--codevalanche-light-background"),
        (None, "--codevalanche-dark-background"),
    ] {
        assert_eq!(
            chrome_background_for_theme(theme),
            declared(token),
            "the native chrome for {theme:?} must be the Studio's {token}"
        );
    }
}

#[test]
fn the_boot_stages_are_the_ones_the_shell_reports() {
    // These lived in main.cjs, then on the splash card, and now in `main.log`
    // (`BootStage::status`, logged on change by `run`). Pinned against the LIVE
    // API rather than source text, so a reworded phase fails here instead of
    // drifting from what the log actually says.
    //
    // "Loading workspace", "Ready" and "Preparing Codevalanche" went with the
    // splash. The first two were produced by the card's own tickers; the third
    // was reported by `run` the moment the splash existed, which is the moment
    // `boot.main.start` already marks in the boot timeline. Every phase left is
    // one the BOOTSTRAP reports, which is what makes the list checkable.
    let shown: BTreeSet<String> = [
        BootStage::StartingRuntime,
        BootStage::WaitingForRuntime { elapsed_ms: 6_000 },
        BootStage::OpeningWorkspace,
        BootStage::RuntimeFailed,
    ]
    .into_iter()
    .map(|stage| stage.status())
    .collect();
    for status in [
        "Starting local runtime",
        "Opening workspace",
        "Runtime failed to start",
    ] {
        assert!(
            shown.contains(status),
            "the shell no longer reports the phase {status:?}"
        );
    }
    // The wait and the spawn share one name on purpose: nothing changed for the
    // user between them, and the shell logs a phase only when the name changes,
    // which is what keeps a 200 ms poll out of the log.
    assert_eq!(
        BootStage::StartingRuntime.status(),
        BootStage::WaitingForRuntime { elapsed_ms: 6_000 }.status()
    );
}

/// These are PACKAGED assets in an app that may have no network at all.
///
/// The 2026-08-29 splash carried a render-blocking `<link>` to
/// fonts.googleapis.com, so the first painted frame of the product waited on
/// DNS, TCP and TLS to a third party — and on a machine with no route, on that
/// attempt timing out. The splash is gone and the constraint outlived it: the
/// skeleton IS the first painted frame now, and the fatal document is shown
/// while the process has four seconds left and the proxy is already down.
/// Neither may reach off the machine.
fn shell_document_network_offender(source: &str) -> Option<String> {
    let lower = source.to_ascii_lowercase();
    if lower.contains("://") {
        return Some("hierarchical scheme".to_owned());
    }
    if has_protocol_relative_token(&lower) {
        return Some("protocol-relative URL".to_owned());
    }
    if has_opaque_scheme_token(&lower) {
        return Some("opaque URL scheme".to_owned());
    }
    for directive in ["@import", "@font-face"] {
        if lower.contains(directive) {
            return Some(directive.to_owned());
        }
    }
    for element in [
        "base", "link", "iframe", "object", "embed", "img", "audio", "video", "source", "track",
    ] {
        if has_element(&lower, element) {
            return Some(format!("<{element}>"));
        }
    }
    for attribute in [
        "src",
        "srcset",
        "href",
        "xlink:href",
        "action",
        "formaction",
        "poster",
        "data",
        "cite",
        "background",
        "manifest",
        "ping",
        "xmlns",
    ] {
        if has_attribute(&lower, attribute) {
            return Some(format!("{attribute} attribute"));
        }
    }
    if has_element(&lower, "meta") && lower.contains("http-equiv") && lower.contains("refresh") {
        return Some("meta refresh".to_owned());
    }

    let mut rest = lower.as_str();
    while let Some(offset) = rest.find("url(") {
        let after = &rest[offset + 4..];
        let Some(close) = after.find(')') else {
            return Some("unterminated CSS url()".to_owned());
        };
        let value = after[..close].trim().trim_matches(['\'', '"']).trim();
        if !value.starts_with('#') {
            return Some("CSS url()".to_owned());
        }
        rest = &after[close + 1..];
    }
    None
}

fn has_element(source: &str, name: &str) -> bool {
    let needle = format!("<{name}");
    source.match_indices(&needle).any(|(offset, _)| {
        source
            .as_bytes()
            .get(offset + needle.len())
            .is_none_or(|byte| byte.is_ascii_whitespace() || matches!(*byte, b'>' | b'/'))
    })
}

fn has_attribute(source: &str, name: &str) -> bool {
    source.match_indices(name).any(|(offset, _)| {
        let bytes = source.as_bytes();
        let before = offset.checked_sub(1).and_then(|index| bytes.get(index));
        if before
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-' | b':'))
        {
            return false;
        }
        let mut cursor = offset + name.len();
        if bytes
            .get(cursor)
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-' | b':'))
        {
            return false;
        }
        while bytes.get(cursor).is_some_and(u8::is_ascii_whitespace) {
            cursor += 1;
        }
        bytes.get(cursor) == Some(&b'=')
    })
}

fn has_protocol_relative_token(source: &str) -> bool {
    source.match_indices("//").any(|(offset, _)| {
        source
            .as_bytes()
            .get(offset + 2)
            .is_some_and(|byte| !byte.is_ascii_whitespace())
    })
}

fn has_opaque_scheme_token(source: &str) -> bool {
    let bytes = source.as_bytes();
    let mut cursor = 0_usize;
    while cursor < bytes.len() {
        if !bytes[cursor].is_ascii_alphabetic()
            || cursor
                .checked_sub(1)
                .and_then(|index| bytes.get(index))
                .is_some_and(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-' | b'.')
                })
        {
            cursor += 1;
            continue;
        }
        let start = cursor;
        cursor += 1;
        while bytes
            .get(cursor)
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'+' | b'-' | b'.'))
        {
            cursor += 1;
        }
        if cursor > start && bytes.get(cursor) == Some(&b':') {
            let scheme = &source[start..cursor];
            let next = bytes.get(cursor + 1);
            // A source-location note such as `index.html:57` is not a URI. A
            // dotted generic scheme with a nonnumeric payload is still denied.
            if scheme.contains('.') && next.is_some_and(u8::is_ascii_digit) {
                cursor += 1;
                continue;
            }
            if next.is_some_and(|byte| !byte.is_ascii_whitespace() && *byte != b':') {
                return true;
            }
        }
    }
    false
}

/// The service-stopped page's one control, lifted out of the document before
/// the scan above reads it — and pinned, by hand, to be narrower than the ban
/// it replaces.
///
/// EXTENDED 2026-09-21, SECOND ROUND. The page gained an anchor, and the scan
/// treats `href=` as a URL-bearing surface because for the other two documents
/// it always is. The rule the scan protects is THESE DOCUMENTS REACH NOTHING
/// OFF THIS MACHINE, and an anchor to a relative path on the shell's own
/// listener reaches nothing at all until a person clicks it. So instead of
/// teaching the scanner an exception — which would have weakened it for the
/// skeleton and the fatal document too, and would have changed what
/// `hostile_url_bearing_document_mutations_are_all_rejected` proves — the one
/// attribute is removed here, after being checked to be exactly what it claims
/// to be, and the UNCHANGED scanner runs over everything that is left.
fn strip_the_one_permitted_control(document: &str, body: &str) -> String {
    if document != SERVICE_STOPPED_DOCUMENT {
        return body.to_owned();
    }
    let attribute = format!("href=\"{SERVICE_RESTART_PATH}\"");
    assert_eq!(
        body.matches("href=").count(),
        1,
        "{document} may carry exactly one control"
    );
    assert_eq!(
        body.matches(attribute.as_str()).count(),
        1,
        "{document}'s control must point at the path the shell answers itself"
    );
    // Relative, same-origin, and unable to become anything else: no scheme, no
    // host, not even protocol-relative.
    assert!(SERVICE_RESTART_PATH.starts_with('/'));
    assert!(!SERVICE_RESTART_PATH.starts_with("//"));
    assert!(!SERVICE_RESTART_PATH.contains(':'));
    assert!(!SERVICE_RESTART_PATH.contains('.'));
    body.replace(attribute.as_str(), "")
}

#[test]
fn the_shell_documents_fetch_nothing_from_the_network() {
    for document in SHELL_DOCUMENTS {
        let body = std::fs::read_to_string(shell_document_path(document))
            .unwrap_or_else(|error| panic!("{document} unreadable: {error}"));
        let scanned = strip_the_one_permitted_control(document, &body);
        assert_eq!(
            shell_document_network_offender(&scanned),
            None,
            "{document} contains a URL-bearing surface"
        );
    }
}

#[test]
fn hostile_url_bearing_document_mutations_are_all_rejected() {
    let corpus = [
        ("protocol-relative", r#"//cdn.example.invalid/a.js"#),
        ("generic hierarchical scheme", r#"custom://payload"#),
        ("generic opaque scheme", r#"custom:payload"#),
        ("css url", r#"body { background: url(asset.png); }"#),
        ("css import", r#"@import 'theme.css';"#),
        ("source attribute", r#"<img src='asset.png'>"#),
        ("href attribute", r#"<a href='/elsewhere'>x</a>"#),
        ("form action", r#"<form action='/submit'>"#),
        ("poster attribute", r#"<video poster='frame.png'>"#),
        ("script source", r#"<script src='boot.js'></script>"#),
        ("link element", r#"<link rel='stylesheet'>"#),
        ("iframe element", r#"<iframe></iframe>"#),
        ("object data", r#"<object data='asset.bin'></object>"#),
        ("embed element", r#"<embed>"#),
        ("audio source", r#"<audio src='tone.wav'></audio>"#),
        ("video source", r#"<video src='clip.mp4'></video>"#),
        ("source element", r#"<source srcset='clip.webp'>"#),
        ("xml namespace", r#"<svg xmlns='urn:external-namespace'>"#),
        (
            "meta refresh",
            r#"<meta http-equiv='refresh' content='0; url=/elsewhere'>"#,
        ),
    ];

    for (name, mutation) in corpus {
        assert!(
            shell_document_network_offender(mutation).is_some(),
            "the document gate admitted hostile mutation {name}: {mutation}"
        );
    }

    for inline in [
        r#"<script>window.setProgress = function () {};</script>"#,
        r#"<svg><defs><linearGradient id='g'/></defs><path fill='url(#g)'/></svg>"#,
    ] {
        assert_eq!(
            shell_document_network_offender(inline),
            None,
            "the gate rejected self-contained inline source: {inline}"
        );
    }
}

/// The exact policy, on both documents, and it is STRICTER than the splash's.
///
/// The splash allowed `script-src 'unsafe-inline'` because it had a script: it
/// drove its own clock and its own progress bar. Neither surviving document runs
/// anything at all, so both say `script-src 'none'` — which is the difference
/// between "this document cannot fetch" and "this document cannot act", and the
/// second one is what makes a first frame that carries the Studio's window label
/// safe to leave on screen for four seconds while a boot fails behind it.
#[test]
fn the_shell_documents_carry_their_exact_script_free_csp() {
    const EXPECTED: &str = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; font-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; manifest-src 'none'";
    for document in SHELL_DOCUMENTS {
        let body = std::fs::read_to_string(shell_document_path(document))
            .unwrap_or_else(|error| panic!("{document} unreadable: {error}"));
        assert!(
            body.contains(&format!(
                r#"<meta http-equiv="Content-Security-Policy" content="{EXPECTED}">"#
            )),
            "{document} does not carry the exact document-scoped CSP"
        );
        assert!(
            !body.contains("<script"),
            "{document} declares script-src 'none' and then carries a script"
        );
    }
}

/// THE POLICY, IN A REAL ENGINE, UNDER ATTACK.
///
/// The static pin above proves the meta tag is present and exact. This proves
/// the engine ACTS on it: two hostile inline scripts are appended to each
/// document, served over HTTP, and neither may execute — checked by their own
/// side effects rather than by trusting the absence of a network request, and
/// backed by the engine's own refusal reports (zero reported refusals is a
/// failure here, not a pass).
///
/// It used to run against `splash.html`, which allowed `script-src
/// 'unsafe-inline'` because it drove its own progress bar, so all it could ask
/// was whether `connect-src` stopped a running script from reaching out. Both
/// surviving documents run nothing, so the question became "can a script run at
/// all", which is the one that matters for two documents loaded into the window
/// that wears the Studio's label.
#[cfg(windows)]
#[test]
fn the_shell_documents_let_no_injected_script_run_in_a_real_engine() {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("shell_document_csp_runtime.mjs");
    let mut command = std::process::Command::new("node");
    command.arg(script);
    for document in SHELL_DOCUMENTS {
        command.arg(shell_document_path(document));
    }
    let output = command
        .current_dir(repo)
        .output()
        .expect("run the shell-document CSP browser probe");
    assert!(
        output.status.success(),
        "shell-document CSP browser probe failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

// RETIRED WITH THE SPLASH, 2026-09-03.
//
// `splash_navigation_and_popup_policy_keep_the_original_document_off_network`
// and `the_release_wry_splash_denies_composed_navigation_and_popups` both drove
// an inline script inside the splash document to open a popup and navigate away,
// and asserted the shell's navigation policy denied both. Their subject cannot
// exist any more: the two documents that replaced the splash declare
// `script-src 'none'`, so there is no script to compose the navigation with —
// which the probe above proves in the same engine, and which is a stronger
// statement than "the navigation was denied".
//
// What the navigation POLICY does is now tested directly and more tightly than
// those probes managed: `StudioSkeletonGate` and `StudioFatalGate` each admit
// their one document exactly once and refuse seven near-miss URLs apiece, the
// proxy-origin clause refuses every origin until the runtime binds one, and
// `tests/live_registration.rs` proves that a document on the shell's own origin
// reaches no DesktopHost command even with the runtime capability installed.

// RETIRED in the 2026-08-30 cutover. `the_menu_action_channel_name_is_the_one_
// the_renderer_subscribes_to` read the Electron preload (deleted) to confirm the
// `onMenuAction` channel name. On Windows the native menu bar was dropped and the
// renderer no longer relies on that shell event, so the pin has no surviving
// subject. The bridge's own channel names are covered by `bridge_parity`'s
// `every_wired_command_and_channel_is_reachable_from_the_bridge`.

/// The renderer's desktop-menu keyboard door runs what the native item runs.
///
/// On Windows no native menu is built (`src/lib.rs`), so the "Desktop app"
/// shortcut rows are answered by `lib/ui/keyboard-desktop-menu.ts`, whose route
/// table maps each keymap row to a Studio action or to a shell action run
/// through `menu_run_shell_action`. That table is a third copy of the
/// template's `row_id -> action` pairs, and this test is what keeps it one:
/// every rebindable row of the template is in the table with the same action,
/// shell rows route by their own menu id, and the table names nothing else.
#[test]
fn the_keyboard_door_routes_every_rebindable_row_to_the_native_items_action() {
    let source = read_repo_file(DESKTOP_MENU_KEYS);
    let mut routes = BTreeMap::new();
    for line in source.lines() {
        let line = line.trim();
        let Some(row) = quoted_after(line, "\"") else {
            continue;
        };
        if !row.starts_with("menu-") || !line.starts_with('"') {
            continue;
        }
        let route = if let Some(action) = quoted_after(line, "studioRoute(\"") {
            format!("studio:{action}")
        } else if let Some(menu_id) = quoted_after(line, "shellRoute(\"") {
            format!("shell:{menu_id}")
        } else {
            continue;
        };
        routes.insert(row, route);
    }
    assert!(routes.len() >= 15, "the route table parser lost the table");

    for platform in ["windows", "macos"] {
        let mut expected = BTreeMap::new();
        for section in application_menu_template(platform) {
            for item in section.items {
                let Some(row) = item.row_id else { continue };
                let route = match item.action {
                    MenuAction::Renderer(action) => format!("studio:{}", sent_name(action)),
                    MenuAction::Shell(_) => format!("shell:{}", item.id),
                    MenuAction::Native => panic!("{row} is a rebindable row on a native role"),
                };
                expected.insert(row.to_owned(), route);
            }
        }
        assert_eq!(
            routes, expected,
            "{platform}: the keyboard door and the native menu run different actions"
        );
    }
}
