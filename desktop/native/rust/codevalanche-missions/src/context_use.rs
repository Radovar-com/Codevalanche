//! Round 3 (H5, 16 Nov 2026): how much context an agent's or the
//! Coordinator's conversation holds, of how much, read from the same
//! provider-reported lines the context meter on the owner's screen reads
//! (`lib/agent/codevalancheAgentContextOccupancy.ts`,
//! `createLiveCodevalancheAgentContextOccupancyReader`): the run's journal,
//! newest reading wins, a native compaction clears it. Nothing is looked up
//! in a model catalogue and nothing is estimated: a window the provider did
//! not report stays `null`, and a run with no reading is "unknown".
//!
//! Also the tokens each turn reported (`missions_usage`, one row per run),
//! bounded, for `missions_read_agent` and the Coordinator's own turns.

use serde_json::{json, Value};

#[path = "../../shared/codex_retained_context.rs"]
mod codex_retained_context;

use crate::model::UsageRecord;
use crate::turns::TurnRecord;
use std::collections::HashMap;

/// One tool invocation, one lookup per run. SQLite keys usage by run_id.
pub(crate) type UsageByRun<'a> = HashMap<&'a str, &'a UsageRecord>;

pub(crate) fn by_run(records: &[UsageRecord]) -> UsageByRun<'_> {
    records.iter().map(|record| (record.run_id.as_str(), record)).collect()
}

/// The newest turns whose tokens a read returns.
pub const TURN_TOKENS_MAX: usize = 20;

/// Said with a reading whose window the provider did not report.
/// `windowSource` of a window taken from the same model's previous turn.
pub const PREVIOUS_TURN: &str = "previous_turn";
pub const CONTEXT_NO_WINDOW: &str = "The provider reported the tokens in context but not the window size, so there is no percentage; do not take a window from a model list.";
/// Said when there is no reading.
pub const CONTEXT_UNKNOWN: &str = "No context reading is reported for this conversation yet (the screen shows none either); say it is unknown, never estimate it.";

const HARNESS_CONTEXT: &str = "codevalanche.harness_context.v1";
pub(crate) const SEMANTIC: &str = "codevalanche.harness_semantic_event.v1";

/// One reading: the tokens the conversation's context holds now and the
/// window the provider reported (`None`: it reported none).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reading {
    pub used: u64,
    pub window: Option<u64>,
    /// `learned` / `harness_default` when the harness said its window is not
    /// this turn's own report (#52); absent: its own.
    pub window_source: Option<String>,
    /// The journal time of the line that gave it.
    pub at: Option<String>,
}

/// What one run's journal says of its context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunContext {
    Measured(Reading),
    /// A native compaction came after the last reading (or before any).
    Compacted { at: Option<String> },
    /// The run reported nothing.
    Unreported,
}

/// JS `Number.isSafeInteger(v) && v >= 0`.
fn count(value: &Value) -> Option<u64> {
    const MAX_SAFE: u64 = 9_007_199_254_740_991;
    value.as_u64().filter(|n| *n <= MAX_SAFE).or_else(|| {
        let f = value.as_f64()?;
        (f.is_finite() && f.fract() == 0.0 && f >= 0.0 && f <= MAX_SAFE as f64).then_some(f as u64)
    })
}

fn positive(value: &Value) -> Option<u64> {
    count(value).filter(|n| *n > 0)
}

/// The text lines a journal event carries from the harness: a `tool.stdout`
/// chunk, a stdout line kept as evidence (`stdoutLine`), or Claude Code's
/// raw stream line (`stream_json` of `external_agent.run`), as the meter
/// reads them (`readStdoutChunk`).
pub(crate) fn journal_output(event: &Value) -> Option<&Value> {
    let payload = &event["payload"];
    match event["kind"].as_str() {
        Some("tool.stdout") => Some(&payload["chunk"]),
        Some("evidence.added") if payload["stdoutLine"] == true => Some(&payload["content"]),
        Some("evidence.added") if payload["kind"] == "stream_json" && payload["capabilityId"] == "external_agent.run" => Some(&payload["content"]),
        _ => None,
    }
}

