//! ShellPorts: create and remove an agent's checkout (worktree) for a project.
//! Moved out of `missions.rs` unchanged (28 Nov 2026).

use super::*;

impl ShellPorts {
    pub(super) fn create_worktree_from(&self, project: &Project, conversation_id: &str, start_point: &str, source: &str) -> MissionsResult<String> {
        let ctx = self.context(project, "req_missions_worktree");
        let manifest = registry::read_manifest(&ctx.projects, &project.workspace_id)
            .map_err(|e| MissionsError::new(e.status, "missions_worktree_failed", e.message))?;
        // G3b: new copies live in app data; existing recorded copies stay put.
        let RepoChoice::Repo { root: repo, .. } = self.repo_choice(project) else {
            return Err(MissionsError::conflict("missions_worktree_failed", repo_roots::NOT_FOUND_TEXT.to_owned()));
        };
        let body = json!({
            "action": "worktree-create",
            // Git also uses the checkout name under .git/worktrees on Windows.
            "branch": format!("projects/worker-{}", hex(conversation_id, 20)),
            "createBranch": true,
            "startPoint": start_point,
            "worktreeSource": source,
            // n10 Z9: the conversation's own checkout, asked for again after
            // the app closed before writing it down, is found, not made twice.
            "reuseOwn": true,
        });
        let answer = codevalanche_projects::git::handle_owned_worktree_in_with_settings(
            &ctx.projects, &manifest, &repo, conversation_id, &body, self.checkout_settings_path.as_deref(),
        ).map_err(|e| MissionsError::new(e.status, "missions_worktree_failed", e.message))?;
        let result = if answer["result"].is_object() { &answer["result"] } else { &answer };
        match result["worktreePath"].as_str() {
            Some(path) if result["ok"] != false => {
                // C1: the branch the new copy really has (prefix and collision
                // suffix included), read from the copy; none for a reused one.
                let branch = (result["reusedExisting"] != true)
                    .then(|| codevalanche_projects::git::run(Path::new(path), &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok())
                    .flatten()
                    .map(|b| b.trim().to_owned())
                    .filter(|b| !b.is_empty());
                super::super::missions_worktrees::created(Path::new(path), &repo, conversation_id, branch)
                    .map_err(|_| MissionsError::conflict("missions_worktree_failed", "The checkout receipt could not be saved."))?;
                // 1.1.73.6: the repository's installed packages, best effort.
                super::super::missions_packages::share_packages(Path::new(path), &repo);
                Ok(path.to_owned())
            },
            _ => Err(MissionsError::conflict(
                "missions_worktree_failed",
                result["message"].as_str().unwrap_or("The agent's checkout could not be created.").to_owned(),
            )),
        }
    }

    pub(super) fn remove_checkout(&self, project: &Project, path: &str, only_new: bool) -> bool {
        self.remove_checkout_checked(project, path, only_new, None)
    }

    pub(crate) fn remove_reviewed_checkout(&self, project: &Project, path: &str, id: &str) -> bool {
        self.remove_checkout_checked(project, path, false, Some(id))
    }

    fn remove_checkout_checked(&self, project: &Project, path: &str, only_new: bool, review: Option<&str>) -> bool {
        // n10-G1a: through the repository the checkout was made from (R4-P4:
        // the agent's own, when it is bound to one).
        let Some(engine) = ENGINE.get() else { return false };
        let Ok(agents) = engine.store.agents(&project.workspace_id) else { return false };
        let Some(agent) = agents.iter().find(|a| a.worktree_path.as_deref() == Some(path)) else {
            return review.is_none() && !only_new && super::super::missions_worktrees::remove_delivered_team_copy(project, path);
        };
        let RepoChoice::Repo { root, .. } = self.repo_choice(&engine.agent_project(project, &agent.agent_id)) else { return false };
        let Ok(branch) = codevalanche_projects::git::run(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"]) else { return false };
        let branch = branch.trim().to_owned();
        let Ok(own) = codevalanche_projects::git::run(Path::new(path), &["symbolic-ref", "--quiet", "--short", "HEAD"]) else { return false };
        let own = own.trim().to_owned();
        let ctx = self.context(project, "req_missions_worktree_remove");
        let Ok(manifest) = registry::read_manifest(&ctx.projects, &project.workspace_id) else { return false };
        let body = json!({"action": "worktree-remove", "worktreePath": path, "originalBranch": branch});
        if !agent_checkout(engine, project, agent, Path::new(path), &self.root(project).unwrap_or_default()) { return false }
        let scope = RunScope { tenant_id: project.tenant_id.clone(), actor_id: project.owner_id.clone(), workspace_id: project.workspace_id.clone(), workspace_root: self.root(project).unwrap_or_default(), conversation_id: agent.conversation_id.clone() };
        let Ok(_admission) = self.runtime.services.host.lock_admission(&ctx, &scope) else { return false };
        if self.conversation_admitted(project, &agent.conversation_id) != Some(false) { return false }
        let remove = |recorded: Option<&str>| {
        let owned = codevalanche_projects::git::owned_worktree_path(&ctx.projects, &manifest, &agent.conversation_id);
        let answer = if owned == Path::new(path) {
            codevalanche_projects::git::handle_owned_worktree_in(&ctx.projects, &manifest, &root, &agent.conversation_id, &body)
        } else { codevalanche_projects::git::handle_worktree_in(&ctx.projects, &manifest, &root, &body) };
        let removed = answer.is_ok_and(|answer| {
                let result = if answer["result"].is_object() { &answer["result"] } else { &answer };
                result["ok"] == true
            });
        // C1: only the branch this copy was created with, never by name pattern.
        if let Some(own) = codevalanche_projects::git::branch_created_with_copy(recorded, Some(&own)).filter(|_| removed) {
            let _ = codevalanche_projects::git::run(&root, &["branch", "-d", "--end-of-options", own]);
        }
        removed
        };
        if let Some(id) = review {
            return super::super::missions_worktrees::remove_reviewed_copy(project, Path::new(path), &root, id, remove);
        }
        if only_new { super::super::missions_worktrees::compensate_new_copy(Path::new(path), remove) }
        else { super::super::missions_worktrees::remove_copy_when_idle(Path::new(path), remove) }
    }

}
