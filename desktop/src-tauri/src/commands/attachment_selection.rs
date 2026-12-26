//! The composer's attachment picker, as a native dialog owned by the Studio
//! window (Q64, QA night 25 Sep 2026).
//!
//! WHY THE HOST AND NOT `<input type="file">`. On the installed 0.2.7811 the
//! composer's "Add photos & files" opened WebView2's own file chooser: a tiny
//! window titled "Open" at the bottom-left corner of the screen, owned by
//! `msedgewebview2.exe` rather than by the Codevalanche window, modal, and
//! behind an unrelated application that had jumped to the front. The whole app
//! stayed blocked until the dialog was found and closed. The folder picker
//! behind Projects ▸ + goes through this shell (`workspace_selection`)
//! and opened normally. This module gives attachments the same door, with one
//! addition the folder picker never had: the dialog's OWNER is the calling
//! Studio window (`set_parent`), so Windows keeps it in front of that window
//! and hands focus back to it when it closes.
//!
//! OWNED IS NOT CENTRED (Q69, installed 0.2.7820). Windows does not centre the
//! file dialog on its owner: it opened at the screen's top-left over a
//! maximized Studio. On Windows the dialog now runs on a thread the shell owns,
//! where `window::dialog_centring` centres it on the Studio window before its
//! first paint; the plugin's asynchronous path showed it on a thread private to
//! `rfd`, where nothing could move it.
//!
//! WHAT CROSSES. The renderer names only which kind of picker it wants —
//! `files` or `folder` — and never a path: the host decides what was picked,
//! exactly as `workspace_selection` does. What comes back is what the HTML
//! input would have handed the page: each chosen file's name, size and bytes
//! (base64), bounded by the composer's own limits so a mistaken selection
//! cannot push hundreds of megabytes through the IPC:
//!
//!   - at most [`MAX_FILES`] files (the composer's attachment limit); the rest
//!     are reported as `too_many`, by name, never silently dropped;
//!   - a file over [`MAX_FILE_BYTES`] is reported as `too_large` with its size
//!     and is not read at all;
//!   - a file that cannot be read is reported as `unreadable`.
//!
//! A FOLDER is walked the way a person means "attach this folder": regular
//! files only, depth-bounded, never through a reparse point (a junction or a
//! symlink could lead anywhere), and never into `.git`-style hidden folders or
//! `node_modules`. The walk stops at the attachment limit and says it stopped
//! (`truncated`).
//!
//! A cancellation and an unavailable dialog are different answers, for the
//! reason `workspace_selection` gives: an unwired dialog that reads as "the user
//! changed their mind" is a broken build nobody notices.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri::{State, WebviewWindow};

use super::dialog_copy::{dialog_words, interface_language, DialogWords};
use super::validation::{exact_object, Refusal};
use super::ShellState;
use crate::host_bridge::authorize_studio_caller;

pub const PATHS: &[&str] = &["attachmentSelection.pick"];
pub const WIRED_COMMANDS: &[(&str, &str)] =
    &[("attachment_selection_pick", "attachmentSelection.pick")];
pub const ATTACHMENT_SELECTION_COMMANDS: &[&str] = &["attachment_selection_pick"];

const REQUEST_INVALID: &str = "attachment_selection_request_invalid";
const UNAUTHORIZED: &str = "unauthorized_sender";
const WORKER_FAILED: &str = "attachment_selection_worker_failed";
const UNAVAILABLE: &str = "attachment_selection_unavailable";

/// The composer's attachment limit (`CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT`).
pub const MAX_FILES: usize = 12;
/// Above the composer's 10 MB document limit on purpose: an image over 10 MB
/// is still accepted by the composer, which re-encodes it before upload.
pub const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
/// How deep a folder walk goes. Deeper than any attachment a person means.
pub const MAX_FOLDER_DEPTH: usize = 8;
/// How many directory entries a folder walk may look at before it stops.
pub const MAX_FOLDER_ENTRIES: usize = 5_000;

/// The kinds the composer reads, as the `<input accept>` it replaces listed
/// them. Offered as the dialog's first filter; "All files" stays one click away
/// because the composer, not the dialog, is where a type is refused with a
/// reason.
pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "svg", "pdf", "docx", "txt", "md", "markdown", "json", "yaml",
    "yml", "xml", "csv", "log", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "css", "html", "sql",
    "toml",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickKind {
    Files,
    Folder,
}