pub(crate) fn lines_of(event: &Value) -> Vec<&str> {
    let text = journal_output(event).and_then(Value::as_str);
    text.map(|t| t.lines().map(str::trim).filter(|l| l.starts_with('{')).collect()).unwrap_or_default()
}

fn claude_prompt_tokens(usage: &Value) -> Option<u64> {
    let input = count(&usage["input_tokens"])?;
    Some(input + count(&usage["cache_read_input_tokens"]).unwrap_or(0) + count(&usage["cache_creation_input_tokens"]).unwrap_or(0))
}

/// The run's newest context reading, from its journal events in order.
pub fn from_events(events: &[Value]) -> RunContext {
    let mut current: Option<Reading> = None;
    let mut compacted: Option<Option<String>> = None;
    let mut codex_window_source: Option<String> = None;
    let mut claude_model: Option<String> = None;
    for event in events {
        let at = event["ts"].as_str().map(str::to_owned);
        for line in lines_of(event) {
            let Ok(raw) = serde_json::from_str::<Value>(line) else { continue };
            let main_thread = raw.get("parent_tool_use_id").is_none_or(Value::is_null);
            // The harness's own context line (Claude Code per request; Codex's settings).
            if raw["format"] == HARNESS_CONTEXT {
                let source = raw["windowSource"].as_str().filter(|s| matches!(*s, "learned" | "harness_default")).map(str::to_owned);
                match count(&raw["activeContextTokens"]) {
                    Some(used) => {
                        let window = positive(&raw["effectiveWindowTokens"]);
                        current = Some(Reading { used, window, window_source: source.filter(|_| window.is_some()), at: at.clone() });
                        compacted = None;
                    }
                    None if source.is_some() => codex_window_source = source,
                    None => {}
                }
                continue;
            }
            // Claude Code's raw stream lines.
            if main_thread && raw["type"] == "system" && raw["subtype"] == "compact_boundary" {
                current = None;
                compacted = Some(at.clone());
                continue;
            }
            if main_thread && raw["type"] == "assistant" && raw["message"].is_object() {
                claude_model = raw["message"]["model"].as_str().map(str::to_owned);
                if let Some(used) = claude_prompt_tokens(&raw["message"]["usage"]) {
                    current = Some(Reading { used, window: None, window_source: None, at: at.clone() });
                    compacted = None;
                }
                continue;
            }
            if main_thread && raw["type"] == "result" && raw["usage"].is_object() {
                let usage = &raw["usage"];
                let turn_usage = match usage["iterations"].as_array() {
                    Some(iterations) => iterations.last(),
                    None if raw["num_turns"] == 1 => Some(usage),
                    None => None,
                };
                if let Some(used) = turn_usage.and_then(claude_prompt_tokens) {
                    current = Some(Reading { used, window: None, window_source: None, at: at.clone() });
                    compacted = None;
                }
                let rows: Vec<&Value> = raw["modelUsage"].as_object().map(|m| m.values().filter(|v| v.is_object()).collect()).unwrap_or_default();
                let window = claude_model
                    .as_deref()
                    .and_then(|model| positive(&raw["modelUsage"][model]["contextWindow"]))
                    .or_else(|| (rows.len() == 1).then(|| positive(&rows[0]["contextWindow"])).flatten());
                if let (Some(reading), Some(window)) = (current.as_mut(), window) {
                    reading.window = Some(window);
                    reading.window_source = None;
                    reading.at = at.clone();
                }
                continue;
            }
            // Codex's app-server lines.
            if raw["schema"] == SEMANTIC && raw["harnessId"] == "codex" {
                if raw["eventType"] == "item/completed" && raw["raw"]["item"]["type"] == "contextCompaction" {
                    current = None;
                    compacted = Some(at.clone());
                    continue;
                }
                let usage = &raw["raw"]["tokenUsage"];
                if raw["eventType"] != "thread/tokenUsage/updated" || raw["raw"]["type"] != "thread/tokenUsage/updated" || !usage.is_object() {
                    continue;
                }
                let Some((used, window)) = codex_retained_context::retained(usage, count) else { continue };
                if window == Some(0) {
                    continue;
                }
                let window_source = window.and(codex_window_source.clone());
                current = Some(Reading { used, window, window_source, at: at.clone() });
                compacted = None;
            }
        }
    }
    match (current, compacted) {
        (Some(reading), _) => RunContext::Measured(reading),
        (None, Some(at)) => RunContext::Compacted { at },
        (None, None) => RunContext::Unreported,
    }
}

