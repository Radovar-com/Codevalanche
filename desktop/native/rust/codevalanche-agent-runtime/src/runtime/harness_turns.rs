//! A turn Claude Code starts by itself in a parked child becomes a run of its
//! own (Node `_claudeHarnessTurnRuns.ts` + `claudeCliHarnessTurns.ts`): the
//! same admission, `request_tool(external_agent.run)`, quota execution and
//! transcript as any other run. Nothing is widened: the caller is the one the
//! parking run was admitted with, captured while that run was live, and the
//! actor must be that run's own. The engine, workspace, model choice and
//! native permission are the parking run's; its full-access grant and
//! permission snapshot are not copied.
use super::retained::PhysicalActor;
use super::transitions::{fail, text};
use super::*;
use std::time::Duration;

/// Node `CODEVALANCHE_HARNESS_TURN_INPUT_FIELD`.
pub const HARNESS_TURN_INPUT_FIELD: &str = "harnessTurn";
/// Reserved server-owned mark; public tool input cannot supply it.
pub const HARNESS_TURN_FALLBACK_INPUT_FIELD: &str = "harnessTurnPromptFallback";
/// Node `studio.core.harnessTurnOrigin` (en), the prompt when the CLI said nothing.
pub const HARNESS_TURN_ORIGIN: &str = "Started by Claude Code";
/// The kept-child settings a turn of the CLI's own runs with, from the run that kept it.
const CARRIED_TOOL_INPUT_FIELDS: [&str; 7] = [
    "workspaceRoot",
    "selectedModelId",
    "modelChoice",
    "reasoningEffort",
    "nativePermission",
    "nativeParameter",
    "executionContext",
];

pub(super) enum HarnessOpening {
    /// The parking run holds the kept actor: a run is opened for the turn.
    Open(Arc<PhysicalActor>),
    /// No run opens; the turn was marked ended.
    Ended,
    Nothing,
}

/// What the parking run `previous` does when its child opens a turn of its own.
pub(super) fn harness_opening(
    physical: Option<Arc<PhysicalActor>>,
    has_actor: bool,
    held: Option<crate::actors::ActorHandle>,
    previous: &str,
) -> HarnessOpening {
    match (physical, has_actor, held) {
        (Some(physical), _, _) if physical.owns(previous) => HarnessOpening::Open(physical),
        // RV2 N2: as before 0013 v2, a parked turn whose run no longer holds
        // the actor is marked ended (a flag, not a Stop), so the child is not
        // kept alive for a run that will never open.
        (Some(physical), true, _) => {
            physical.handle.end_harness_turn();
            HarnessOpening::Ended
        }
        (None, _, Some(actor)) => {
            actor.end_harness_turn();
            HarnessOpening::Ended
        }
        _ => HarnessOpening::Nothing,
    }
}

/// Hands the parked child to one run, and to no other (Node `assign`).
#[derive(Clone)]
pub(super) struct HarnessAssignment {
    pub physical: Arc<PhysicalActor>,
    pub previous: String,
}

