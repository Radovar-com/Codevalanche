//! An independent batch of workers shares one review. Never check out a
//! worker's branch over another worker. Only the owner can move the base.
use super::*;

pub(super) fn changed() -> MissionsError {
    MissionsError::conflict(
        "projects_merge_changed",
        "The team result is unavailable or changed. Review it again.",
    )
}

fn members(m: &Value) -> MissionsResult<Vec<String>> {
    let ids: Vec<String> = serde_json::from_value(m["team"].clone()).map_err(|_| changed())?;
    if ids.len() < 2 {
        return Err(changed());
    }
    Ok(ids)
}

// Concurrent last checks can both see a complete batch. Serialize only that
// batch, outside the engine and Git locks, even while running project tests.
pub(super) fn batch_lock(id: &str) -> Arc<Mutex<()>> {
    repo_lock(RepoScope::Batch(id))
}

/// Rechecking one member withdraws the previous review even when the
/// member is not the one carrying the review. Keep its verified part.
pub(super) fn withdraw_review(project: &mut Project, state: &Value) {
    if state["state"] == "ready" {
        return;
    }
    for id in state["team"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        let Some(m) = project.settings.agent_merges.get_mut(id) else {
            continue;
        };
        if m["team"] != state["team"] || m["state"] != "ready" {
            continue;
        }
        m["state"] = json!("part");
        m["files"] = m["candidate"]["files"].clone();
        if let Some(fields) = m.as_object_mut() {
            fields.retain(|key, _| key == "team" || !key.starts_with("team"));
        }
    }
}

fn clean(path: &str, commit: &str) -> bool {
    checkout_at(path, commit, &[])
        && git_run(
            Path::new(path),
            &["ls-files", "--others", "--exclude-standard", "-z"],
            None,
            Run::Read,
        )
        .is_ok_and(|raw| raw.is_empty())
}

/// Git's default status hides ignored files. Even an ignored local scratch
/// file is enough to keep the whole checkout on Stop or after delivery.
pub(crate) fn unchanged_copy(path: &str, expected: &str) -> bool {
    !expected.is_empty()
        && checkout_at(path, expected, &[])
        && git_run(
            Path::new(path),
            &["ls-files", "--others", "--directory", "-z"],
            None,
            Run::Read,
        )
        .is_ok_and(|raw| raw.is_empty())
}

/// The native host cannot associate a shared checkout with an agent. Its
/// identity comes only from the successful delivery, never its folder name.
/// The host separately checks its creation receipt and admission lock.
pub fn applied_team_checkout<'a>(project: &'a Project, path: &str) -> Option<&'a str> {
    let m = project.settings.agent_merges.values().find(|m| {
        m["state"] == "delivered"
            && m["team"].is_array()
            && m["candidate"]["worktree"].as_str() == Some(path)
            && m["candidate"]["commit"] == m["commit"]
    })?;
    let key = m["teamCopyKey"].as_str()?;
    let suffix = key.strip_prefix("cwc_team_")?;
    if suffix.len() != 24 || !suffix.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    unchanged_copy(path, m["commit"].as_str()?).then_some(key)
}

impl Missions {
    fn team_inputs(&self, project: &Project, ids: &[String]) -> MissionsResult<Vec<Agent>> {
        if project.lifecycle != Lifecycle::Active
            || !project.settings.local_access
            || project.settings.unreadable
        {
            return Err(changed());
        }
        let mut agents = Vec::new();
        for id in ids {
            let agent = self.store.agent(id)?.ok_or_else(changed)?;
            let m = project.settings.agent_merges.get(id).ok_or_else(changed)?;
            if agent.workspace_id != project.workspace_id
                || !self.merge_may_run(project, &agent)
                || self
                    .ports
                    .conversation_admitted(project, &agent.conversation_id)
                    != Some(false)
                || agent
                    .run_id
                    .as_deref()
                    .is_some_and(|run| self.ports.run_executing(run))
                || m["team"] != json!(ids)
                || !matches!(m["state"].as_str(), Some("part" | "ready" | "none"))
            {
                return Err(changed());
            }
            let w = agent.worktree_path.as_deref().ok_or_else(changed)?;
            let candidate = &m["candidate"];
            if m["state"] == "none" {
                if m.get("reason").is_some() || !changed_in_checkout(w).is_empty() {
                    return Err(changed());
                }
            } else if candidate["worktree"] != w
                || !clean(w, candidate["commit"].as_str().ok_or_else(changed)?)
                || self.evidence_is_for_other(&project.workspace_id, id, candidate)?
            {
                return Err(changed());
            }
            agents.push(agent);
        }
        Ok(agents)
    }

