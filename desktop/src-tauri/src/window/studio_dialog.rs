//! Lot E — E5 (Q90): every native dialog the shell opens is owned by the
//! Studio window.
//!
//! ## What the person saw (installed 0.2.7821, 25 Sep 2026)
//!
//! Projects ▸ + ("Open Local Workspace") opened its folder picker at the
//! screen's top-left corner, (0,0)-(960,540). Win32 showed `owner=0`, and the
//! Studio window stayed enabled: the picker was not modal and could fall behind
//! the window. Three dialogs were built from `app.dialog()` with no parent —
//! the workspace folder picker (`workspace_selection`), "Start a terminal?"
//! (`pty_approval`, the terminal's own security question: hidden behind the
//! window, the person sees a terminal that never opens — removed altogether
//! on 7 Oct 2026 by owner decision, see `pty_plan`) and the transcript
//! export save dialog (`pty_transcript_export`, removed with the terminal's
//! bottom panel on 12 Oct 2026). Only the composer's attachment picker had an
//! owner (lot D, D1, `attachment_selection`).
//!
//! ## What happens now
//!
//! Each of them is owned by the Studio window (`main-studio`), so it is modal
//! to it. On Windows it runs the way D1's picker runs: on a thread the shell
//! owns ([`super::dialog_centring::show_owned_dialog`]), where D1's hook centres
//! it on the Studio window before it is first shown. When the Studio window
//! cannot be resolved (there is none yet, or it has no native handle), the
//! dialog opens as it did before, with no owner, and `main.log` says why. The
//! action is never refused for it.
//!
//! The rule is held by a walk over the shell's sources (the test below): a
//! native dialog built anywhere in `src/` is given an owner where it is built.

use tauri::{AppHandle, Manager, Runtime};

/// What `main.log` says when a dialog has to open without its owner.
const UNOWNED: &str = "native dialog opened without the Studio window as its owner";

/// The owner a lookup found, or why there is none. `found` is `None` when
/// there is no Studio window, `Some(Err)` when it would not give its native
/// handle.
#[cfg(any(windows, test))]
fn owner_or_reason(found: Option<Result<isize, ()>>) -> Result<isize, &'static str> {
    match found {
        None => Err("studio_window_not_found"),
        Some(Err(())) | Some(Ok(0)) => Err("studio_window_handle_unavailable"),
        Some(Ok(handle)) => Ok(handle),
    }
}

fn record_unowned(dialog: &'static str, reason: &'static str) {
    crate::logging::warn(
        UNOWNED,
        Some(serde_json::json!({ "dialog": dialog, "reason": reason })),
    );
}

/// The Studio window's native handle, as the owner of the dialog `dialog`
/// names. `0` — no owner: the dialog opens as it did before this — when it
/// cannot be resolved, with the reason in `main.log`. Read on the calling
/// (worker) thread and carried to the dialog's thread as a number, as D1 does.
#[cfg(windows)]
pub fn studio_dialog_owner<R: Runtime>(app: &AppHandle<R>, dialog: &'static str) -> isize {
    let found = app
        .get_webview_window(crate::MAIN_STUDIO_LABEL)
        .map(|studio| studio.hwnd().map(|hwnd| hwnd.0 as isize).map_err(|_| ()));
    owner_or_reason(found).unwrap_or_else(|reason| {
        record_unowned(dialog, reason);
        0
    })
}

