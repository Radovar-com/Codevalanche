//! FN-2's "is this CLI in use" answered by the runtime that holds the run
//! journal (`readCodevalancheHarnessActiveCli`): a run counts only while its
//! worker is alive here, its harness is read from the exact model choice of
//! `run.started` or an `external_agent.run` request (never a label or model
//! prefix), and a live run whose harness cannot be read makes the answer
//! unknown rather than "not in use".
use super::{transitions::text, NativeRuntime};
use codevalanche_ai_connections::{qualification::CliActivity, Context};
use serde_json::Value;

const UNKNOWN: &str = "cli_update_active_state_unknown";

/// `harnessCli`: the harness ids that run an updatable CLI installation.
fn harness_cli(harness: &str) -> Option<&'static str> {
    match harness {
        "codex" => Some("codex"),
        "claude-code" => Some("claude"),
        "gemini-cli" => Some("gemini"),
        _ => None,
    }
}

fn choice(event: &Value) -> Option<&str> {
    let payload = event.get("payload").filter(|p| p.is_object())?;
    let choice = match text(&event["kind"]) {
        "run.started" => payload.get("engine").filter(|e| e.is_object())?.get("modelChoice"),
        "tool.requested" if payload["capabilityId"] == "external_agent.run" => {
            payload.get("input").filter(|i| i.is_object())?.get("modelChoice")
        }
        _ => None,
    }?;
    choice.get("harnessId")?.as_str()
}

impl CliActivity for NativeRuntime {
    fn in_use(&self, _: &Context, cli: &str) -> Result<bool, String> {
        self.cli_in_use(cli)
    }

    fn in_use_for_update(&self, _: &Context, cli: &str) -> Result<bool, String> {
        if cli == "codex" {
            self.codex_update_busy(false)
        } else {
            self.cli_activity(cli, cli == "claude", &Default::default())
        }
    }

    fn release_idle_codex(&self, _: &Context) -> Result<(), String> {
        if self.codex_update_busy(true)? {
            return Err("cli_update_cli_in_use".into());
        }
        Ok(())
    }
}
impl NativeRuntime {
    /// Whether a live worker of this runtime runs `cli` (`codex`, `claude`,
    /// `gemini`); `Err` when that cannot be told.
    pub fn cli_in_use(&self, cli: &str) -> Result<bool, String> {
        self.cli_activity(cli, false, &Default::default())
    }

    fn codex_update_busy(&self, release: bool) -> Result<bool, String> {
        let Ok(_admission) = self.start_admission.try_lock() else { return Ok(true) };
        let mut idle = Vec::new();
        let mut owners = std::collections::BTreeSet::new();
        {
            let runs = self.owned.lock().map_err(|_| UNKNOWN)?;
            for (id, run) in runs.iter() {
                let Some(actor) = run.physical.as_ref() else { continue };
                if !actor.owns(id) || run.choice.as_ref().is_none_or(|c| c.harness_id != "codex") {
                    continue;
                }
                if actor.proven_closed(run.reservation.as_ref()) {
                    continue;
                }
                if run.executing || run.foreground.as_ref().is_some_and(|cycle| cycle.active())
                    || run.retained_settlement != super::admission::RetainedSettlement::Settled
                    || run.retained_stop.is_some() || !run.retained_tasks.is_empty()
                    || actor.idle_codex_for_update(id).is_none()
                {
                    return Ok(true);
                }
                owners.insert(id.clone());
                idle.push((id.clone(), actor.clone()));
            }
        }
        if self.cli_activity("codex", false, &owners)? {
            return Ok(true);
        }
        if !release {
            return Ok(false);
        }
        for (id, actor) in idle {
            if !actor.release_idle_codex_for_update(&id) {
                return Ok(true);
            }
        }
        self.cli_in_use("codex")
    }

    fn cli_activity(
        &self,
        cli: &str,
        native_update: bool,
        idle: &std::collections::BTreeSet<String>,
    ) -> Result<bool, String> {
        let unknown = |_| UNKNOWN.to_owned();
        let mut ids = Vec::new();
        self.store
            .for_each_listed_run_header(|state| ids.push(text(&state["runId"]).to_owned()))
            .map_err(unknown)?;
        for id in ids {
            let worker = self.execution_observation(&id).map_err(unknown)?;
            if !(worker.running || worker.retained) {
                continue;
            }
            let (mut known, mut matching) = (false, false);
            let mut parked_tasks = None;
            for event in self.store.read_run_for_wire(&id).map_err(unknown)? {
                let event = event.try_value().map_err(unknown)?;
                if native_update && event["kind"] == "evidence.added" && event["payload"]["kind"] == "harness_background" {
                    parked_tasks = event["payload"]["content"].as_str()
                        .and_then(|row| serde_json::from_str::<Value>(row).ok())
                        .and_then(|row| row["taskCount"].as_u64());
                }
                if let Some(harness) = choice(&event) {
                    known = true;
                    matching |= harness_cli(harness) == Some(cli);
                }
            }
            if matching {
                if !worker.running && idle.contains(&id) {
                    continue;
                }
                // Only the native updater can work beside a settled, idle Claude.
                // Exclusive replacement still counts every retained process.
                if native_update && !worker.running && worker.retained && parked_tasks == Some(0) {
                    let runs = self.owned.lock().map_err(|_| UNKNOWN.to_owned())?;
                    if runs.get(&id).is_some_and(|run| {
                        !run.executing
                            && run.retained_settlement == super::admission::RetainedSettlement::Settled
                            && run.retained_tasks.is_empty()
                            && run.held_handle(&id).is_some_and(|actor| {
                                actor.is_alive() && actor.is_retained() && !actor.cli_ended()
                                    && !actor.retiring() && !actor.stop_requested()
                                    && actor.turn_processes_left().is_none_or(|left| left == 0)
                            })
                    }) {
                        continue;
                    }
                }
                return Ok(true);
            }
            if !known {
                return Err(UNKNOWN.to_owned());
            }
        }
        Ok(false)
    }
}
