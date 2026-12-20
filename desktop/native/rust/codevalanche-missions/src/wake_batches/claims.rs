//! Recover once-only tool results across retries of the same wake events.
use super::{families_of, MissionsResult, MissionsStore, ToolClaim, CLAIMED, TOOL_CALL_KEEP_MS};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use std::collections::HashSet;

fn family_filter(wanted: &[String]) -> impl Fn(&str) -> bool + '_ {
    let ids: HashSet<_> = wanted.iter().map(String::as_str).collect();
    move |column| {
        if column.starts_with('[') {
            families_of(column).iter().any(|id| ids.contains(id.as_str()))
        } else {
            ids.contains(column)
        }
    }
}

impl MissionsStore {
    /// K6 (RV2): the once-only calls the families already made, oldest
    /// first: `(tool, saved result)`, a claim with no result as `Null`.
    pub fn family_tool_calls(&self, workspace_id: &str, families: &[String]) -> MissionsResult<Vec<(String, Value)>> {
        let families = family_filter(families);
        self.read(|c| {
            let mut stmt = c.prepare(
                "SELECT t.tool, t.result, COALESCE(b.family, b.batch_id) FROM missions_tool_calls t JOIN missions_wake_batches b ON b.batch_id = t.batch_id \
                 WHERE t.workspace_id = ?1 ORDER BY t.created_at_ms, t.rowid",
            )?;
            let rows = stmt.query_map([workspace_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
            let mut out = Vec::new();
            for row in rows {
                let (tool, result, family) = row?;
                if families(&family) {
                    out.push((tool, serde_json::from_str(&result).unwrap_or(Value::Null)));
                }
            }
            Ok(out)
        })
    }

    /// A launch writes its agent ids and coordinator run before scheduling.
    /// Limit recovery to unfinished launches of these events, excluding the
    /// claim just made. A run can also have finished calls (filtered by id).
    pub(crate) fn unfinished_start_ids(
        &self, workspace_id: &str, families: &[String], current_key: &str,
    ) -> MissionsResult<HashSet<String>> {
        let families = family_filter(families);
        self.read(|c| {
            let mut stmt = c.prepare(
                "SELECT p.agent_id, COALESCE(b.family, b.batch_id) FROM missions_tool_calls t \
                 JOIN missions_wake_batches b ON b.batch_id = t.batch_id AND b.workspace_id = t.workspace_id \
                 JOIN missions_posts p ON p.workspace_id = t.workspace_id AND p.run_id = t.run_id AND p.kind = ?2 \
                 WHERE t.workspace_id = ?1 AND t.tool = 'missions_start_agents' AND t.result = ?3 AND t.call_key <> ?4",
            )?;
            let rows = stmt.query_map(params![workspace_id, crate::engine::STARTED_POST, CLAIMED, current_key], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            let mut ids = HashSet::new();
            for row in rows {
                let (id, family) = row?;
                if families(&family) {
                    ids.insert(id);
                }
            }
            Ok(ids)
        })
    }

    /// RV2 N2: claims a once-only call's key for `run_id` BEFORE the call
    /// runs, so a crash between the call and its record can never let the
    /// call run twice. `keys` are the call's key in each family of the batch
    /// (RV1 F2); the claim is written under the first.
    pub fn claim_tool_call(&self, workspace_id: &str, batch_id: &str, run_id: &str, tool: &str, keys: &[String]) -> MissionsResult<ToolClaim> {
        let (ws, batch, run, tool, keys) = (workspace_id.to_owned(), batch_id.to_owned(), run_id.to_owned(), tool.to_owned(), keys.to_vec());
        self.transaction(move |conn, now| {
            conn.execute("DELETE FROM missions_tool_calls WHERE created_at_ms < ?1", params![now - TOOL_CALL_KEEP_MS])?;
            for (position, key) in keys.iter().enumerate() {
                let row: Option<(String, String)> = conn.query_row(
                    "SELECT run_id, result FROM missions_tool_calls WHERE call_key = ?1",
                    [key], |r| Ok((r.get(0)?, r.get(1)?)),
                ).optional()?;
                let Some((by, result)) = row else { continue };
                // A launch interrupted before its receipt is unsafe even on this run.
                let ours = by == run && (tool != "missions_start_agents" || result != CLAIMED);
                if ours && position == 0 {
                    return Ok(ToolClaim::Mine);
                }
                if !ours && result == CLAIMED {
                    return Ok(ToolClaim::Unknown);
                }
                let mut saved: Value = serde_json::from_str(&result).unwrap_or(Value::Null);
                let partial = saved["partial"] == true;
                if !ours {
                    if !partial {
                        return Ok(ToolClaim::Done(saved));
                    }
                    conn.execute("UPDATE missions_tool_calls SET run_id = ?2 WHERE call_key = ?1", params![key, run])?;
                }
                // K6b/c: keep the original family's key and only carry agents
                // over from a partial start, including on a later retry by us.
                let agents = match saved.get_mut("agents") {
                    Some(Value::Array(rows)) if partial => std::mem::take(rows),
                    _ => Vec::new(),
                };
                return Ok(ToolClaim::TakeOver { key: key.clone(), agents });
            }
            let Some(first) = keys.first() else { return Ok(ToolClaim::Mine) };
            conn.execute(
                "INSERT INTO missions_tool_calls (call_key, workspace_id, batch_id, run_id, tool, result, created_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![first, ws, batch, run, tool, CLAIMED, now],
            )?;
            Ok(ToolClaim::Mine)
        })
    }

    /// RV2 N2: the result of a claimed call (`Some`), or the claim dropped
    /// (`None`: the call failed and did nothing, so it may run again).
    pub fn finish_tool_call(&self, key: &str, run_id: &str, result: Option<&Value>) -> MissionsResult<()> {
        let (key, run, result) = (key.to_owned(), run_id.to_owned(), result.map(Value::to_string));
        self.transaction(move |conn, _| {
            match result {
                Some(result) => conn.execute("UPDATE missions_tool_calls SET result = ?3 WHERE call_key = ?1 AND run_id = ?2", params![key, run, result])?,
                None => conn.execute("DELETE FROM missions_tool_calls WHERE call_key = ?1 AND run_id = ?2 AND result = ?3", params![key, run, CLAIMED])?,
            };
            Ok(())
        })
    }
}
