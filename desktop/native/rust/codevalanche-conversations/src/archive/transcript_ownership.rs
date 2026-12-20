//! Evidence for one transcript in an otherwise shared provider home.
//! Only a native start followed by the matching completion can issue a receipt.
//! A copied map, session name or provider header cannot create one at cleanup.
use super::{is_id, sources, CLAUDE_MAP, CODEX_MAP, MAP_BYTES};
use crate::{messages::journal::hash, ProjectsContext};
use codevalanche_contained_fs::{hard_link, ContainedFs, FsGrant, GrantMode};
use codevalanche_projects::registry::capture_folder_identity;
mod physical {
    use codevalanche_platform::{core_os::WINDOWS, file_revision};
    use std::path::Path;
    pub(super) fn inspect(path: &Path) -> Option<((u64, u64), String)> {
        let (file, revision) = if WINDOWS {
            let (file, fields) = file_revision::inspect(path)?;
            (file, super::digest(fields)?)
        } else {
            (std::fs::File::open(path).ok()?, revision(path)?)
        };
        let identity = codevalanche_contained_fs::hard_link::file_identity(&file).ok()?;
        Some((identity, revision))
    }
    pub(super) fn revision(path: &Path) -> Option<String> {
        if WINDOWS {
            return super::digest(file_revision::inspect(path)?.1);
        }
        codevalanche_projects::fs::verified_file_revision(path)
            .ok()
            .flatten()
    }
    pub(super) fn remove_exact(path: &Path, expected: &str) -> bool {
        file_revision::remove_exact(path, |fields| super::digest(fields).as_deref() == Some(expected))
    }
}
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::SystemTime,
};

const DIR: &str = "native-transcript-ownership-v1";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Provider {
    Claude,
    Codex,
}

impl Provider {
    fn home(self, ctx: &ProjectsContext) -> PathBuf {
        ctx.home_dir.join(match self {
            Self::Claude => ".claude",
            Self::Codex => ".codex",
        })
    }
    fn map(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Claude => (
                CLAUDE_MAP,
                "codevalanche.desktop.claude_threads.v1",
                "sessionId",
            ),
            Self::Codex => (
                CODEX_MAP,
                "codevalanche.desktop.codex_threads.v2",
                "threadId",
            ),
        }
    }
}

fn digest(value: impl serde::Serialize) -> Option<String> {
    Some(hash(serde_json::to_vec(&value).ok()?))
}

fn scope(ctx: &ProjectsContext, wid: &str, cid: &str, provider: Provider) -> Option<String> {
    let identity = capture_folder_identity(&ctx.profile_dir)?;
    if identity["inode"] == "0" || !ctx.home_dir.is_absolute() {
        return None;
    }
    digest((
        identity,
        &ctx.tenant_id,
        &ctx.owner_id,
        wid,
        cid,
        provider.map().0,
        &ctx.home_dir,
    ))
}

fn single(file: &Path) -> bool {
    sources::source_kind(file, false) && hard_link::link_count(file).ok() == Some(1)
}

fn receipt(ctx: &ProjectsContext, key: &str, id: &str) -> PathBuf {
    ctx.profile_dir.join(DIR).join(hash(format!("{key}:{id}")))
}

// Every record must be interpretable. The same id on even one other row
// prevents attribution, including forks and other chats being deleted together.
fn binding(
    ctx: &ProjectsContext,
    provider: Provider,
    wid: &str,
    cid: &str,
    id: &str,
) -> Option<String> {
    let (name, format, field) = provider.map();
    let map = ctx.profile_dir.join(name);
    if !single(&map) || fs::metadata(&map).ok()?.len() > MAP_BYTES {
        return None;
    }
    #[cfg(test)]
    MAP_READS.with(|count| count.set(count.get() + 1));
    let doc: Value = serde_json::from_slice(&fs::read(map).ok()?).ok()?;
    if doc["format"] != format {
        return None;
    }
    let home = provider.home(ctx);
    let mut matched = None;
    for row in doc["records"].as_array()? {
        let session = row[field].as_str()?;
        let project = row["workspaceId"].as_str()?;
        let chat = row["conversationId"].as_str()?;
        if !session.trim().eq_ignore_ascii_case(id) {
            continue;
        }
        if matched.is_some() || session != id || project != wid || chat != cid {
            return None;
        }
        matched = match provider {
            Provider::Claude => {
                let account = &row["accountScope"];
                if !account.is_null() && Path::new(account["configDir"].as_str()?) != home {
                    return None;
                }
                digest((account, row["credentialFingerprint"].as_str()?))
            }
            Provider::Codex => {
                // Same domain as the native Codex thread store. Never follow
                // a path found in a restored account or provider map.
                if row["binding"]["codexHomeId"] != home_id(&home)? {
                    return None;
                }
                digest(&row["binding"])
            }
        };
    }
    matched
}