pub fn validate_request(request: &Value) -> Result<PickKind, Refusal> {
    let object = exact_object(request, &["kind"], &[], REQUEST_INVALID)?;
    match object.get("kind").and_then(Value::as_str) {
        Some("files") => Ok(PickKind::Files),
        Some("folder") => Ok(PickKind::Folder),
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

/// What the OS dialog answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PickOutcome {
    Selected(Vec<PathBuf>),
    Cancelled,
    Unavailable,
}

/// Why a chosen file did not come back with its bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipReason {
    TooLarge,
    TooMany,
    Unreadable,
}

impl SkipReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::TooLarge => "too_large",
            Self::TooMany => "too_many",
            Self::Unreadable => "unreadable",
        }
    }
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "file".to_owned())
}

/// The answer for a set of chosen files. Pure over the filesystem, so the
/// whole shape — limits included — is tested without a dialog.
pub fn read_selected_files(paths: &[PathBuf], truncated: bool) -> Value {
    use base64::Engine as _;
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    for path in paths {
        let name = display_name(path);
        let metadata = match std::fs::metadata(path) {
            Ok(metadata) if metadata.is_file() => metadata,
            _ => {
                skipped.push(json!({ "name": name, "reason": SkipReason::Unreadable.as_str() }));
                continue;
            }
        };
        if files.len() >= MAX_FILES {
            skipped.push(json!({ "name": name, "reason": SkipReason::TooMany.as_str(), "sizeBytes": metadata.len() }));
            continue;
        }
        if metadata.len() > MAX_FILE_BYTES {
            skipped.push(json!({ "name": name, "reason": SkipReason::TooLarge.as_str(), "sizeBytes": metadata.len() }));
            continue;
        }
        match std::fs::read(path) {
            Ok(bytes) => files.push(json!({
                "name": name,
                "sizeBytes": bytes.len(),
                "contentBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
            })),
            Err(_) => {
                skipped.push(json!({ "name": name, "reason": SkipReason::Unreadable.as_str() }))
            }
        }
    }
    json!({ "ok": true, "canceled": false, "files": files, "skipped": skipped, "truncated": truncated })
}

fn cancelled() -> Value {
    json!({ "ok": true, "canceled": true, "files": [], "skipped": [], "truncated": false })
}

#[cfg(windows)]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

fn is_skipped_directory_name(name: &str) -> bool {
    name.starts_with('.') || name.eq_ignore_ascii_case("node_modules")
}

/// The files a folder contributes, in a stable order, and whether the walk
/// stopped before it had seen everything.
///
/// It stops at the first file past the limit: meeting that file is how the
/// answer can say "there was more" without walking the rest of the tree.
pub fn collect_folder_files(root: &Path) -> (Vec<PathBuf>, bool) {
    let mut files = Vec::new();
    let mut pending = vec![(root.to_path_buf(), 0usize)];
    let mut visited = 0usize;
    while let Some((directory, depth)) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        let mut children: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .collect();
        children.sort();
        let mut subdirectories = Vec::new();
        for child in children {
            visited += 1;
            if visited > MAX_FOLDER_ENTRIES {
                return (files, true);
            }
            let Ok(metadata) = std::fs::symlink_metadata(&child) else {
                continue;
            };
            if is_reparse_point(&metadata) || metadata.file_type().is_symlink() {
                continue;
            }
            if metadata.is_dir() {
                let name = child
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                if depth < MAX_FOLDER_DEPTH && !is_skipped_directory_name(&name) {
                    subdirectories.push(child);
                }
                continue;
            }
            if metadata.is_file() {
                if files.len() == MAX_FILES {
                    return (files, true);
                }
                files.push(child);
            }
        }
        // Reverse so the stack pops them in sorted order: a folder's own files
        // come first, then its subfolders alphabetically.
        for subdirectory in subdirectories.into_iter().rev() {
            pending.push((subdirectory, depth + 1));
        }
    }
    (files, false)
}

/// The answer for one pick, given what the dialog said. Separated from the
/// dialog so every branch but the OS window itself is under test.
pub fn answer_for_outcome(kind: PickKind, outcome: PickOutcome) -> Value {
    match outcome {
        PickOutcome::Cancelled => cancelled(),
        PickOutcome::Unavailable => json!({ "ok": false, "error": UNAVAILABLE }),
        PickOutcome::Selected(paths) => match kind {
            PickKind::Files => read_selected_files(&paths, false),
            PickKind::Folder => {
                let Some(root) = paths.into_iter().next() else {
                    return cancelled();
                };
                let (files, truncated) = collect_folder_files(&root);
                read_selected_files(&files, truncated)
            }
        },
    }
}

