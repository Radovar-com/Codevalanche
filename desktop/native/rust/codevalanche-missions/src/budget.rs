//! n10 I2: what the project used, and the owner's budget, in tokens only.
//!
//! The owner can set a budget for a project in its settings (I2.3): a number
//! of new tokens (K15.4: new input + cache written + output; the cache read
//! is shown but not counted), counted from when it was set or last raised
//! (I2.4), or a threshold of one plan window's real percentage (K15.3, read
//! from what the usage page stored, never estimated from tokens). Only the
//! owner's route sets it; the Coordinator has no tool for it.
//!
//! Maintainer's native rule (15 Nov 2026) and his table (08:10Z, row 9, "I2 la
//! 100%: anunț, fără card"): the budget only announces. At 80% and at 100%
//! the owner gets one notice line in the project and the Coordinator is told
//! once; no turn is refused, paused or stopped, nothing waits for an answer.
//! No amount of money anywhere (K15.1).

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::engine::Missions;
use crate::model::{Project, UsageRecord, COORDINATOR};
use crate::store::MissionsStore;
use crate::{MissionsError, MissionsResult};

/// The share of the budget at which the first announcement goes.
pub const INFORM_PERCENT: u64 = 80;
/// A plan reading older than this says nothing about now (as `limits`).
pub const PLAN_FRESH_MS: i64 = crate::limits::FRESH_MS;
/// The inbox kind of a note from the app (not about one agent).
pub const APP_KIND_PREFIX: &str = "app:";
/// The owner's notice line at 80% and at 100% (the project's notices,
/// `owner_notices`: a line with "Close", never a card that waits).
pub const NOTICE_80: &str = "budget.reached_80";
pub const NOTICE_100: &str = "budget.reached_100";

/// `missions_watch_state` key: when the plan window last announced about
/// resets (ms). Older builds ignore it.
const PERIOD: &str = "budget-period";
/// Two readings of one window can name its reset a little apart.
const SAME_RESET_MS: i64 = 10 * 60_000;

/// The owner's budget of a project.
#[derive(Debug, Clone, PartialEq)]
pub struct Budget {
    /// `tokens` or `planPercent`.
    pub kind: String,
    /// Tokens, or the plan percentage (1-100) that is the threshold.
    pub amount: u64,
    /// `planPercent`: the plan window, `<connection>/<window>`.
    pub plan_window: Option<String>,
    pub since_ms: i64,
    pub told_80_at_ms: Option<i64>,
    pub told_100_at_ms: Option<i64>,
}

impl MissionsStore {
    pub fn budget(&self, workspace_id: &str) -> MissionsResult<Option<Budget>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            c.query_row(
                "SELECT kind, amount, plan_window, since_ms, told_80_at_ms, told_100_at_ms FROM missions_budgets WHERE workspace_id = ?1",
                params![ws],
                |r| Ok(Budget {
                    kind: r.get(0)?,
                    amount: r.get::<_, i64>(1)?.max(1) as u64,
                    plan_window: r.get(2)?,
                    since_ms: r.get(3)?,
                    told_80_at_ms: r.get(4)?,
                    told_100_at_ms: r.get(5)?,
                }),
            )
            .optional()
        })
    }

    fn put_budget(&self, workspace_id: &str, budget: Option<Budget>) -> MissionsResult<()> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| {
            match budget {
                None => {
                    conn.execute("DELETE FROM missions_budgets WHERE workspace_id = ?1", params![ws])?;
                }
                Some(b) => {
                    conn.execute(
                        "INSERT INTO missions_budgets (workspace_id, kind, amount, plan_window, since_ms, told_80_at_ms, told_100_at_ms, updated_at_ms)
                         VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6)
                         ON CONFLICT(workspace_id) DO UPDATE SET kind = excluded.kind, amount = excluded.amount, plan_window = excluded.plan_window,
                           since_ms = excluded.since_ms, told_80_at_ms = NULL, told_100_at_ms = NULL, updated_at_ms = excluded.updated_at_ms",
                        params![ws, b.kind, b.amount as i64, b.plan_window, b.since_ms, now],
                    )?;
                }
            }
            Ok(())
        })
    }

    /// The marks of `budget`, the owner's line and the Coordinator's note in
    /// one write: a crash keeps all three or none. `read`: the marks this pass
    /// saw. `false` when the owner set another budget meanwhile, or another
    /// pass told this step first: nothing is said.
    fn tell_budget(&self, workspace_id: &str, budget: Budget, read: (Option<i64>, Option<i64>), period: Option<i64>, line: (&'static str, Value), note: (String, String)) -> MissionsResult<bool> {
        let ws = workspace_id.to_owned();
        Ok(self.database().write(move |w| {
            let (conn, now) = (w.connection(), w.now_ms());
            let marked = conn.execute("UPDATE missions_budgets SET told_80_at_ms = ?2, told_100_at_ms = ?3 WHERE workspace_id = ?1 AND since_ms = ?4 \
                 AND told_80_at_ms IS ?5 AND told_100_at_ms IS ?6",
                params![ws, budget.told_80_at_ms, budget.told_100_at_ms, budget.since_ms, read.0, read.1])?;
            if marked == 0 {
                return Ok(false);
            }
            conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, PERIOD])?;
            if let Some(period) = period {
                conn.execute("INSERT INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)", params![ws, PERIOD, period.to_string(), now])?;
            }
            crate::store::insert_event_row(conn, &ws, COORDINATOR, &note.0, &note.1, Some(crate::model::EventKind::AppSignal), now)?;
            w.append_event(&crate::owner_notices::stream(&ws), line.0, &line.1)?;
            Ok(true)
        })?)
    }
}

