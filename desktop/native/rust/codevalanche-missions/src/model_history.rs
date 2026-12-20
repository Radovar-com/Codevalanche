//! I4: measured history, joined by run identity, never a model-selection policy.
use crate::{Missions, MissionsResult};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Default)]
struct Stats {
    turns: u64,
    passed: u64,
    failed: u64,
    durations: Vec<u64>,
    tokens: Vec<u64>,
}

fn median(values: &mut [u64]) -> Value {
    if values.is_empty() {
        return Value::Null;
    }
    values.sort_unstable();
    let n = values.len();
    if n % 2 == 1 {
        return json!(values[n / 2]);
    }
    let sum = values[n / 2 - 1] as u128 + values[n / 2] as u128;
    if sum % 2 == 0 {
        json!((sum / 2) as u64)
    } else {
        json!(sum as f64 / 2.0)
    }
}

/// K15.4: fresh input + written cache + output = input - read cache + output.
/// Incomplete or inconsistent telemetry stays unreported, never zero.
fn new_tokens(
    input: Option<i64>,
    output: Option<i64>,
    read: Option<i64>,
    write: Option<i64>,
) -> Option<u64> {
    let (input, output, read, write) = (
        u64::try_from(input?).ok()?,
        u64::try_from(output?).ok()?,
        u64::try_from(read?).ok()?,
        u64::try_from(write?).ok()?,
    );
    if read.checked_add(write)? > input {
        return None;
    }
    input.checked_sub(read)?.checked_add(output)
}

impl Missions {
    pub(crate) fn measured_models(
        &self,
        workspace_id: &str,
        rows: &mut [Value],
    ) -> MissionsResult<()> {
        let project = self.project_of(workspace_id)?;
        let (tenant, owner) = (project.tenant_id, project.owner_id);
        let mut stats=self.store.read(move |db| {
            let mut all:HashMap<String,Stats>=HashMap::new();
            let mut stmt=db.prepare("SELECT COALESCE(NULLIF(u.model_id,''),json_extract(t.facts_json,'$.i4ModelId')),t.started_at_ms,t.ended_at_ms,t.facts_json,u.input_tokens,u.output_tokens,u.cache_read_tokens,u.cache_write_tokens FROM missions_turns t JOIN missions_agents a ON a.agent_id=t.agent_id AND a.workspace_id=t.workspace_id JOIN missions_projects p ON p.workspace_id=t.workspace_id LEFT JOIN missions_usage u ON u.run_id=t.run_id AND u.workspace_id=t.workspace_id AND u.conversation_id=a.conversation_id WHERE p.tenant_id=?1 AND p.owner_id=?2 AND t.origin IN ('coordinator','restart') AND t.ended_at_ms IS NOT NULL")?;
            let samples=stmt.query_map(params![&tenant,&owner],|r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<i64>>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?,r.get::<_,Option<i64>>(4)?,r.get::<_,Option<i64>>(5)?,r.get::<_,Option<i64>>(6)?,r.get::<_,Option<i64>>(7)?)))?;
            for row in samples {
                let (model,start,end,facts,input,output,read,write)=row?;
                let Some(model)=model.filter(|m|!m.is_empty()) else {continue};
                let s=all.entry(model).or_default(); s.turns+=1;
                if let Some(start)=start {
                    let facts:Value=serde_json::from_str(&facts).unwrap_or_default();
                    let slept=facts["sleptMs"].as_i64().unwrap_or(0).max(0);
                    s.durations.push(end.saturating_sub(start).saturating_sub(slept).max(0) as u64);
                }
                if let Some(tokens)=new_tokens(input,output,read,write) {s.tokens.push(tokens);}
            }
            let mut stmt=db.prepare("SELECT COALESCE(NULLIF(u.model_id,''),json_extract(t.facts_json,'$.i4ModelId')),c.outcome FROM missions_checks c JOIN missions_turns t ON t.run_id=c.run_id AND t.workspace_id=c.workspace_id AND t.agent_id=c.agent_id JOIN missions_agents a ON a.agent_id=t.agent_id AND a.workspace_id=t.workspace_id JOIN missions_projects p ON p.workspace_id=t.workspace_id LEFT JOIN missions_usage u ON u.run_id=t.run_id AND u.workspace_id=t.workspace_id AND u.conversation_id=a.conversation_id WHERE p.tenant_id=?1 AND p.owner_id=?2 AND t.origin IN ('coordinator','restart') AND t.ended_at_ms IS NOT NULL AND c.legacy_json IS NULL")?;
            let checks=stmt.query_map(params![&tenant,&owner],|r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,String>(1)?)))?;
            for row in checks {
                let (model,outcome)=row?;
                if let Some(s)=model.and_then(|m|all.get_mut(&m)) {
                    match outcome.as_str() {"passed"=>s.passed+=1,"failed"=>s.failed+=1,_=>{}}
                }
            }
            Ok(all)
        })?;
        for row in rows {
            let model = row["model"].as_str().unwrap_or_default();
            let mut empty = Stats::default();
            let s = stats.get_mut(model).unwrap_or(&mut empty);
            row["measured"] = if s.turns < 5 {
                json!({"sampleTurns":s.turns,"status":"too_few_turns"})
            } else {
                json!({"sampleTurns":s.turns,"status":"measured","checksPassed":s.passed,"checksFailed":s.failed,
                "durationSamples":s.durations.len(),"tokenSamples":s.tokens.len(),"medianDurationMs":median(&mut s.durations),"medianNewTokens":median(&mut s.tokens)})
            };
        }
        Ok(())
    }
}