/// The dialog itself, shown and waited for on the CALLING thread.
///
/// Windows only, and public for the real-dialog test: the shell calls it on a
/// thread it owns ([`crate::window::dialog_centring::show_owned_dialog`]), so
/// the dialog can be centred on the Studio window (Q69). The same `rfd` dialog
/// the plugin built, with the same title and filters; only the thread differs.
#[cfg(windows)]
pub fn show_attachment_dialog(
    owner: &crate::window::dialog_centring::OwnerWindow,
    kind: PickKind,
    words: &DialogWords,
) -> PickOutcome {
    let dialog = rfd::FileDialog::new().set_parent(owner);
    match kind {
        PickKind::Files => match dialog
            .set_title(&words.add_files)
            .add_filter(&words.supported_files, SUPPORTED_EXTENSIONS)
            .add_filter(&words.all_files, &["*"])
            .pick_files()
        {
            None => PickOutcome::Cancelled,
            Some(paths) if paths.is_empty() => PickOutcome::Unavailable,
            Some(paths) => PickOutcome::Selected(paths),
        },
        PickKind::Folder => match dialog.set_title(&words.add_folder).pick_folder() {
            None => PickOutcome::Cancelled,
            Some(path) => PickOutcome::Selected(vec![path]),
        },
    }
}

#[cfg(windows)]
fn pick_with_dialog(window: &WebviewWindow, kind: PickKind, words: DialogWords) -> PickOutcome {
    // The Studio window's handle, read here (a worker thread may ask Tauri for
    // it) and carried to the dialog thread as a number.
    let Ok(owner) = window.hwnd() else {
        return PickOutcome::Unavailable;
    };
    crate::window::dialog_centring::show_owned_dialog(owner.0 as isize, move |owner| {
        show_attachment_dialog(owner, kind, &words)
    })
    .unwrap_or(PickOutcome::Unavailable)
}

#[cfg(not(windows))]
fn pick_with_dialog(window: &WebviewWindow, kind: PickKind, words: DialogWords) -> PickOutcome {
    use tauri_plugin_dialog::DialogExt;
    // OWNED BY THE CALLING WINDOW. This is the whole fix: without a parent the
    // dialog has no owner to centre on or to stay in front of.
    let builder = window.dialog().file().set_parent(window);
    match kind {
        PickKind::Files => match builder
            .set_title(&words.add_files)
            .add_filter(&words.supported_files, SUPPORTED_EXTENSIONS)
            .add_filter(&words.all_files, &["*"])
            .blocking_pick_files()
        {
            None => PickOutcome::Cancelled,
            Some(picked) => {
                let paths: Vec<PathBuf> = picked
                    .into_iter()
                    .filter_map(|entry| entry.into_path().ok())
                    .collect();
                if paths.is_empty() {
                    PickOutcome::Unavailable
                } else {
                    PickOutcome::Selected(paths)
                }
            }
        },
        PickKind::Folder => match builder
            .set_title(&words.add_folder)
            .blocking_pick_folder()
        {
            None => PickOutcome::Cancelled,
            Some(picked) => match picked.into_path() {
                Ok(path) => PickOutcome::Selected(vec![path]),
                Err(_) => PickOutcome::Unavailable,
            },
        },
    }
}