/// K15.4: the new tokens of one run: new input + cache written + output. A
/// run that reported only its total counts its total less the cache read
/// it reported (all of it when it reported none).
pub fn new_tokens(r: &UsageRecord) -> u64 {
    match (r.input, r.output) {
        (Some(input), Some(output)) => input.saturating_sub(r.cache_read.unwrap_or(0)) + output,
        _ => r.total.saturating_sub(r.cache_read.unwrap_or(0)),
    }
}

/// The new input of one run (input without either cache part), when every
/// part was reported; `None` is "unreported", never 0.
pub fn input_new(r: &UsageRecord) -> Option<u64> {
    Some(r.input?.saturating_sub(r.cache_read? + r.cache_write?))
}

/// The plan connection a model id runs on, as the usage store names it
/// (`anthropic:…` is Claude's sign-in, `codex:…` Codex's); `None` for a
/// connection that reports no plan percentage (an API key, a local model).
pub fn plan_connection(model_id: &str) -> (String, Option<&'static str>) {
    let driver = model_id.split([':', '/']).next().unwrap_or("").trim().to_owned();
    let plan = match driver.as_str() {
        "anthropic" | "anthropic-cli" | "claude" => Some("anthropic-cli"),
        "codex" | "openai-codex" => Some("codex"),
        _ => None,
    };
    (driver, plan)
}

/// The plan windows the usage store has for `connection`, fresh at `now_ms`:
/// `[{id, connection, window, windowMinutes, usedPercent, observedAt, resetsAt}]`.
fn windows(snapshot: &Value, connection: &str, now_ms: i64) -> Vec<Value> {
    readings(snapshot, connection, now_ms).into_iter().filter(|w| w["stale"] == false).map(|mut w| {
        if let Some(w) = w.as_object_mut() {
            w.remove("stale");
        }
        w
    }).collect()
}

/// [`windows`] with the old readings too, each marked `stale` (F09: shown with their age, never counted on).
/// One read before its window reset says nothing about the window that runs now (as `limits`).
fn readings(snapshot: &Value, connection: &str, now_ms: i64) -> Vec<Value> {
    snapshot[connection]["rateLimitWindows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|w| {
            let used = w["usedPercent"].as_f64().filter(|u| u.is_finite() && *u >= 0.0)?;
            let observed = w["observedAt"].as_i64().filter(|at| *at <= now_ms)?;
            let name = w["windowName"].as_str().filter(|n| !n.is_empty())?;
            let resets = reset_ms(w);
            let stale = now_ms - observed > PLAN_FRESH_MS || resets.is_some_and(|at| at <= now_ms);
            Some(json!({"id": format!("{connection}/{name}"), "connection": connection, "window": name,
                "windowMinutes": w["windowMinutes"].as_u64(), "usedPercent": used.min(100.0), "stale": stale,
                "observedAt": crate::views::iso(observed), "resetsAt": resets.map(crate::views::iso)}))
        })
        .collect()
}