/// The percentage the meter draws: clamped, one decimal.
pub fn percent(used: u64, window: u64) -> f64 {
    if window == 0 {
        return f64::NAN;
    }
    let divisor = u128::from(window);
    let tenths = (u128::from(used) * 1000 + divisor / 2) / divisor;
    tenths.min(1000) as f64 / 10.0
}

/// The reading as a tool answers it. `model`: the model the run was given.
pub fn reading_json(reading: &Reading, run_id: &str, model: Option<&str>) -> Value {
    let mut out = json!({
        "status": "measured",
        "usedTokens": reading.used,
        "windowTokens": reading.window,
        "percentUsed": reading.window.map(|w| percent(reading.used, w)),
        "model": model,
        "measuredAt": reading.at,
        "runId": run_id,
        "source": "provider_reported",
    });
    if let Some(source) = &reading.window_source {
        out["windowSource"] = json!(source);
    }
    if reading.window.is_none() {
        out["note"] = json!(CONTEXT_NO_WINDOW);
    }
    out
}

/// The answer when no reading can be given.
pub fn unknown_json(reason: &str, run_id: Option<&str>, at: Option<&str>) -> Value {
    let mut out = json!({"status": "unknown", "reason": reason, "note": CONTEXT_UNKNOWN});
    if let Some(run) = run_id {
        out["runId"] = json!(run);
    }
    if let Some(at) = at {
        out["compactedAt"] = json!(at);
    }
    out
}

/// One run's tokens as a tool answers them (`null`: not reported, never 0).
pub fn tokens_json(record: Option<&UsageRecord>) -> Value {
    match record {
        None => json!({"reported": false}),
        Some(r) => json!({
            "reported": true,
            "model": r.model_id,
            "inputNewTokens": crate::budget::input_new(r),
            "cacheReadTokens": r.cache_read,
            "cacheWriteTokens": r.cache_write,
            "outputTokens": r.output,
            "totalTokens": r.total,
            "newTokens": crate::budget::new_tokens(r),
        }),
    }
}

impl crate::Missions {
    /// The newest reading among `runs` (newest first): the current run's, or
    /// when it has reported none yet, the one before it (the meter's L7
    /// hydration reads the newest finished run the same way). A compaction
    /// after the last reading is "unknown" until the next one.
    fn context_of_runs(&self, runs: &[String]) -> Value {
        for (i, run) in runs.iter().take(2).enumerate() {
            let Some(events) = self.ports.run_events(run) else { continue };
            match from_events(&events) {
                RunContext::Measured(mut reading) => {
                    let model = self.ports.model_of_run(run);
                    // Round 4 (1.1.69.8, P3b): Claude Code reports the window only at
                    // the end of a turn, so a running turn (the Coordinator reading
                    // its own) had no percentage. The window its previous turn on the
                    // same model reported is the provider's own number, not a list's.
                    if reading.window.is_none() && model.is_some() {
                        let earlier = runs.iter().skip(i + 1).take(1).filter(|r| self.ports.model_of_run(r) == model).find_map(|r| match from_events(&self.ports.run_events(r)?) {
                            RunContext::Measured(Reading { window: Some(window), .. }) => Some(window),
                            _ => None,
                        });
                        if let Some(window) = earlier {
                            reading.window = Some(window);
                            reading.window_source = Some(PREVIOUS_TURN.into());
                        }
                    }
                    return reading_json(&reading, run, model.as_deref());
                }
                RunContext::Compacted { at } => return unknown_json("compacted", Some(run), at.as_deref()),
                RunContext::Unreported => continue,
            }
        }
        unknown_json("not_reported", runs.first().map(String::as_str), None)
    }

