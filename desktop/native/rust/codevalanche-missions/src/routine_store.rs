//! I3 proposals, decisions and scheduled runs, on the existing serialized SQLite
//! writer. The tables come from store migration 12 (`n10_i3_routines`).
use crate::{
    routines::{answer_message, RoutineProposal, RECIPIENT},
    MissionsError, MissionsResult, MissionsStore,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;

fn changed(c: &Connection, workspace: &str, now: i64) -> rusqlite::Result<()> {
    c.execute("UPDATE missions_projects SET revision=revision+1, updated_at_ms=MAX(updated_at_ms+1,?2) WHERE workspace_id=?1", params![workspace,now])?;
    Ok(())
}
fn proposal_row(row: &Row<'_>) -> rusqlite::Result<RoutineProposal> {
    let text: String = row.get(0)?;
    serde_json::from_str(&text).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })
}
fn decode(value: &str) -> rusqlite::Result<Value> {
    serde_json::from_str(value).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })
}
impl MissionsStore {
    pub fn insert_routine_proposal(
        &self,
        workspace: &str,
        proposal: &RoutineProposal,
    ) -> MissionsResult<RoutineProposal> {
        let (workspace, proposal) = (workspace.to_owned(), proposal.clone());
        self.transaction(move |c, now| {
            let inserted = c.execute("INSERT OR IGNORE INTO missions_routine_proposals(request_id,workspace_id,proposal,state) VALUES(?1,?2,?3,'open')", params![proposal.request_id,workspace,serde_json::to_string(&proposal).map_err(crate::routines::json_error)?])?;
            if inserted > 0 { changed(c,&workspace,now)?; }
            Ok(c.query_row("SELECT proposal FROM missions_routine_proposals WHERE workspace_id=?1 AND request_id=?2", params![workspace,proposal.request_id], proposal_row)?)
        })
    }
    pub fn routine_proposals(&self, workspace: &str) -> MissionsResult<Vec<RoutineProposal>> {
        self.read_proposals(workspace, false)
    }
    /// The proposals whose rows still read, and how many did not: one bad
    /// row must not hide the others' cards.
    pub fn readable_routine_proposals(&self, workspace: &str) -> MissionsResult<(Vec<RoutineProposal>, usize)> {
        let workspace = workspace.to_owned();
        self.read(move |c| {
            let mut q = c.prepare("SELECT proposal FROM missions_routine_proposals WHERE workspace_id=?1 ORDER BY rowid")?;
            let rows = q.query_map(params![workspace], proposal_row)?.collect::<Vec<_>>();
            let skipped = rows.iter().filter(|row| row.is_err()).count();
            Ok((rows.into_iter().filter_map(Result::ok).collect(), skipped))
        })
    }
    pub fn pending_routine_creations(
        &self,
        workspace: &str,
    ) -> MissionsResult<Vec<RoutineProposal>> {
        self.read_proposals(workspace, true)
    }
    fn read_proposals(
        &self,
        workspace: &str,
        pending: bool,
    ) -> MissionsResult<Vec<RoutineProposal>> {
        let workspace = workspace.to_owned();
        self.read(move |c| {
            let mut q = c.prepare(
                "SELECT proposal FROM missions_routine_proposals AS p WHERE workspace_id=?1 AND
                 (?2=0 OR (state='accepted' AND routine_id IS NULL AND NOT EXISTS (
                     SELECT 1 FROM documents WHERE domain='missions.restore.routine' AND key=p.request_id
                 ))) ORDER BY rowid"
            )?;
            let rows=q.query_map(params![workspace,pending],proposal_row)?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
    pub fn decide_routine_proposal(
        &self,
        workspace: &str,
        request: &str,
        yes: bool,
    ) -> MissionsResult<RoutineProposal> {
        let (workspace, request) = (workspace.to_owned(), request.to_owned());
        self.transaction(move |c,now| {
            let mut proposal=c.query_row("SELECT proposal FROM missions_routine_proposals WHERE workspace_id=?1 AND request_id=?2",params![workspace,request],proposal_row).optional()?
                .ok_or_else(|| MissionsError::not_found("missions_routine_proposal_missing","This scheduled-task proposal does not exist in this project."))?;
            if proposal.state!="open" { return Err(MissionsError::conflict("missions_routine_proposal_answered","This proposal already has a final answer.")); }
            proposal.state=if yes {"accepted"} else {"declined"}.into();
            c.execute("UPDATE missions_routine_proposals SET state=?3,proposal=?4 WHERE workspace_id=?1 AND request_id=?2",params![workspace,request,proposal.state,serde_json::to_string(&proposal).map_err(crate::routines::json_error)?])?;
            c.execute("INSERT INTO missions_inbox(workspace_id,recipient,kind,body,created_at_ms) VALUES(?1,?2,'routine_answer',?3,?4)",params![workspace,RECIPIENT,answer_message(&proposal),now])?;
            changed(c,&workspace,now)?;
            Ok(proposal)
        })
    }
    pub fn routine_materialized(
        &self,
        workspace: &str,
        request: &str,
        routine: &str,
    ) -> MissionsResult<()> {
        let (workspace, request, routine) =
            (workspace.to_owned(), request.to_owned(), routine.to_owned());
        self.transaction(move |c,now| {
            let n=c.execute("UPDATE missions_routine_proposals SET routine_id=?3 WHERE workspace_id=?1 AND request_id=?2 AND state='accepted' AND (routine_id IS NULL OR routine_id=?3)",params![workspace,request,routine])?;
            if n!=1 { return Err(MissionsError::conflict("missions_routine_identity_conflict","The approved task's identity changed.")); }
            changed(c,&workspace,now)?; Ok(())
        })
    }
    /// The exact payload is saved before admission. Replays cannot change model,
    /// permission, prompt, or conversation if the user edited settings meanwhile.
    pub fn prepare_routine_run(
        &self,
        workspace: &str,
        run: &str,
        routine: &str,
        delivery: &str,
        start: &Value,
        tool: &Value,
    ) -> MissionsResult<(Value, Value)> {
        let (workspace, run, routine, delivery, start, tool) = (
            workspace.to_owned(),
            run.to_owned(),
            routine.to_owned(),
            delivery.to_owned(),
            serde_json::to_string(start).map_err(crate::routines::json_error)?,
            serde_json::to_string(tool).map_err(crate::routines::json_error)?,
        );
        self.transaction(move |c,_| {
            c.execute("INSERT OR IGNORE INTO missions_scheduled_runs(run_id,workspace_id,routine_id,delivery_id,start_payload,tool_payload) VALUES(?1,?2,?3,?4,?5,?6)",params![run,workspace,routine,delivery,start,tool])?;
            let (start,tool):(String,String)=c.query_row("SELECT start_payload,tool_payload FROM missions_scheduled_runs WHERE run_id=?1 AND workspace_id=?2 AND delivery_id=?3",params![run,workspace,delivery],|r|Ok((r.get(0)?,r.get(1)?)))?;
            Ok((serde_json::from_str(&start).map_err(crate::routines::json_error)?,serde_json::from_str(&tool).map_err(crate::routines::json_error)?))
        })
    }
    pub fn is_routine_run(&self, workspace: &str, run: &str) -> MissionsResult<bool> {
        let (workspace, run) = (workspace.to_owned(), run.to_owned());
        self.read(move |c| {
            Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM missions_scheduled_runs WHERE workspace_id=?1 AND run_id=?2)",params![workspace,run],|r|r.get(0))?)
        })
    }
    pub fn routine_run_payloads(
        &self,
        workspace: &str,
        run: &str,
        delivery: &str,
    ) -> MissionsResult<Option<(Value, Value)>> {
        let (workspace, run, delivery) =
            (workspace.to_owned(), run.to_owned(), delivery.to_owned());
        self.read(move |c| {
            let saved:Option<(String,String)>=c.query_row("SELECT start_payload,tool_payload FROM missions_scheduled_runs WHERE workspace_id=?1 AND run_id=?2 AND delivery_id=?3",params![workspace,run,delivery],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            saved.map(|(start,tool)|Ok((decode(&start)?,decode(&tool)?))).transpose()
        })
    }
}
