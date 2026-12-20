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
}
impl NativeRuntime {
    /// Whether a live worker of this runtime runs `cli` (`codex`, `claude`,
    /// `gemini`); `Err` when that cannot be told.
    pub fn cli_in_use(&self, cli: &str) -> Result<bool, String> {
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
            for event in self.store.read_run_for_wire(&id).map_err(unknown)? {
                let event = event.try_value().map_err(unknown)?;
                if let Some(harness) = choice(&event) {
                    known = true;
                    matching |= harness_cli(harness) == Some(cli);
                }
            }
            if matching {
                return Ok(true);
            }
            if !known {
                return Err(UNKNOWN.to_owned());
            }
        }
        Ok(false)
    }
}