/// Whether a notice of this kind is a line about the budget.
pub(crate) fn is_line(kind: &Value) -> bool {
    kind == NOTICE_80 || kind == NOTICE_100
}

fn reset_ms(window: &Value) -> Option<i64> {
    window["resetsAt"].as_f64().map(|s| (s * 1000.0) as i64)
}

/// The stored reading of the plan window a budget watches.
fn watched<'a>(budget: &Budget, snapshot: &'a Value) -> Option<&'a Value> {
    let (connection, name) = budget.plan_window.as_deref().filter(|_| budget.kind == "planPercent")?.split_once('/')?;
    snapshot[connection]["rateLimitWindows"].as_array()?.iter().find(|w| w["windowName"] == name)
}

/// Whether `window` is already another period than the one last announced
/// (at `told_ms`, about a window that reset at `period`). A window that names
/// no reset is over once its whole length has passed.
fn another_period(window: &Value, told_ms: i64, period: Option<i64>) -> bool {
    let Some(observed) = window["observedAt"].as_i64() else { return false };
    match period {
        Some(ended) => observed >= ended || reset_ms(window).is_some_and(|at| at > ended + SAME_RESET_MS),
        None => window["windowMinutes"].as_i64().is_some_and(|minutes| observed >= told_ms + minutes * 60_000),
    }
}

