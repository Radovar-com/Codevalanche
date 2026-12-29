//! Retained process lifetime must remain owned across foreground turns.
use crate::{AgentError, AgentResult, RuntimeClock};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::{collections::BTreeMap, path::PathBuf, sync::Mutex};
pub struct ParkedWork {
    pub session_id: String,
    pub run_id: String,
    pub workspace_id: Option<String>,
    pub conversation_id: Option<String>,
    pub task_count: usize,
}
pub trait ProcessLiveness: Send + Sync {
    fn alive(&self, pid: u32) -> AgentResult<bool>;
}
pub trait ParkedTrace: Send + Sync {
    fn trace(&self, run_id: &str, step: &str, details: Value);
}
/// Same v1 notice ledger and 32-record retention as the TypeScript owner.
/// This is a notice, never custody proof or permission to adopt a process.
pub struct NativeParkedLedger {
    directory: PathBuf,
    pid: u32,
    token: String,
    clock: Arc<dyn RuntimeClock>,
    liveness: Arc<dyn ProcessLiveness>,
    trace: Arc<dyn ParkedTrace>,
    /// Per session: when it parked, its task count, its conversation.
    parked: Mutex<BTreeMap<String, (String, usize, Option<String>)>>,
}
impl NativeParkedLedger {
    pub fn new(
        profile: PathBuf,
        pid: u32,
        token: String,
        clock: Arc<dyn RuntimeClock>,
        liveness: Arc<dyn ProcessLiveness>,
        trace: Arc<dyn ParkedTrace>,
    ) -> AgentResult<Self> {
        if !profile.is_absolute() || token.is_empty() {
            return Err(AgentError::new(
                400,
                "parked_owner_invalid",
                "Explicit profile and process owner are required.",
            ));
        }
        codevalanche_projects::fs::assert_physical_directory(&profile)?;
        let directory =
            codevalanche_projects::fs::checked_path(&profile, "claude-parked-work", true)?;
        std::fs::create_dir_all(&directory)?;
        codevalanche_projects::fs::assert_physical_directory(&directory)?;
        Ok(Self {
            directory,
            pid,
            token,
            clock,
            liveness,
            trace,
            parked: Mutex::new(BTreeMap::new()),
        })
    }
    pub fn record_path(&self, session: &str) -> AgentResult<PathBuf> {
        let hash = format!("{:x}", Sha256::digest(session.as_bytes()));
        Ok(codevalanche_projects::fs::checked_path(
            &self.directory,
            &format!("{}.json", &hash[..40]),
            true,
        )?)
    }
    pub fn note(&self, work: &ParkedWork) -> AgentResult<()> {
        self.note_tasks(work, &[])
    }
    /// The same note, with the ids of the background tasks the session still
    /// carries (Maintainer, 16 Nov 2026, "Reia singură"): each id keeps the time
    /// this owner first saw it, so a restart can tell the agent which of its
    /// commands stopped and since when. Only ids and times are written,
    /// never what a task is (its description stays in the run's journal).
    /// An empty list keeps the ids already noted for the session.
    pub fn note_tasks(&self, work: &ParkedWork, task_ids: &[String]) -> AgentResult<()> {
        let mut parked = self.parked.lock().map_err(|_| {
            AgentError::new(500, "parked_lock_poisoned", "Parked owner unavailable.")
        })?;
        let at = parked
            .get(&work.session_id)
            .map(|(at, _, _)| at.clone())
            .unwrap_or_else(|| self.clock.now());
        parked.insert(work.session_id.clone(), (at.clone(), work.task_count, work.conversation_id.clone()));
        let path = self.record_path(&work.session_id)?;
        let before = read_record(&path).filter(|r| r["ownerToken"] == self.token.as_str());
        let known = |id: &str| -> Option<Value> {
            before.as_ref()?["tasks"].as_array()?.iter().find(|t| t["id"] == id).cloned()
        };
        let tasks: Vec<Value> = if task_ids.is_empty() && work.task_count > 0 {
            before.as_ref().and_then(|r| r["tasks"].as_array().cloned()).unwrap_or_default()
        } else {
            let now = self.clock.now();
            task_ids
                .iter()
                .filter_map(|id| task_id(id))
                .take(MAX_TASKS)
                .map(|id| known(id).unwrap_or_else(|| json!({"id":id,"startedAt":now})))
                .collect()
        };
        let mut record = json!({"v":1,"state":"parked","sessionId":work.session_id,"runId":work.run_id,"workspaceId":work.workspace_id,"conversationId":work.conversation_id,"taskCount":work.task_count,"ownerPid":self.pid,"ownerToken":self.token,"parkedAt":at,"droppedAt":Value::Null});
        if !tasks.is_empty() {
            record["tasks"] = Value::Array(tasks);
        }
        self.write_record(&path, &record)
    }
    pub fn forget(&self, session: &str) -> AgentResult<()> {
        if self
            .parked
            .lock()
            .map_err(|_| AgentError::new(500, "parked_lock_poisoned", "Parked owner unavailable."))?
            .remove(session)
            .is_none()
        {
            return Ok(());
        }
        let path = self.record_path(session)?;
        if let Some(record) = read_record(&path) {
            if record["ownerToken"] != self.token {
                return Ok(());
            }
        }
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
    /// M0-8: background work this owner stopped on purpose (the account the
    /// process was launched for changed, or its login went away). The record
    /// stays, marked dropped with the reason, so the conversation still says
    /// the work stopped and why; nothing secret is written, only the reason.
    /// Answers whether work was dropped (a process that carried none is forgotten).
    /// `confirmed`: whether the process's close was confirmed (RV1 F3); only a
    /// reason this owner writes is accepted (RV1 M2).
    pub fn drop_work(&self, session: &str, reason: &str, confirmed: bool) -> AgentResult<bool> {
        if !DROPPED_REASONS.contains(&reason) {
            return Err(AgentError::new(400, "parked_reason_invalid", "parked_reason_invalid"));
        }
        self.parked
            .lock()
            .map_err(|_| AgentError::new(500, "parked_lock_poisoned", "Parked owner unavailable."))?
            .remove(session);
        let path = self.record_path(session)?;
        let Some(mut record) = read_record(&path) else {
            return Ok(false);
        };
        if record["ownerToken"] != self.token.as_str() || record["state"] != "parked" {
            return Ok(false);
        }
        if record["taskCount"].as_i64().unwrap_or(0) <= 0 {
            self.forget_file(&path)?;
            return Ok(false);
        }
        record["state"] = json!("dropped");
        record["droppedAt"] = json!(self.clock.now());
        record["droppedReason"] = json!(reason);
        record["closureConfirmed"] = json!(confirmed);
        // RV1 M1: the trace leaves even when the record cannot be written.
        let written = self.write_record(&path, &record);
        self.trace.trace(
            record["runId"].as_str().unwrap_or(""),
            "child.background_work_dropped",
            json!({"taskCount":record["taskCount"],"reason":reason,"closureConfirmed":confirmed,"recorded":written.is_ok()}),
        );
        written.map(|()| true)
    }
    fn forget_file(&self, path: &std::path::Path) -> AgentResult<()> {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }
    /// The session guard must not wait while a parked note is being persisted.
    pub fn has_session_work(&self) -> bool {
        self.parked.try_lock().map_or(true, |rows| rows.values().any(|(_, count, _)| *count > 0))
    }
    pub fn count(&self) -> usize {
        self.parked
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .filter(|(_, n, _)| *n > 0)
            .count()
    }
    /// n10 A1 (K3.1): the tasks this owner's parked sessions of a
    /// conversation still report (Claude: `ParkedWork.task_count`). `None`
    /// when no session of that conversation is parked here: the ledger
    /// cannot say, and never answers an invented zero (K3.3).
    pub fn tasks_of_conversation(&self, conversation_id: &str) -> Option<usize> {
        let parked = self.parked.lock().unwrap_or_else(|p| p.into_inner());
        let mut of_conversation = parked.values().filter(|(_, _, c)| c.as_deref() == Some(conversation_id)).peekable();
        of_conversation.peek()?;
        Some(of_conversation.map(|(_, n, _)| *n).sum())
    }
    fn records(&self) -> AgentResult<Vec<(PathBuf, Value)>> {
        codevalanche_projects::fs::assert_physical_directory(&self.directory)?;
        let mut records = Vec::new();
        // `fs.readdirSync` answers in name order (libuv sorts its scandir).
        let mut entries = std::fs::read_dir(&self.directory)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.len() != 45
                || !name.ends_with(".json")
                || !name[..40]
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                continue;
            }
            let path = codevalanche_projects::fs::checked_path(&self.directory, name, false)?;
            let Some(record) = read_record(&path) else {
                continue;
            };
            records.push((path, record));
        }
        Ok(records)
    }
    pub fn sweep(&self) -> AgentResult<usize> {
        let mut dropped = 0;
        let mut kept = Vec::new();
        for (path, mut record) in self.records()? {
            if record["state"] == "dropped" {
                kept.push((path, record["droppedAt"].as_str().unwrap_or("").to_owned()));
                continue;
            }
            if !self.ended_with_its_process(&record) {
                continue;
            }
            if record["taskCount"].as_i64().unwrap_or(0) <= 0 {
                let _ = std::fs::remove_file(path);
                continue;
            }
            let at = self.clock.now();
            record["state"] = json!("dropped");
            record["droppedAt"] = json!(at);
            if self.write_record(&path, &record).is_err() {
                continue;
            }
            dropped += 1;
            kept.push((path, at));
            self.trace.trace(
                record["runId"].as_str().unwrap_or(""),
                "child.background_work_dropped",
                json!({"taskCount":record["taskCount"],"reason":"process_ended"}),
            );
        }
        kept.sort_by(|a, b| b.1.cmp(&a.1));
        for (path, _) in kept.into_iter().skip(32) {
            let _ = std::fs::remove_file(path);
        }
        Ok(dropped)
    }
    /// `endedWithItsProcess`: a parked record of another owner whose process
    /// is this one's pid or gone. A liveness that cannot be told keeps it.
    fn ended_with_its_process(&self, record: &Value) -> bool {
        if record["state"] != "parked" || record["ownerToken"] == self.token.as_str() {
            return false;
        }
        let pid = record["ownerPid"].as_i64().unwrap_or(0);
        if pid == i64::from(self.pid) || pid <= 0 {
            return true;
        }
        match u32::try_from(pid) {
            Ok(pid) => matches!(self.liveness.alive(pid), Ok(false)),
            Err(_) => true,
        }
    }
    /// `readClaudeCliConversationDroppedWork`: the newest background work of
    /// this conversation that ended with a process that is gone (swept or not
    /// yet), when it still carried work.
    pub fn conversation_dropped(&self, workspace_id: &str, conversation_id: &str) -> AgentResult<Option<(String, u64)>> {
        Ok(self
            .conversation_dropped_work(workspace_id, conversation_id)?
            .map(|work| (work.run_id, work.task_count)))
    }
    /// The same read, with why the work stopped: `process_ended` when its
    /// process went away, or the reason this owner stopped it (M0-8).
    pub fn conversation_dropped_work(&self, workspace_id: &str, conversation_id: &str) -> AgentResult<Option<DroppedRecord>> {
        let mut newest: Option<(Value, String)> = None;
        for (_, record) in self.records()? {
            if record["workspaceId"] != workspace_id || record["conversationId"] != conversation_id {
                continue;
            }
            if record["state"] != "dropped" && !self.ended_with_its_process(&record) {
                continue;
            }
            let at = record["droppedAt"].as_str().or(record["parkedAt"].as_str()).unwrap_or("").to_owned();
            if newest.as_ref().is_none_or(|(_, best)| at.as_str() > best.as_str()) {
                newest = Some((record, at));
            }
        }
        Ok(newest
            .map(|(record, _)| record)
            .filter(|record| record["taskCount"].as_i64().unwrap_or(0) > 0)
            .map(|record| DroppedRecord {
                run_id: record["runId"].as_str().unwrap_or("").to_owned(),
                task_count: record["taskCount"].as_u64().unwrap_or(0),
                reason: record["droppedReason"].as_str().unwrap_or("process_ended").to_owned(),
                // S37-05: only a row the app wrote when it stopped the work
                // says what it saw. A row without it (the app's last process
                // went away, then a sweep or this read) is assumed closed:
                // nobody saw the CLI close.
                closure_confirmed: record["closureConfirmed"].as_bool() == Some(true),
                closure_assumed: record["closureConfirmed"].as_bool().is_none(),
                resumed: record["resume"]["outcome"] == RESUME_STARTED,
            }))
    }
    /// "Reia singură" (Maintainer, 16 Nov 2026): the background work that ended
    /// only because the app's previous process went away (no reason of this
    /// owner's: never a revocation, a sign-out or an error), that still
    /// carried tasks, names its conversation, and that no resume decision
    /// was written for yet. Records of a process that may still be running
    /// are never listed. Newest first.
    pub fn stopped_by_restart(&self) -> AgentResult<Vec<StoppedByRestart>> {
        let mut found = Vec::new();
        for (_, record) in self.records()? {
            let ended = (record["state"] == "dropped" && record.get("droppedReason").is_none())
                || self.ended_with_its_process(&record);
            if !ended || record.get("resume").is_some() || record["ownerToken"] == self.token.as_str() {
                continue;
            }
            let tasks = record["taskCount"].as_u64().unwrap_or(0);
            let (Some(workspace), Some(conversation)) = (record["workspaceId"].as_str(), record["conversationId"].as_str()) else {
                continue;
            };
            if tasks == 0 || workspace.is_empty() || conversation.is_empty() {
                continue;
            }
            let parked_at = record["parkedAt"].as_str().unwrap_or("").to_owned();
            found.push(StoppedByRestart {
                session_id: record["sessionId"].as_str().unwrap_or("").to_owned(),
                run_id: record["runId"].as_str().unwrap_or("").to_owned(),
                workspace_id: workspace.to_owned(),
                conversation_id: conversation.to_owned(),
                task_count: tasks,
                tasks: record["tasks"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|t| StoppedTask {
                        id: t["id"].as_str().unwrap_or("").to_owned(),
                        started_at: t["startedAt"].as_str().filter(|s| !s.is_empty()).unwrap_or(&parked_at).to_owned(),
                    })
                    .collect(),
                stopped_at: record["droppedAt"].as_str().map(str::to_owned),
                parked_at,
            });
        }
        found.sort_by(|a, b| b.parked_at.cmp(&a.parked_at));
        Ok(found)
    }
    /// Writes, once, what the app did about a record [`Self::stopped_by_restart`]
    /// listed: `started` (with the run it started) or why it did not. The
    /// mark is written BEFORE the turn is started, so a second restart or a
    /// later pass never starts a second one. Returns false when the record
    /// already had a mark, is gone, or belongs to a live process.
    pub fn mark_resume(&self, session: &str, outcome: &str, run_id: Option<&str>) -> AgentResult<bool> {
        let path = self.record_path(session)?;
        let Some(mut record) = read_record(&path) else {
            return Ok(false);
        };
        let ended = (record["state"] == "dropped" && record.get("droppedReason").is_none())
            || self.ended_with_its_process(&record);
        if !ended || record.get("resume").is_some() || record["ownerToken"] == self.token.as_str() {
            return Ok(false);
        }
        let now = self.clock.now();
        if record["state"] == "parked" {
            record["state"] = json!("dropped");
            record["droppedAt"] = json!(now);
        }
        record["resume"] = json!({"outcome":outcome,"at":now,"runId":run_id});
        self.write_record(&path, &record)?;
        self.trace.trace(
            record["runId"].as_str().unwrap_or(""),
            "child.background_work_resume",
            json!({"outcome":outcome,"resumeRunId":run_id,"taskCount":record["taskCount"]}),
        );
        Ok(true)
    }
    /// After a `started` mark: the run it names, once admitted, or, when the
    /// turn could not start after all, why (`outcome`), so the conversation
    /// never says the agent was told when it was not. Still never a second turn.
    pub fn update_resume(&self, session: &str, outcome: Option<&str>, run_id: Option<&str>) -> AgentResult<()> {
        let path = self.record_path(session)?;
        let Some(mut record) = read_record(&path) else {
            return Ok(());
        };
        if record["resume"]["outcome"] != RESUME_STARTED {
            return Ok(());
        }
        if let Some(outcome) = outcome {
            record["resume"]["outcome"] = json!(outcome);
        }
        if let Some(run_id) = run_id {
            record["resume"]["runId"] = json!(run_id);
        }
        self.write_record(&path, &record)
    }
    /// "Reia singură" for a turn the app's closing cut in the middle
    /// (`restart_resume`, interrupted runs): the file of the app's decision
    /// about one interrupted run, beside the parked records (never read as
    /// one: it lives in its own folder).
    fn interrupted_resume_path(&self, run_id: &str) -> AgentResult<PathBuf> {
        codevalanche_projects::fs::assert_physical_directory(&self.directory)?;
        let folder = codevalanche_projects::fs::checked_path(&self.directory, INTERRUPTED_RESUME_DIR, true)?;
        std::fs::create_dir_all(&folder)?;
        codevalanche_projects::fs::assert_physical_directory(&folder)?;
        let hash = format!("{:x}", Sha256::digest(run_id.as_bytes()));
        Ok(codevalanche_projects::fs::checked_path(&folder, &format!("{}.json", &hash[..40]), true)?)
    }
    /// What the app decided about an interrupted run, once it did.
    pub fn interrupted_resume(&self, run_id: &str) -> AgentResult<Option<Value>> {
        let path = self.interrupted_resume_path(run_id)?;
        Ok(std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()).filter(|r| r["runId"] == run_id))
    }
    /// Writes, ONCE, what the app does about a run its restart interrupted
    /// mid-turn: `started` (written BEFORE the resume turn is admitted) or
    /// why nothing starts. The file is created atomically and never
    /// overwritten by this call, so a second pass, a second process or a
    /// crash between the mark and the start never starts a second turn.
    /// Returns false when a decision was already written.
    pub fn mark_interrupted_resume(&self, run_id: &str, outcome: &str, resume_run: Option<&str>) -> AgentResult<bool> {
        let path = self.interrupted_resume_path(run_id)?;
        if path.exists() {
            return Ok(false);
        }
        let record = json!({"v":1,"runId":run_id,"outcome":outcome,"at":self.clock.now(),"resumeRunId":resume_run,"ownerToken":self.token});
        let temporary = PathBuf::from(format!("{}.{}.{}.tmp", path.display(), self.pid, self.clock.unix_ms()));
        codevalanche_fs_journal::atomic::create_new_file(&temporary, codevalanche_projects::fs::json_stringify(&record, false).as_bytes())?;
        // A hard link never replaces an existing file: exactly one writer wins.
        let linked = codevalanche_fs_journal::atomic::link_new(&temporary, &path);
        let _ = std::fs::remove_file(&temporary);
        match linked {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
            Err(error) => return Err(error.into()),
        }
        self.trace.trace(run_id, "child.interrupted_turn_resume", json!({"outcome":outcome,"resumeRunId":resume_run}));
        self.prune_interrupted_resumes();
        Ok(true)
    }
    /// After a `started` mark: the run it names, or why it did not start after all.
    pub fn update_interrupted_resume(&self, run_id: &str, outcome: Option<&str>, resume_run: Option<&str>) -> AgentResult<()> {
        let path = self.interrupted_resume_path(run_id)?;
        let Some(mut record) = self.interrupted_resume(run_id)? else {
            return Ok(());
        };
        if record["outcome"] != RESUME_STARTED {
            return Ok(());
        }
        if let Some(outcome) = outcome {
            record["outcome"] = json!(outcome);
        }
        if let Some(resume_run) = resume_run {
            record["resumeRunId"] = json!(resume_run);
        }
        self.write_record(&path, &record)
    }
    /// Keeps the newest decisions only (they matter for one restart).
    fn prune_interrupted_resumes(&self) {
        let Ok(folder) = codevalanche_projects::fs::checked_path(&self.directory, INTERRUPTED_RESUME_DIR, false) else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&folder) else {
            return;
        };
        let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_str().is_some_and(|n| n.len() == 45 && n.ends_with(".json")))
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        files.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, path) in files.into_iter().skip(INTERRUPTED_RESUME_KEPT) {
            let _ = std::fs::remove_file(path);
        }
    }
    /// `writeRecord`: `JSON.stringify(record)` to `<file>.<pid>.tmp`, then renamed over the record.
    /// 1.1.70 review #10: the level a live run last took from the person's
    /// chip, confirmed by its CLI (Claude Code's `set_permission_mode`), so a
    /// turn the restart resumes runs at it and not at the turn's first level.
    fn live_permission_path(&self, run_id: &str) -> AgentResult<PathBuf> {
        codevalanche_projects::fs::assert_physical_directory(&self.directory)?;
        let folder = codevalanche_projects::fs::checked_path(&self.directory, LIVE_PERMISSION_DIR, true)?;
        std::fs::create_dir_all(&folder)?;
        codevalanche_projects::fs::assert_physical_directory(&folder)?;
        let hash = format!("{:x}", Sha256::digest(run_id.as_bytes()));
        Ok(codevalanche_projects::fs::checked_path(&folder, &format!("{}.json", &hash[..40]), true)?)
    }
    pub fn note_live_permission(&self, run_id: &str, permission: &Value) -> AgentResult<()> {
        if !permission.is_object() {
            return Ok(());
        }
        let path = self.live_permission_path(run_id)?;
        self.write_record(&path, &json!({"v":1,"runId":run_id,"nativePermission":permission,"at":self.clock.now()}))?;
        // Only the newest matter (one restart); a few dozen are kept.
        if let Some(folder) = path.parent() {
            let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(folder).into_iter().flatten().flatten()
                .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
                .collect();
            if files.len() > LIVE_PERMISSION_KEPT {
                files.sort();
                for (_, old) in files.iter().take(files.len() - LIVE_PERMISSION_KEPT) {
                    let _ = std::fs::remove_file(old);
                }
            }
        }
        Ok(())
    }
    pub fn live_permission(&self, run_id: &str) -> AgentResult<Option<Value>> {
        let path = self.live_permission_path(run_id)?;
        Ok(std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .filter(|r| r["runId"] == run_id).map(|r| r["nativePermission"].clone()).filter(Value::is_object))
    }
    fn write_record(&self, path: &std::path::Path, record: &Value) -> AgentResult<()> {
        codevalanche_fs_journal::atomic::replace_file(path, codevalanche_projects::fs::json_stringify(record, false).as_bytes())
            .map_err(std::io::Error::other)?;
        Ok(())
    }
}

