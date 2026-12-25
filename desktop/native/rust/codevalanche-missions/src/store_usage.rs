//! F09: how one run's reported tokens are kept.

use super::*;
use std::collections::BTreeMap;

impl MissionsStore {
    /// Records one run's reported tokens. The same run told again replaces its
    /// numbers and keeps its first time: a report repeated later never moves
    /// old use into today's period or into a budget set since.
    pub fn record_usage(&self, record: &UsageRecord) -> MissionsResult<()> {
        let r = record.clone();
        self.transaction(move |conn, _now| Ok(upsert(conn, &r)?))
    }

    /// The tokens of one more launch of a run: after its question is answered
    /// or its limit resets, the same run starts again and counts from zero.
    /// The run's row is the sum of its launches; one told again replaces its own part.
    fn record_launch(&self, record: &UsageRecord, launch: Option<String>) -> MissionsResult<()> {
        let mut r = record.clone();
        self.transaction(move |conn, now| {
            let key = format!("{LAUNCHES}{}", r.run_id);
            let kept: Option<String> = conn.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![r.workspace_id, key], |row| row.get(0)).optional()?;
            if launch.is_none() && kept.is_none() {
                return Ok(upsert(conn, &r)?);
            }
            let mut launches: BTreeMap<String, [Option<u64>; 5]> = match kept {
                Some(kept) => serde_json::from_str(&kept).unwrap_or_default(),
                None => before(conn, &r)?.into_iter().map(|parts| (FIRST.to_owned(), parts)).collect(),
            };
            launches.insert(launch.unwrap_or_else(|| FIRST.to_owned()), [r.input, r.output, r.cache_read, r.cache_write, Some(r.total)]);
            conn.execute("INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![r.workspace_id, key, serde_json::to_string(&launches).unwrap_or_default(), now])?;
            // A part one launch did not report is not known for the run.
            let sum = |part: usize| launches.values().map(|parts| parts[part]).sum::<Option<u64>>();
            (r.input, r.output, r.cache_read, r.cache_write, r.total) = (sum(0), sum(1), sum(2), sum(3), sum(4).unwrap_or(r.total));
            Ok(upsert(conn, &r)?)
        })
    }
}

/// `missions_watch_state` key of a run launched more than once; older builds ignore it.
const LAUNCHES: &str = "usage-launches:";
const FIRST: &str = "first";

/// The run's row before its second launch: what its first one reported.
fn before(conn: &Connection, r: &UsageRecord) -> rusqlite::Result<Option<[Option<u64>; 5]>> {
    conn.query_row("SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens FROM missions_usage WHERE run_id = ?1", [&r.run_id], |row| {
        let n = |at| row.get::<_, Option<i64>>(at).map(|n| n.map(|n| n.max(0) as u64));
        Ok([n(0)?, n(1)?, n(2)?, n(3)?, n(4)?])
    }).optional()
}

fn upsert(conn: &Connection, r: &UsageRecord) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO missions_usage (run_id, workspace_id, conversation_id, model_id, input_tokens, output_tokens, \
         cache_read_tokens, cache_write_tokens, total_tokens, recorded_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) \
         ON CONFLICT(run_id) DO UPDATE SET model_id = excluded.model_id, input_tokens = excluded.input_tokens, \
         output_tokens = excluded.output_tokens, cache_read_tokens = excluded.cache_read_tokens, \
         cache_write_tokens = excluded.cache_write_tokens, total_tokens = excluded.total_tokens",
        params![r.run_id, r.workspace_id, r.conversation_id, r.model_id, r.input.map(|n| n as i64), r.output.map(|n| n as i64),
            r.cache_read.map(|n| n as i64), r.cache_write.map(|n| n as i64), r.total as i64, r.recorded_at_ms],
    )?;
    Ok(())
}

/// The model a run used: the one its provider named, on the connection asked
/// for. A date or a window size after the same name is not another model.
fn model_used(requested: Option<String>, named: Option<String>) -> Option<String> {
    let Some(named) = named else { return requested };
    let Some(requested) = requested else { return Some(named) };
    let (asked, used) = (crate::cross::model_name(&requested), crate::cross::model_name(&named));
    let more = used.strip_prefix(asked.as_str()).or_else(|| asked.strip_prefix(used.as_str()));
    if more.is_some_and(|more| more.is_empty() || more.starts_with('[') || more.strip_prefix('-').is_some_and(|date| date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()))) {
        return Some(requested);
    }
    match requested.find([':', '/']) {
        Some(at) if !named.contains(':') => Some(format!("{}{named}", &requested[..=at])),
        _ => Some(named),
    }
}

impl crate::Missions {
    /// [`MissionsStore::record_usage`] under the model the run's own journal
    /// names; the requested one when it names none. `launch` tells apart the
    /// launches of one run after its first (what it went on from).
    pub fn record_run_usage(&self, record: &UsageRecord, launch: Option<&str>) -> MissionsResult<()> {
        let named = self.ports.run_events(&record.run_id).and_then(|events| crate::start_memory::confirmed_model(&events));
        self.store.record_launch(&UsageRecord { model_id: model_used(record.model_id.clone(), named), ..record.clone() }, launch.map(|from| crate::engine::hex(from, 32)))
    }
}