/// Node `isCodevalancheHarnessTurnInput`.
pub fn is_harness_turn_input(input: &Value) -> bool {
    input.is_object() && input[HARNESS_TURN_INPUT_FIELD] == true
}
/// Node `isCodevalancheDesktopHarnessTurnRun`: the latest external-agent tool decides.
pub fn is_harness_turn_state(state: &Value) -> bool {
    latest_external_input(state).is_some_and(is_harness_turn_input)
}
/// R4 (1.1.69.8): the latest external-agent tool is the app's own turn
/// after a restart ("Reia singură", `restart_resume`).
pub fn is_restart_resume_state(state: &Value) -> bool {
    latest_external_input(state).is_some_and(super::restart_resume::is_restart_resume_input)
}
pub fn is_harness_turn_fallback_state(state: &Value) -> bool {
    latest_external_input(state).is_some_and(|input| {
        is_harness_turn_input(input) && input[HARNESS_TURN_FALLBACK_INPUT_FIELD] == true
    })
}
fn latest_external_input(state: &Value) -> Option<&Value> {
    state["toolCalls"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .find(|call| call["capabilityId"] == "external_agent.run")
        .map(|call| &call["input"])
}
/// Node `formatCodevalancheDesktopHarnessTurnPrompt`.
pub fn harness_turn_prompt(notices: &Value) -> String {
    harness_turn_prompt_with_fallback(notices).0
}
fn harness_turn_prompt_with_fallback(notices: &Value) -> (String, bool) {
    let words = notices
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|notice| notice["summary"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    if words.is_empty() {
        (HARNESS_TURN_ORIGIN.into(), true)
    } else {
        (words.join("\n"), false)
    }
}

impl NativeRuntime {
    /// Called by the parking run's sink when its child opens a turn of its own.
    pub(super) fn begin_harness_turn(
        self: &Arc<Self>,
        ctx: &AgentContext,
        previous: &str,
        event: &Value,
    ) {
        let found = self.owned.lock().ok().and_then(|runs| {
            let run = runs.get(previous)?;
            Some((run.physical.clone(), run.actor.is_some(), run.held_handle(previous)))
        });
        let Some(HarnessOpening::Open(physical)) = found.map(|(p, a, h)| harness_opening(p, a, h, previous)) else {
            return;
        };
        let runtime = self.clone();
        let ctx = ctx.clone();
        let previous = previous.to_owned();
        let notices = event["notices"].clone();
        std::thread::spawn(move || {
            let assigned = runtime
                .start_harness_turn(&ctx, &previous, &notices, &physical)
                .ok()
                .flatten();
            if let Some(run) = &assigned {
                runtime.await_harness_turn(run, &previous, &physical);
            }
            // The run ended, or never started, without taking the turn: it runs
            // on unseen, and the child may drain once it is idle.
            if physical.owns(&previous) {
                physical.handle.end_harness_turn();
            }
            if let Some(run) = assigned {
                if let Ok(mut runs) = runtime.owned.lock() {
                    if let Some(run) = runs.get_mut(&run) {
                        run.harness = None;
                    }
                }
            }
        });
    }

    /// Returns the run assigned to the turn, or None when it was not started
    /// (Node traces `harness_turn.not_started` and leaves the turn unseen).
    fn start_harness_turn(
        self: &Arc<Self>,
        caller: &AgentContext,
        previous: &str,
        notices: &Value,
        physical: &Arc<PhysicalActor>,
    ) -> AgentResult<Option<String>> {
        let actor_id = caller.projects.owner_id.as_str();
        if actor_id.is_empty() {
            return Ok(None);
        }
        let events = self.store.read_run(previous)?;
        let started = events
            .iter()
            .find(|e| e["kind"] == "run.started")
            .map(|e| e["payload"].clone());
        let previous_input = events
            .iter()
            .rev()
            .find(|e| {
                e["kind"] == "tool.requested"
                    && e["payload"].is_object()
                    && e["payload"]["capabilityId"] == "external_agent.run"
            })
            .map(|e| e["payload"]["input"].clone())
            .filter(Value::is_object);
        let (Some(started), Some(previous_input)) = (started, previous_input) else {
            return Ok(None);
        };
        let workspace = &started["workspace"];
        if text(&workspace["id"]).is_empty() || text(&workspace["rootRef"]).is_empty() {
            return Ok(None);
        }
        // The person who parked the child, and no one else, is who this turn runs as.
        if started["actor"]["id"] != actor_id {
            return Ok(None);
        }
        let (prompt, fallback) = harness_turn_prompt_with_fallback(notices);
        let mut tool_input = json!({});
        for field in CARRIED_TOOL_INPUT_FIELDS {
            if let Some(value) = previous_input.get(field) {
                tool_input[field] = value.clone();
            }
        }
        // A stricter mode the kept CLI took while it worked still holds.
        if let Some(mode) = physical.mode_taken() {
            let picked = json!({"contractId":"claude-code","value":mode,"native":{"permissionMode":mode}});
            if super::restart_resume::no_wider(&tool_input["nativePermission"], &picked) {
                tool_input["nativePermission"] = picked;
            }
        }
        let mut ctx = caller.clone();
        ctx.now = self.clock.now();
        ctx.projects.now = ctx.now.clone();
        ctx.request_id = self.store.allocate_id("req_harness_turn_start")?;
        let mut action = json!({"action":"start_run","acceptedPrompt":prompt,"actor":{"id":actor_id,"kind":"local_user"},"workspace":{"id":workspace["id"],"rootRef":workspace["rootRef"],"conversationId":workspace.get("conversationId").cloned().unwrap_or(Value::Null)},"goal":null});
        if let Some(engine) = started.get("engine").filter(|e| !e.is_null()) {
            action["engine"] = engine.clone();
        }
        let run_id = match self.admit_with(&ctx, &action, false) {
            Ok(admitted) if !admitted.run_id.trim().is_empty() => admitted.run_id,
            _ => return Ok(None),
        };
        tool_input["prompt"] = json!(prompt);
        tool_input["displayPrompt"] = json!(prompt);
        tool_input[HARNESS_TURN_INPUT_FIELD] = json!(true);
        ctx.request_id = self.store.allocate_id("req_harness_turn_tool")?;
        let dispatched = self.request_tool_with_harness_fallback(&ctx, &run_id, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolCallId":format!("harness_turn_external_{run_id}"),"toolInput":tool_input}), fallback, None);
        let state = match dispatched {
            Ok(state) => state,
            Err(_) => {
                // No run is left running that nothing will ever drive.
                ctx.request_id = self.store.allocate_id("req_harness_turn_reap")?;
                let _ = self.api_action(&ctx, &run_id, &json!({"action":"finish_run","reason":"codevalanche_desktop_harness_turn_not_dispatched"}));
                return Ok(None);
            }
        };
        // The opening row is written now, as a sent prompt is.
        let scope = self.authorize_state(&ctx, state.logic_view())?;
        let mut start = self.store.read_run(&run_id)?[0]["payload"].clone();
        start["goal"] = json!(prompt);
        let _ = self.persist_prompt(&ctx, &scope, &run_id, &start);
        {
            let mut runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let Some(run) = runs.get_mut(&run_id) else {
                return Ok(None);
            };
            run.own_turn = true;
            run.harness = Some(HarnessAssignment {
                physical: physical.clone(),
                previous: previous.into(),
            });
        }
        ctx.request_id = self.store.allocate_id("req_harness_turn_run")?;
        let _ = self.execute(&ctx, &run_id);
        Ok(Some(run_id))
    }

    /// Settles when the turn's run has adopted the child, or its execution
    /// settled without it (ended, paused or refused).
    fn await_harness_turn(&self, run: &str, previous: &str, physical: &PhysicalActor) {
        loop {
            if !physical.owns(previous) {
                return;
            }
            let running = self
                .execution_observation(run)
                .map(|status| status.running)
                .unwrap_or(false);
            if !running {
                return;
            }
            if physical.poll(Duration::from_millis(25)).ok().flatten().is_some() {
                return;
            }
        }
    }
}

#[cfg(test)]
mod r4_restart_resume_label_tests {
    use serde_json::json;

    /// R4 (1.1.69.8): the app's turn after a restart is known from its
    /// latest external-agent input, so its opening row is stored as the
    /// app's ("Restart resume", origin harness_turn), not the person's.
    #[test]
    fn r4_the_restart_resume_turn_is_known_from_its_latest_input() {
        let field = super::super::restart_resume::INPUT_FIELD;
        let resume = json!({"toolCalls":[{"capabilityId":"external_agent.run","input":{"prompt":"x", field: true}}]});
        let person = json!({"toolCalls":[{"capabilityId":"external_agent.run","input":{"prompt":"x"}}]});
        assert!(super::is_restart_resume_state(&resume));
        assert!(!super::is_harness_turn_state(&resume));
        assert!(!super::is_restart_resume_state(&person));
    }
}