/// Background work of a conversation that stopped, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DroppedRecord {
    pub run_id: String,
    pub task_count: u64,
    pub reason: String,
    /// The app saw the process close.
    pub closure_confirmed: bool,
    /// Nobody saw it close: it ended with the app's last process, which is
    /// gone (S37-05). Never set together with `closure_confirmed`.
    pub closure_assumed: bool,
    /// The app started the agent again on its own after the restart, and
    /// told it what stopped ("Reia singură", Maintainer, 16 Nov 2026).
    pub resumed: bool,
}
/// Background work a restart of the app stopped (`stopped_by_restart`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoppedByRestart {
    pub session_id: String,
    /// The run that kept the process (its turn had ended with the work running).
    pub run_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub task_count: u64,
    /// The task ids the process last reported, when it said (older records: none).
    pub tasks: Vec<StoppedTask>,
    pub parked_at: String,
    /// When this app wrote that it ended (`None`: not swept yet).
    pub stopped_at: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoppedTask {
    pub id: String,
    /// When the owner first saw it running (the turn's park, for older rows).
    pub started_at: String,
}
/// The resume mark of a turn the app started (`mark_resume`).
pub const RESUME_STARTED: &str = "started";
/// The folder (beside the parked records) of the app's decisions about runs
/// its restart interrupted mid-turn.
const INTERRUPTED_RESUME_DIR: &str = "interrupted-resume";
const LIVE_PERMISSION_DIR: &str = "live-permissions";
const LIVE_PERMISSION_KEPT: usize = 64;
const INTERRUPTED_RESUME_KEPT: usize = 128;
/// At most this many task ids are kept per record.
const MAX_TASKS: usize = 16;
/// A task id as the Claude adapter accepts one.
fn task_id(id: &str) -> Option<&str> {
    (!id.is_empty() && id.len() <= 200 && id == id.trim() && !id.chars().any(|c| c.is_control())).then_some(id)
}
/// Reasons this owner writes; anything else read back is `process_ended`.
const DROPPED_REASONS: [&str; 6] =
    ["account_changed", "credentials_missing", "account_unreadable", "access_revoked", "setup_changed", "stopped_on_error"];
