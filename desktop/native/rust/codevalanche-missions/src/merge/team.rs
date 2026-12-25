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

pub(super) fn clean(path: &str, commit: &str) -> bool {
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
            worktree_base(&path, project.settings.merge_reference.as_ref(), first["baseBranch"].as_str()).ok_or_else(changed)?;
        {
            let repo = repo_lock(main);
            let _guard = repo.lock().unwrap_or_else(|e| e.into_inner());
            // N04: a part whose owner merged others into it to end a conflict
            // carries them: those are not merged a second time.
            let carried: BTreeSet<&str> = parts.iter().flat_map(|a| merges[&a.agent_id]["resolvedParts"].as_array())
                .flatten().filter_map(Value::as_str).collect();
            let mut taken: Vec<(&Agent, String)> = Vec::new();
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
                let content = hold::content_of(c);
                if carried.contains(content.as_str()) {
                    taken.push((agent, content));
                    continue;
                }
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
                    let touches = |other: &Agent| merges[&other.agent_id]["candidate"]["files"].as_array()
                        .is_some_and(|own| own.iter().any(|f| f.as_str().is_some_and(|f| files.iter().any(|c| c == f))));
                    let mut with: Vec<&str> = taken.iter().filter(|(other, _)| touches(other)).map(|(other, _)| other.agent_id.as_str()).collect();
                    if with.is_empty() {
                        with = taken.iter().map(|(other, _)| other.agent_id.as_str()).collect();
                    }
                    let with = json!(with);
                    // Preserve the actual conflict. Its resolution goes to the
                    // worker only via the existing owner choice.
                    let conflict = GitMerge::Conflict {
                        branch: part["branch"].as_str().unwrap_or_default().into(),
                        target: prior.clone(),
                        diffs: conflict_diffs(w, &files),
                        files,
                    };
                    let mut state = self.state_of(&conflict, Some(part), "prepare");
                    state["teamWorktree"] = json!(path);
                    state["candidate"] = c.clone();
                    state["conflictWith"] = with;
                    state["conflictTip"] = json!(prior);
                    state["conflictParts"] = json!(taken.iter().map(|(_, content)| content).collect::<Vec<_>>());
                    still_wanted()?;
                    return self.store_merge(&project, agent, Some(part), state, true);
                }
                taken.push((agent, content));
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

    /// N04: two members changed the same thing and the owner keeps one of
    /// them: "merge_this" leaves out the work it conflicts with, "merge_other"
    /// leaves out this one. What is left out stays in its own copy and can be
    /// merged later; what is left waits for the owner's "Merge", as a team does.
    pub(crate) fn keep_one_variant(&self, ws: &str, agent: &Agent, this: bool, shown: Option<&str>) -> MissionsResult<Agent> {
        let id = &agent.agent_id;
        let ids = members(self.project_of(ws)?.settings.agent_merges.get(id).ok_or_else(changed)?)?;
        let lock = batch_lock(&ids[0]);
        let guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let project = self.project_of(ws)?;
        let merge = project.settings.agent_merges.get(id).ok_or_else(changed)?;
        let with: Vec<String> = serde_json::from_value(merge["conflictWith"].clone()).unwrap_or_default();
        let known = with.iter().all(|other| ids.contains(other) && project.settings.agent_merges.get(other).is_some_and(|m| m["state"] == "part"));
        if merge["state"] != "waiting" || merge["reason"] != "conflict" || with.is_empty() || !known
            || shown.is_some_and(|shown| merge["conflictTip"] != shown) {
            return Err(changed());
        }
        let out: Vec<String> = if this { with } else { vec![id.clone()] };
        let left: Vec<String> = ids.iter().filter(|k| !out.contains(k)).cloned().collect();
        let (now, expected) = (self.ports.now_ms(), project.settings.agent_merges.clone());
        let (gone, kept) = (out.clone(), left.clone());
        // Who is told of what: those left out, and the one left alone once it is ready.
        let mut about = vec![];
        for k in out.iter().chain(left.first().filter(|_| left.len() == 1)) {
            about.extend(self.store.agent(k)?);
        }
        let of = ws.to_owned();
        let project = self.store.update_project_with(ws, move |p, conn, at| {
            if ids.iter().any(|k| p.settings.agent_merges.get(k) != expected.get(k)) {
                return Err(changed());
            }
            for k in &ids {
                let Some(m) = p.settings.agent_merges.get_mut(k) else { return Err(changed()) };
                if let Some(fields) = m.as_object_mut() {
                    fields.retain(|key, _| !key.starts_with("team") && !key.starts_with("conflict") && key != "diffs");
                }
                let candidate = m["candidate"].clone();
                if gone.contains(k) {
                    m["state"] = json!("declined");
                } else {
                    if kept.len() > 1 {
                        m["team"] = json!(kept);
                    }
                    if candidate.is_object() {
                        m["state"] = json!(if kept.len() > 1 { "part" } else { "ready" });
                    }
                }
                if candidate.is_object() {
                    m["files"] = candidate["files"].clone();
                    m["target"] = candidate["baseBranch"].clone();
                }
                m.as_object_mut().map(|m| (m.remove("reason"), m.remove("remade")));
                m["atMs"] = json!(now);
            }
            for other in &about {
                let merge = &p.settings.agent_merges[&other.agent_id];
                let line = if gone.contains(&other.agent_id) { "declined" } else { "ready" };
                if merge["state"] == line {
                    OwedLine::new(other, line, merge, now).keep(conn, &of, at)?;
                }
            }
            Ok(())
        })?;
        drop(guard);
        self.ports.changed(&project);
        self.tell_lines_now(ws);
        if left.len() > 1 {
            self.combine_team(ws, &left[0])?;
        }
        Ok(self.store.agent(id)?.unwrap_or_else(|| agent.clone()))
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
                    // The screen says which version its card showed (N02); an older one said none.
                    || (revision.is_none_or(|r| merge["teamRevision"].as_str().or_else(|| super::shown_version(merge)) == Some(r))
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
        let line = OwedLine::new(agent, if applied { "delivered" } else { "declined" }, &result, self.ports.now_ms());
        let of = ws.to_owned();
        let project = self.store.update_project_with(ws, move |p, conn, now| {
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
            line.keep(conn, &of, now)
        })?;
        self.ports.changed(&project);
        self.tell_lines_now(ws);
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
