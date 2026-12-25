//! Bind the evidence to the exact checkout before any command or review runs.
use super::{json, Ctx, Missions, Project, Ran, Target, Value};

impl Missions {
    pub(super) fn initial_evidence(
        &self,
        project: &Project,
        ctx: &Ctx,
        target: &Target,
        started: i64,
        candidate: &Value,
        entry: &Value,
    ) -> Result<Value, Ran> {
        let protected: Vec<String> = entry["protectedPaths"].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(str::to_owned)).collect();
        let touched = if target.candidate.is_some() {
            crate::merge::protected_touched(candidate, &protected)
        } else {
            target.files.iter().filter_map(|f| f["path"].as_str()).filter(|f| protected.iter().any(|p| if p.ends_with('/') { f.starts_with(p.as_str()) } else { f == p })).map(str::to_owned).collect()
        };
        let mut evidence = json!({
            "workspaceId": project.workspace_id, "agentId": ctx.agent.agent_id,
            "turnNo": ctx.turn_no, "runId": ctx.run_id, "requirementRev": ctx.rev, "kind": ctx.check.kind, "covers": ctx.covers,
            "checkId": entry["id"], "command": entry["command"],
            "cwd": target.cwd, "protectedPaths": protected, "changedTests": touched,
            "candidateCommit": candidate["commit"], "candidateTree": candidate["tree"], "targetSha": candidate["target"],
            "files": target.files, "folder": target.folder,
            "startedAtMs": started, "runner": "app", "ownCheckout": ctx.agent.worktree_path.is_some(),
        });
        if ctx.run_id.is_some() && !target.files.is_empty() {
            evidence["claimContext"] = json!({"zone": self.agent_zone(project, &ctx.agent),
                "held": target.pending_held, "excluded": candidate["heldExcluded"]});
        }
        if let Some(folder) = target.folder.as_deref().filter(|_| ctx.agent.worktree_path.is_some()) {
            match crate::merge::checked_links(std::path::Path::new(folder), candidate) {
                Ok(links) => {
                    for (path, hash) in links {
                        if let Some(file) = evidence["files"].as_array_mut()
                            .and_then(|files| files.iter_mut().find(|f| f["path"] == path))
                        {
                            file["sha256"] = json!(hash);
                        }
                    }
                }
                Err((reason, path)) => {
                    evidence["endedAtMs"] = json!(self.ports.now_ms());
                    let submodule = (!path.is_empty()).then_some(path);
                    return Err(Ran { outcome: "unable", reason: Some(reason), submodule, evidence });
                }
            }
        }
        Ok(evidence)
    }
}
