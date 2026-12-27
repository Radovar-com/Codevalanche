//! The three workspace pickers.
//!
//! Ports the Electron `workspace-ipc.cjs` (deleted with the shell). All three take
//! NO argument — the
//! renderer asks the host to open a picker and the host decides what was picked.
//! A parameter here would be a renderer-chosen path, which is the whole reason
//! the surface is shaped this way.
//!
//! ## The picker
//!
//! [`TauriFolderPicker`] is the production implementation, over
//! `tauri-plugin-dialog`. [`UnavailablePicker`] remains for anything that cannot
//! show a dialog, and it refuses rather than inventing a path.
//!
//! A cancellation and an unavailable picker are DIFFERENT answers here — see
//! [`FolderChoice`]. The `.cjs` collapses both into "cancelled"; this does not,
//! because an unwired or main-thread-blocked dialog that reads as "the user
//! changed their mind" is a broken build nobody notices.
//!
//! ## The GitHub-import proof
//!
//! `pickGithubImportFolder` returns a signed capability, not just a path:
//! `base64url(payload) ++ "." ++ base64url(HMAC-SHA256(launch_token, payload))`,
//! where the payload binds the destination and an expiry. The import route
//! verifies it, so a path the picker never returned cannot be imported into.
//! The payload's field ORDER is part of the signed bytes and is written
//! explicitly here — the same lesson the update audit chain taught.

use std::path::{Path, PathBuf};

use hmac::{Hmac, Mac};
use serde_json::Value;
use crate::commands::selection_reply::{
    Dialog, DialogError, Flag, Folder, Import, ProofError, MAIN_THREAD, NO_PROOF,
    UNAVAILABLE,
};
use sha2::Sha256;

/// How long a picker proof stays valid. `60 * 1000` in workspace-ipc.cjs.
const PROOF_TTL_MS: u64 = 60_000;
const PROOF_VERSION: u64 = 1;
const PROOF_PURPOSE: &str = "github-import";

pub const PATHS: &[&str] = &[
    "createWorkspaceFolder",
    "pickGithubImportFolder",
    "pickWorkspaceFolder",
];

/// What a picker answered.
///
/// `Cancelled` and `Unavailable` are DIFFERENT answers. Collapsing them (as the
/// first cut of this module did, and as the `.cjs` does) makes an unwired shell
/// indistinguishable from a user who pressed Escape, which is the kind of
/// silence that hides a broken build for a week.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderChoice {
    Selected(PathBuf),
    Cancelled,
    /// No dialog could be shown, and why.
    Unavailable(&'static str),
}

/// What the OS dialog does. One method, because the renderer never influences it.
pub trait FolderPicker: Send + Sync {
    fn pick_folder(&self, title: &str) -> FolderChoice;
}

/// A picker that cannot show a dialog: no path, and it says why.
///
/// Kept alongside [`TauriFolderPicker`] for headless contexts and tests. It
/// refuses rather than returning a path, so nothing downstream can mistake an
/// unwired shell for a user who cancelled.
pub struct UnavailablePicker;

impl FolderPicker for UnavailablePicker {
    fn pick_folder(&self, _title: &str) -> FolderChoice {
        FolderChoice::Unavailable(UNAVAILABLE)
    }
}

/// The production picker, over `tauri-plugin-dialog` — on Windows over the same
/// `rfd` dialog directly, owned by and centred on the Studio window (Lot E — E5,
/// Q90; see `window::studio_dialog`).
///
/// ## The main-thread hazard, made loud instead of fatal
///
/// `blocking_pick_folder` deadlocks if it runs on the main thread — the dialog
/// needs the event loop that the call is occupying. The plugin's own example is
/// an `async fn` command for exactly this reason. Agent A's DesktopHost shims
/// are synchronous `pub fn`, which Tauri runs on the main thread, so wiring this
/// naively would hang the whole window with no error.
///
/// So the main thread id is captured at construction (during `setup`, on the
/// main thread) and compared on every call. A main-thread invocation returns
/// [`FolderChoice::Unavailable`] instead of deadlocking. That converts a frozen
/// app into a typed refusal a user and a log can both see — the same lesson the
/// 27-minute test wedge taught.
///
/// **The real fix is Agent A's**: the three workspace-selection shims need to
/// be `async fn` so they leave the main thread.
/// Until then this refuses rather than hangs.
pub struct TauriFolderPicker<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    main_thread: std::thread::ThreadId,
}

