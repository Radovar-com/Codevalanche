//! The watchdog without AI: a pure decision over one working agent.
//!
//! n10 A2 (K9.4–K9.6): progress is a new event in the run's journal (a step
//! change is one too: the plan lines are journal events). A live process is
//! not progress. No progress for the nudge time → the nudge (a status check
//! steered into the turn); no progress for that long again → "possibly stuck" for
//! the Coordinator. The app never restarts, stops or gives up on a working
//! turn by itself: only the owner stops a turn (principle 1).

use crate::engine::{Missions, SUSPEND_GAP_MS};
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState, Project, Settings};
use crate::text::{self, Code};

/// How long an agent's approval or question may wait for the owner before the
/// coordinator is woken about it. The app says it at once without a model
/// turn (its row in the coordinator chat, the agent's "Waiting on you" state
/// and card); a wake for every request cost a whole coordinator turn only to
/// repeat that. n10 E1 (K8.2, K14): 120 s, its own clock, stopped by the
/// answer; a question never starts the 30 s clock of `inform` events.
pub const UNANSWERED_WAKE_MS: i64 = 120_000;

/// The post kind of the note that the owner answered a request the
/// coordinator was woken about (n10 E1, K8.1 `inform`).
pub const ANSWERED_POST: &str = "agentAnswered";

/// K9.5: a step running this long, with progress, is told to the
/// Coordinator once (`inform`). Nothing is restarted for it.
pub const LONG_STEP_MS: i64 = 60 * 60_000;

/// K9.3: a transient failure is started again only after a turn this short.
pub const RESTART_TURN_MAX_MS: i64 = 10 * 60_000;

/// `YYYY-MM-DDTHH:MM:SS[.fff]Z` as milliseconds since the epoch.
fn iso_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let number = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' || bytes[13] != b':' || bytes[16] != b':' || !text.ends_with('Z') {
        return None;
    }
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    let millis = match bytes[19] {
        b'.' => format!("{:0<3}", text.get(20..text.len() - 1)?.get(..3.min(text.len() - 21))?).parse::<i64>().ok()?,
        _ => 0,
    };
    // Days from civil (Howard Hinnant's algorithm), March-based years.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis)
}

/// How long the step the run is in has been running, from its live plan
/// lines (`codevalanche.agent_plan.v1` on the run's `tool.stdout`): the last
/// line names a step in flight (a command, an edit) and when it began. `None`
/// once the last line says the step ended, or the model is only thinking.
pub fn step_running_ms<'a>(stdout_chunks: impl Iterator<Item = &'a str>, now_ms: i64) -> Option<i64> {
    step_now(stdout_chunks, now_ms).map(|step| step.running_ms)
}

/// n10 E1 (E1.4): the step in flight from the same plan lines: what it is
/// (its kind and target or tool, as the harness wrote them, at most 200
/// characters) and for how long it has been running.
pub fn step_now<'a>(stdout_chunks: impl Iterator<Item = &'a str>, now_ms: i64) -> Option<crate::engine::StepNow> {
    let mut last: Option<serde_json::Value> = None;
    for line in stdout_chunks.flat_map(str::lines).filter(|line| line.contains("codevalanche.agent_plan.v1")) {
        if let Ok(plan) = serde_json::from_str::<serde_json::Value>(line) {
            if plan["format"] == "codevalanche.agent_plan.v1" {
                last = Some(plan);
            }
        }
    }
    let plan = last?;
    let kind = plan["activity"]["kind"].as_str().filter(|kind| *kind != "thinking")?;
    let began = iso_ms(plan["updatedAt"].as_str()?)?;
    if kind.is_empty() {
        return None;
    }
    let what = [&plan["activity"]["target"], &plan["activity"]["toolName"]]
        .into_iter()
        .find_map(|v| v.as_str().map(str::trim).filter(|t| !t.is_empty()));
    let label: String = match what {
        Some(what) => format!("{kind} {what}"),
        None => kind.to_owned(),
    }
    .chars()
    .take(200)
    .collect();
    Some(crate::engine::StepNow { label: Some(label), running_ms: now_ms.saturating_sub(began).max(0) })
}

/// The post kind of the one late wake about an unanswered request.
pub const UNANSWERED_POST: &str = "agentStillWaiting";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Nothing to do.
    Wait,
    /// Steer the running turn with a status check.
    Nudge,
    /// Still no progress after the nudge: tell the Coordinator (`decide`).
    PossiblyStuck,
}

