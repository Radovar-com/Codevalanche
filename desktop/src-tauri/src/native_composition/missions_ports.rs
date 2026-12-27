//! The missions engine's ports over the native runtime, the conversations store and the project folder (impl Ports for ShellPorts).
//! Moved out of `missions.rs` unchanged (28 Nov 2026).

use super::*;

impl ShellPorts {
    /// `conversation_admitted` without the runs `leave_out` names.
    fn admitted_but(&self, project: &Project, conversation_id: &str, leave_out: impl Fn(&str) -> bool) -> Option<bool> {
        let mut summaries = self.runtime.store.run_summary_scopes().ok()?;
        if summaries.iter().all(|s| s["terminal"] == true) {
            return Some(false);
        }
        summaries.retain(|s| s["terminal"] == true || !s["runId"].as_str().is_some_and(&leave_out));
        let firsts = self.runtime.store.first_events_for_wire().ok()?;
        // One unreadable first event never answers for every conversation (RV2 C12).
        let firsts: Vec<(String, Option<Value>)> = firsts.into_iter().map(|(id, first)| (id, first.try_value().ok())).collect();
        let summaries = without_turns_left_behind(summaries, &firsts, |run| self.cut_off(run));
        Some(conversation_has_open_run(&summaries, &firsts, &project.workspace_id, conversation_id))
    }

    /// A turn a restart cut off gets no end in the journal, and nothing of it lives.
    fn cut_off(&self, run: &str) -> bool {
        matches!(self.runtime.hosted_run_observation(run), Ok(Some(view)) if !view.running && view.state["status"] == "interrupted")
    }
}

impl Ports for ShellPorts {
    fn model_of_run(&self,run_id:&str)->Option<String> {
        let view=self.runtime.hosted_run_view(run_id).ok().flatten()?;
        view.state["toolCalls"].as_array()?.iter().rev()
            .find(|call|call["capabilityId"]=="external_agent.run")?
            .get("input")?.get("selectedModelId")?.as_str()
            .filter(|id|!id.is_empty()).map(str::to_owned)
    }
    /// Round 3 (H5): the run's journal, oldest first, from which the engine
    /// reads the context the meter on screen shows (`context_use`).
    fn run_events(&self, run_id: &str) -> Option<Vec<Value>> {
        self.runtime.store.read_run(run_id).ok()
    }
    fn wake_proven_not_dispatched(&self, run_id: &str) -> bool {
        self.run_events(run_id).is_some_and(|events| {
            events.first().is_some_and(|event| event["kind"] == "run.started")
                && events.iter().any(|event| matches!(event["kind"].as_str(), Some("run.failed" | "run.cancelled")))
                && !events.iter().any(|event| event["kind"] == "tool.requested" && event["payload"]["capabilityId"] == "external_agent.run")
        })
    }
    fn create_routine(&self, project: &Project, proposal: &codevalanche_missions::routines::RoutineProposal) -> MissionsResult<Value> {
        super::super::missions_routines::create(self,project,proposal)
    }
    fn list_routines(&self, project: &Project) -> MissionsResult<Vec<Value>> {
        super::super::missions_routines::list(self,project)
    }
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn owner_project_tasks(&self, project: &Project) -> Vec<Value> {
        let store = self.conversations(project);
        let Ok(rows) = codevalanche_conversations::conversations::list(&store, &project.workspace_id, "exclude") else {
            return Vec::new();
        };
        rows.into_iter()
            .filter_map(|row| {
                let id = row["id"].as_str()?.trim();
                if id.is_empty() || id == project.coordinator_conversation_id {
                    return None;
                }
                let title = row["title"].as_str().unwrap_or_default();
                let mut item = json!({
                    "conversationId": id,
                    "title": title,
                    "updatedAt": row["updatedAt"],
                    "readOnly": true,
                    "startedBy": "owner",
                });
                if let Some(model) = row["modelId"].as_str().filter(|m| !m.is_empty()) {
                    item["modelId"] = json!(model);
                }
                if let Some(recap) = row["lastReplyRecap"].as_str().filter(|r| !r.is_empty()) {
                    item["lastSummary"] = json!(recap);
                }
                Some(item)
            })
            .take(30)
            .collect()
    }