/// `Number.isSafeInteger` over a JSON number.
fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}
/// `readRecord`: a v1 record, normalized as Node rewrites it, or nothing.
pub fn read_record(path: &std::path::Path) -> Option<Value> {
    let value: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let object = value.as_object()?;
    if object.get("v").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let state = object.get("state").and_then(Value::as_str).filter(|s| matches!(*s, "parked" | "dropped"))?;
    let session = object.get("sessionId").and_then(Value::as_str)?;
    let run = object.get("runId").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let token = object.get("ownerToken").and_then(Value::as_str)?;
    let pid = safe_integer(object.get("ownerPid")?)?;
    let tasks = safe_integer(object.get("taskCount")?)?;
    let text = |key: &str| object.get(key).and_then(Value::as_str);
    let mut record = json!({
        "v": 1,
        "state": state,
        "sessionId": session,
        "runId": run,
        "workspaceId": text("workspaceId"),
        "conversationId": text("conversationId"),
        "taskCount": tasks.max(0),
        "ownerPid": pid,
        "ownerToken": token,
        "parkedAt": text("parkedAt").unwrap_or(""),
        "droppedAt": text("droppedAt"),
    });
    // "Reia singură": the task ids and when each was first seen, and the
    // once-per-restart mark of the app's own resume turn.
    if let Some(tasks) = object.get("tasks").and_then(Value::as_array) {
        let tasks: Vec<Value> = tasks
            .iter()
            .filter_map(|t| {
                let id = task_id(t.get("id")?.as_str()?)?;
                Some(json!({"id":id,"startedAt":t.get("startedAt").and_then(Value::as_str).unwrap_or("")}))
            })
            .take(MAX_TASKS)
            .collect();
        if !tasks.is_empty() {
            record["tasks"] = Value::Array(tasks);
        }
    }
    if let Some(resume) = object.get("resume").filter(|r| r["outcome"].is_string()) {
        record["resume"] = json!({"outcome":resume["outcome"],"at":resume.get("at").and_then(Value::as_str),"runId":resume.get("runId").and_then(Value::as_str)});
    }
    // M0-8: only a known reason is kept; records without one read as before.
    if let Some(reason) = text("droppedReason").filter(|r| DROPPED_REASONS.contains(r)) {
        record["droppedReason"] = json!(reason);
        if let Some(confirmed) = object.get("closureConfirmed").and_then(Value::as_bool) {
            record["closureConfirmed"] = json!(confirmed);
        }
    }
    Some(record)
}