    /// An agent's context reading (`missions_list_agents`, `missions_read_agent`).
    pub fn agent_context(&self, workspace_id: &str, agent: &crate::model::Agent) -> crate::MissionsResult<Value> {
        let turns = self.store.agent_turns(workspace_id, &agent.agent_id)?;
        Ok(self.context_from_turns(agent, &turns))
    }

    pub(crate) fn context_from_turns(&self, agent: &crate::model::Agent, turns: &[TurnRecord]) -> Value {
        let mut runs: Vec<String> = agent.run_id.iter().cloned().collect();
        for turn in turns.iter().rev() {
            if !runs.contains(&turn.run_id) {
                runs.push(turn.run_id.clone());
            }
            if runs.len() >= 2 {
                break;
            }
        }
        self.context_of_runs(&runs)
    }

    /// The Coordinator's own context reading, from its current run, then
    /// its newest earlier run that reported tokens.
    pub fn coordinator_context(&self, project: &crate::model::Project) -> crate::MissionsResult<Value> {
        let records = self.store.usage(&project.workspace_id)?;
        Ok(self.coordinator_context_from(project, &records))
    }

    pub(crate) fn coordinator_context_from(&self, project: &crate::model::Project, records: &[UsageRecord]) -> Value {
        let mut runs: Vec<String> = project.coordinator_run_id.iter().cloned().collect();
        for record in records.iter().rev().filter(|r| r.conversation_id == project.coordinator_conversation_id) {
            if !runs.contains(&record.run_id) {
                runs.push(record.run_id.clone());
            }
            if runs.len() >= 2 {
                break;
            }
        }
        self.context_of_runs(&runs)
    }

    /// An agent's newest `TURN_TOKENS_MAX` turns with the tokens each
    /// reported, oldest first, and how many older turns are left out.
    pub fn agent_turn_tokens(&self, workspace_id: &str, agent: &crate::model::Agent) -> crate::MissionsResult<(Vec<Value>, usize)> {
        let turns = self.store.agent_turns(workspace_id, &agent.agent_id)?;
        let records = self.store.usage(workspace_id)?;
        Ok(Self::turn_tokens_from(&turns, &by_run(&records)))
    }

    pub(crate) fn turn_tokens_from(turns: &[TurnRecord], records: &UsageByRun<'_>) -> (Vec<Value>, usize) {
        let omitted = turns.len().saturating_sub(TURN_TOKENS_MAX);
        let rows = turns[omitted..]
            .iter()
            .map(|t| {
                let record = records.get(t.run_id.as_str()).copied();
                json!({
                    "turn": t.turn_no,
                    "runId": t.run_id,
                    "origin": t.origin.as_str(),
                    "startedAt": t.started_at_ms.map(crate::views::iso),
                    "endedAt": t.ended_at_ms.map(crate::views::iso),
                    "tokens": match (record, t.end) {
                        // Round 4 (1.1.69.8, P3b): Codex reports a turn's tokens after each model
                        // answer; a turn stopped before one has none, in its CLI too. Said, not 0.
                        (None, Some(crate::turns::TurnEnd::Stopped)) => json!({"reported": false, "reason": "stopped_before_the_provider_reported"}),
                        _ => tokens_json(record),
                    },
                })
            })
            .collect();
        (rows, omitted)
    }

    /// Runaway circuit breaker (7 Dec 2026, 1.1.81.1): protects the owner from
    /// overnight token-burn loops where an agent repeats blocked/failing turns
    /// without closing any verified work. Resets automatically whenever the
    /// agent passes verification or the owner intervenes with a new turn.
    pub fn agent_circuit_breaker(
        &self,
        project: &crate::model::Project,
        agent: &crate::model::Agent,
    ) -> crate::MissionsResult<Option<Value>> {
        self.breaker_with_history(project, agent).map(|(breaker, _)| breaker)
    }