    fn create_conversation(&self, project: &Project, title: &str, key: &str) -> MissionsResult<String> {
        let input = json!({"title": title, "idempotencyKey": format!("missions-agent:{key}")});
        let row = codevalanche_conversations::conversations::create(&self.conversations(project), &project.workspace_id, &input)
            .map_err(|e| MissionsError::new(e.status, "missions_conversation_failed", e.message))?;
        row["id"].as_str().map(str::to_owned).ok_or_else(|| {
            MissionsError::new(500, "missions_conversation_failed", "The agent's conversation could not be created.")
        })
    }

    fn worktrees_supported(&self, project: &Project) -> bool {
        matches!(self.repo_choice(project), RepoChoice::Repo { .. })
    }

    /// n10-G1a (K10.1, K10.2): the project folder's repository (or the one
    /// above it), else one in its subfolders down to depth 2, the owner's
    /// `repoRoots` choice first.
    fn repo_choice(&self, project: &Project) -> RepoChoice {
        match self.root(project) {
            Ok(root) => repo_roots::choose(&root, &project.settings.repo_roots),
            Err(_) => RepoChoice::Folder { code: repo_roots::NOT_FOUND_CODE },
        }
    }

    /// As Claude removes an agent's worktree that changed nothing: only a
    /// checkout with no uncommitted files and no commit outside the project
    /// folder's branch is removed (`worktree-remove` refuses anything else,
    /// and links inside it), then its branch, with Git's safe delete.
    fn remove_unchanged_worktree(&self, project: &Project, path: &str) -> bool { self.remove_checkout(project, path, false) }
    fn compensate_new_worktree(&self, project: &Project, path: &str) -> bool { self.remove_checkout(project, path, true) }

    fn steady_poll(&self) -> bool {
        true
    }

    fn create_worktree(&self, project: &Project, conversation_id: &str) -> MissionsResult<String> {
        self.create_worktree_at(project, conversation_id, "HEAD")
    }

    /// n10 D2.2: a verifier's checkout starts at its agent's starting commit.
    fn create_worktree_at(&self, project: &Project, conversation_id: &str, start_point: &str) -> MissionsResult<String> {
        self.create_worktree_from(project, conversation_id, start_point, "commit")
    }

    fn create_worktree_from_local(&self, project: &Project, conversation_id: &str) -> MissionsResult<String> {
        self.create_worktree_from(project, conversation_id, "HEAD", "local")
    }

    fn worktree_source(&self, path: &str) -> Option<Value> {
        codevalanche_projects::git::owned_worktree_source(Path::new(path)).ok().flatten()
    }

    fn models(&self, project: &Project) -> MissionsResult<Vec<Value>> {
        agent_run::listed(self, project)
    }
    fn pr_status(&self, project: &Project, agent: &codevalanche_missions::Agent, repository: &str, branch: &str) -> MissionsResult<Value> {
        let root = agent.worktree_path.as_ref().map(PathBuf::from).or_else(|| match self.repo_choice(project) {
            RepoChoice::Repo { root, .. } => Some(root), _ => None,
        });
        Ok(root.map(|p| codevalanche_missions::remote::pr_status(&p, repository, branch)).unwrap_or_else(|| json!({"available":false})))
    }

    fn plan_usage(&self) -> Value {
        agent_run::plan_usage()
    }

    fn step_running_ms(&self, run_id: &str) -> Option<i64> {
        agent_run::step_running_ms(self, run_id)
    }

    /// K9.1 (n10 A2): the runtime's one table of failure codes (ERATA E5:
    /// the bridge is the real port, no copy of the table in Missions).
    fn failure_class(&self, code: &str) -> Option<codevalanche_missions::FailureClass> {
        failure_class_of(code)
    }

    fn step_now(&self, run_id: &str) -> Option<codevalanche_missions::engine::StepNow> {
        agent_run::step_now(self, run_id)
    }

    /// n10 F4 (F4.2): the files the run read, from its harness's plan lines.
    fn files_read(&self, _project: &Project, run_id: &str) -> Option<Vec<String>> {
        let events = self.runtime.store.read_run(run_id).ok()?;
        let chunks = events.iter().filter(|event| event["kind"] == "tool.stdout").filter_map(|event| event["payload"]["chunk"].as_str());
        codevalanche_missions::injection::read_paths(chunks)
    }