pub(super) fn home_id(home: &Path) -> Option<String> {
    let path = home.to_str()?.replace('\\', "/");
    let path = if codevalanche_platform::core_os::WINDOWS {
        path.to_lowercase()
    } else {
        path
    };
    let digest = hash(format!(
        "codevalanche.desktop.codex_thread_store/codex-home/v1\0{path}"
    ));
    Some(digest[..32].to_owned())
}

#[cfg(test)]
thread_local! {
    pub(super) static MAP_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(super) static SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(super) static SWAP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn locate(home: &Path, provider: Provider, id: &str) -> Option<PathBuf> {
    #[cfg(test)]
    SCANS.with(|n| n.set(n.get() + 1));
    capture_folder_identity(home)?;
    let mut files = match provider {
        Provider::Claude => {
            let projects = home.join("projects");
            if !sources::source_kind(&projects, true) {
                return None;
            }
            let mut found = Vec::new();
            for entry in fs::read_dir(projects).ok()? {
                let project = entry.ok()?.path();
                if !sources::source_kind(&project, true) {
                    continue;
                }
                let file = project.join(format!("{id}.jsonl"));
                if file.try_exists().ok()? {
                    found.push(file);
                }
            }
            found
        }
        Provider::Codex => super::rollouts(home, id, true)?,
    };
    if files.len() != 1 {
        return None;
    }
    let path = files.pop()?;
    if !single(&path) {
        return None;
    }
    Some(path)
}

fn belongs(file: &Path, provider: Provider, id: &str, cwd: &Path) -> Option<()> {
    let mut reader = BufReader::new(fs::File::open(file).ok()?.take(4 * 1024 * 1024));
    let mut line = String::new();
    for _ in 0..64 {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let row: Value = serde_json::from_str(&line).ok()?;
        let meta = match provider {
            Provider::Codex => {
                let meta = &row["payload"];
                if row["type"] != "session_meta"
                    || meta["originator"] != super::ORIGINATOR
                    || meta["id"] != id
                {
                    return None;
                }
                meta
            }
            Provider::Claude => {
                if row.get("sessionId").is_none() {
                    continue;
                }
                if row["sessionId"] != id {
                    return None;
                }
                if row.get("cwd").is_none() {
                    continue;
                }
                &row
            }
        };
        return (Path::new(meta["cwd"].as_str()?) == cwd).then_some(());
    }
    None
}

struct Previous {
    file: PathBuf,
    identity: (u64, u64),
    account: String,
}

struct Turn {
    expected: Option<String>,
    started: SystemTime,
    cwd: PathBuf,
    previous: Option<Previous>,
}

type Pending = BTreeMap<(String, String), Turn>;
static RUNS: LazyLock<Mutex<Pending>> = LazyLock::new(Default::default);

/// Called by native plan preparation, before a tool can create a transcript.
/// A resume must already have an intact receipt; it cannot adopt a foreign file.
pub fn begin(
    ctx: &ProjectsContext,
    wid: &str,
    cid: &str,
    run: &str,
    cwd: &Path,
    provider: Provider,
    expected: Option<&str>,
    resume: bool,
) -> Option<()> {
    if run.is_empty()
        || !cwd.is_absolute()
        || expected.is_some_and(|id| !is_id(id))
        || (provider == Provider::Claude && expected.is_none())
    {
        return None;
    }
    let key = scope(ctx, wid, cid, provider)?;
    let previous = if resume {
        let id = expected?;
        // No provider directory walk or second full map read on Send.
        // Recheck the live binding after the turn and again before removal.
        Some(verified(ctx, provider, id, &key)?.0)
    } else {
        None
    };
    let mut runs = RUNS.lock().ok()?;
    if runs.len() >= 256 {
        runs.clear();
    }
    runs.insert(
        (key, run.into()),
        Turn {
            started: SystemTime::now(),
            expected: expected.map(String::from),
            cwd: cwd.into(),
            previous,
        },
    );
    Some(())
}

/// A terminal actor identity, after the native continuity writer succeeded.
/// The receipt contains a sealed relative locator, no transcript or account data.
pub fn complete(
    ctx: &ProjectsContext,
    wid: &str,
    cid: &str,
    run: &str,
    provider: Provider,
    id: &str,
) -> Option<()> {
    let key = scope(ctx, wid, cid, provider)?;
    let turn = RUNS.lock().ok()?.remove(&(key.clone(), run.to_owned()))?;
    if !is_id(id) || turn.expected.as_deref().is_some_and(|s| s != id) {
        return None;
    }
    let account = binding(ctx, provider, wid, cid, id)?;
    let home = provider.home(ctx);
    let file = match &turn.previous {
        Some(old) => old.file.clone(),
        None => locate(&home, provider, id)?,
    };
    capture_folder_identity(file.parent()?)?;
    let (identity, revision) = physical::inspect(&file)?;
    match turn.previous {
        Some(old) if identity != old.identity || account != old.account => return None,
        None if fs::metadata(&file).ok()?.created().ok()? < turn.started => return None,
        _ => {}
    }
    belongs(&file, provider, id, &turn.cwd)?;
    if physical::revision(&file)? != revision {
        return None;
    }
    let seal = digest((&key, id, &file, revision, &account))?;
    let path = receipt(ctx, &key, id);
    let folder = path.parent()?;
    fs::create_dir_all(folder).ok()?;
    capture_folder_identity(folder)?;
    if path.try_exists().ok()? && !single(&path) {
        return None;
    }
    let relative = file.strip_prefix(home).ok()?.to_str()?;
    let bytes = serde_json::to_vec(&(relative, account, seal)).ok()?;
    codevalanche_projects::fs::write_atomic(&path, &bytes).ok()
}

fn verified(
    ctx: &ProjectsContext,
    provider: Provider,
    id: &str,
    key: &str,
) -> Option<(Previous, String)> {
    let path = receipt(ctx, key, id);
    if !sources::source_kind(path.parent()?, true)
        || !single(&path)
        || fs::metadata(&path).ok()?.len() > 8192
    {
        return None;
    }
    let (relative, account, seal): (PathBuf, String, String) =
        serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    // Never use a receipt to supply a root. Only a single normal provider
    // transcript can be addressed, even if the local record was tampered with.
    if relative
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
        || relative.to_str()?.contains(':')
    {
        return None;
    }
    let name = relative.file_name()?.to_str()?;
    match provider {
        Provider::Claude
            if relative.starts_with("projects")
                && relative.components().count() == 3
                && name == format!("{id}.jsonl") => {}
        Provider::Codex
            if (relative.starts_with("sessions") || relative.starts_with("archived_sessions"))
                && name.starts_with("rollout-")
                && name.ends_with(&format!("-{id}.jsonl")) => {}
        _ => return None,
    }
    let file = provider.home(ctx).join(relative);
    capture_folder_identity(file.parent()?)?;
    if !single(&file) {
        return None;
    }
    let (identity, revision) = physical::inspect(&file)?;
    if seal != digest((key, id, &file, &revision, &account))? {
        return None;
    }
    Some((
        Previous {
            file,
            identity,
            account,
        },
        revision,
    ))
}
/// Called for a confirmed permanent deletion. A missing or stale receipt is
/// never a request to search for other copies or edit shared databases.
pub(super) fn clean(ctx: &crate::Context, chats: &super::Chats, out: &mut super::Forgotten) {
    let projects = &ctx.projects;
    if !sources::source_kind(&projects.profile_dir.join(DIR), true) {
        return;
    }
    for provider in [Provider::Claude, Provider::Codex] {
        let (map, _, field) = provider.map();
        let rows = super::records(&projects.profile_dir, map);
        let (gone, kept) = super::split(&rows, chats, field, |_| ());
        for (chat, records) in gone {
            let (wid, cid) = &chat;
            let Some(key) = scope(projects, wid, cid, provider) else {
                continue;
            };
            let Ok(root) = ctx.metadata_root(wid, "workspace.read") else {
                continue;
            };
            if !crate::messages::deletions(&root).is_ok_and(|set| set.contains(cid)) {
                continue;
            }
            let mut retry = false;
            for (id, ()) in records {
                if !is_id(&id) || kept.contains(&id) {
                    continue;
                }
                let Some((previous, revision)) = verified(projects, provider, &id, &key) else {
                    continue;
                };
                if binding(projects, provider, wid, cid, &id).as_ref() != Some(&previous.account) {
                    continue;
                }
                let file = previous.file;
                #[cfg(test)]
                if SWAP.with(|swap| swap.get()) {
                    codevalanche_projects::fs::write_atomic(&file, b"REPLACEMENT").unwrap();
                }
                if !physical::remove_exact(&file, &revision) {
                    retry = true;
                    continue;
                }
                out.files += 1;
                let path = receipt(projects, &key, &id);
                if let Ok(grant) = FsGrant::new(projects.profile_dir.clone(), GrantMode::ReadWrite)
                {
                    if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
                        let _ = ContainedFs::open(grant).remove_file(&format!("{DIR}/{name}"));
                    }
                }
            }
            if retry {
                let done = match provider {
                    Provider::Claude => &mut out.claude_done,
                    Provider::Codex => &mut out.codex_done,
                };
                if done.remove(&chat) {
                    out.left_for_later += 1;
                }
            }
        }
    }
}