    /// A follow-up also needs the last turns for the blocked-work comparison.
    /// Use the exact same ledger for both decisions within the tool invocation.
    pub(crate) fn breaker_with_history(
        &self, project: &crate::model::Project, agent: &crate::model::Agent,
    ) -> crate::MissionsResult<(Option<Value>, Vec<TurnRecord>)> {
        if crate::views::passed_check(project, agent) {
            return Ok((None, Vec::new()));
        }
        let turns = self.store.agent_turns(&project.workspace_id, &agent.agent_id)?;
        if turns.is_empty() || turns.last().is_some_and(|t| t.origin == crate::turns::TurnOrigin::Owner) {
            return Ok((None, turns));
        }
        let records = self.store.usage(&project.workspace_id)?;
        Ok((self.breaker_from(project, agent, &turns, &by_run(&records)), turns))
    }

    pub(crate) fn breaker_from(
        &self, project: &crate::model::Project, agent: &crate::model::Agent,
        turns: &[TurnRecord], records: &UsageByRun<'_>,
    ) -> Option<Value> {
        const TOKEN_LIMIT: u64 = 1_500_000;
        const CONSECUTIVE_FAILURES_LIMIT: usize = 3;

        if crate::views::passed_check(project, agent) {
            return None;
        }
        let last_owner_idx = turns
            .iter()
            .rposition(|t| t.origin == crate::turns::TurnOrigin::Owner);
        let window = match last_owner_idx {
            Some(idx) => &turns[idx + 1..],
            None => turns,
        };
        if window.is_empty() {
            return None;
        }
        let ended_turns = window.iter().filter(|t| t.ended_at_ms.is_some()).count();
        let last = window.last()?;
        // The count alone cannot show that work was repeated. A changed
        // answer or failure, an owner turn, or an unfinished intervening
        // turn breaks the sequence, even if it ended with an error too.
        let consecutive_failures = window
            .iter()
            .rev()
            .take_while(|t| {
                t.ended_at_ms.is_some() && t.origin.engine_owned()
                    && matches!(t.end, Some(crate::turns::TurnEnd::Failed | crate::turns::TurnEnd::Interrupted))
                    && t.end == last.end && t.error == last.error
                    && t.error_class == last.error_class && t.answer == last.answer
                    && t.report == last.report
            })
            .count();

        let measured_tokens: u64 = window
            .iter()
            .filter_map(|t| records.get(t.run_id.as_str()))
            .map(|r| r.total)
            .sum();

        // Inspect only candidates for the existing failure guard. An actual
        // write anywhere in its window constitutes progress. The independent
        // measured token budget remains in force.
        let reason = if consecutive_failures >= CONSECUTIVE_FAILURES_LIMIT
            && last.error.as_deref().is_some_and(|error| !error.trim().is_empty())
            && window.iter().rev().take(CONSECUTIVE_FAILURES_LIMIT).all(|turn| {
                self.ports.files_written(project, &turn.run_id).is_empty()
                    && self.ports.turn_files(project, &turn.run_id)
                        .is_none_or(|files| files.finished && files.inside.is_empty() && files.outside.is_empty())
            }) {
            Some("consecutive_failures")
        } else if measured_tokens >= TOKEN_LIMIT {
            Some("token_budget_without_progress")
        } else {
            None
        };
        reason.map(|reason| {
            json!({
                "tripped": true,
                "reason": reason,
                "endedTurns": ended_turns,
                "consecutiveFailures": consecutive_failures,
                "measuredTokens": measured_tokens,
                "tokenLimit": TOKEN_LIMIT,
                "action": "STOP_AND_ESCALATE_TO_OWNER",
                "guidance": "Circuit breaker tripped: stop retrying automatically, summarize the exact blocker in <=10 lines, and ask the owner before continuing.",
            })
        })
    }