    /// n10 T3: what the run's native CLI reported after its answer, from the
    /// runtime's own durable channel. A read failure is "nothing yet".
    fn late_observations(&self, run_id: &str) -> Vec<Value> {
        self.runtime.late_observations(run_id).unwrap_or_default()
    }

    fn target_gone(&self, project: &Project, target: &Value) -> Option<String> {
        agent_run::gone(self, project, target)
    }

    fn resolve_model(&self, project: &Project, model: &str, effort: Option<&str>) -> MissionsResult<Value> {
        agent_run::resolve(self, project, model, effort)
    }

    fn starts_held(&self) -> bool {
        crate::native_composition::agents_owners_host::new_runs_held()
    }

    fn start_run(&self, project: &Project, start: &RunStart) -> MissionsResult<String> {
        let template = agent_run::template_for(self, project, start)?;
        agent_run::refuse_antigravity(&self.base.profile_dir, &template)?;
        let (start_payload, mut tool) = payloads(project, &template, start)?;
        if start.role == Role::Agent {
            if !project.settings.verifiers.is_empty() {
                let engine = ENGINE.get().ok_or_else(|| MissionsError::conflict("missions_not_ready", "Cannot confirm verifier access."))?;
                engine.limit_verifier(project, &start.conversation_id, &mut tool["toolInput"])?;
            }
            // Maintainer, 8 Dec 2026: the agents the Coordinator starts have no
            // level chip; a delegated turn runs the project's level
            // (`payloads`), whatever its conversation kept from the chip the
            // agents had until then, and the conversation is told so here.
            agent_selection::remember(&self.conversations(project), &project.workspace_id, &start.conversation_id, &tool["toolInput"])
                .map_err(|error| MissionsError::new(error.status, "missions_conversation_selection_failed", error.message))?;
        }
        // n10-G2b: the run's turn opens on the agent's zone (`update_fn3`).
        if start.role == Role::Agent {
            if let Some(run) = start_payload["serverRunId"].as_str() {
                super::super::missions_zones::remember(run, &start.zone);
            }
        }
        let ctx = self.context(project, "req_missions_start");
        match wake_admission::start(&self.runtime, &ctx, start.role, &start_payload, &tool) {
            Ok(run_id) => Ok(run_id),
            Err(HostedStartError::Start(error)) | Err(HostedStartError::Dispatch { error, .. }) => {
                crate::logging::boot_event("native.missions-v2.start", "refused", Some(json!({"errorCode": error.code})));
                // A3 0005 (RV1 F3): a refusal that says the request itself is
                // wrong keeps its status, so the engine does not retry it
                // forever; anything else is one that may pass by waiting.
                let status = if permanent_refusal(error.status) { error.status } else { 409 };
                Err(MissionsError::new(status, "missions_start_refused", format!("{} ({})", error.message, error.code)))
            }
            Err(HostedStartError::Turn { run_id, error }) => {
                crate::logging::boot_event("native.missions-v2.start", "turn_refused", Some(json!({"errorCode": error.code})));
                self.turn_errors.lock().unwrap_or_else(|p| p.into_inner()).insert(run_id.clone(), error.code);
                Ok(run_id)
            }
        }
    }

    /// n10 F2 (F2.1): the project's name and folder for an agent's header.
    fn project_place(&self, project: &Project) -> Option<(String, String)> {
        let ctx = self.context(project, "req_missions_place");
        let manifest = registry::read_manifest(&ctx.projects, &project.workspace_id).ok()?;
        let folder = ctx.projects.root(&manifest).ok()?.display().to_string();
        let name = manifest["name"].as_str().map(str::trim).filter(|n| !n.is_empty()).unwrap_or("this project").to_owned();
        Some((name, folder))
    }

    /// A3 0005: the owner's cards of failed or refused wakes changed.
    fn owner_cards_changed(&self, _workspace_id: &str) {
        super::super::missions_approvals::owner_cards_changed();
    }

