//! The retained-copy preview observes owners once, in store order.
//! Removal still rereads current ownership and the receipt under the copy lock.
use super::{copy_repository, copy_row, failure, read_copy_receipt, CopyRow};
use super::super::missions;
use codevalanche_agent_runtime::AgentResult;
use codevalanche_missions::{Agent, Ports, Project};
use std::collections::{hash_map::Entry, HashMap};
use std::{fs, path::{Path, PathBuf}};

pub(super) struct Candidate<'a> {
    pub(super) path: PathBuf,
    pub(super) first: Option<&'a Agent>,
    pub(super) shared: bool,
}

pub(super) fn owned_paths(agents: &[Agent]) -> (Vec<Candidate<'_>>, HashMap<PathBuf, usize>) {
    let mut seen: HashMap<PathBuf, usize> = HashMap::new();
    let mut copies: Vec<Candidate<'_>> = Vec::new();
    for agent in agents {
        let Some(path) = agent.worktree_path.as_deref() else { continue };
        match seen.entry(PathBuf::from(path)) {
            Entry::Occupied(index) => copies[*index.get()].shared = true,
            Entry::Vacant(slot) => {
                copies.push(Candidate {
                    path: slot.key().clone(),
                    first: Some(agent),
                    shared: false,
                });
                slot.insert(copies.len() - 1);
            }
        }
    }
    (copies, seen)
}

pub(super) fn inventory(project: &Project) -> AgentResult<Vec<CopyRow>> {
    let Some(engine) = missions::engine() else {
        return Ok(vec![]);
    };
    let Some(ports) = missions::ports() else {
        return Ok(vec![]);
    };
    let ctx = ports.context(project, "req_g3b_inventory");
    let manifest =
        codevalanche_projects::registry::read_manifest(&ctx.projects, &project.workspace_id)
            .map_err(|_| failure("missions_copy_unavailable", String::new()))?;
    let agents = engine
        .store
        .agents(&project.workspace_id)
        .map_err(|_| failure("missions_copy_unavailable", String::new()))?;
    let (mut copies, mut seen) = owned_paths(&agents);
    let managed =
        codevalanche_projects::git::owned_worktree_path(&ctx.projects, &manifest, "inventory");
    let legacy = ctx
        .projects
        .root(&manifest)
        .map_err(|_| failure("missions_copy_unavailable", String::new()))?
        .join(".creator-worktrees");
    for parent in [managed.parent().map(Path::to_path_buf), Some(legacy)]
        .into_iter()
        .flatten()
    {
        if let Ok(entries) = fs::read_dir(parent) {
            for entry in entries.take(5000).flatten() {
                if entry
                    .file_type()
                    .is_ok_and(|t| t.is_dir() && !t.is_symlink())
                    && !seen.contains_key(&entry.path())
                {
                    let path = entry.path();
                    seen.insert(path.clone(), copies.len());
                    copies.push(Candidate { path, first: None, shared: false });
                }
            }
        }
    }
    let now = missions::now_ms();
    let mut rows = vec![];
    for Candidate { path, first: agent, shared } in copies {
        if !path.is_dir() {
            continue;
        }
        let idle = !shared && agent.is_none_or(|a| {
            ports.conversation_admitted(project, &a.conversation_id) == Some(false)
        });
        // R4 (RV2b N1): each copy through the repository it was made from.
        let receipt = read_copy_receipt(&path);
        let Some(repo) = copy_repository(&engine, &ports, project, agent, receipt.as_ref()) else {
            continue;
        };
        if let Some(row) = copy_row(&path, agent, idle, &repo, now, receipt) {
            rows.push(row);
        }
    }
    Ok(rows)
}

pub(super) fn row_id(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(path.to_string_lossy().as_bytes()))
}
pub(super) fn directory_size(root: &Path) -> (u64, bool) {
    let began = std::time::Instant::now();
    let mut pending = vec![root.to_path_buf()];
    let mut size = 0u64;
    let mut count = 0;
    while let Some(path) = pending.pop() {
        if count > 100_000 || began.elapsed() > std::time::Duration::from_millis(100) {
            return (size, true);
        }
        let Ok(entries) = fs::read_dir(path) else {
            return (size, true);
        };
        for entry in entries.flatten() {
            count += 1;
            if count > 100_000 || began.elapsed() > std::time::Duration::from_millis(100) {
                return (size, true);
            }
            let Ok(m) = fs::symlink_metadata(entry.path()) else {
                continue;
            };
            let linked = codevalanche_platform::paths::is_link_or_reparse(&m);
            if linked {
                continue;
            }
            if m.is_dir() {
                pending.push(entry.path())
            } else {
                size = size.saturating_add(m.len())
            }
        }
    }
    (size, false)
}
