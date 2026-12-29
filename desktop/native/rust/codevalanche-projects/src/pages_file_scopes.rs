//! Remember the filesystem that a closed native turn observed, without inferring authorship from a snapshot,
//! and answer which file a result is: the project's own, or the one in its agent's copy.
use super::{open_store, store, writer, Writer};
use crate::{files::tree, fs, git, registry, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::SystemTime,
};

/// The kinds a result can have (`artifactKind` in the panel).
const KINDS: &[&str] = &[
    "md", "markdown", "html", "htm", "png", "jpg", "jpeg", "gif", "webp", "svg", "csv", "tsv", "txt", "pdf", "docx", "xlsx", "pptx",
];
/// Files kept per conversation (the oldest go), and taken from one turn.
const MAX_FILES: usize = 2_000;
const MAX_TURN_FILES: usize = 500;
/// A larger file is kept without its content's mark.
const MAX_CONTENT: u64 = 16 * 1024 * 1024;
const MAX_TURN_CONTENT: u64 = 64 * 1024 * 1024;

fn path_for(chat: &str) -> String {
    format!("file-scopes/{}.json", tree::hash(chat.as_bytes()))
}

/// In the same order as the requested conversations, including absent files.
/// Completion can publish a file witness after the final message is visible.
pub fn file_scope_revisions(ctx: &ProjectsContext, workspace: &str, chats: &[String]) -> ProjectsResult<Vec<Option<String>>> {
    let Some(root) = open_store(ctx, workspace)? else {
        return Ok(Vec::new());
    };
    revisions_at(&root, chats)
}

pub(super) fn revisions_at(root: &Path, chats: &[String]) -> ProjectsResult<Vec<Option<String>>> {
    chats.iter().map(|chat| {
        fs::verified_file_revision(&fs::checked_path(root, &path_for(chat), false)?)
    }).collect()
}

/// Whether the results panel can show this file.
pub fn is_result_file(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| KINDS.contains(&ext.to_ascii_lowercase().as_str()))
}

pub fn file_scopes(
    ctx: &ProjectsContext,
    workspace: &str,
    chat: &str,
) -> ProjectsResult<BTreeMap<String, Value>> {
    let Some(root) = open_store(ctx, workspace)? else {
        return Ok(BTreeMap::new());
    };
    load(&root, chat)
}

/// The files the turns of these conversations left: `(conversation, path, witness)`.
/// A deleted file is not a result, and one unreadable record does not hide the others.
pub fn files_left(ctx: &ProjectsContext, workspace: &str, chats: &[String]) -> ProjectsResult<Vec<(String, String, Value)>> {
    let Some(root) = open_store(ctx, workspace)? else {
        return Ok(Vec::new());
    };
    left_at(&root, chats)
}

pub(super) fn left_at(root: &Path, chats: &[String]) -> ProjectsResult<Vec<(String, String, Value)>> {
    let mut out = Vec::new();
    for chat in chats {
        match load(root, chat) {
            Ok(files) => out.extend(files.into_iter().filter(|(_, w)| w["deleted"] != true).map(|(path, w)| (chat.clone(), path, w))),
            Err(e) => eprintln!("[codevalanche] The results of one conversation could not be read: {}", e.message),
        }
    }
    Ok(out)
}
pub(super) fn load(root: &Path, chat: &str) -> ProjectsResult<BTreeMap<String, Value>> {
    let path = fs::checked_path(root, &path_for(chat), false)?;
    match fs::read_json(&path) {
        Ok(doc) => Ok(serde_json::from_value(doc)?),
        Err(e) if e.status == 404 => Ok(BTreeMap::new()),
        Err(e) => Err(e),
    }
}

