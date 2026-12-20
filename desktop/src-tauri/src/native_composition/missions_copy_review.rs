//! A path is reusable. An owner's confirmation is for one specific clean
//! checkout, its owner and the branch into which its work was delivered.
use super::{copy_has_no_local_files, removal_receipt, Receipt};
use codevalanche_missions::{Agent, AgentState, Ports, Project};
use codevalanche_projects::git;
use sha2::{Digest, Sha256};
use std::path::Path;

fn same_copy(a: &Path, b: &Path) -> bool {
    a == b || a.canonicalize().ok().zip(b.canonicalize().ok()).is_some_and(|(x, y)| x == y)
}

pub(super) fn identity(
    path: &Path,
    repo: &Path,
    agent: Option<&Agent>,
    receipt: Option<&Receipt>,
) -> Result<String, &'static str> {
    let unknown = "unconfirmed";
    if agent.is_some_and(|a| {
        !matches!(
            a.state,
            AgentState::Idle | AgentState::Done | AgentState::Failed | AgentState::Cancelled
        )
    }) {
        return Err("busy");
    }
    if (agent.is_none() && receipt.is_none()) || !git::registered_worktree(repo, path) {
        return Err(unknown);
    }
    let marker = path.join(".git");
    let pointer = std::fs::read_to_string(&marker).map_err(|_| unknown)?;
    let admin = path.join(pointer.strip_prefix("gitdir: ").ok_or(unknown)?.trim_end());
    if ["locked", "index.lock"]
        .iter()
        .any(|name| admin.join(name).try_exists().unwrap_or(true))
    {
        return Err("busy");
    }
    if !copy_has_no_local_files(path) {
        return Err("local");
    }
    let branch = |at: &Path| {
        git::run(at, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map_err(|_| unknown)
    };
    let own = branch(path)?;
    if let Some(r) = receipt {
        if r.path != path
            || !same_copy(&r.repository, repo)
            || r.conversation.is_empty()
            || agent.is_some_and(|a| r.conversation != a.conversation_id)
            || r.branch.as_deref().is_some_and(|b| b != own.trim())
        {
            return Err(unknown);
        }
    }
    let target = branch(repo)?;
    let head = git::run(path, &["rev-parse", "HEAD"]).map_err(|_| unknown)?;
    let base = git::run(repo, &["rev-parse", "HEAD"]).map_err(|_| unknown)?;
    if git::run(
        repo,
        &["merge-base", "--is-ancestor", head.trim(), base.trim()],
    )
    .is_err()
    {
        return Err("undelivered");
    }
    let marker_time = marker
        .metadata()
        .and_then(|m| m.modified())
        .map_err(|_| unknown)?;
    let owner = agent.map(|a| {
        (
            &a.workspace_id,
            &a.agent_id,
            &a.conversation_id,
            a.revision,
            &a.run_id,
            a.state,
        )
    });
    let identity = (
        path,
        repo,
        pointer,
        marker_time,
        owner,
        receipt,
        own,
        head,
        target,
        base,
    );
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&identity).map_err(|_| unknown)?)
    ))
}

/// Preview for the Disk space row. Take the same receipt and use the same
/// eligibility test as per-project cleanup, without invoking removal.
pub(crate) fn settled(project: &Project, agent: &Agent, path: &Path) -> Option<String> {
    let ports = super::super::missions::ports()?;
    if ports.conversation_admitted(project, &agent.conversation_id) != Some(false) {
        return None;
    }
    let super::RepoChoice::Repo { root, .. } = ports.repo_choice(project) else {
        return None;
    };
    let held = removal_receipt(path, false).ok()?;
    identity(path, &root, Some(agent), held.as_ref().map(|h| &h.receipt)).ok()
}

/// Admission and receipt locks are held by the caller. A new owner,
/// including a second owner of the same copy, invalidates the old decision.
pub(super) fn matches(
    project: &Project,
    path: &Path,
    repo: &Path,
    expected: &str,
    receipt: Option<&Receipt>,
) -> bool {
    let Some(engine) = super::super::missions::engine() else {
        return false;
    };
    let Ok(agents) = engine.store.agents(&project.workspace_id) else {
        return false;
    };
    matches_owners(&agents, path, repo, expected, receipt)
}

pub(super) fn matches_owners(
    agents: &[Agent],
    path: &Path,
    repo: &Path,
    expected: &str,
    receipt: Option<&Receipt>,
) -> bool {
    let mut owners = agents.iter().filter(|a| {
        a.worktree_path
            .as_deref()
            .is_some_and(|p| same_copy(Path::new(p), path))
    });
    let agent = owners.next();
    owners.next().is_none() && identity(path, repo, agent, receipt).is_ok_and(|id| id == expected)
}