    fn coordinator_picker_snapshot(&self, project: &Project) -> MissionsResult<Option<Value>> {
        codevalanche_conversations::conversations::get(&self.conversations(project), &project.workspace_id, &project.coordinator_conversation_id)
            .map(|row| row.map(|row| json!({"modelId":row["modelId"], "reasoningEffort":row["reasoningEffort"], "modelPreference":row["modelPreference"]})))
            .map_err(|error| MissionsError::new(error.status, "missions_coordinator_picker_unavailable", error.message))
    }

    fn coordinator_wake_target(&self, project: &Project) -> MissionsResult<Option<Value>> {
        let picker = self.coordinator_picker_snapshot(project)?.unwrap_or(Value::Null);
        let explicit = project.settings.coordinator_target.as_ref();
        if explicit.is_some_and(|target| target.get("pickerAtRestart").is_none_or(|saved| *saved == picker)) {
            return Ok(explicit.cloned());
        }
        let preference = &picker["modelPreference"];
        // Automatic is a choice too, with no model to name.
        if preference["modelChoice"]["kind"] == "agent_default" {
            return Ok(Some(json!({"modelChoice":preference["modelChoice"]})));
        }
        let Some(model_id) = picker["modelId"].as_str().filter(|id| !id.is_empty()) else {
            return Ok(explicit.cloned());
        };
        let effort = if preference.is_object() { &preference["reasoningEffort"] } else { &picker["reasoningEffort"] };
        let choice = &preference["modelChoice"];
        if choice.is_object() {
            return Ok(Some(json!({"selectedModelId":model_id, "modelChoice":choice, "reasoningEffort":effort})));
        }
        let template = self.template(project)?;
        if template["selectedModelId"] == model_id {
            return Ok(Some(json!({"selectedModelId":model_id, "modelChoice":template["modelChoice"], "reasoningEffort":effort})));
        }
        agent_run::resolve(self, project, model_id, effort.as_str()).map(Some)
    }

    /// n10 A3 (K8.11): the shell names a Missions run from its key.
    fn expected_run_id(&self, start: &RunStart) -> Option<String> {
        Some(run_id_for(&start.key))
    }

    /// n10 A3 (K8.11): the run the runtime admitted for this exact saved
    /// request, by the runtime's own admission identity of the same payload.
    fn lookup_admission(&self, project: &Project, start: &RunStart, _request_hash: &str) -> MissionsResult<Option<String>> {
        let template = agent_run::template_for(self, project, start)?;
        let (start_payload, _) = payloads(project, &template, start)?;
        let ctx = self.context(project, "req_missions_lookup");
        self.runtime
            .receipt(&ctx, &start_payload)
            .map_err(|error| MissionsError::new(error.status, "missions_lookup_failed", error.message))
    }

    fn observe(&self, run_id: &str) -> Option<Observation> {
        self.observe_known(run_id).ok().flatten()
    }

    fn run_executing(&self, run_id: &str) -> bool {
        self.runtime.run_executing(run_id)
    }

    /// n10 A1 0004 (RV2 M5): "no such run" (the journal has none) apart from
    /// "could not read the journal now".
    fn observe_known(&self, run_id: &str) -> Result<Option<Observation>, ()> {
        // Sol 24 Nov 2026 (d24): an interrupted turn whose owner answered its
        // question (or chose Continue) went on in a new turn of the same
        // conversation (`recovery.handoffRunId`). Missions reads that turn, so
        // it never starts the task again beside it; a few hops at most.
        let Some(mut view) = self.runtime.hosted_run_observation(run_id).map_err(|_| ())? else { return Ok(None) };
        let mut run_id = run_id.to_owned();
        for _ in 0..4 {
            let Some(next) = handed_off_to(&view.state) else { break };
            // A handed-off turn not in the journal (yet) leaves the run as it reads.
            let Some(next_view) = self.runtime.hosted_run_observation(&next).map_err(|_| ())? else { break };
            (run_id, view) = (next, next_view);
        }
        let seq = self.runtime.store.head_sequence(&run_id).unwrap_or(0);
        let turn_error = self.turn_errors.lock().unwrap_or_else(|p| p.into_inner()).get(&run_id).cloned();
        let mut seen = observation(view.running, &view.state, seq, turn_error.as_deref());
        // N10 (23 Dec 2026): the journal says "cancelled" from the press on. Until the CLI has ended
        // that turn it may still write files, so nothing starts in its place.
        if view.stop_unconfirmed {
            seen.phase = Phase::Running;
        }
        Ok(Some(seen))
    }