    pub(crate) fn combine_team(&self, ws: &str, id: &str) -> MissionsResult<Value> {
        let ids = members(
            self.project_of(ws)?
                .settings
                .agent_merges
                .get(id)
                .ok_or_else(changed)?,
        )?;
        let lock = batch_lock(&ids[0]);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let project = self.project_of(ws)?;
        let stop = self.store.watch_value(ws, "team-stop")?;
        let still_wanted = || -> MissionsResult<()> {
            if stop != self.store.watch_value(ws, "team-stop")?
                || stop.is_some() && stop == project.coordinator_run_id
            {
                return Err(changed());
            }
            Ok(())
        };
        still_wanted()?;
        let merges = &project.settings.agent_merges;
        for key in &ids {
            let m = merges.get(key).ok_or_else(changed)?;
            if !matches!(m["state"].as_str(), Some("part" | "none"))
                || !self.passed_now(&project, key)
            {
                if m.get("state").is_none() || m["state"] == "part" {
                    return Ok(json!({"state":"part","teamSize":ids.len()}));
                }
                return Ok(m.clone());
            }
        }
        let agents = self.team_inputs(&project, &ids)?;
        let parts: Vec<_> = agents
            .iter()
            .filter(|a| merges[&a.agent_id]["state"] == "part")
            .collect();
        let Some(&leader) = parts.first() else {
            return Ok(merges[id].clone());
        };
        let first = &merges[&leader.agent_id]["candidate"];
        let target = first["target"].as_str().ok_or_else(changed)?;
        let main = Path::new(first["folder"].as_str().ok_or_else(changed)?);
        if rev(main, "HEAD").as_deref() != Some(target)
            || current_branch(main).as_deref() != first["baseBranch"].as_str()
        {
            return Err(changed());
        }
        let mut commands = Vec::new();
        for a in &agents {
            let checks = self.store.agent_checks(ws, &a.agent_id)?;
            let ev = checks
                .last()
                .and_then(|row| row.evidence.as_ref())
                .ok_or_else(changed)?;
            if ev["kind"] == "command"
                && ev["checkId"].is_string()
                && !commands.contains(&ev["checkId"])
            {
                if !project.settings.checks.iter().any(|entry| {
                    entry["id"] == ev["checkId"]
                        && entry["command"] == ev["command"]
                        && entry["kind"] != "setup"
                }) {
                    return Err(changed());
                }
                commands.push(ev["checkId"].clone());
            }
        }
        if commands.is_empty() {
            self.mark_stale(ws, id, "team_needs_command")?;
            return Ok(json!({"state":"team_needs_command","teamSize":ids.len(),
                "agent":id, "note":"Verify this member again with the project's test command to check the combined result."}));
        }
        // Separate receipts even for another attempt after a failed test or a
        // conflict. An earlier integration checkout may hold a human edit.
        let key = format!(
            "cwc_team_{}",
            hex(
                &format!("{}:{:?}", ids[0], std::time::SystemTime::now()),
                24
            )
        );
        let path = self.ports.create_worktree_at(
            &self.for_agent(&project, &leader.agent_id),
            &key,
            target,
        )?;
        let w = Path::new(&path);
        if !main_folder(w).is_some_and(|root| same_folder(&root, main))
            || same_folder(w, main)
            || agents
                .iter()
                .any(|a| a.worktree_path.as_deref().is_none_or(|path| same_folder(w, Path::new(path))))
            || !clean(&path, target)
        {
            return Err(changed());
        }
        let base =
            worktree_base(&path, project.settings.merge_reference.as_ref()).ok_or_else(changed)?;
        {
            let repo = repo_lock(main);
            let _guard = repo.lock().unwrap_or_else(|e| e.into_inner());
            for agent in parts {
                still_wanted()?;
                let part = &merges[&agent.agent_id];
                let c = &part["candidate"];
                let (reason, rows) = program_rows(Some(w), main, Some(&base));
                if !rows.is_empty()
                    || reason == "nobase"
                    || c["target"] != target
                    || c["folder"] != first["folder"]
                    || c["baseBranch"] != first["baseBranch"]
                {
                    return Err(changed());
                }
                let commit = c["commit"].as_str().ok_or_else(changed)?;
                let prior = rev(w, "HEAD").ok_or_else(changed)?;
                if let Err((_, message)) = git(
                    w,
                    &["merge", "--no-edit", "--no-overwrite-ignore", "-q", commit],
                    Run::Hooks,
                ) {
                    let files: Vec<_> = read(w, &["diff", "--name-only", "--diff-filter=U", "-z"])
                        .unwrap_or_default()
                        .split('\0')
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect();
                    if files.is_empty() {
                        return Err(MissionsError::conflict(
                            "projects_team_merge_failed",
                            text::bound(&message, 300),
                        ));
                    }
                    // Preserve the actual conflict. Its resolution goes to the
                    // worker only via the existing owner choice.
                    let conflict = GitMerge::Conflict {
                        branch: part["branch"].as_str().unwrap_or_default().into(),
                        target: prior,
                        diffs: conflict_diffs(w, &files),
                        files,
                    };
                    let mut state = self.state_of(&conflict, Some(part), "prepare");
                    state["teamWorktree"] = json!(path);
                    still_wanted()?;
                    return self.store_merge(&project, agent, Some(part), state, true);
                }
            }
        }
        // The normal prepare path repeats the sensitive-file and hook checks
        // on the union and makes exactly one commit on the owner's old HEAD.
        let GitMerge::Ready {
            branch, candidate, ..
        } = prepare(&path, "Team changes", Some(&base), &Value::Null)
        else {
            return Err(changed());
        };
        if candidate["target"] != target || candidate["baseBranch"] != first["baseBranch"] {
            return Err(changed());
        }
        let mut state = merges[&leader.agent_id].clone();
        state["teamBase"] = base;
        state["teamCopyKey"] = json!(key);
        state["teamBranch"] = json!(branch);
        state["teamCandidate"] = candidate.clone();
        state["teamSize"] = json!(ids.len());
        state["files"] = candidate["files"].clone();
        state["atMs"] = json!(self.ports.now_ms());
        for command in commands {
            still_wanted()?;
            let evidence = self.check_team_command(&project, leader, &candidate, &command)?;
            still_wanted()?;
            let passed = evidence["outcome"] == "passed";
            state["teamCheck"] = evidence;
            if !passed {
                state["state"] = json!("team_failed");
                self.mark_stale(ws, &leader.agent_id, "team_check_failed")?;
                return self.store_merge(
                    &project,
                    leader,
                    Some(&merges[&leader.agent_id]),
                    state,
                    false,
                );
            }
        }
        if !clean(&path, candidate["commit"].as_str().ok_or_else(changed)?) {
            return Err(changed());
        }
        let current = self.project_of(ws)?;
        self.team_inputs(&current, &ids)?;
        if ids.iter().any(|k| {
            current.settings.agent_merges.get(k) != merges.get(k)
                || current.settings.agent_checks.get(k) != project.settings.agent_checks.get(k)
        }) {
            return Err(changed());
        }
        still_wanted()?;
        state["state"] = json!("ready");
        state["teamRevision"] = candidate["commit"].clone();
        state["teamInputs"] = json!(ids
            .iter()
            .map(|k| merges[k]["candidate"]["commit"].clone())
            .collect::<Vec<_>>());
        self.store_merge(
            &project,
            leader,
            Some(&merges[&leader.agent_id]),
            state,
            true,
        )
    }

