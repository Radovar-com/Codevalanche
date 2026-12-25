//! Reading an old project once (Node's control journal, `project-control:*`)
//! into Missions rows. Read only: the old journal, conversations and memory
//! files are never written, renamed or deleted. Tolerant: the last value of a
//! field wins, an unreadable record is skipped, nothing here is fatal.

use std::collections::BTreeMap;

use serde_json::{json, Map, Value};

use crate::engine::{hex, Missions};
use crate::error::MissionsResult;
use crate::model::{AgentState, Lifecycle, NewAgent, NewProject, Settings};

/// What the old journal says, folded.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Folded {
    pub project: Map<String, Value>,
    pub threads: BTreeMap<String, Map<String, Value>>,
    pub assignments: BTreeMap<String, Map<String, Value>>,
    pub settings: Option<Value>,
    pub autonomy: Option<Value>,
    pub data_policy: Option<Value>,
    pub last_seq: u64,
}

fn merge(into: &mut Map<String, Value>, patch: &Value) {
    if let Some(patch) = patch.as_object() {
        for (k, v) in patch {
            into.insert(k.clone(), v.clone());
        }
    }
}

/// Folds the control events of one stream, oldest first.
pub fn fold(events: &[Value]) -> Folded {
    let mut out = Folded::default();
    for event in events {
        if !matches!(event["kind"].as_str(), Some("project.created" | "project.transition")) {
            continue;
        }
        out.last_seq = out.last_seq.max(event["seq"].as_u64().unwrap_or(0));
        let data = &event["payload"]["data"];
        match data["kind"].as_str() {
            Some("projects.transition") => {
                let change = &data["change"];
                merge(&mut out.project, &change["project"]);
                for (key, map) in [("threads", &mut out.threads), ("assignments", &mut out.assignments)] {
                    if let Some(rows) = change[key].as_object() {
                        for (id, row) in rows {
                            merge(map.entry(id.clone()).or_default(), row);
                        }
                    }
                }
            }
            Some("projects.settings_updated") if data["settings"].is_object() => out.settings = Some(data["settings"].clone()),
            Some("projects.autonomy_updated") if data["profile"].is_object() => out.autonomy = Some(data["profile"].clone()),
            Some("projects.data_policy_updated") if data["policy"].is_object() => out.data_policy = Some(data["policy"].clone()),
            _ => {}
        }
    }
    out
}