    /// The Coordinator's newest `TURN_TOKENS_MAX` runs with their tokens,
    /// oldest first, and how many older ones are left out.
    pub fn coordinator_turn_tokens(&self, project: &crate::model::Project) -> crate::MissionsResult<(Vec<Value>, usize)> {
        let records = self.store.usage(&project.workspace_id)?;
        Ok(Self::coordinator_tokens_from(project, &records))
    }

    pub(crate) fn coordinator_tokens_from(project: &crate::model::Project, records: &[UsageRecord]) -> (Vec<Value>, usize) {
        let own: Vec<&UsageRecord> = records.iter().filter(|r| r.conversation_id == project.coordinator_conversation_id).collect();
        let omitted = own.len().saturating_sub(TURN_TOKENS_MAX);
        let rows = own[omitted..]
            .iter()
            .map(|r| json!({"runId": r.run_id, "at": crate::views::iso(r.recorded_at_ms), "tokens": tokens_json(Some(r))}))
            .collect();
        (rows, omitted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stdout(ts: &str, line: Value) -> Value {
        json!({"kind": "tool.stdout", "ts": ts, "payload": {"chunk": line.to_string()}})
    }

    #[test]
    fn shared_context_occupancy_from_events() {
        let kind = "thread/tokenUsage/updated";
        codex_retained_context::check_shared_readings(|usage| {
            let event = stdout("t", json!({
                "schema": SEMANTIC, "harnessId": "codex", "eventType": kind,
                "raw": {"type": kind, "tokenUsage": usage}
            }));
            match from_events(&[event]) {
                RunContext::Measured(reading) => json!([reading.used, reading.window]),
                RunContext::Unreported => Value::Null,
                RunContext::Compacted { .. } => panic!("unexpected compaction"),
            }
        });
    }

    /// The rows of tests/agents/codex-context-without-total.test.mts.
    #[test]
    fn a_codex_context_without_a_total_adds_no_token_twice_and_guesses_none() {
        for (last, used) in [
            (json!({"inputTokens":100,"cachedInputTokens":80,"outputTokens":20,"reasoningOutputTokens":10,"totalTokens":120}), Some(120)),
            (json!({"inputTokens":100,"cachedInputTokens":80,"outputTokens":20,"reasoningOutputTokens":10}), Some(120)),
            (json!({"input_tokens":100,"cached_input_tokens":80,"output_tokens":20,"reasoning_output_tokens":10}), Some(120)),
            (json!({"inputTokens":100,"cachedInputTokens":80}), None),
            (json!({"cachedInputTokens":80,"outputTokens":20}), None),
        ] {
            let kind = "thread/tokenUsage/updated";
            let events = [stdout("t1", json!({"schema": SEMANTIC, "harnessId": "codex", "eventType": kind,
                "raw": {"type": kind, "tokenUsage": {"last": last, "modelContextWindow": 200}}}))];
            let read = match from_events(&events) {
                RunContext::Measured(reading) => Some(reading.used),
                _ => None,
            };
            assert_eq!(read, used, "{last}");
        }
    }

    #[test]
    fn shared_context_occupancy_percent() {
        let rows: Vec<[u64; 3]> = serde_json::from_str(include_str!(
            "../../../../../tests/contracts/context-occupancy-percent.json"
        )).expect("context percent corpus");
        assert_eq!(rows.len(), 48);
        for [used, window, tenths] in rows {
            assert_eq!(percent(used, window), tenths as f64 / 10.0, "{used}/{window}");
        }
    }

    #[test]
    fn n10_r3_ctx_unit_a_window_the_provider_did_not_report_stays_null() {
        let events = [stdout("t1", json!({"format": HARNESS_CONTEXT, "source": "claude_cli", "activeContextTokens": 1200, "effectiveWindowTokens": null}))];
        assert_eq!(from_events(&events), RunContext::Measured(Reading { used: 1200, window: None, window_source: None, at: Some("t1".into()) }));
        assert_eq!(from_events(&[]), RunContext::Unreported);
        assert_eq!(percent(42_000, 200_000), 21.0);
        assert_eq!(percent(1, 3), 33.3);
    }
}