    pub(crate) fn team_choice(
        &self,
        ws: &str,
        agent: &Agent,
        action: &str,
        revision: Option<&str>,
    ) -> MissionsResult<Agent> {
        let id = &agent.agent_id;
        let ids = members(
            self.project_of(ws)?
                .settings
                .agent_merges
                .get(id)
                .ok_or_else(changed)?,
        )?;
        let lock = batch_lock(&ids[0]);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let project = self.project_of(ws)?;
        let merge = project.settings.agent_merges.get(id).ok_or_else(changed)?;
        let candidate = &merge["teamCandidate"];
        let ready = merge["state"] == "ready"
            && revision.is_some()
            && revision == merge["teamRevision"].as_str()
            && revision == candidate["commit"].as_str();
        let mut result = merge.clone();
        let applied_path = match action {
            "merge_decline" | "merge_cancel"
                if ready
                    || (revision.is_none()
                        && matches!(
                            merge["state"].as_str(),
                            Some("held" | "waiting" | "team_failed" | "failed")
                        )) =>
            {
                result["state"] = json!("declined");
                None
            }
            "merge_deliver" if ready => {
                let path = candidate["worktree"].as_str().ok_or_else(changed)?;
                let revision = revision.ok_or_else(changed)?;
                let agents = self.team_inputs(&project, &ids)?;
                let commits: Vec<_> = ids
                    .iter()
                    .map(|k| project.settings.agent_merges[k]["candidate"]["commit"].clone())
                    .collect();
                if merge["teamInputs"] != json!(commits)
                    || merge["teamCheck"]["outcome"] != "passed"
                    || !crate::verify::evidence_matches(&merge["teamCheck"], candidate)
                    || !clean(path, revision)
                    || !merge["teamBase"].is_object()
                {
                    return Err(changed());
                }
                let conversations = agents
                    .iter()
                    .map(|a| (a.conversation_id.clone(), a.title.clone()))
                    .collect::<Vec<_>>();
                let _admission = self
                    .ports
                    .archive_admission_guard(&project, &conversations)?;
                let fresh = self.project_of(ws)?;
                if fresh.lifecycle != Lifecycle::Active
                    || !fresh.settings.local_access
                    || ids.iter().any(|k| {
                        fresh.settings.agent_merges.get(k) != project.settings.agent_merges.get(k)
                            || fresh.settings.agent_checks.get(k)
                                != project.settings.agent_checks.get(k)
                    })
                {
                    return Err(changed());
                }
                let pushes = self.store.pushes_over(ws).ok();
                let outcome = deliver(
                    candidate,
                    merge["teamBranch"].as_str().ok_or_else(changed)?,
                    Some(&merge["teamBase"]),
                );
                if !matches!(outcome, GitMerge::Merged { .. }) {
                    return Err(changed());
                }
                result = self.state_of(&outcome, Some(merge), "deliver");
                result["candidate"] = candidate.clone();
                result["folder"] = candidate["folder"].clone();
                result["base"] = merge["teamBase"].clone();
                result["teamCopyKey"] = merge["teamCopyKey"].clone();
                result["teamSize"] = json!(ids.len());
                if let Some(over) = pushes {
                    result["pushesOver"] = json!(over);
                }
                Some(path)
            }
            _ => return Err(changed()),
        };
        let applied = applied_path.is_some();
        let stored = result.clone();
        let owner = id.clone();
        let expected = project.settings.agent_merges.clone();
        let project = self.store.update_project(ws, move |p| {
            for k in &ids {
                if p.settings.agent_merges.get(k) != expected.get(k) {
                    return Err(changed());
                }
            }
            for k in ids {
                if k == owner {
                    p.settings.agent_merges.insert(k, stored.clone());
                } else if let Some(m) = p.settings.agent_merges.get_mut(&k) {
                    m["state"] = json!(if applied { "included" } else { "declined" });
                    m["teamLeader"] = json!(owner);
                    if applied {
                        m["commit"] = stored["commit"].clone();
                    }
                }
            }
            Ok(())
        })?;
        self.ports.changed(&project);
        self.merge_line(
            &project,
            agent,
            if applied { "delivered" } else { "declined" },
            &result,
        )?;
        if let Some(path) = applied_path {
            if applied_team_checkout(&project, path).is_some() {
                let _ = self
                    .ports
                    .remove_unchanged_worktree(&self.for_agent(&project, id), path);
            }
        }
        Ok(self.store.agent(id)?.unwrap_or_else(|| agent.clone()))
    }
}