    /// K5.4 a: whether the runtime holds a run of this conversation that has
    /// not ended (admitted, running or waiting), asked now. `None` when the
    /// journal cannot be read: the merge then waits (n10-S1).
    fn conversation_admitted(&self, project: &Project, conversation_id: &str) -> Option<bool> {
        self.admitted_but(project, conversation_id, |_| false)
    }

    fn close_conversation(&self, project: &Project, conversation_id: &str) -> bool {
        let ctx = self.context(project, "req_missions_takeover");
        self.runtime.close_conversation(&ctx.projects, &project.workspace_id, conversation_id, crate::native_composition::agents_automations::CANCEL_GRACE)
            // Nothing admitted either: a message of the owner's that has not begun, or a journal
            // that cannot be read now, waits for the next pass.
            && self.admitted_but(project, conversation_id, |run| self.cut_off(run)) == Some(false)
    }

    fn archive_admission_guard(&self, project: &Project, conversations: &[(String, String)]) -> MissionsResult<Box<dyn Send>> {
        use super::super::agents_owners_host::ConversationRunAdmission;
        let admission = ConversationRunAdmission::shared();
        let mut guards = Vec::with_capacity(conversations.len());
        for (conversation, title) in conversations {
            let key = ConversationRunAdmission::key(&project.tenant_id, &project.workspace_id, conversation);
            let guard = admission.try_acquire_for_archive(key).ok_or_else(||
                codevalanche_missions::engine::archive_still_running(vec![title.clone()])
            )?;
            guards.push(guard);
        }
        Ok(Box::new(guards))
    }

    fn steer(&self, run_id: &str, message: &str) -> bool {
        self.steer_outcome(run_id, message, &format!("missions-steer-{}", uuid::Uuid::new_v4().simple()), false)
            == codevalanche_missions::steering::SteerOutcome::Accepted
    }

    fn steer_outcome(&self, run_id: &str, message: &str, intent: &str, reconcile: bool) -> codevalanche_missions::steering::SteerOutcome {
        use codevalanche_missions::steering::SteerOutcome;
        // Nothing has been sent yet. A question about an earlier delivery stays open.
        let unasked = if reconcile { SteerOutcome::Unknown } else { SteerOutcome::NotSent };
        let Some(view) = self.runtime.hosted_run_view(run_id).ok().flatten() else { return unasked };
        let Some(project) = project_of_run(&view.state) else { return unasked };
        let ctx = self.context(&project, "req_missions_steer");
        let body = json!({"runId": run_id, "messageId": intent, "message": message,
            "action": if reconcile { "reconcile" } else { "deliver" }});
        steer_binding::classify(self.runtime.steer(&ctx, run_id, &body))
    }

    fn cancel(&self, run_id: &str) {
        let Some(view) = self.runtime.hosted_run_view(run_id).ok().flatten() else {
            // Missions has the run ID in SQLite. A temporarily unreadable
            // journal must not prevent the already-owned actor receiving Stop.
            self.runtime.abort_active_run(run_id);
            return;
        };
        let Some(project) = project_of_run(&view.state) else {
            self.runtime.abort_active_run(run_id);
            return;
        };
        let ctx = self.context(&project, "req_missions_cancel");
        let _ = self.runtime.api_action(&ctx, run_id, &json!({"action": "request_cancel", "autoCancelIfSafe": true, "reason": "missions_stop"}));
        if view.running || view.stop_unconfirmed {
            let runtime = self.runtime.clone();
            let id = run_id.to_owned();
            let _ = std::thread::Builder::new().name("missions-cancel-escalation".into()).spawn(move || {
                std::thread::sleep(super::super::agents_automations::CANCEL_GRACE);
                if runtime.hosted_run_view(&id).ok().flatten().is_some_and(|v| v.running) {
                    runtime.abort_active_run(&id);
                }
                // N10: one that never confirmed the Stop is closed, so the owner is not left waiting.
                runtime.end_unconfirmed_stop(&id);
            });
        }
    }