/// `now_ms` is the poll's time; `agent.last_activity_at_ms` is when the run's
/// journal last grew (or the run started). `in_step`: a step (a command, an
/// edit) is running now. A harness writes nothing in the journal while its
/// command runs, so then both times double (A2 risk, K9.6): a quiet
/// 25-minute build is not "no progress".
pub fn decide(agent: &Agent, settings: &Settings, now_ms: i64, in_step: bool) -> Decision {
    // F3-V3 (RV2 H1): unreadable settings hold no timings of the owner's, so
    // nothing is decided from them about an agent that works.
    if settings.unreadable || agent.state != AgentState::Working || agent.run_id.is_none() {
        return Decision::Wait;
    }
    let nudge = nudge_ms(settings, in_step);
    let silent = silent_ms(agent, now_ms);
    match agent.nudged_at_ms {
        None if silent >= nudge => Decision::Nudge,
        // The nudge time again since the nudge (or since the last event).
        Some(at) if now_ms.saturating_sub(at) >= nudge && silent >= nudge => Decision::PossiblyStuck,
        _ => Decision::Wait,
    }
}

pub(crate) fn nudge_ms(settings: &Settings, in_step: bool) -> i64 {
    let nudge = (settings.nudge_after_seconds as i64).saturating_mul(1000);
    if in_step { nudge.saturating_mul(2) } else { nudge }
}

fn silent_ms(agent: &Agent, now_ms: i64) -> i64 {
    now_ms.saturating_sub(agent.last_activity_at_ms.unwrap_or(agent.updated_at_ms))
}

/// K9.4, K9.5: the turn is making progress: its journal grew within the
/// nudge time and it was not nudged since.
pub fn progressing(agent: &Agent, settings: &Settings, now_ms: i64, in_step: bool) -> bool {
    agent.nudged_at_ms.is_none() && silent_ms(agent, now_ms) < nudge_ms(settings, in_step)
}

impl Missions {
    /// n10 A2 (K9.4–K9.6): one look at an engine-started turn that runs.
    /// No progress → the nudge, then "possibly stuck" for the Coordinator; a
    /// step over an hour that keeps making progress → one "long step"
    /// (`inform`). Nothing here stops, restarts or gives up on the turn:
    /// the owner sees it and stops it (Maintainer, 15 Nov 2026: no max-turn
    /// setting, no card).
    pub(crate) fn watch_working(&self, project: &Project, agent: &Agent, run_id: &str, now_ms: i64) -> MissionsResult<()> {
        let settings = &project.settings;
        if settings.unreadable {
            return Ok(());
        }
        let step = self.ports.step_running_ms(run_id);
        let in_step = step.is_some();
        // A nudge whose delivery is not confirmed yet is not sent twice.
        if !self.store.steer_unconfirmed(&agent.workspace_id, &agent.agent_id, run_id)? {
            match decide(agent, settings, now_ms, in_step) {
                Decision::Wait => {}
                Decision::Nudge => self.nudge_delivery(project, agent, run_id)?,
                Decision::PossiblyStuck => self.report(project, agent, Some(run_id), Some(Code::AgentPossiblyStuck), None, true)?,
            }
        }
        if step.is_some_and(|ms| ms >= LONG_STEP_MS) && progressing(agent, settings, now_ms, in_step) {
            self.report(project, agent, Some(run_id), Some(Code::AgentLongStep), None, true)?;
        }
        Ok(())
    }

    /// Wakes the coordinator, once per run, about a request the owner has left
    /// unanswered for `UNANSWERED_WAKE_MS`. The wake has no row of its own:
    /// the request's row is already in the chat.
    pub(crate) fn wake_if_unanswered(&self, project: &Project, agent: &Agent, run_id: &str, now_ms: i64) -> MissionsResult<()> {
        let waited = now_ms.saturating_sub(agent.last_activity_at_ms.unwrap_or(agent.updated_at_ms));
        if agent.waiting_reason.as_deref() != Some("approval") {
            return Ok(());
        }
        // One turn may ask several times, or for several at once: each request is
        // told once. A request that cannot be read is told without its id.
        let mut cards = self.ports.pending_requests(project, agent).unwrap_or_default();
        if cards.is_empty() {
            cards.push(serde_json::Value::Null);
        }
        for card in &cards {
            let request = card["approvalId"].as_str().or(card["requestId"].as_str());
            let post_id = format!("{UNANSWERED_POST}:{}:{run_id}{}", agent.agent_id, request.map(|r| format!(":{r}")).unwrap_or_default());
            // f26: a helper's question goes to the coordinator at once, which may
            // answer it itself; an approval still waits for the owner first.
            let wait = if crate::answers::is_question(card) { 0 } else { UNANSWERED_WAKE_MS };
            if waited < wait || self.store.has_post(&post_id)? {
                continue;
            }
            let wrap = |source: &str, content: &str| self.ports.wrap_untrusted(source, content);
            let section = text::wake_section(agent, Some(Code::AgentWaiting), None, project.device_only(), &wrap);
            self.store.record_post_with_wake(&post_id, &project.workspace_id, &agent.agent_id, Some(run_id), UNANSWERED_POST, "", Some((section, crate::model::EventKind::QuestionUnanswered)))?;
        }
        Ok(())
    }