/// The process's one ledger, installed by the composition when the native
/// runtime holds the runs (the conversation's dropped-work read uses it).
static PROCESS_LEDGER: std::sync::OnceLock<Arc<NativeParkedLedger>> = std::sync::OnceLock::new();
pub fn install_process_ledger(ledger: Arc<NativeParkedLedger>) -> bool {
    PROCESS_LEDGER.set(ledger).is_ok()
}
pub fn process_ledger() -> Option<Arc<NativeParkedLedger>> {
    PROCESS_LEDGER.get().cloned()
}
pub struct ParkedContext {
    pub ledger: Arc<NativeParkedLedger>,
    pub run_id: String,
    pub workspace_id: Option<String>,
    pub conversation_id: Option<String>,
}
impl ParkedContext {
    pub fn note(&self, session: &str, task_count: usize) {
        let _ = self.ledger.note(&ParkedWork {
            session_id: session.into(),
            run_id: self.run_id.clone(),
            workspace_id: self.workspace_id.clone(),
            conversation_id: self.conversation_id.clone(),
            task_count,
        });
    }
    /// The note with the ids of the tasks still running (`note_tasks`).
    pub fn note_tasks<'a>(&self, session: &str, task_ids: impl IntoIterator<Item = &'a String>) {
        let ids: Vec<String> = task_ids.into_iter().cloned().collect();
        let _ = self.ledger.note_tasks(
            &ParkedWork {
                session_id: session.into(),
                run_id: self.run_id.clone(),
                workspace_id: self.workspace_id.clone(),
                conversation_id: self.conversation_id.clone(),
                task_count: ids.len(),
            },
            &ids,
        );
    }
    pub fn forget(&self, session: &str) {
        let _ = self.ledger.forget(session);
    }
    /// M0-8: the work stopped because its account binding went (never silent).
    /// A failed write still leaves its trace (`NativeParkedLedger::drop_work`).
    pub fn drop_work(&self, session: &str, reason: &str, confirmed: bool) {
        let _ = self.ledger.drop_work(session, reason, confirmed);
    }
}
/// Native host performs the exact retained-child writer/custody transaction and
/// acquires the next run's setup authority, including its current grant checks.
/// The returned guard is the ONE setup reservation: callers retain it through
/// model revalidation and the adopted input write (or null-input adoption), and
/// must not acquire ActorAuthority::before_setup again while it remains held.
pub trait RetainedHandoffAuthority: Send + Sync {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>>;

    /// Adopts work the retained CLI already started, without a new prompt.
    /// Hosts that capture a write baseline must not take it at this boundary.
    fn transfer_started_turn(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        self.transfer()
    }
}