    fn cancel_for_archive(&self, project: &Project, run_id: &str) {
        let ctx = self.context(project, "req_missions_archive");
        // The owner archived the mission. Stop the owned process and pause its
        // conversation queue through the same transition as the Stop button.
        let _ = self.runtime.cancel_with_outcome(&ctx, run_id, "missions_stop");
    }

    fn post(&self, project: &Project, message_id: &str, body: &str) -> MissionsResult<()> {
        use codevalanche_conversations::messages::{self, AppendAuthority};
        let store = self.conversations(project);
        let conversation = &project.coordinator_conversation_id;
        let exists = messages::list(&store, &project.workspace_id, conversation)
            .map(|rows| rows.iter().any(|m| m.id == message_id))
            .unwrap_or(false);
        if exists {
            return Ok(());
        }
        let row = coordination_row(conversation, message_id, body)?;
        messages::append(&store, &project.workspace_id, conversation, &[row.clone()], AppendAuthority::Runtime)
            .map_err(|e| MissionsError::new(e.status, "missions_post_failed", e.message))?;
        let _ = codevalanche_conversations::conversations::touch(&store, &project.workspace_id, conversation, &row);
        crate::playlist_mode::mission_result_fault::after_chat_post(
            &project.workspace_id, conversation, message_id, body,
        ).map_err(|code| MissionsError::conflict("missions_qa_result_barrier", code))
    }

    fn post_in(&self, project: &Project, conversation_id: &str, message_id: &str, body: &str) -> MissionsResult<()> {
        use codevalanche_conversations::messages::{self, AppendAuthority};
        let store = self.conversations(project);
        let exists = messages::list(&store, &project.workspace_id, conversation_id)
            .map(|rows| rows.iter().any(|m| m.id == message_id))
            .unwrap_or(false);
        if exists {
            return Ok(());
        }
        let row = coordination_row(conversation_id, message_id, body)?;
        messages::append(&store, &project.workspace_id, conversation_id, &[row.clone()], AppendAuthority::Runtime)
            .map_err(|e| MissionsError::new(e.status, "missions_post_failed", e.message))?;
        let _ = codevalanche_conversations::conversations::touch(&store, &project.workspace_id, conversation_id, &row);
        Ok(())
    }

    fn owner_said(&self, project: &Project, message_id: &str) -> Option<String> {
        let store = self.conversations(project);
        let rows = codevalanche_conversations::messages::list(&store, &project.workspace_id, &project.coordinator_conversation_id).ok()?;
        owner_said_of(&rows, message_id)
    }

    fn owner_messages(&self, project: &Project, limit: usize) -> MissionsResult<Vec<codevalanche_missions::engine::OwnerSaid>> {
        let store = self.conversations(project);
        let rows = codevalanche_conversations::messages::list(&store, &project.workspace_id, &project.coordinator_conversation_id)
            .map_err(|e| MissionsError::new(e.status, "missions_read_failed", e.message))?;
        Ok(owner_messages_of(&rows, limit))
    }

    fn memory_text(&self, project: &Project, file: &str) -> MissionsResult<Option<String>> {
        let (base, _) = self.memory_base(project)?;
        codevalanche_missions::memory::text(&base, file)
    }

    fn reads_memory(&self) -> bool {
        true
    }

    fn memory_files(&self, project: &Project) -> Vec<String> {
        let files = self.memory_base(project).and_then(|(base, _)| codevalanche_missions::memory::files(&base));
        files.map(|(files, _)| files.iter().filter_map(|file| file["name"].as_str().map(str::to_owned)).collect()).unwrap_or_default()
    }

    /// Round 3 J4: the owner's Instructions (what the Memory view edits), so
    /// every agent the Coordinator starts gets them too.
    fn owner_instructions(&self, project: &Project) -> MissionsResult<Option<String>> {
        coordinator_instructions(&self.conversations(project), project)
            .map(|(text, _)| Some(text).filter(|t| !t.trim().is_empty()))
            .map_err(|error| MissionsError::new(500, "missions_instructions_unreadable", format!("The project's instructions could not be read ({error}).")))
    }

    /// n10 F3 (d): the line goes where the memory lives; the answer names that folder.
    fn append_memory(&self, project: &Project, file: &str, line: &str) -> MissionsResult<String> {
        let (base, root) = self.memory_base(project)?;
        let appended = self.memory_seen(project, &base, &root, || codevalanche_missions::memory::append_line(&base, file, line))?;
        Ok(relabel(&appended.path, &codevalanche_missions::memory::label(&base, &root)))
    }