    /// n10 E1 (K8.1): the owner answered a request the coordinator was woken
    /// about (`wake_if_unanswered`), so it learns that it is settled, as an
    /// `inform`. A request answered before that wake says nothing (K8.2: its
    /// clock is stopped by the answer).
    pub(crate) fn tell_if_answered(&self, project: &Project, agent: &Agent, run_id: &str) -> MissionsResult<()> {
        if agent.state != AgentState::Waiting || agent.waiting_reason.as_deref() != Some("approval") {
            return Ok(());
        }
        // The requests of this turn told and not yet said to be answered: it works
        // again only once all of them are, which is said once.
        let prefix = format!("{UNANSWERED_POST}:{}:{run_id}", agent.agent_id);
        let posts = self.store.posts(&project.workspace_id)?;
        let open: Vec<String> = posts.iter().rev().filter(|p| p.3 == UNANSWERED_POST && p.2.as_deref() == Some(run_id)).filter_map(|p| {
            let post_id = format!("{ANSWERED_POST}:{}:{run_id}{}", agent.agent_id, p.0.strip_prefix(&prefix)?);
            (!posts.iter().any(|q| q.0 == post_id)).then_some(post_id)
        }).collect();
        let section = format!(
            "Agent \"{}\" (id {}, {}; name it to the owner as {}): the owner answered the request it was waiting on; it works again.",
            text::row_title(&agent.title),
            agent.agent_id,
            text::link(&agent.conversation_id),
            text::mention(&agent.title, &agent.conversation_id)
        );
        let mut wake = Some((section, crate::model::EventKind::QuestionAnswered));
        for post_id in &open {
            self.store.record_post_with_wake(post_id, &project.workspace_id, &agent.agent_id, Some(run_id), ANSWERED_POST, "", wake.take())?;
        }
        Ok(())
    }

    /// After a sleep, move each live agent's silence clocks forward by the
    /// time the PC was away, so the watchdog does not nudge, restart or give
    /// up on an agent only because the machine was suspended.
    pub(crate) fn discount_sleep(&self, workspace_id: &str) -> MissionsResult<()> {
        let now = self.ports.now_ms();
        let previous = self.last_poll.lock().unwrap_or_else(|p| p.into_inner()).insert(workspace_id.to_owned(), now);
        let Some(gap) = previous.map(|at| now - at).filter(|gap| *gap > SUSPEND_GAP_MS && self.ports.steady_poll()) else {
            return Ok(());
        };
        for agent in self.store.agents(workspace_id)? {
            if matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting) {
                // K9.9: nor is it the turn's length (K9.3).
                if let Some(run) = agent.run_id.as_deref() {
                    self.store.add_turn_sleep(run, gap)?;
                }
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    a.last_activity_at_ms = a.last_activity_at_ms.map(|at| at.saturating_add(gap));
                    a.nudged_at_ms = a.nudged_at_ms.map(|at| at.saturating_add(gap));
                    Ok(())
                })?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(state: AgentState) -> Agent {
        Agent {
            agent_id: "a".into(),
            workspace_id: "w".into(),
            conversation_id: "cwc_a".into(),
            title: "A".into(),
            instructions: "x".into(),
            state,
            run_id: Some("run_1".into()),
            worktree_path: None,
            waiting_reason: None,
            last_answer: None,
            unread: true,
            restarts: 0,
            nudged_at_ms: None,
            observed_seq: 0,
            last_activity_at_ms: Some(0),
            revision: 1,
            created_at_ms: 0,
            updated_at_ms: 0,
            requirement_rev: 1,
            expected: None,
        }
    }
    const MIN: i64 = 60_000;

