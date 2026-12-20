//! I4 lessons: durable intents and receipts in the existing document store.
//! The file append is replayable; the shell deduplicates the complete saved line.
use crate::{Missions, MissionsError, MissionsResult};
use serde_json::{json, Value};
use std::sync::Mutex;
const DOMAIN: &str = "missions.i4.lessons";
/// Round 3: where the app keeps its record of each failed check.
pub(crate) const CHECKS_FILE: &str = "checks.md";
/// Round 3: the `record` of a failed check's line in `CHECKS_FILE`.
pub(crate) const CHECK_RECORD: &str = "failed_check";
/// Round 3: what a failed check's answer tells the Coordinator.
pub(crate) const LESSON_AFTER_FAILED_CHECK: &str = "The app keeps this failed check in docs/project-memory/checks.md as its record, not as a lesson. If it taught something worth keeping for later work, write that lesson in your own words with missions_remember kind lesson (not the check note itself).";
static SYNC: Mutex<()> = Mutex::new(());

impl Missions {
    fn append_lesson(&self, ws: &str, key: &str, entry: Value) -> MissionsResult<String> {
        let project = self.project_of(ws)?;
        let stored = self.store.database().get_document(DOMAIN, key)?;
        // Round 3: a failed check is the app's record in checks.md, never a
        // lesson; an intent saved before keeps the file it was saved for.
        let file = if entry["record"] == CHECK_RECORD { CHECKS_FILE } else { "lessons.md" };
        let mut body = stored.map(|d| d.body).unwrap_or_else(
            || json!({"workspaceId":ws,"line":format!("- {entry}"),"written":false,"file":file}),
        );
        let file = body["file"].as_str().filter(|f| *f == CHECKS_FILE).unwrap_or("lessons.md").to_owned();
        let path = format!("docs/project-memory/{file}");
        if body["written"] == true {
            return Ok(path);
        }
        self.store
            .database()
            .put_document(DOMAIN, key, "lesson-intent.v1", &body)?;
        self.ports.append_memory(
            &project,
            &file,
            body["line"].as_str().ok_or_else(|| {
                MissionsError::conflict(
                    "missions_lesson_invalid",
                    "The saved lesson could not be read.",
                )
            })?,
        )?;
        body["written"] = json!(true);
        self.store
            .database()
            .put_document(DOMAIN, key, "lesson-intent.v1", &body)?;
        Ok(path)
    }

    pub(crate) fn remember_lesson(
        &self,
        ws: &str,
        note: &str,
        run_id: Option<&str>,
        call_id: &str,
    ) -> MissionsResult<String> {
        let note = note.trim();
        if note.is_empty() || note.chars().count() > crate::engine::NOTE_MAX {
            return Err(MissionsError::invalid(
                "missions_tool_invalid",
                "The note must have 1 to 4000 characters.",
            ));
        }
        let _lock = SYNC.lock().unwrap_or_else(|e| e.into_inner());
        let project = self.project_of(ws)?;
        let run = run_id.or(project.coordinator_run_id.as_deref());
        let source = json!({"workspaceId":ws,"runId":run,"callId":call_id});
        let key = crate::resources::hash(&json!({"source":source,"kind":"lesson"}));
        self.append_lesson(ws,&key,json!({"kind":"lesson","source":source,"atMs":self.ports.now_ms(),"date":crate::engine::date(self.ports.now_ms()),"quote":note}))
    }

    /// Called after a rejected verdict and on polls for crash/error recovery.
    /// No model text can supply an app_fact's source, model or quotation.
    pub(crate) fn sync_rejected_lessons(&self, ws: &str) -> MissionsResult<()> {
        let _lock = SYNC.lock().unwrap_or_else(|e| e.into_inner());
        // Recover every prepared append, including a manual tool call that
        // returned an error before its file write. The saved line is immutable.
        let workspace = ws.to_owned();
        let pending=self.store.read(move |db| {
            let mut stmt=db.prepare("SELECT key FROM documents WHERE domain=?1 AND kind='lesson-intent.v1' AND json_extract(body,'$.workspaceId')=?2 AND json_extract(body,'$.written')=0 ORDER BY key LIMIT 64")?;
            let rows=stmt.query_map(rusqlite::params![DOMAIN,workspace],|r|r.get::<_,String>(0))?;
            rows.collect::<Result<Vec<_>,_>>()
        })?;
        for key in pending {
            self.append_lesson(ws, &key, Value::Null)?;
        }
        let cursor_key = format!("cursor:{ws}");
        let last = self
            .store
            .database()
            .get_document(DOMAIN, &cursor_key)?
            .and_then(|d| d.body["checkId"].as_i64())
            .unwrap_or(0);
        let workspace = ws.to_owned();
        let entries=self.store.read(move |db| {
            let mut stmt=db.prepare("SELECT c.id,c.agent_id,c.turn_no,c.run_id,c.note,c.at_ms,a.title,COALESCE(NULLIF(u.model_id,''),json_extract(t.facts_json,'$.i4ModelId')) FROM missions_checks c JOIN missions_agents a ON a.agent_id=c.agent_id AND a.workspace_id=c.workspace_id LEFT JOIN missions_turns t ON t.run_id=c.run_id AND t.workspace_id=c.workspace_id AND t.agent_id=c.agent_id LEFT JOIN missions_usage u ON u.run_id=t.run_id AND u.workspace_id=t.workspace_id AND u.conversation_id=a.conversation_id WHERE c.workspace_id=?1 AND c.id>?2 AND c.outcome='failed' AND c.legacy_json IS NULL ORDER BY c.id LIMIT 64")?;
            let rows=stmt.query_map(rusqlite::params![workspace,last],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<i64>>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,Option<i64>>(5)?,r.get::<_,String>(6)?,r.get::<_,Option<String>>(7)?)))?;
            rows.collect::<Result<Vec<_>,_>>()
        })?;
        for (id, agent, turn, run, note, at, title, model) in entries {
            let source =
                json!({"workspaceId":ws,"checkId":id,"agentId":agent,"turn":turn,"runId":run});
            let key = crate::resources::hash(&json!({"source":source,"kind":"app_fact"}));
            // Round 3 (owner, 16 Nov 2026): lessons.md takes lessons, not the
            // Coordinator's check note word for word. The failed check stays a
            // durable app_fact, as a check record in checks.md; the lesson, if
            // any, is the Coordinator's own, written with missions_remember.
            self.append_lesson(ws,&key,json!({"kind":"app_fact","record":CHECK_RECORD,"source":source,"atMs":at,"date":at.map(crate::engine::date),"model":model,"task":title,"checkNote":note}))?;
            self.store.database().put_document(
                DOMAIN,
                &cursor_key,
                "lesson-cursor.v1",
                &json!({"checkId":id}),
            )?;
        }
        Ok(())
    }

    pub(crate) fn retry_lessons(&self, ws: &str) {
        if let Err(error) = self.sync_rejected_lessons(ws) {
            let mut logged = self.lesson_errors.lock().unwrap_or_else(|e| e.into_inner());
            if logged.insert(ws.to_owned()) {
                eprintln!("missions_lesson_write_failed workspace={ws} code={}; retrying on the next poll",error.code);
            }
        } else {
            self.lesson_errors
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(ws);
        }
    }
}