impl<R: tauri::Runtime> TauriFolderPicker<R> {
    /// Construct during `setup`, on the main thread.
    pub fn new(app: tauri::AppHandle<R>) -> Self {
        Self {
            app,
            main_thread: std::thread::current().id(),
        }
    }
}

impl<R: tauri::Runtime> FolderPicker for TauriFolderPicker<R> {
    fn pick_folder(&self, title: &str) -> FolderChoice {
        if std::thread::current().id() == self.main_thread {
            return FolderChoice::Unavailable(MAIN_THREAD);
        }
        // Lot E — E5 (Q90): owned by the Studio window, so it is modal to it;
        // on Windows it runs on a thread the shell owns, where D1's hook
        // centres it on that window (it opened at the screen's corner, unowned).
        #[cfg(windows)]
        {
            let owner = crate::window::studio_dialog::studio_dialog_owner(&self.app, "workspace_folder");
            let title = title.to_owned();
            match crate::window::dialog_centring::show_owned_dialog(owner, move |owner| {
                show_workspace_folder_dialog(owner, &title)
            }) {
                Some(Some(path)) => FolderChoice::Selected(path),
                Some(None) => FolderChoice::Cancelled,
                None => FolderChoice::Unavailable(UNAVAILABLE),
            }
        }
        #[cfg(not(windows))]
        {
            use tauri_plugin_dialog::DialogExt;
            let dialog = self.app.dialog().file().set_title(title);
            let dialog = match crate::window::studio_dialog::studio_dialog_window(&self.app, "workspace_folder") {
                Some(studio) => dialog.set_parent(&studio),
                None => dialog,
            };
            match dialog.blocking_pick_folder() {
                Some(picked) => match picked.into_path() {
                    Ok(path) => FolderChoice::Selected(path),
                    // A picked entry with no filesystem path is not a workspace.
                    Err(_) => FolderChoice::Unavailable(crate::commands::selection_reply::PATH_INVALID),
                },
                None => FolderChoice::Cancelled,
            }
        }
    }
}

/// Lot E — E5 (Q90): the folder picker itself, shown and waited for on the
/// CALLING thread, owned by `owner` (`0`: no owner, as before). Windows only,
/// and public for the real-dialog test: the shell calls it on a thread it
/// owns ([`crate::window::dialog_centring::show_owned_dialog`]). The same `rfd`
/// dialog the plugin built, with the same title and options.
#[cfg(windows)]
pub fn show_workspace_folder_dialog(
    owner: &crate::window::dialog_centring::OwnerWindow,
    title: &str,
) -> Option<PathBuf> {
    rfd::FileDialog::new()
        .set_parent(owner)
        .set_title(title)
        .set_can_create_directories(true)
        .pick_folder()
}

/// `path.resolve` semantics plus the checks the handler applies afterwards.
///
/// The `.cjs` resolves whatever the dialog returned and then confirms it is a
/// real directory. Both halves matter: resolution removes traversal segments,
/// and the existence check is what stops a stale or deleted selection being
/// handed back as a workspace.
fn canonicalize_selection(selected: &Path) -> Option<PathBuf> {
    let text = selected.to_string_lossy();
    if text.trim().is_empty() || text.contains('\0') {
        return None;
    }
    // `dunce::canonicalize` resolves links and strips the \\?\ prefix Windows
    // would otherwise add — the same shape the Electron path produces.
    let resolved = dunce::canonicalize(selected).ok()?;
    // A picker that returned a file is a refusal, not a workspace: every caller
    // downstream treats this as a directory it may write into.
    resolved.is_dir().then_some(resolved)
}

