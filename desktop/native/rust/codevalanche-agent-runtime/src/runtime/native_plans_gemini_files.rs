//! 1.1.37 (Maintainer, 8 Nov 2026: "no agent may have a limit on sending files and
//! images"): the files and pictures of a Gemini turn reach the model the way
//! the installed Gemini CLI (0.63) accepts them, an `@<path>` in the prompt,
//! which the CLI reads itself (a picture as an image, a text as text).
//!
//! Not the run's own copy under `.creator/chat-attachments/native/<run>/`:
//! Codevalanche lists `.creator` in the project's `.git/info/exclude`, and
//! Gemini skips every git-ignored `@path` without a word
//! (`resolveFilePaths` → "is git-ignored and will be skipped"). So the turn's
//! files are linked (or copied, across volumes) to
//! `<profile>/.creator-gemini-attachments/<run>/`, outside every project,
//! named by absolute path, and that folder is given to the CLI with
//! `--include-directories` so it may read it. Gemini checks ignore rules only
//! inside its project root.
//!
//! The run folder belongs to the app and lives only as long as the run: the
//! [`GeminiAttachmentsFolder`] the plan carries empties and removes it when the
//! run ends (finished, failed or stopped) or its plan is dropped unstarted. A
//! sweep at startup ([`sweep_gemini_attachments`]) removes run folders older
//! than a day whose run is not active. Only regular files directly inside a
//! run folder under [`GEMINI_ATTACHMENTS`] are removed: removing a hard link
//! leaves the original file as it was, and nothing else is ever touched.
use super::{fail, NativeAttachment};
use crate::{AgentContext, AgentResult};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime},
};

/// The folder under the profile that holds a run's Gemini copies.
pub const GEMINI_ATTACHMENTS: &str = ".creator-gemini-attachments";

/// The run folders in use in this process, and how many plans hold each.
static ACTIVE: Mutex<BTreeMap<PathBuf, usize>> = Mutex::new(BTreeMap::new());

/// A run's Gemini copies; the folder is emptied and removed when the last holder drops it.
#[derive(Debug)]
pub struct GeminiAttachmentsFolder {
    dir: PathBuf,
}

impl GeminiAttachmentsFolder {
    fn hold(dir: PathBuf) -> Self {
        *ACTIVE.lock().unwrap_or_else(|p| p.into_inner()).entry(dir.clone()).or_default() += 1;
        Self { dir }
    }
    pub fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for GeminiAttachmentsFolder {
    fn drop(&mut self) {
        let last = {
            let mut active = ACTIVE.lock().unwrap_or_else(|p| p.into_inner());
            let left = active.get_mut(&self.dir).map(|count| {
                *count -= 1;
                *count
            });
            if left == Some(0) {
                active.remove(&self.dir);
            }
            left == Some(0)
        };
        if last {
            remove_run_folder(&self.dir);
        }
    }
}

/// A real folder, not a link or junction to somewhere else.
fn plain_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink() && !reparse_point(&meta))
}
use codevalanche_platform::paths::is_reparse as reparse_point;

/// Removes the regular files directly inside one run folder under
/// [`GEMINI_ATTACHMENTS`], then the folder if it is empty. Anything else stays.
fn remove_run_folder(dir: &Path) -> bool {
    let owned = dir.parent().and_then(Path::file_name).is_some_and(|name| name == GEMINI_ATTACHMENTS);
    if !owned || !plain_dir(dir) {
        return false;
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let file = std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file() && !reparse_point(&meta));
            if file {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    std::fs::remove_dir(dir).is_ok()
}

/// At startup: the run folders older than `older_than` whose run is not
/// active in this process. The number removed.
pub fn sweep_gemini_attachments(profile_dir: &Path, older_than: Duration) -> usize {
    let root = profile_dir.join(GEMINI_ATTACHMENTS);
    if !plain_dir(&root) {
        return 0;
    }
    let Ok(runs) = std::fs::read_dir(&root) else { return 0 };
    let now = SystemTime::now();
    let mut removed = 0;
    for run in runs.flatten() {
        let dir = run.path();
        if ACTIVE.lock().unwrap_or_else(|p| p.into_inner()).contains_key(&dir) {
            continue;
        }
        let age = std::fs::symlink_metadata(&dir).ok().and_then(|meta| meta.modified().ok()).and_then(|at| now.duration_since(at).ok());
        if age.is_some_and(|age| age >= older_than) && remove_run_folder(&dir) {
            removed += 1;
        }
    }
    removed
}

/// The run's copies and the folder to include; nothing for no attachment.
pub(super) fn copies(ctx: &AgentContext, run_id: &str, attachments: &[NativeAttachment]) -> AgentResult<Option<(Vec<PathBuf>, GeminiAttachmentsFolder)>> {
    if attachments.is_empty() {
        return Ok(None);
    }
    if run_id.is_empty() || !run_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(fail("gemini_cli_attachment_run_invalid"));
    }
    let dir = ctx.projects.profile_dir.join(GEMINI_ATTACHMENTS).join(run_id);
    std::fs::create_dir_all(&dir).map_err(|_| fail("gemini_cli_attachment_copy_failed"))?;
    let folder = GeminiAttachmentsFolder::hold(dir.clone());
    let mut copies = Vec::with_capacity(attachments.len());
    for attachment in attachments {
        let name = attachment.absolute_path.file_name().ok_or_else(|| fail("native_attachment_path_invalid"))?;
        let target = dir.join(name);
        place(&attachment.absolute_path, &target)?;
        if target.to_str().is_none() {
            return Err(fail("native_path_unrepresentable"));
        }
        copies.push(target);
    }
    Ok(Some((copies, folder)))
}

/// The `@` mentions of the copies, for the headless prompt.
pub(super) fn mentions(files: &[PathBuf]) -> AgentResult<String> {
    let mentions: Option<Vec<_>> = files.iter().map(|file| Some(format!("@{}", gemini_path(file.to_str()?)))).collect();
    Ok(mentions.ok_or_else(|| fail("native_path_unrepresentable"))?.join(" "))
}

/// A hard link (no second copy on disk), else a copy; an equal file already there stays.
fn place(source: &Path, target: &Path) -> AgentResult<()> {
    let bytes = std::fs::read(source).map_err(|_| fail("gemini_cli_attachment_copy_failed"))?;
    if std::fs::read(target).is_ok_and(|old| old == bytes) {
        return Ok(());
    }
    // A different file there is unlinked first: writing into it could write
    // through a hard link into another file.
    if std::fs::symlink_metadata(target).is_ok() {
        std::fs::remove_file(target).map_err(|_| fail("gemini_cli_attachment_copy_failed"))?;
    }
    if codevalanche_fs_journal::atomic::link_new(source, target).is_err() {
        codevalanche_fs_journal::atomic::write_scratch_file(target, &bytes).map_err(|_| fail("gemini_cli_attachment_copy_failed"))?;
    }
    Ok(())
}

/// A path as Gemini's `@` parser reads it back (`escapePath` / `unescapePath`):
/// quoted on Windows, backslash-escaped elsewhere.
pub fn gemini_path(path: &str) -> String {
    if cfg!(windows) {
        format!("\"{path}\"")
    } else {
        let mut escaped = String::with_capacity(path.len());
        for c in path.chars() {
            if " \t()[]{};|*?$`'\"#&<>!~\\".contains(c) {
                escaped.push('\\');
            }
            escaped.push(c);
        }
        escaped
    }
}
