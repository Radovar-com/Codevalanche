//! The project's notices for the owner (U1a.2 g and l): a lowered profile, an
//! agent that did not start, the one line that an unset project runs on
//! Automatic. Whoever writes one appends it to the project's stream
//! `missions.owner_notices:<workspace>` (S2 does, in the shell); the owner's
//! screen reads them here and the owner's "Close" appends a `seen` event.
//! Generic: the engine never reads what a notice says, it only lists them.

use serde_json::{json, Value};

use crate::{Missions, MissionsError, MissionsResult};

/// The stream S2 writes (`owner_notices_stream` in the shell).
pub fn stream(workspace_id: &str) -> String {
    format!("missions.owner_notices:{workspace_id}")
}

/// The owner closed a notice: `{"seq": <stream_seq of the notice>}`.
pub const SEEN: &str = "owner.seen";
/// Listed at most, newest kept.
const SHOWN: usize = 20;
const PAGE: usize = 500;

impl Missions {
    fn owner_notice_events(&self, workspace_id: &str) -> MissionsResult<Vec<codevalanche_store::Event>> {
        let stream = stream(workspace_id);
        let mut all = vec![];
        loop {
            let after = all.last().map_or(0, |e: &codevalanche_store::Event| e.stream_seq);
            let page = { let stream = stream.clone(); self.store.database().read(move |v| v.events(&stream, after, PAGE))? };
            let done = page.len() < PAGE;
            all.extend(page);
            if done {
                return Ok(all);
            }
        }
    }

    /// The notices the owner has not closed, oldest first:
    /// `{seq, kind, atMs, ...body}` (the body's own fields, `textKey` among them).
    /// A budget line that is no longer so (another budget or period since, or
    /// a newer line, closed or not) says `past: true`.
    pub fn owner_notices(&self, workspace_id: &str) -> MissionsResult<Vec<Value>> {
        let events = self.owner_notice_events(workspace_id)?;
        let seen: Vec<u64> = events.iter().filter(|e| e.kind == SEEN).filter_map(|e| e.body["seq"].as_u64()).collect();
        let mut shown: Vec<Value> = events
            .iter()
            .filter(|e| e.kind != SEEN && !seen.contains(&e.stream_seq) && e.body.is_object())
            .map(|e| {
                let mut row = e.body.clone();
                row["seq"] = json!(e.stream_seq);
                row["kind"] = json!(e.kind);
                row["atMs"] = json!(e.recorded_at_ms);
                row
            })
            .collect();
        if shown.len() > SHOWN {
            shown.drain(..shown.len() - SHOWN);
        }
        if shown.iter().any(|n| crate::budget::is_line(&n["kind"])) {
            let newest = events.iter().rev().find(|e| crate::budget::is_line(&json!(e.kind))).map(|e| e.stream_seq);
            let current = self.budget_period_told(workspace_id)?;
            for line in shown.iter_mut().filter(|n| crate::budget::is_line(&n["kind"])) {
                if current.is_none() || line["since"].as_i64() != current || line["seq"].as_u64() != newest {
                    line["past"] = json!(true);
                }
            }
        }
        Ok(shown)
    }

    /// The owner's "Close" on a notice. Closing one already closed changes nothing.
    pub fn owner_notice_seen(&self, workspace_id: &str, seq: u64) -> MissionsResult<()> {
        let events = self.owner_notice_events(workspace_id)?;
        if !events.iter().any(|e| e.stream_seq == seq && e.kind != SEEN) {
            return Err(MissionsError::conflict("projects_notice_unknown", "There is no such notice in this project."));
        }
        if events.iter().any(|e| e.kind == SEEN && e.body["seq"].as_u64() == Some(seq)) {
            return Ok(());
        }
        let stream = stream(workspace_id);
        self.store.database().write(move |w| w.append_event(&stream, SEEN, &json!({"seq": seq})))?;
        self.ports.changed(&self.project_of(workspace_id)?);
        Ok(())
    }
}
