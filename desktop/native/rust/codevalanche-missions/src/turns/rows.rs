//! The rows of the turns and checks tables.
use super::*;

pub(super) fn turn_row(r: &Row<'_>) -> rusqlite::Result<TurnRecord> {
    Ok(TurnRecord {
        workspace_id: r.get(0)?,
        agent_id: r.get(1)?,
        turn_no: r.get::<_, i64>(2)? as u64,
        run_id: r.get(3)?,
        retry_of_run_id: r.get(4)?,
        origin: TurnOrigin::parse(&r.get::<_, String>(5)?).unwrap_or(TurnOrigin::Unknown),
        requirement_rev: r.get::<_, i64>(6)?.max(1) as u64,
        started_at_ms: r.get(7)?,
        ended_at_ms: r.get(8)?,
        end: r.get::<_, Option<String>>(9)?.as_deref().and_then(TurnEnd::parse),
        answer: r.get(10)?,
        error: r.get(11)?,
        error_class: r.get(12)?,
        report: json_text(r.get(13)?),
        facts: json_text(r.get(14)?).unwrap_or_else(|| json!({})),
    })
}

pub(super) fn check_row(r: &Row<'_>) -> rusqlite::Result<CheckRecord> {
    let evidence = json_text(r.get(13)?);
    Ok(CheckRecord {
        id: r.get(0)?,
        agent_id: r.get(1)?,
        turn_no: r.get::<_, Option<i64>>(2)?.map(|n| n as u64),
        run_id: r.get(3)?,
        requirement_rev: r.get::<_, Option<i64>>(4)?.map(|n| n as u64),
        outcome: r.get(5)?,
        note: r.get(6)?,
        tests: r.get(7).ok().flatten(),
        round: r.get(8).ok().flatten(),
        source_at_ms: r.get::<_, Option<i64>>(9).ok().flatten().unwrap_or(0),
        stale_at_ms: r.get(10)?,
        legacy: json_text(r.get(11)?),
        kind: crate::cross::kind_of(r.get(12)?, evidence.as_ref()),
        evidence,
        stale_reason: r.get(14)?,
        unconfirmed_changes: false,
    })
}