/// Base64url without padding, matching Node's `base64url` encoding.
fn base64url(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The signed payload, with its fields in the order the `.cjs` serializes them.
///
/// Order is load-bearing: it is the byte string the HMAC covers, so a
/// re-serialization that sorted keys would produce a proof the import route
/// rejects.
fn proof_payload(destination_parent: &str, expires_at_ms: u64) -> String {
    format!(
        r#"{{"version":{PROOF_VERSION},"purpose":"{PROOF_PURPOSE}","destinationParent":{},"expiresAt":{expires_at_ms}}}"#,
        serde_json::to_string(destination_parent).unwrap_or_else(|_| "\"\"".into()),
    )
}

/// Mints the GitHub-import capability. `None` when there is no launch token to
/// sign with — an unsigned proof would be a capability anybody could mint.
pub fn create_picker_proof(
    destination_parent: &Path,
    launch_token: &str,
    now_ms: u64,
) -> Option<String> {
    let launch_token = launch_token.trim();
    if launch_token.is_empty() || !destination_parent.is_absolute() {
        return None;
    }
    let payload = proof_payload(&destination_parent.to_string_lossy(), now_ms + PROOF_TTL_MS);
    let encoded = base64url(payload.as_bytes());
    let mut mac = Hmac::<Sha256>::new_from_slice(launch_token.as_bytes()).ok()?;
    mac.update(encoded.as_bytes());
    let signature = base64url(&mac.finalize().into_bytes());
    Some(format!("{encoded}.{signature}"))
}

/// The answer shapes, exactly as `buildCodevalancheDesktopWorkspacePickerResult`
/// produces them.
pub(in crate::commands) fn canceled() -> Value {
    Dialog::Canceled { ok: Flag, canceled: Flag, path: () }.wire()
}

pub(in crate::commands) fn selected(path: &Path) -> Value {
    Folder::Selected { ok: Flag, canceled: Flag, path: path.to_string_lossy().into_owned() }.wire()
}

pub(in crate::commands) fn refused(error: &'static str) -> Value {
    Dialog::Refused { ok: Flag, canceled: Flag, path: (), error: DialogError(error) }.wire()
}

pub(in crate::commands) fn import_answer(path: &Path, proof: Option<String>) -> Value {
    match proof {
        Some(proof) => Import::Selected {
            ok: Flag, canceled: Flag, path: path.to_string_lossy().into_owned(), proof,
        }.wire(),
        None => Import::Unsigned {
            ok: Flag, canceled: Flag, path: (), error: ProofError(NO_PROOF),
        }.wire(),
    }
}

pub struct WorkspaceSelectionAuthorityImpl {
    picker: Box<dyn FolderPicker>,
    launch_token: String,
    /// Where a host-chosen directory is recorded as an admitted workspace root.
    ///
    /// This authority is the one place in the shell where a directory becomes a
    /// workspace by a USER's decision in an OS dialog, so it is the one place
    /// that may widen [`super::workspace_roots::WorkspaceRootRegistry`]. See
    /// that module for why the PTY needs it.
    workspace_roots: Option<std::sync::Arc<super::workspace_roots::WorkspaceRootRegistry>>,
    /// The interface's language when a dialog opens, for its title.
    language: Box<dyn Fn() -> String + Send + Sync>,
}

impl WorkspaceSelectionAuthorityImpl {
    pub fn new(picker: Box<dyn FolderPicker>, launch_token: String) -> Self {
        Self {
            picker,
            launch_token,
            workspace_roots: None,
            language: Box::new(|| "en".to_owned()),
        }
    }

    pub fn with_workspace_roots(
        mut self,
        registry: std::sync::Arc<super::workspace_roots::WorkspaceRootRegistry>,
    ) -> Self {
        self.workspace_roots = Some(registry);
        self
    }

    pub fn with_language(mut self, language: Box<dyn Fn() -> String + Send + Sync>) -> Self {
        self.language = language;
        self
    }

    fn now_ms(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or_default()
    }

    pub fn invoke(&self, path: &str, _request: &Value) -> Value {
        if !PATHS.contains(&path) {
            return refused(crate::host_bridge::UNAUTHORIZED);
        }
        let title = crate::commands::dialog_copy::dialog_words(&(self.language)()).choose_folder;
        let picked = match self.picker.pick_folder(&title) {
            FolderChoice::Selected(picked) => picked,
            FolderChoice::Cancelled => return canceled(),
            // Not a cancellation: nobody was asked. Saying so is what keeps an
            // unwired or main-thread-blocked dialog from reading as "the user
            // changed their mind".
            FolderChoice::Unavailable(reason) => return refused(reason),
        };
        // A selection that does not resolve to a real directory is a
        // cancellation too — never a path handed on unchecked.
        let Some(resolved) = canonicalize_selection(&picked) else {
            return canceled();
        };
        // A directory the USER chose in an OS dialog is a workspace root the
        // host admits. Recorded here, not by the caller who receives the path:
        // the renderer never gets to say what a workspace is.
        if let Some(registry) = &self.workspace_roots {
            registry.admit_picked(&resolved);
        }
        if path != "pickGithubImportFolder" {
            return selected(&resolved);
        }
        // Never hand the import route an unsigned path.
        import_answer(&resolved, create_picker_proof(&resolved, &self.launch_token, self.now_ms()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    struct FixedPicker(Option<PathBuf>);

    impl FolderPicker for FixedPicker {
        fn pick_folder(&self, _title: &str) -> FolderChoice {
            match &self.0 {
                Some(path) => FolderChoice::Selected(path.clone()),
                None => FolderChoice::Cancelled,
            }
        }
    }

    fn authority(picked: Option<PathBuf>) -> WorkspaceSelectionAuthorityImpl {
        WorkspaceSelectionAuthorityImpl::new(Box::new(FixedPicker(picked)), "launch-token".into())
    }

    #[test]
    fn the_pickers_take_no_argument_and_an_unknown_path_is_refused() {
        assert_eq!(PATHS.len(), 3);
        let directory = tempdir().expect("tempdir");
        let authority = authority(Some(directory.path().to_path_buf()));
        // A request payload is ignored entirely: the host decides the path.
        let with_payload =
            authority.invoke("pickWorkspaceFolder", &json!({ "path": "C:\\Windows" }));
        assert_eq!(with_payload["canceled"], json!(false));
        assert_ne!(with_payload["path"].as_str(), Some("C:\\Windows"));

        let unknown = authority.invoke("pickAnything", &Value::Null);
        assert_eq!(unknown["ok"], json!(false));
        assert_eq!(unknown["error"], json!("unauthorized_sender"));
    }

    #[test]
    fn an_unavailable_picker_is_a_refusal_and_a_cancel_is_a_cancel() {
        let unavailable = WorkspaceSelectionAuthorityImpl::new(
            Box::new(UnavailablePicker),
            "launch-token".into(),
        );
        for path in PATHS {
            let answer = unavailable.invoke(path, &Value::Null);
            // Nobody was asked, so this is NOT a cancellation.
            assert_eq!(answer["ok"], json!(false), "{path}");
            assert_eq!(
                answer["error"],
                json!("workspace_picker_unavailable"),
                "{path}"
            );
            assert!(answer["path"].is_null(), "{path}");
        }

        // A user who pressed Escape still reports a clean cancellation.
        let cancelled = authority(None);
        for path in PATHS {
            let answer = cancelled.invoke(path, &Value::Null);
            assert_eq!(answer["ok"], json!(true), "{path}");
            assert_eq!(answer["canceled"], json!(true), "{path}");
            assert!(answer.get("error").is_none(), "{path}");
        }
    }

    #[test]
    fn a_selection_that_is_not_a_real_directory_is_a_cancellation() {
        let directory = tempdir().expect("tempdir");
        // A file, not a directory: every caller downstream writes into this.
        let file = directory.path().join("not-a-directory.txt");
        std::fs::write(&file, b"x").expect("write");
        assert_eq!(
            authority(Some(file)).invoke("pickWorkspaceFolder", &Value::Null),
            canceled()
        );

        // A path that no longer exists.
        let missing = directory.path().join("deleted");
        assert_eq!(
            authority(Some(missing)).invoke("pickWorkspaceFolder", &Value::Null),
            canceled()
        );
    }

    #[test]
    fn a_selected_path_comes_back_canonical() {
        let directory = tempdir().expect("tempdir");
        let nested = directory.path().join("work").join("repo");
        std::fs::create_dir_all(&nested).expect("mkdir");
        // A traversal-laden selection resolves before it is reported.
        let scenic = nested.join("..").join("repo");
        let answer = authority(Some(scenic)).invoke("createWorkspaceFolder", &Value::Null);
        let reported = answer["path"].as_str().expect("path");
        assert!(
            !reported.contains(".."),
            "a traversal segment survived: {reported}"
        );
        assert!(Path::new(reported).is_dir());
    }

    #[test]
    fn the_github_import_variant_carries_a_signed_proof_and_the_others_never_do() {
        let directory = tempdir().expect("tempdir");
        let picked = directory.path().to_path_buf();

        let imported =
            authority(Some(picked.clone())).invoke("pickGithubImportFolder", &Value::Null);
        let proof = imported["pickerProof"].as_str().expect("pickerProof");
        let (payload, signature) = proof.split_once('.').expect("proof is payload.signature");
        assert!(!payload.is_empty());
        // 32 bytes of HMAC-SHA256 is 43 base64url characters, unpadded.
        assert_eq!(signature.len(), 43);
        assert!(!proof.contains('='), "base64url must not be padded");

        // The plain pickers must never start carrying one.
        for path in ["pickWorkspaceFolder", "createWorkspaceFolder"] {
            let answer = authority(Some(picked.clone())).invoke(path, &Value::Null);
            assert!(answer.get("pickerProof").is_none(), "{path} minted a proof");
        }
    }

    #[test]
    fn the_proof_binds_the_destination_and_is_signed_with_the_launch_token() {
        let directory = tempdir().expect("tempdir");
        let destination = directory.path();
        let proof = create_picker_proof(destination, "launch-token", 1_000).expect("proof");
        let (payload, signature) = proof.split_once('.').expect("split");

        use base64::Engine as _;
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload)
            .expect("payload decodes");
        let decoded: Value = serde_json::from_slice(&decoded).expect("payload is JSON");
        assert_eq!(decoded["version"], json!(1));
        assert_eq!(decoded["purpose"], json!("github-import"));
        assert_eq!(
            decoded["destinationParent"].as_str(),
            Some(destination.to_string_lossy().as_ref())
        );
        // The expiry is the mint time plus the shipped TTL, not a wall-clock read.
        assert_eq!(decoded["expiresAt"], json!(1_000 + PROOF_TTL_MS));

        // A different token produces a different signature over the same payload,
        // which is what makes the proof a capability rather than a label.
        let other = create_picker_proof(destination, "another-token", 1_000).expect("proof");
        let (other_payload, other_signature) = other.split_once('.').expect("split");
        assert_eq!(payload, other_payload);
        assert_ne!(signature, other_signature);
    }

    #[test]
    fn proof_creation_refuses_relative_destinations_and_missing_signing_tokens() {
        for destination in ["", "work/imports", "../imports"] {
            assert!(
                create_picker_proof(Path::new(destination), "launch-token", 1_000).is_none(),
                "a relative destination must not receive a signed proof: {destination:?}"
            );
        }
        if !cfg!(windows) {
            assert!(
                create_picker_proof(Path::new("C:/work/imports"), "launch-token", 1_000)
                    .is_none(),
                "a Windows drive path is relative on this platform"
            );
        }
        let directory = tempdir().expect("tempdir");
        for token in ["", "   ", "\t\r\n"] {
            assert!(create_picker_proof(directory.path(), token, 1_000).is_none());
            let authority = WorkspaceSelectionAuthorityImpl::new(
                Box::new(FixedPicker(Some(directory.path().to_path_buf()))),
                token.into(),
            );
            let answer = authority.invoke("pickGithubImportFolder", &Value::Null);
            assert_eq!(answer["ok"], json!(false));
            assert_eq!(answer["error"], json!("github_import_picker_proof_unavailable"));
            assert!(answer["path"].is_null());
            assert!(answer.get("pickerProof").is_none());
        }
    }

    /// PARITY: the proof must be the exact bytes the production `.cjs` mints,
    /// because the import route verifies a signature over them.
    ///
    /// Reference captured with
    /// `node scratchpad/claude-fleet-20260830/agent-b/proof-parity.mjs`. The
    /// payload's field ORDER is part of the signed message, so this catches a
    /// re-ordering that a shape-only check would wave through.
    #[test]
    fn the_proof_is_byte_identical_to_the_one_the_cjs_mints() {
        let expected_payload = r#"{"version":1,"purpose":"github-import","destinationParent":"C:/work/imports","expiresAt":61000}"#;
        assert_eq!(proof_payload("C:/work/imports", 61_000), expected_payload);
        let unix_payload = r#"{"version":1,"purpose":"github-import","destinationParent":"/work/imports","expiresAt":61000}"#;
        assert_eq!(proof_payload("/work/imports", 61_000), unix_payload);

        let expected_proof = concat!(
            "eyJ2ZXJzaW9uIjoxLCJwdXJwb3NlIjoiZ2l0aHViLWltcG9ydCIsImRlc3RpbmF0aW9uUGFyZW50IjoiQzovd29yay9pbXBvcnRzIiwiZXhwaXJlc0F0Ijo2MTAwMH0",
            ".UfTw7xZFB-lwavimDLgJtTauKZkQMlCvvp3ft6o0wUE"
        );
        // Both vectors were captured with Node's JSON.stringify/base64url and
        // HMAC-SHA256. The mint guard still requires a native absolute path.
        let (destination, expected_proof) = if cfg!(windows) {
            ("C:/work/imports", expected_proof)
        } else {
            (
                "/work/imports",
                concat!(
                    "eyJ2ZXJzaW9uIjoxLCJwdXJwb3NlIjoiZ2l0aHViLWltcG9ydCIsImRlc3RpbmF0aW9uUGFyZW50IjoiL3dvcmsvaW1wb3J0cyIsImV4cGlyZXNBdCI6NjEwMDB9",
                    ".jV_GgFeAczB5rubwCxWXIGmU8uhFwfMROjPfLsa--ZQ"
                ),
            )
        };
        let minted = create_picker_proof(Path::new(destination), "launch-token", 1_000)
            .expect("the port refused a native absolute destination the .cjs accepted");
        assert_eq!(minted, expected_proof);
    }

    #[test]
    fn without_a_launch_token_the_import_picker_refuses_rather_than_minting_an_unsigned_proof() {
        let directory = tempdir().expect("tempdir");
        assert!(create_picker_proof(directory.path(), "   ", 1_000).is_none());
        // And a relative destination is refused before anything is signed.
        assert!(create_picker_proof(Path::new("relative"), "launch-token", 1_000).is_none());

        let authority = WorkspaceSelectionAuthorityImpl::new(
            Box::new(FixedPicker(Some(directory.path().to_path_buf()))),
            String::new(),
        );
        let answer = authority.invoke("pickGithubImportFolder", &Value::Null);
        assert_eq!(answer["ok"], json!(false));
        assert_eq!(
            answer["error"],
            json!("github_import_picker_proof_unavailable")
        );
        assert!(
            answer["path"].is_null(),
            "a refused import still reported a path"
        );
    }

    #[test]
    fn the_dialog_opens_in_the_language_of_the_interface() {
        struct TitleReader(std::sync::Arc<std::sync::Mutex<Vec<String>>>);
        impl FolderPicker for TitleReader {
            fn pick_folder(&self, title: &str) -> FolderChoice {
                self.0.lock().unwrap().push(title.to_owned());
                FolderChoice::Cancelled
            }
        }
        let titles = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let authority = WorkspaceSelectionAuthorityImpl::new(
            Box::new(TitleReader(titles.clone())),
            "launch-token".into(),
        )
        .with_language(Box::new(|| "ro".to_owned()));
        for path in PATHS {
            authority.invoke(path, &Value::Null);
        }
        assert_eq!(*titles.lock().unwrap(), vec!["Alege un folder"; PATHS.len()]);
    }
}