/// Everywhere else the dialog plugin shows the dialog: the Studio window itself,
/// for its `set_parent` / `parent`. `None` — the dialog opens as it did before —
/// when there is no Studio window, with the reason in `main.log`.
#[cfg(not(windows))]
pub fn studio_dialog_window<R: Runtime>(
    app: &AppHandle<R>,
    dialog: &'static str,
) -> Option<tauri::WebviewWindow<R>> {
    let studio = app.get_webview_window(crate::MAIN_STUDIO_LABEL);
    if studio.is_none() {
        record_unowned(dialog, "studio_window_not_found");
    }
    studio
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    /// What builds a native dialog in this crate: the dialog plugin's
    /// `.dialog()`, and `rfd`'s builders (the Windows path D1 introduced).
    const DIALOG_BUILDERS: &[&str] = &[
        ".dialog()",
        "FileDialog::new(",
        "MessageDialog::new(",
        "AsyncFileDialog::new(",
        "AsyncMessageDialog::new(",
    ];

    /// How a builder is given its owner: `rfd`'s and the plugin's file dialog
    /// `set_parent`, the plugin's message dialog `parent`.
    const GIVES_AN_OWNER: &[&str] = &[".set_parent(", ".parent(&"];

    fn sources(directory: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(directory).expect("read the source tree") {
            let path = entry.expect("a source entry").path();
            if path.is_dir() {
                sources(&path, found);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                found.push(path);
            }
        }
    }

    /// The production part of a source file: comments blanked (a `//` that
    /// starts a comment, not the one in `https://`), and nothing from its
    /// `#[cfg(test)] mod …` on (a single `#[cfg(test)]` item does not end it).
    fn production_lines(text: &str) -> Vec<String> {
        let all: Vec<&str> = text.lines().collect();
        let mut lines = Vec::new();
        for (index, line) in all.iter().enumerate() {
            if line.trim_start().starts_with("#[cfg(test)]") {
                let next = all[index + 1..].iter().find(|candidate| !candidate.trim().is_empty());
                if next.is_some_and(|candidate| {
                    let trimmed = candidate.trim_start();
                    trimmed.starts_with("mod ") || trimmed.starts_with("pub mod ")
                }) {
                    break;
                }
            }
            let mut code = (*line).to_owned();
            let bytes = line.as_bytes();
            for at in 0..bytes.len().saturating_sub(1) {
                if bytes[at] == b'/' && bytes[at + 1] == b'/' && (at == 0 || bytes[at - 1].is_ascii_whitespace()) {
                    code.truncate(at);
                    break;
                }
            }
            lines.push(code);
        }
        lines
    }

    /// Every dialog builder under `root`, with whether it is given an owner
    /// before its function ends: `(file:line, owned)`.
    fn dialog_builders(root: &Path) -> Vec<(String, bool)> {
        let mut files = Vec::new();
        sources(root, &mut files);
        files.sort();
        let mut found = Vec::new();
        for file in files {
            let text = std::fs::read_to_string(&file).expect("read a source file");
            let lines = production_lines(&text);
            for (index, line) in lines.iter().enumerate() {
                if !DIALOG_BUILDERS.iter().any(|builder| line.contains(builder)) {
                    continue;
                }
                // The rest of the function: up to the next item at the
                // function's own indentation or less.
                let indent = lines[..=index]
                    .iter()
                    .rev()
                    .find(|candidate| {
                        let trimmed = candidate.trim_start();
                        trimmed.starts_with("fn ")
                            || trimmed.starts_with("pub fn ")
                            || trimmed.starts_with("pub(crate) fn ")
                    })
                    .map(|header| header.len() - header.trim_start().len())
                    .unwrap_or(0);
                let mut body = String::new();
                for later in &lines[index..] {
                    if !body.is_empty() && !later.trim().is_empty() {
                        let later_indent = later.len() - later.trim_start().len();
                        if later_indent <= indent && later.trim_start().starts_with('}') {
                            break;
                        }
                    }
                    body.push_str(later);
                    body.push('\n');
                }
                let owned = GIVES_AN_OWNER.iter().any(|owner| body.contains(owner));
                let relative = file
                    .strip_prefix(root)
                    .unwrap_or(&file)
                    .to_string_lossy()
                    .replace('\\', "/");
                found.push((format!("src/{relative}:{}", index + 1), owned));
            }
        }
        found
    }

    /// Q90's rule, over the whole shell: every native dialog is given the
    /// Studio window as its owner where it is built. RED on HEAD `00d6b18b2`:
    /// the workspace folder picker, "Start a terminal?" and the transcript
    /// export dialog were built from `app.dialog()` with no parent.
    #[test]
    fn every_native_dialog_the_shell_builds_is_given_an_owner() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let builders = dialog_builders(&root);
        let unowned: Vec<&String> = builders
            .iter()
            .filter(|(_, owned)| !owned)
            .map(|(at, _)| at)
            .collect();
        assert!(unowned.is_empty(), "native dialogs built with no owner: {unowned:#?}");
        // The walk is not vacuous: it sees every dialog the shell has.
        for file in [
            "src/commands/attachment_selection.rs",
            "src/commands/authorities/workspace_selection.rs",
        ] {
            assert!(
                builders.iter().any(|(at, _)| at.starts_with(&format!("{file}:"))),
                "the walk found no dialog in {file}: {builders:#?}"
            );
        }
    }

    /// The walk itself: a builder with no owner is caught, one given an owner
    /// in its chain or a few lines on is not, and comments do not count.
    #[test]
    fn the_walk_tells_an_owned_dialog_from_an_unowned_one() {
        let root = std::env::temp_dir().join(format!("codevalanche-q90-walk-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("sample.rs"),
            [
                "fn unowned(app: &AppHandle) {",
                "    // app.dialog().file().set_parent(&studio) in a comment is not an owner",
                "    let picked = app",
                "        .dialog()",
                "        .file()",
                "        .blocking_pick_folder();",
                "}",
                "fn owned_in_the_chain(owner: &OwnerWindow) {",
                "    rfd::FileDialog::new().set_parent(owner).pick_folder();",
                "}",
                "fn owned_a_few_lines_on(app: &AppHandle) {",
                "    let dialog = app.dialog().message(\"question\");",
                "    let dialog = match studio(app) {",
                "        Some(studio) => dialog.parent(&studio),",
                "        None => dialog,",
                "    };",
                "}",
                "fn owned_message_dialog(owner: &OwnerWindow) {",
                "    rfd::MessageDialog::new().set_parent(owner).show();",
                "}",
                "#[cfg(test)]",
                "fn a_test_helper_is_still_production_code_for_the_walk() {}",
                "#[cfg(test)]",
                "mod tests {",
                "    fn not_scanned(app: &AppHandle) { app.dialog().file(); }",
                "}",
            ]
            .join("\n"),
        )
        .unwrap();
        let found = dialog_builders(&root);
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(
            found,
            vec![
                ("src/sample.rs:4".to_owned(), false),
                ("src/sample.rs:9".to_owned(), true),
                ("src/sample.rs:12".to_owned(), true),
                ("src/sample.rs:19".to_owned(), true),
            ]
        );
    }

    /// When the Studio window is not there, or will not give its handle, the
    /// dialog opens with no owner (as before) and the reason is named.
    #[test]
    fn a_missing_studio_window_leaves_the_dialog_unowned_and_says_why() {
        assert_eq!(owner_or_reason(Some(Ok(0x1234))), Ok(0x1234));
        assert_eq!(owner_or_reason(None), Err("studio_window_not_found"));
        assert_eq!(owner_or_reason(Some(Err(()))), Err("studio_window_handle_unavailable"));
        assert_eq!(owner_or_reason(Some(Ok(0))), Err("studio_window_handle_unavailable"));
    }

    /// Owner `0` is "no owner" all the way down: no handle for `set_parent`
    /// (rfd and the plugin then set none), and no centring hook.
    #[cfg(windows)]
    #[test]
    fn owner_zero_opens_the_dialog_as_before() {
        use wry::raw_window_handle::HasWindowHandle;
        let none = crate::window::dialog_centring::OwnerWindow(0);
        assert!(none.window_handle().is_err());
        assert!(crate::window::dialog_centring::CentredOnOwner::install(0).is_none());
    }
}