    #[test]
    fn a_step_in_flight_is_read_from_the_last_plan_line() {
        let plan = |at: &str, activity: &str| format!(r#"{{"format":"codevalanche.agent_plan.v1","source":"claude_cli","planId":"p","steps":[],"updatedAt":"{at}","activity":{activity}}}"#);
        let now = iso_ms("2026-11-09T16:30:00.000Z").unwrap();
        assert_eq!(iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(iso_ms("2026-11-09T16:19:11.739Z"), Some(1_794_241_151_739));
        assert_eq!(iso_ms("2026-11-09 16:19"), None);
        // A command began at 16:19:11 and has not reported its end.
        let running = [plan("2026-11-09T16:19:10.325Z", "null"), format!("other output\n{}", plan("2026-11-09T16:19:11.739Z", r#"{"kind":"run","target":"cargo build"}"#))];
        assert_eq!(step_running_ms(running.iter().map(String::as_str), now), Some(now - 1_794_241_151_739));
        // It ended, the model is only thinking, or there is no plan line at all.
        let ended = [plan("2026-11-09T16:19:11.739Z", r#"{"kind":"run","target":"x"}"#), plan("2026-11-09T16:19:57.244Z", "null")];
        assert_eq!(step_running_ms(ended.iter().map(String::as_str), now), None);
        let thinking = [plan("2026-11-09T16:19:11.739Z", r#"{"kind":"thinking"}"#)];
        assert_eq!(step_running_ms(thinking.iter().map(String::as_str), now), None);
        assert_eq!(step_running_ms(["plain output", "{not json codevalanche.agent_plan.v1"].into_iter(), now), None);
    }

    /// n10 A2 (K9.6): 20 minutes → nudge, 40 → possibly stuck, then nothing
    /// more: no restart, no give-up, however long the silence.
    #[test]
    fn silence_then_nudge_then_possibly_stuck_and_never_a_restart() {
        let settings = Settings::default();
        let mut a = agent(AgentState::Working);
        assert_eq!(decide(&a, &settings, 19 * MIN, false), Decision::Wait);
        assert_eq!(decide(&a, &settings, 20 * MIN, false), Decision::Nudge);
        a.nudged_at_ms = Some(20 * MIN);
        assert_eq!(decide(&a, &settings, 39 * MIN, false), Decision::Wait);
        assert_eq!(decide(&a, &settings, 40 * MIN, false), Decision::PossiblyStuck);
        assert_eq!(decide(&a, &settings, 100 * 60 * MIN, false), Decision::PossiblyStuck);
        a.restarts = 1;
        assert_eq!(decide(&a, &settings, 100 * 60 * MIN, false), Decision::PossiblyStuck, "a restarted turn is watched the same way");
    }

    /// A2 risk (K9.6): while a command runs the harness writes nothing, so
    /// both times double; the long step itself is told once (K9.5).
    #[test]
    fn a_running_command_doubles_both_times() {
        let settings = Settings::default();
        let mut a = agent(AgentState::Working);
        assert_eq!(decide(&a, &settings, 39 * MIN, true), Decision::Wait);
        assert_eq!(decide(&a, &settings, 40 * MIN, true), Decision::Nudge);
        assert!(progressing(&a, &settings, 39 * MIN, true) && !progressing(&a, &settings, 20 * MIN, false));
        a.nudged_at_ms = Some(40 * MIN);
        assert!(!progressing(&a, &settings, 41 * MIN, true), "a nudged turn is not progressing");
        assert_eq!(decide(&a, &settings, 79 * MIN, true), Decision::Wait);
        assert_eq!(decide(&a, &settings, 80 * MIN, true), Decision::PossiblyStuck);
    }

    #[test]
    fn activity_resets_the_silence() {
        let settings = Settings::default();
        let mut a = agent(AgentState::Working);
        a.last_activity_at_ms = Some(8 * MIN);
        assert_eq!(decide(&a, &settings, 27 * MIN, false), Decision::Wait);
        assert_eq!(decide(&a, &settings, 28 * MIN, false), Decision::Nudge);
    }

    #[test]
    fn only_a_working_agent_with_a_run_is_watched() {
        let settings = Settings::default();
        for state in AgentState::ALL.into_iter().filter(|s| *s != AgentState::Working) {
            assert_eq!(decide(&agent(state), &settings, 100 * MIN, false), Decision::Wait, "{state:?}");
        }
        let mut a = agent(AgentState::Working);
        a.run_id = None;
        assert_eq!(decide(&a, &settings, 100 * MIN, false), Decision::Wait);
    }

    #[test]
    fn the_nudge_time_is_a_setting_and_stuck_comes_one_nudge_time_later() {
        let settings = Settings { nudge_after_seconds: 1, ..Settings::default() };
        let cases = [
            (None, 999, Decision::Wait),
            (None, 1_000, Decision::Nudge),
            (Some(1_000), 1_999, Decision::Wait),
            (Some(1_000), 2_000, Decision::PossiblyStuck),
        ];
        for (nudged, elapsed, decision) in cases {
            for state in AgentState::ALL {
                for run in [None, Some("run_1")] {
                    let mut entry = agent(state);
                    entry.run_id = run.map(str::to_owned);
                    entry.nudged_at_ms = nudged;
                    let expected = if state == AgentState::Working && run.is_some() { decision } else { Decision::Wait };
                    assert_eq!(decide(&entry, &settings, elapsed, false), expected, "{state:?} {run:?} {nudged:?} {elapsed}");
                }
            }
        }
    }
}