/// Old thread status → Missions state. A thread whose run may still be live
/// is `working` (the next poll reads its run; an ended one is not posted again).
pub fn state_of(status: &str, has_run: bool) -> AgentState {
    match status {
        "working" | "pending" | "running" if has_run => AgentState::Working,
        "working" | "pending" | "running" => AgentState::Idle,
        "needs_user" => AgentState::Waiting,
        "resolved" => AgentState::Done,
        "failed" => AgentState::Failed,
        "cancelled" => AgentState::Cancelled,
        _ => AgentState::Idle,
    }
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

/// Test-only pause right after the project row is published (S40-04).
#[cfg(test)]
pub(crate) static AFTER_ENSURE: std::sync::Mutex<Option<(&'static str, Box<dyn Fn() + Send>)>> = std::sync::Mutex::new(None);
/// Tests that set `AFTER_ENSURE` take this first: one at a time.
#[cfg(test)]
pub(crate) static AFTER_ENSURE_USERS: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl Missions {
    /// Migrates one workspace's old project when Missions has no row for it.
    /// Returns whether rows were written (`false`: nothing to migrate, or done before).
    ///
    /// S40-04: the whole import runs under the same serialization as the
    /// owner's actions (archive, stop, restart), and the "no row yet" check
    /// is made under it. An owner action never interleaves with the import,
    /// so the import never writes its old snapshot over a newer choice.
    pub fn migrate(&self, workspace_id: &str, tenant_id: &str, owner_id: &str, stream_id: &str, events: &[Value]) -> MissionsResult<bool> {
        let _guard = self.serial(workspace_id);
        if self.store.project(workspace_id)?.is_some() {
            return Ok(false);
        }
        let folded = fold(events);
        if folded.project.get("mode").and_then(Value::as_str) != Some("coordinator") {
            return Ok(false);
        }
        let lifecycle = match folded.project.get("lifecycle").and_then(Value::as_str) {
            Some("archived" | "deleted") => Lifecycle::Archived,
            Some("paused" | "stopped") => Lifecycle::Stopped,
            _ => Lifecycle::Active,
        };
        let coordinator_thread = folded.project.get("coordinatorThreadId").and_then(text);
        let coordinator = coordinator_thread.as_ref().and_then(|id| folded.threads.get(id));
        let coordinator_conversation = coordinator
            .and_then(|t| t.get("conversationId"))
            .and_then(text)
            .unwrap_or_else(|| folded.project.get("coordinatorConversationId").and_then(text).unwrap_or_default());
        if coordinator_conversation.is_empty() {
            return Ok(false);
        }
        let mut settings = Settings::default();
        if let Some(goal) = folded.project.get("initialGoal").and_then(text) {
            settings.goal = goal;
        }
        let mut settings_revision = 0;
        if let Some(saved) = &folded.settings {
            if let Ok(parsed) = serde_json::from_value::<Settings>(saved.clone()) {
                settings = parsed;
            }
            settings_revision = saved["revision"].as_u64().unwrap_or(0);
        }
        let model = folded.project.get("target").and_then(|t| t.get("selectedModelId")).and_then(text);
        let coordinator_run = coordinator.and_then(|t| t.get("source")).and_then(|s| s.get("runId")).and_then(text);
        let (autonomy, data_policy) = (folded.autonomy.clone(), folded.data_policy.clone());
        // RV1: the imported fields are written in the insert's own
        // transaction, so no owner write (even one without serial()) can land
        // between them and be overwritten.
        let inserted = self.store.ensure_project_then(
            NewProject {
                workspace_id: workspace_id.into(),
                tenant_id: tenant_id.into(),
                owner_id: owner_id.into(),
                coordinator_conversation_id: coordinator_conversation.clone(),
                model_id: model,
                settings,
                migrated_from: Some(format!("{stream_id}@{}", folded.last_seq)),
            },
            move |p| {
                p.lifecycle = lifecycle;
                p.settings_revision = settings_revision;
                p.coordinator_run_id = coordinator_run;
                if let Some(profile) = autonomy {
                    p.autonomy_revision = profile["revision"].as_u64().unwrap_or(1);
                    p.autonomy = Some(json!({"mode": profile["mode"]}));
                }
                if let Some(policy) = data_policy {
                    p.data_policy_revision = policy["revision"].as_u64().unwrap_or(1);
                    p.data_policy = Some(json!({"boundary": policy["boundary"]}));
                }
            },
        )?;
        #[cfg(test)]
        if let Some((workspace, pause)) = AFTER_ENSURE.lock().unwrap().as_ref() {
            if *workspace == workspace_id {
                pause();
            }
        }
        // A row someone else published first is theirs: never overwritten.
        let Some(_) = inserted else { return Ok(false) };
        for (thread_id, thread) in &folded.threads {
            if thread.get("role").and_then(Value::as_str) != Some("worker") {
                continue;
            }
            let Some(conversation) = thread.get("conversationId").and_then(text) else { continue };
            let run = thread
                .get("source")
                .and_then(|s| s.get("runId"))
                .and_then(text)
                .or_else(|| thread.get("runIds").and_then(Value::as_array).and_then(|r| r.last()).and_then(text));
            let assignment = thread.get("assignmentId").and_then(text).and_then(|id| folded.assignments.get(&id));
            let instructions = assignment
                .and_then(|a| a.get("instructions").or_else(|| a.get("brief")).or_else(|| a.get("objective")))
                .and_then(text)
                .unwrap_or_default();
            let title = thread.get("title").and_then(text).unwrap_or_else(|| "Agent".into());
            let status = thread.get("status").and_then(Value::as_str).unwrap_or("");
            let state = state_of(status, run.is_some());
            let agent_id = format!("agent_migrated_{}", hex(&format!("{workspace_id}\0{thread_id}"), 24));
            self.store.insert_agents(vec![NewAgent {
                agent_id: agent_id.clone(),
                workspace_id: workspace_id.into(),
                conversation_id: conversation,
                title,
                instructions,
                state,
                worktree_path: None,
            }])?;
            if let Some(run) = run.clone() {
                // Old results were delivered by the old engine: never posted again.
                for kind in ["result", "agentWaiting", "agentFailed", "agentStopped", "agentFinished"] {
                    self.store.record_post(
                        &format!("{kind}:{agent_id}:{run}"),
                        workspace_id,
                        &agent_id,
                        Some(&run),
                        kind,
                        "migrated",
                    )?;
                }
                // Already restarted once is unknown: the agent keeps its one restart.
                self.store.update_agent(&agent_id, None, move |a| {
                    a.run_id = Some(run);
                    a.waiting_reason = (state == AgentState::Waiting).then(|| "approval".into());
                    Ok(())
                })?;
            }
        }
        if let Some(project) = self.store.project(workspace_id)? {
            self.ports.changed(&project);
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine_tests::Fake;
    use std::sync::Arc;

    fn event(seq: u64, kind: &str, data: Value) -> Value {
        json!({"v":1,"runId":"project-control:abc","seq":seq,"ts":"2026-11-01T00:00:00.000Z","kind":kind,"payloadV":1,
            "payload":{"scope":{"tenantId":"t","principalId":"o","projectId":"ws9"},"revision":seq,"data":data}})
    }

    fn journal() -> Vec<Value> {
        vec![
            event(1, "project.created", json!({"kind":"projects.transition","change":{"project":{"mode":"coordinator","lifecycle":"active","coordinatorThreadId":"th_c","initialGoal":"Old goal","target":{"selectedModelId":"anthropic/claude"}},
                "threads":{"th_c":{"threadId":"th_c","conversationId":"cwc_old_coord","role":"coordinator","status":"working","source":{"runId":"run_c"}}}}})),
            event(2, "project.transition", json!({"kind":"projects.transition","change":{
                "threads":{"th_w1":{"threadId":"th_w1","conversationId":"cwc_w1","role":"worker","status":"working","title":"Fix login","assignmentId":"as1","source":{"runId":"run_w1"}},
                           "th_w2":{"threadId":"th_w2","conversationId":"cwc_w2","role":"worker","status":"needs_user","title":"Write docs","source":{"runId":"run_w2"}}},
                "assignments":{"as1":{"assignmentId":"as1","threadId":"th_w1","instructions":"Fix the login page."}}}})),
            event(3, "project.transition", json!({"kind":"projects.transition","change":{"project":{"lifecycle":"paused"},"threads":{"th_w2":{"status":"resolved"}}}})),
            event(4, "project.transition", json!({"kind":"projects.settings_updated","settings":{"revision":1,"goal":"New goal","localAccess":true,"preapprovedFolderPaths":[],"useWorktrees":true}})),
            event(5, "project.transition", json!({"kind":"projects.autonomy_updated","profile":{"mode":"automatic","revision":2}})),
            event(6, "project.transition", json!({"kind":"projects.data_policy_updated","policy":{"boundary":"device_only","revision":1}})),
            json!({"kind":"garbage"}),
        ]
    }

    #[test]
    fn an_old_project_is_read_once_into_rows() {
        let dir = tempfile::tempdir().unwrap();
        let missions = Missions::new(crate::store_tests::open(&dir), Arc::new(Fake::default()));
        let journal_path = dir.path().join("legacy-journal.jsonl");
        let journal_bytes = journal().iter().map(Value::to_string).collect::<Vec<_>>().join("\r\n") + "\r\n";
        let memory_path = dir.path().join("MEMORY.md");
        let memory_bytes = b"# Memory\r\n- Keep the original bytes.\r\n";
        std::fs::write(&journal_path, journal_bytes.as_bytes()).unwrap();
        std::fs::write(&memory_path, memory_bytes).unwrap();
        let events: Vec<Value> = std::fs::read_to_string(&journal_path).unwrap()
            .lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert!(missions.migrate("ws9", "t", "o", "project-control:abc", &events).unwrap());
        let p = missions.store.project("ws9").unwrap().unwrap();
        assert_eq!(p.lifecycle, Lifecycle::Stopped);
        assert_eq!(p.coordinator_conversation_id, "cwc_old_coord");
        assert_eq!(p.coordinator_run_id.as_deref(), Some("run_c"));
        assert_eq!((p.settings.goal.as_str(), p.settings.use_worktrees, p.settings_revision), ("New goal", true, 1));
        assert_eq!((p.autonomy_mode(), p.autonomy_revision), (Some("automatic"), 2));
        assert!(p.device_only());
        assert_eq!(p.migrated_from.as_deref(), Some("project-control:abc@6"));
        let agents = missions.store.agents("ws9").unwrap();
        assert_eq!(agents.len(), 2);
        let w1 = agents.iter().find(|a| a.conversation_id == "cwc_w1").unwrap();
        assert_eq!((w1.state, w1.title.as_str(), w1.instructions.as_str(), w1.run_id.as_deref()), (AgentState::Working, "Fix login", "Fix the login page.", Some("run_w1")));
        let w2 = agents.iter().find(|a| a.conversation_id == "cwc_w2").unwrap();
        assert_eq!(w2.state, AgentState::Done);
        assert!(missions.store.has_post(&format!("result:{}:run_w1", w1.agent_id)).unwrap(), "old results are not posted again");
        let posts = missions.store.posts("ws9").unwrap();
        // A second run is a no-op even after reopening the database.
        drop(missions);
        let missions = Missions::new(crate::store_tests::open(&dir), Arc::new(Fake::default()));
        assert!(!missions.migrate("ws9", "t", "o", "project-control:abc", &events).unwrap());
        assert_eq!(missions.store.project("ws9").unwrap().unwrap(), p);
        assert_eq!(missions.store.agents("ws9").unwrap(), agents);
        assert_eq!(missions.store.posts("ws9").unwrap(), posts);
        assert_eq!(std::fs::read(&journal_path).unwrap(), journal_bytes.as_bytes());
        assert_eq!(std::fs::read(&memory_path).unwrap(), memory_bytes);
    }

    #[test]
    fn worker_ids_from_legacy_streams_cannot_alias_across_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let missions = Missions::new(crate::store_tests::open(&dir), Arc::new(Fake::default()));
        let first = journal();
        let mut second = journal();
        second[1]["payload"]["data"]["change"]["threads"]["th_w1"]["title"] = json!("Different worker");
        second[1]["payload"]["data"]["change"]["threads"]["th_w1"]["conversationId"] = json!("cwc_other");
        second[1]["payload"]["data"]["change"]["threads"]["th_w1"]["source"]["runId"] = json!("run_other");
        assert!(missions.migrate("ws9", "t", "o", "project-control:abc", &first).unwrap());
        let original = missions.store.agents("ws9").unwrap();
        assert!(missions.migrate("ws10", "t", "o", "project-control:def", &second).unwrap());
        assert_eq!(missions.store.agents("ws9").unwrap(), original);
        let imported = missions.store.agents("ws10").unwrap();
        assert_eq!(imported.len(), 2);
        let worker = imported.iter().find(|a| a.conversation_id == "cwc_other").unwrap();
        assert_eq!((worker.title.as_str(), worker.run_id.as_deref()), ("Different worker", Some("run_other")));
        assert!(original.iter().all(|a| imported.iter().all(|b| a.agent_id != b.agent_id)));
    }

    /// S40-04: an import a GET started is paused right after it published
    /// the project row; the owner archives the project meanwhile. The import
    /// then finishes, and the project stays archived.
    #[test]
    fn n10_s40_04_an_import_never_undoes_an_archive_made_while_it_ran() {
        let _one_at_a_time = AFTER_ENSURE_USERS.lock().unwrap_or_else(|p| p.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let missions = Arc::new(Missions::new(crate::store_tests::open(&dir), Arc::new(Fake::default())));
        let (ensured, wait_ensured) = std::sync::mpsc::channel::<()>();
        let ensured = std::sync::Mutex::new(ensured);
        *AFTER_ENSURE.lock().unwrap() = Some(("ws_s40_04", Box::new(move || {
            let _ = ensured.lock().unwrap().send(());
            std::thread::sleep(std::time::Duration::from_millis(300));
        })));
        let importer = { let missions = missions.clone(); std::thread::spawn(move || missions.migrate("ws_s40_04", "t", "o", "project-control:abc", &journal())) };
        wait_ensured.recv().unwrap();
        let archived = missions.archive("ws_s40_04").unwrap();
        assert_eq!(archived.lifecycle, Lifecycle::Archived);
        let imported = importer.join().unwrap();
        *AFTER_ENSURE.lock().unwrap() = None;
        imported.unwrap();
        assert_eq!(missions.store.project("ws_s40_04").unwrap().unwrap().lifecycle, Lifecycle::Archived, "the import undid the owner's archive (S40-04)");
    }

    /// RV1 (S40-04 follow-up): owner writes that do not take serial()
    /// (autonomy, data policy) can land right after the row is inserted. The
    /// imported fields are written in the insert's own transaction, so the
    /// import never overwrites them afterwards.
    #[test]
    fn n10_s40_04b_an_import_never_overwrites_an_autonomy_choice_made_right_after_its_insert() {
        let _one_at_a_time = AFTER_ENSURE_USERS.lock().unwrap_or_else(|p| p.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let missions = Arc::new(Missions::new(crate::store_tests::open(&dir), Arc::new(Fake::default())));
        let (ensured, wait_ensured) = std::sync::mpsc::channel::<()>();
        let ensured = std::sync::Mutex::new(ensured);
        *AFTER_ENSURE.lock().unwrap() = Some(("ws_s40_04b", Box::new(move || {
            let _ = ensured.lock().unwrap().send(());
            std::thread::sleep(std::time::Duration::from_millis(300));
        })));
        let importer = { let missions = missions.clone(); std::thread::spawn(move || missions.migrate("ws_s40_04b", "t", "o", "project-control:abc", &journal())) };
        wait_ensured.recv().unwrap();
        let now = missions.store.project("ws_s40_04b").unwrap().unwrap();
        let chosen = missions.set_autonomy("ws_s40_04b", now.autonomy_revision, "controlled", &["controlled", "automatic", "autonomous"]);
        let policy = missions.set_data_policy("ws_s40_04b", now.data_policy_revision, "inherit");
        let imported = importer.join().unwrap();
        *AFTER_ENSURE.lock().unwrap() = None;
        imported.unwrap();
        chosen.unwrap();
        policy.unwrap();
        let after = missions.store.project("ws_s40_04b").unwrap().unwrap();
        assert_eq!(after.autonomy, Some(json!({"mode": "controlled"})), "the import overwrote the owner's autonomy choice (RV1)");
        assert_eq!(after.data_policy, Some(json!({"boundary": "inherit"})), "the import overwrote the owner's data policy (RV1)");
    }

    #[test]
    fn nothing_to_migrate_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let missions = Missions::new(crate::store_tests::open(&dir), Arc::new(Fake::default()));
        assert!(!missions.migrate("ws9", "t", "o", "s", &[]).unwrap());
        assert!(missions.store.project("ws9").unwrap().is_none());
    }
}