/// The mark of a file's content. Git may change line ends on the way from a
/// copy to the project, so for text they do not count.
fn content_mark(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok().filter(|m| m.is_file() && m.len() <= MAX_CONTENT)?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(path).ok()?.take(MAX_CONTENT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_CONTENT {
        return None;
    }
    if !bytes.contains(&0) {
        bytes.retain(|b| *b != b'\r');
    }
    Some(tree::hash(&bytes))
}

/// `content_mark`, read again only when the file changed: the results list asks every few seconds.
fn kept_content_mark(path: &Path) -> Option<String> {
    type Marks = HashMap<PathBuf, (SystemTime, u64, Option<String>)>;
    static MARKS: LazyLock<Mutex<Marks>> = LazyLock::new(Default::default);
    let meta = std::fs::symlink_metadata(path).ok()?;
    let (modified, size) = (meta.modified().ok()?, meta.len());
    if let Some((at, len, mark)) = MARKS.lock().unwrap_or_else(|e| e.into_inner()).get(path) {
        if (*at, *len) == (modified, size) {
            return mark.clone();
        }
    }
    let mark = content_mark(path);
    let mut marks = MARKS.lock().unwrap_or_else(|e| e.into_inner());
    if marks.len() >= 512 {
        marks.clear();
    }
    marks.insert(path.to_path_buf(), (modified, size, mark.clone()));
    mark
}

pub fn record_file_scopes(
    ctx: &ProjectsContext,
    workspace: &str,
    chat: &str,
    run_id: &str,
    observed_root: &Path,
    turn: &Value,
) -> ProjectsResult<()> {
    if turn["status"] != "complete" || chat.trim().is_empty() {
        return Ok(());
    }
    let paths = turn["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| Some((v["path"].as_str()?, v["kind"] == "deleted")))
        .filter(|(path, _)| is_result_file(path))
        .filter_map(|(path, deleted)| Some((tree::safe_artifact_path(path)?, deleted)))
        .take(MAX_TURN_FILES)
        .collect::<Vec<_>>();
    if paths.is_empty() {
        return Ok(());
    }
    let manifest = registry::read_manifest_raw(ctx, workspace)?;
    ctx.authorize_workspace(&manifest, "workspace.edit")?;
    let project_root = ctx.root(&manifest)?;
    fs::assert_physical_directory(observed_root)?;
    let observed = observed_root.canonicalize()?;
    let copy = git::agent_copy_root(ctx, &manifest, chat);
    let (base, mut witness) = if let Some(copy) = copy.as_ref().filter(|p| observed.starts_with(p)) {
        let identity = registry::capture_folder_identity(copy).ok_or_else(store::corrupt)?;
        (copy, json!({"kind":"copy","identity":identity}))
    } else if observed.starts_with(&project_root) {
        (&project_root, json!({"kind":"project"}))
    } else {
        return Ok(());
    };
    let prefix = observed.strip_prefix(base).map_err(|_| store::corrupt())?;
    witness["runId"] = json!(run_id);
    witness["observedAtMs"] = turn["updatedAtMs"].clone();
    if !prefix.as_os_str().is_empty() {
        // Where the turn kept this file's versions.
        witness["turnFolder"] = json!(prefix.to_string_lossy().replace('\\', "/"));
    }
    // The contents are read before the project's lock is taken.
    let mut left = MAX_TURN_CONTENT;
    let mut seen = Vec::new();
    for (relative, deleted) in paths {
        let Some(path) = tree::safe_artifact_path(&prefix.join(relative).to_string_lossy()) else {
            continue;
        };
        let mut witness = witness.clone();
        if deleted {
            witness["deleted"] = json!(true);
        }
        if witness["kind"] == "copy" {
            if let Ok(file) = fs::checked_path(base, &path, false) {
                let size = std::fs::symlink_metadata(&file).map_or(u64::MAX, |m| m.len());
                if size <= left {
                    left -= size;
                    if let Some(mark) = content_mark(&file) {
                        witness["content"] = json!(mark);
                    }
                }
            }
        }
        seen.push((path, witness));
    }
    let Writer {
        _mutation,
        lease,
        root,
    } = writer(ctx, workspace)?;
    let mut previous = load(&root, chat)?;
    let mut changed = false;
    for (path, witness) in seen {
        if previous.get(&path).is_some_and(|v| {
            v == &witness || v["observedAtMs"].as_u64() > witness["observedAtMs"].as_u64()
        }) {
            continue;
        }
        previous.insert(path, witness);
        changed = true;
    }
    if previous.len() > MAX_FILES {
        let mut by_age: Vec<_> = previous.iter().map(|(p, v)| (v["observedAtMs"].as_u64(), p.clone())).collect();
        by_age.sort();
        for (_, path) in by_age.into_iter().take(previous.len() - MAX_FILES) {
            previous.remove(&path);
        }
    }
    if changed {
        store::save(&root, &path_for(chat), &previous)?;
    }
    lease.finish()
}

/// Which file a result is.
pub struct FilePlace {
    /// The project, or its agent's copy; `None` when that copy is gone and its file was not delivered.
    pub manifest: Option<Value>,
    pub copy: bool,
}

/// The files one conversation's agent wrote, and where.
pub struct ConversationFiles {
    project: Value,
    project_root: PathBuf,
    scoped: Value,
    identity: Option<Value>,
    witnesses: BTreeMap<String, Value>,
}
impl ConversationFiles {
    pub fn load(ctx: &ProjectsContext, manifest: &Value, workspace: &str, chat: &str) -> ProjectsResult<Self> {
        Self::with_witnesses(ctx, manifest, chat, || file_scopes(ctx, workspace, chat))
    }

    pub(super) fn with_witnesses(
        ctx: &ProjectsContext, manifest: &Value, chat: &str,
        witnesses: impl FnOnce() -> ProjectsResult<BTreeMap<String, Value>>,
    ) -> ProjectsResult<Self> {
        let scoped = git::scope_to_agent_copy(ctx, manifest.clone(), Some(chat));
        let identity = if git::scoped_to_agent_copy(&scoped) {
            registry::capture_folder_identity(&ctx.root(&scoped)?)
        } else {
            None
        };
        Ok(Self {
            project: manifest.clone(),
            project_root: ctx.root(manifest)?,
            scoped,
            identity,
            witnesses: witnesses()?,
        })
    }

    /// The producer's observed filesystem decides, even after its copy disappears.
    pub fn place(&self, path: &str) -> FilePlace {
        let project = || FilePlace { manifest: Some(self.project.clone()), copy: false };
        match self.witnesses.get(path) {
            Some(witness) if witness["kind"] == "project" => project(),
            Some(witness) if witness["kind"] == "copy" && self.identity.as_ref() == Some(&witness["identity"]) => {
                FilePlace { manifest: Some(self.scoped.clone()), copy: true }
            }
            // Its copy is gone. The same content in the project is the file it delivered, not a second document.
            Some(witness) if self.delivered(path, witness) => project(),
            Some(_) => FilePlace { manifest: None, copy: true },
            None => FilePlace { copy: git::scoped_to_agent_copy(&self.scoped), manifest: Some(self.scoped.clone()) },
        }
    }

    fn delivered(&self, path: &str, witness: &Value) -> bool {
        witness["content"].as_str().is_some_and(|content| {
            fs::checked_path(&self.project_root, path, false).ok().and_then(|file| kept_content_mark(&file)).as_deref() == Some(content)
        })
    }

    /// The folder, inside its place, whose turns kept this file's versions.
    pub fn turn_folder(&self, path: &str) -> &str {
        self.witnesses.get(path).and_then(|w| w["turnFolder"].as_str()).unwrap_or("")
    }
}