/// The connections the project ran on: its records, its coordinator's
/// model and the agents' chosen models, each once, in that order.
fn connections(project: &Project, records: &[UsageRecord]) -> Vec<(String, Option<&'static str>)> {
    let mut models: Vec<String> = records.iter().filter_map(|r| r.model_id.clone()).collect();
    models.extend(project.model_id.clone());
    models.extend(project.settings.agent_targets.values().filter_map(|t| t["selectedModelId"].as_str().map(str::to_owned)));
    let mut out: Vec<(String, Option<&'static str>)> = vec![];
    for model in models {
        let (driver, plan) = plan_connection(&model);
        let key = plan.map(str::to_owned).unwrap_or(driver);
        if !key.is_empty() && !out.iter().any(|(k, _)| *k == key) {
            out.push((key, plan));
        }
    }
    out
}

/// I2.1, I2.6: per connection the project used, its plan windows, or why
/// there is no percentage (`not_reported`: it reports none, an API key or a
/// local model; `no_reading`: not read yet, or the reading is old).
pub fn plans(project: &Project, records: &[UsageRecord], snapshot: &Value, now_ms: i64) -> Vec<Value> {
    connections(project, records)
        .into_iter()
        .map(|(connection, plan)| match plan {
            None => json!({"connection": connection, "available": false, "reason": "not_reported", "windows": []}),
            Some(plan) => {
                let windows = windows(snapshot, plan, now_ms);
                if windows.is_empty() {
                    json!({"connection": plan, "available": false, "reason": "no_reading", "windows": []})
                } else {
                    json!({"connection": plan, "available": true, "windows": windows})
                }
            }
        })
        .collect()
}

/// How much of the budget is used: `(used, percent)`. `used` is tokens, or
/// the plan's read percentage; `percent` is of the budget (of the threshold
/// for `planPercent`), `None` when the plan has no fresh reading.
fn use_of(budget: &Budget, records: &[UsageRecord], snapshot: &Value, now_ms: i64) -> (Value, Option<u64>) {
    match budget.kind.as_str() {
        "planPercent" => {
            let window = budget.plan_window.as_deref().unwrap_or("");
            let (connection, _) = window.split_once('/').unwrap_or((window, ""));
            let reading = windows(snapshot, connection, now_ms).into_iter().find(|w| w["id"] == window).and_then(|w| w["usedPercent"].as_f64());
            match reading {
                Some(used) => (json!(used), Some((used * 100.0 / budget.amount as f64).floor() as u64)),
                None => (Value::Null, None),
            }
        }
        _ => {
            let used: u64 = records.iter().filter(|r| r.recorded_at_ms >= budget.since_ms).map(new_tokens).sum();
            (json!(used), Some(used.saturating_mul(100) / budget.amount))
        }
    }
}

/// The runs counted whole in a token budget, their re-reads unreported: with
/// any, its use is an estimate, and can be too high.
fn estimated_runs(budget: &Budget, records: &[UsageRecord]) -> usize {
    if budget.kind != "tokens" {
        return 0;
    }
    records.iter().filter(|r| r.recorded_at_ms >= budget.since_ms && r.cache_read.is_none()).count()
}

fn budget_json(budget: &Budget) -> Value {
    json!({"kind": budget.kind, "limit": budget.amount, "window": budget.plan_window, "since": budget.since_ms})
}

impl Missions {
    /// The plan readings the host stored (`Value::Null` without any).
    fn plan_snapshot(&self) -> Value {
        self.ports.plan_usage()
    }

    /// I2.3: the owner's budget, from the owner's route only: `{kind:
    /// "tokens", limit}` or `{kind: "planPercent", limit: 1..=100, window}`;
    /// `null` removes it (no limit, as before). Setting it again (a raise)
    /// counts from now (I2.4) and may announce again. The same budget sent
    /// again changes nothing, and the window it already watches may be kept
    /// while the plan has no reading.
    pub fn set_budget(&self, workspace_id: &str, input: &Value) -> MissionsResult<Value> {
        let project = self.project_of(workspace_id)?;
        let invalid = |m: &str| MissionsError::invalid("projects_budget_invalid", m);
        if input.is_null() {
            self.store.put_budget(workspace_id, None)?;
            self.ports.changed(&project);
            return self.budget_view(workspace_id);
        }
        let current = self.store.budget(workspace_id)?;
        let limit = input["limit"].as_u64().filter(|n| *n >= 1).ok_or_else(|| invalid("The budget needs a whole number above 0."))?;
        let (kind, window) = match input["kind"].as_str() {
            Some("tokens") => ("tokens", None),
            Some("planPercent") => {
                if limit > 100 {
                    return Err(invalid("A plan threshold is 1 to 100 percent."));
                }
                let window = input["window"].as_str().unwrap_or("").to_owned();
                let records = self.store.usage(workspace_id)?;
                let offered: Vec<Value> = plans(&project, &records, &self.plan_snapshot(), self.ports.now_ms())
                    .into_iter().flat_map(|p| p["windows"].as_array().cloned().unwrap_or_default()).collect();
                let watched = current.as_ref().is_some_and(|b| b.plan_window.as_deref() == Some(window.as_str()));
                if !watched && !offered.iter().any(|w| w["id"] == window.as_str()) {
                    return Err(MissionsError::invalid("projects_plan_percent_unavailable",
                        "This plan window has no reading for the project's connections; choose a budget in tokens."));
                }
                ("planPercent", Some(window))
            }
            _ => return Err(invalid("kind is tokens or planPercent.")),
        };
        if current.is_some_and(|b| b.kind == kind && b.amount == limit && b.plan_window == window) {
            return self.budget_view(workspace_id);
        }
        self.store.put_budget(workspace_id, Some(Budget {
            kind: kind.into(),
            amount: limit,
            plan_window: window,
            since_ms: self.ports.now_ms(),
            told_80_at_ms: None,
            told_100_at_ms: None,
        }))?;
        self.ports.changed(&project);
        self.budget_view(workspace_id)
    }

    /// I2.3, I2.6, I2.7: the budget as the settings and the usage screen show
    /// it: `{budget: {kind, limit, window, since (ms), used, percent (0..1)} |
    /// null, planPercent: {available: true, windows} | {available: false, reason}}`.
    pub fn budget_view(&self, workspace_id: &str) -> MissionsResult<Value> {
        let project = self.project_of(workspace_id)?;
        let records = self.store.usage(workspace_id)?;
        let snapshot = self.plan_snapshot();
        let now = self.ports.now_ms();
        let plans = plans(&project, &records, &snapshot, now);
        let windows: Vec<Value> = plans.iter().flat_map(|p| p["windows"].as_array().cloned().unwrap_or_default()).collect();
        let reason = if windows.is_empty() {
            Some(if plans.iter().any(|p| p["reason"] == "no_reading") { "no_reading" } else { "not_reported" })
        } else {
            None
        };
        let budget = self.budget_line(workspace_id, &records, &snapshot, now)?;
        let plan_percent = match reason {
            None => json!({"available": true, "windows": windows}),
            Some(reason) => json!({"available": false, "reason": reason}),
        };
        let readings: Vec<Value> = connections(&project, &records).into_iter().filter_map(|(_, plan)| plan).flat_map(|plan| readings(&snapshot, plan, now)).collect();
        Ok(json!({"budget": budget, "planPercent": plan_percent, "planReadings": readings}))
    }

    fn budget_line(&self, workspace_id: &str, records: &[UsageRecord], snapshot: &Value, now: i64) -> MissionsResult<Option<Value>> {
        Ok(self.store.budget(workspace_id)?.map(|b| {
            let (used, percent) = use_of(&b, records, snapshot, now);
            let mut line = budget_json(&b);
            // A share of the budget, 0..1 (more past 100%); `null` without a reading.
            line["percent"] = json!(percent.and(used.as_f64()).map(|used| used / b.amount as f64));
            line["used"] = used;
            line["estimatedRuns"] = json!(estimated_runs(&b, records));
            line
        }))
    }

    /// When the budget whose last announcement still holds was set (`since`);
    /// `None` without a budget, or once the plan began another period.
    pub(crate) fn budget_period_told(&self, workspace_id: &str) -> MissionsResult<Option<i64>> {
        let Some(budget) = self.store.budget(workspace_id)? else { return Ok(None) };
        let Some(told) = budget.told_100_at_ms.max(budget.told_80_at_ms) else { return Ok(None) };
        if budget.kind != "planPercent" {
            return Ok(Some(budget.since_ms));
        }
        let period = self.period_told(workspace_id)?;
        let over = period.is_some_and(|ended| ended <= self.ports.now_ms())
            || watched(&budget, &self.plan_snapshot()).is_some_and(|window| another_period(window, told, period));
        Ok((!over).then_some(budget.since_ms))
    }

    fn period_told(&self, workspace_id: &str) -> MissionsResult<Option<i64>> {
        Ok(self.store.watch_value(workspace_id, PERIOD)?.and_then(|at| at.parse().ok()))
    }

    /// I2.5 under the native rule: at 80% and at 100% of the budget, once
    /// each, one notice line for the owner and one note to the Coordinator.
    /// Nothing else: no turn is refused, paused or stopped.
    pub(crate) fn budget_tick(&self, project: &Project) -> MissionsResult<()> {
        let Some(mut budget) = self.store.budget(&project.workspace_id)? else { return Ok(()) };
        let read = (budget.told_80_at_ms, budget.told_100_at_ms);
        let records = self.store.usage(&project.workspace_id)?;
        let now = self.ports.now_ms();
        let snapshot = self.plan_snapshot();
        let (used, Some(percent)) = use_of(&budget, &records, &snapshot, now) else { return Ok(()) };
        let window = watched(&budget, &snapshot);
        if let (Some(window), Some(told)) = (window, budget.told_100_at_ms.max(budget.told_80_at_ms)) {
            let period = self.period_told(&project.workspace_id)?;
            // The plan began another period: its thresholds are announced again.
            if another_period(window, told, period) {
                (budget.told_80_at_ms, budget.told_100_at_ms) = (None, None);
            }
        }
        let step = if percent >= 100 && budget.told_100_at_ms.is_none() {
            100
        } else if percent >= INFORM_PERCENT && budget.told_80_at_ms.is_none() && budget.told_100_at_ms.is_none() {
            INFORM_PERCENT
        } else {
            return Ok(());
        };
        let kind = if step >= 100 { NOTICE_100 } else { NOTICE_80 };
        let notice = json!({"textKey": format!("studio.projects.{kind}"), "budgetKind": budget.kind, "used": used, "limit": budget.amount,
            "window": budget.plan_window, "since": budget.since_ms, "estimatedRuns": estimated_runs(&budget, &records)});
        let what = match budget.kind.as_str() {
            "planPercent" => format!("the plan window {} is at {used}% used, {percent}% of the owner's threshold of {}%",
                budget.plan_window.as_deref().unwrap_or(""), budget.amount),
            _ => match estimated_runs(&budget, &records) {
                0 => format!("{used} new tokens of the owner's budget of {}, {percent}%", budget.amount),
                runs => format!("about {used} new tokens of the owner's budget of {}, {percent}% (an estimate that can be too high: {runs} runs did not report what they re-read)", budget.amount),
            },
        };
        let text = crate::text::budget_note(&what, step);
        let body = json!({"title": "Budget", "conversationId": project.coordinator_conversation_id, "text": text, "atMs": now}).to_string();
        let period = window.and_then(reset_ms);
        budget.told_80_at_ms = budget.told_80_at_ms.or(Some(now));
        budget.told_100_at_ms = budget.told_100_at_ms.or((step >= 100).then_some(now));
        if self.store.tell_budget(&project.workspace_id, budget, read, period, (kind, notice), (format!("{APP_KIND_PREFIX}budget:{step}"), body))? {
            self.ports.changed(project);
        }
        Ok(())
    }

    /// I2.1: `missions_get_usage`, read only: per project, thread and model
    /// the four token values ("null" is unreported, never 0), the new tokens
    /// and the turns; per connection used, its plan windows with when they
    /// were read; the owner's budget. No money.
    pub fn get_usage(&self, workspace_id: &str) -> MissionsResult<Value> {
        let project = self.project_of(workspace_id)?;
        let agents = self.store.agents(workspace_id)?;
        let records = self.store.usage(workspace_id)?;
        let running = self.running_conversations(&project, &agents);
        let view = crate::usage::view_running(&project, &agents, &records, &[], &running);
        let pick = |row: &Value, extra: &[&str]| -> Value {
            let mut out = serde_json::Map::new();
            for key in ["inputNewTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "newTokens", "turns"].iter().chain(extra) {
                if let Some(v) = row.get(*key) {
                    out.insert((*key).to_owned(), v.clone());
                }
            }
            Value::Object(out)
        };
        let threads: Vec<Value> = view["threads"].as_array().into_iter().flatten()
            .map(|t| pick(t, &["title", "conversationId", "coordinator", "modelId", "runningTurn", "runningTurnCounted"]))
            .collect();
        let models: Vec<Value> = view["models"].as_array().into_iter().flatten().map(|m| pick(m, &["modelId", "threadCount"])).collect();
        let snapshot = self.plan_snapshot();
        let now = self.ports.now_ms();
        let budget_line = self.budget_line(workspace_id, &records, &snapshot, now)?;
        // Round 3 (H5): the Coordinator's own context reading and turns.
        let (coordinator_turns, omitted) = Self::coordinator_tokens_from(&project, &records);
        let mut coordinator = json!({"context": self.coordinator_context_from(&project, &records), "turns": coordinator_turns});
        if omitted > 0 {
            coordinator["turnsOmitted"] = json!(omitted);
        }
        Ok(json!({
            "coordinator": coordinator,
            "ok": true,
            "project": pick(&view, &[]),
            "threads": threads,
            "models": models,
            "plans": plans(&project, &records, &snapshot, now),
            "budget": budget_line,
            "runningTurnCounted": view["runningTurnCounted"],
            "note": crate::text::USAGE_NOTE,
        }))
    }

    /// The conversations of the project whose turn runs now.
    pub fn running_conversations(&self, project: &Project, agents: &[crate::model::Agent]) -> Vec<String> {
        let live = |run: Option<&str>| run.and_then(|r| self.ports.observe(r)).is_some_and(|o| matches!(o.phase, crate::engine::Phase::Running | crate::engine::Phase::Waiting));
        let mut out: Vec<String> = agents.iter().filter(|a| live(a.run_id.as_deref())).map(|a| a.conversation_id.clone()).collect();
        if live(project.coordinator_run_id.as_deref()) {
            out.push(project.coordinator_conversation_id.clone());
        }
        out
    }
}