    fn remove_memory_entry(&self, project: &Project, file: &str, entry: &str) -> MissionsResult<()> {
        // n10 F3 (d): from where the memory lives, as every other memory port.
        let (base, root) = self.memory_base(project)?;
        self.memory_seen(project, &base, &root, || codevalanche_missions::memory::remove_entry(&base, file, entry))
    }

    fn rewrite_memory(&self, project: &Project, file: &str, content: &str) -> MissionsResult<String> {
        let (base, root) = self.memory_base(project)?;
        self.memory_seen(project, &base, &root, || codevalanche_missions::memory::write_file(&base, file, content))?;
        Ok(relabel(&codevalanche_missions::memory::path_of(file)?, &codevalanche_missions::memory::label(&base, &root)))
    }

    /// n10 F3 (d), F3.14: the memory is made with the project, where it lives.
    fn project_created(&self, project: &Project) {
        let made = self.memory_base(project)
            .and_then(|(base, root)| self.memory_seen(project, &base, &root, || codevalanche_missions::memory::create_for_project(&base)));
        if let Err(error) = made {
            eprintln!("missions_memory_not_created workspace={} code={}", project.workspace_id, error.code);
        }
    }

    fn wrap_untrusted(&self, source: &str, content: &str) -> String {
        use codevalanche_agent_runtime::peers::text;
        text::wrap_untrusted(source, content, &text::envelope_id())
    }

    fn redact(&self, text: &str) -> String {
        codevalanche_agent_process::redaction::provider(text)
    }

    fn changed(&self, project: &Project) {
        *self.changed.lock().unwrap_or_else(|p| p.into_inner()).entry(project.workspace_id.clone()).or_insert(0) += 1;
        self.publish_summary(project);
        self.runtime.release_ended_holds(&project.workspace_id);
    }

    fn owner_queued(&self, project: &Project) -> bool {
        let ctx = self.context(project, "req_missions_owner_queue");
        let Ok(manifest) = registry::read_manifest(&ctx.projects, &project.workspace_id) else { return false };
        codevalanche_agent_runtime::workspace::queue::read(&ctx.projects, &manifest, &project.coordinator_conversation_id)
            .is_ok_and(|snapshot| owner_waits(&snapshot))
    }

    fn turn_snapshot_missing(&self, _project: &Project, run_id: &str) -> Option<String> {
        crate::commands::authorities::update::fn3::turn_snapshot_missing(run_id).map(str::to_owned)
    }
    fn committed_since(&self, project: &Project, path: &str, since_ms: i64) -> bool {
        self.root(project).is_ok_and(|root| super::super::missions_watch::committed_since(&root, path, since_ms))
    }

    /// n10-G2b: what the journal saw the run's turn change in the project folder.
    fn turn_files(&self, project: &Project, run_id: &str) -> Option<codevalanche_missions::engine::TurnFiles> {
        super::super::missions_zones::turn_files(&self.root(project).ok()?, &self.base.profile_dir, run_id)
    }

    /// n10-G2b.6: one file of the project folder back to before the run's turn.
    /// n11696: the journal of an agent with its own copy is kept in that copy
    /// (the run's snapshot root, `update_fn3_crash_capture::snapshot_root`).
    fn restore_file(&self, project: &Project, run_id: &str, path: &str, folder: Option<&str>) -> MissionsResult<codevalanche_missions::engine::FileRestore> {
        let root = match folder.map(str::trim).filter(|f| !f.is_empty()) {
            Some(folder) => PathBuf::from(folder),
            None => self.root(project)?,
        };
        super::super::missions_zones::restore_file(&root, &self.base.profile_dir, run_id, path, now_ms())
    }

    /// n10 A1-R1 (K3.1): Claude's parked work, from the process's one ledger.
    fn active_tasks(&self, conversation_id: &str) -> Option<u64> {
        conversation_tasks(codevalanche_agent_runtime::actors::parked::process_ledger().as_deref(), conversation_id)
    }