/// `async` so the blocking dialog never runs on the main thread, where it would
/// wait on the event loop it is occupying (see `workspace_selection`).
#[tauri::command]
pub async fn attachment_selection_pick(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    request: Value,
) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &shell).is_err() {
        return Ok(json!({ "ok": false, "error": UNAUTHORIZED }));
    }
    let kind = match validate_request(&request) {
        Ok(kind) => kind,
        Err(refusal) => return Ok(refusal.to_value()),
    };
    let settings_path = shell
        .runtime
        .lock()
        .ok()
        .and_then(|runtime| runtime.as_ref().map(|runtime| runtime.settings_path.clone()));
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let language = settings_path.map_or_else(|| "en".to_owned(), |path| interface_language(&path));
        let outcome = pick_with_dialog(&window, kind, dialog_words(&language));
        answer_for_outcome(kind, outcome)
    })
    .await
    .unwrap_or_else(|_| json!({ "ok": false, "error": WORKER_FAILED })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn only_a_files_or_folder_request_is_accepted() {
        assert_eq!(
            validate_request(&json!({ "kind": "files" })),
            Ok(PickKind::Files)
        );
        assert_eq!(
            validate_request(&json!({ "kind": "folder" })),
            Ok(PickKind::Folder)
        );
        for request in [
            Value::Null,
            json!({}),
            json!({ "kind": "path" }),
            json!({ "kind": "files", "path": "C:\\Windows" }),
            json!({ "kind": 1 }),
            json!("files"),
        ] {
            assert_eq!(
                validate_request(&request),
                Err(Refusal(REQUEST_INVALID)),
                "{request}"
            );
        }
    }

    #[test]
    fn a_cancel_is_a_cancel_and_an_unavailable_dialog_is_a_refusal() {
        let cancelled = answer_for_outcome(PickKind::Files, PickOutcome::Cancelled);
        assert_eq!(cancelled["ok"], json!(true));
        assert_eq!(cancelled["canceled"], json!(true));
        let unavailable = answer_for_outcome(PickKind::Files, PickOutcome::Unavailable);
        assert_eq!(unavailable["ok"], json!(false));
        assert_eq!(unavailable["error"], json!(UNAVAILABLE));
    }

    #[test]
    fn chosen_files_come_back_with_their_bytes_and_limits_are_reported_by_name() {
        use base64::Engine as _;
        let directory = tempdir().expect("tempdir");
        let small = directory.path().join("notes.md");
        std::fs::write(&small, b"# hello").expect("write");
        let large = directory.path().join("huge.bin");
        let handle = std::fs::File::create(&large).expect("create");
        handle.set_len(MAX_FILE_BYTES + 1).expect("sparse");
        let missing = directory.path().join("gone.txt");

        let answer = read_selected_files(&[small, large, missing], false);
        assert_eq!(answer["ok"], json!(true));
        let files = answer["files"].as_array().expect("files");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["name"], json!("notes.md"));
        assert_eq!(files[0]["sizeBytes"], json!(7));
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(files[0]["contentBase64"].as_str().expect("base64"))
            .expect("decodes");
        assert_eq!(decoded, b"# hello");
        let skipped = answer["skipped"].as_array().expect("skipped");
        assert_eq!(skipped[0]["name"], json!("huge.bin"));
        assert_eq!(skipped[0]["reason"], json!("too_large"));
        assert_eq!(skipped[1]["name"], json!("gone.txt"));
        assert_eq!(skipped[1]["reason"], json!("unreadable"));
    }

    #[test]
    fn more_files_than_the_composer_takes_are_named_not_dropped() {
        let directory = tempdir().expect("tempdir");
        let paths: Vec<PathBuf> = (0..MAX_FILES + 2)
            .map(|index| {
                let path = directory.path().join(format!("f{index:02}.txt"));
                std::fs::write(&path, b"x").expect("write");
                path
            })
            .collect();
        let answer = read_selected_files(&paths, false);
        assert_eq!(answer["files"].as_array().unwrap().len(), MAX_FILES);
        let skipped = answer["skipped"].as_array().unwrap();
        assert_eq!(skipped.len(), 2);
        assert!(skipped
            .iter()
            .all(|entry| entry["reason"] == json!("too_many")));
    }

    #[test]
    fn a_folder_contributes_its_files_in_order_and_skips_hidden_and_dependency_folders() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path();
        std::fs::write(root.join("b.txt"), b"b").unwrap();
        std::fs::write(root.join("a.txt"), b"a").unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src").join("main.ts"), b"m").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git").join("HEAD"), b"ref").unwrap();
        std::fs::create_dir_all(root.join("node_modules").join("x")).unwrap();
        std::fs::write(root.join("node_modules").join("x").join("index.js"), b"x").unwrap();

        let (files, truncated) = collect_folder_files(root);
        assert!(!truncated);
        let names: Vec<String> = files
            .iter()
            .map(|path| {
                path.strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect();
        assert_eq!(names, ["a.txt", "b.txt", "src/main.ts"]);
    }

    #[test]
    fn a_folder_walk_stops_at_the_limit_and_says_so() {
        let directory = tempdir().expect("tempdir");
        for index in 0..MAX_FILES + 3 {
            std::fs::write(directory.path().join(format!("f{index:02}.txt")), b"x").unwrap();
        }
        let (files, truncated) = collect_folder_files(directory.path());
        assert_eq!(files.len(), MAX_FILES);
        assert!(truncated);
        let answer = answer_for_outcome(
            PickKind::Folder,
            PickOutcome::Selected(vec![directory.path().to_path_buf()]),
        );
        assert_eq!(answer["truncated"], json!(true));
        assert_eq!(answer["files"].as_array().unwrap().len(), MAX_FILES);
    }
}