    /// What the run wrote in the project folder, as the conversation handoff reads it
    /// (Claude's Write/Edit tool uses, Codex's file changes, the app's own writes).
    fn files_written(&self, project: &Project, run_id: &str) -> Vec<String> {
        // COR-F: from the run's journal (an ended run still answers) or the
        // file journal's turn, inside the project folder compared the Windows
        // way (`root` is canonical, with the verbatim prefix, the run names `C:\...`).
        let Ok(root) = self.root(project) else { return vec![] };
        let view = self.runtime.hosted_run_view(run_id).ok().flatten();
        super::super::missions_files_written::files_written(view.as_ref().map(|v| &v.state), &root, || {
            super::super::missions_zones::turn_files(&root, &self.base.profile_dir, run_id).map(|turn| turn.inside)
        })
    }

    /// n10 D1: the project folder a check without an own checkout runs in.
    fn project_folder(&self, project: &Project) -> Option<String> {
        self.root(project).ok().map(|root| root.display().to_string())
    }

    /// n10 D1.5 (native rule, 15 Nov 2026): the check command has what an
    /// agent's process has, no more and no less ([`check_environment_from`]).
    fn check_environment(&self, _project: &Project) -> Option<Vec<(String, String)>> {
        Some(check_environment_from(std::env::vars().collect()))
    }

    /// n10 D1 (K6.4): each check's whole output, in the app's profile.
    fn check_output_dir(&self, _project: &Project) -> PathBuf {
        self.base.profile_dir.join("missions-checks")
    }

    fn owner_message(&self, project: &Project) -> Option<codevalanche_missions::engine::OwnerMessage> {
        let store = self.conversations(project);
        let rows = codevalanche_conversations::messages::list(&store, &project.workspace_id, &project.coordinator_conversation_id).ok()?;
        owner_message_of(&rows)
    }

    fn read_conversation(
        &self,
        project: &Project,
        conversation_id: &str,
        limit: usize,
    ) -> MissionsResult<Vec<codevalanche_missions::engine::ChatRow>> {
        let store = self.conversations(project);
        let rows = match codevalanche_conversations::messages::list(&store, &project.workspace_id, conversation_id) {
            Ok(rows) => rows,
            // The owner deleted it (Maintainer, 13 Nov 2026): a clear outcome, not a failure.
            Err(e) if e.status == 410 || e.status == 404 => return Ok(vec![deleted_conversation_row()]),
            Err(e) => return Err(MissionsError::new(e.status, "missions_read_failed", e.message)),
        };
        let skip = rows.len().saturating_sub(limit);
        Ok(rows[skip..]
            .iter()
            .map(|m| codevalanche_missions::engine::ChatRow {
                role: m.role.clone(),
                at: m.created_at.clone(),
                text: codevalanche_missions::text::bound(&m.body.to_utf8_lossy(), codevalanche_missions::text::ANSWER_MAX_CHARS),
            })
            .collect())
    }

    /// The same cards the owner sees on the waiting agent, so the coordinator
    /// can name exactly what to approve or answer.
    fn pending_requests(&self, project: &Project, agent: &codevalanche_missions::Agent) -> Option<Vec<Value>> {
        Some(self.request_cards(project, agent)?.into_iter().map(|(_, card)| card).collect())
    }

    /// f26: the coordinator's answer goes through the same runtime action as
    /// the owner's answer on the card, so it is checked against the question.
    fn answer_question(&self, project: &Project, agent: &codevalanche_missions::Agent, request_id: &str, answers: &Value) -> Result<(), String> {
        let run = agent.run_id.as_deref().ok_or_else(|| "it has no turn to answer in".to_owned())?;
        let ctx = self.context(project, "req_missions_answer");
        let body = json!({"action": "answer_user_question", "requestId": request_id, "answers": answers});
        self.runtime.api_action(&ctx, run, &body).map(|_| ()).map_err(|error| match error.code.as_str() {
            "ask_user_question_answer_invalid" => "the answer does not fit the question: give every question id from waitingFor, option ids from its options (one unless multiSelect), and text only where allowOther is true".to_owned(),
            "ask_user_question_already_settled" | "ask_user_question_identity_mismatch" => "the question was already answered or replaced; read the agent again".to_owned(),
            code => format!("the app did not pass the answer on ({code})"),
        })
    }
}
