//! The run owner's half of `claude_failure`: how a settled Claude actor's
//! failure is filed on the run (code and message), the Q53 sign-in refusal
//! record and the #152 cold-start tracker, in the incumbent provider's order.
use super::claude_failure::{self, ChildReport};
use super::transitions::{ended, fail};
use super::NativeRuntime;
use crate::{actors::ActorCompletion, ports::ModelReservation, AgentResult};
use serde_json::{json, Value};

impl NativeRuntime {
    /// Sets `completion.failure` as the incumbent files it and returns the
    /// failure's message (`None`: the code is its own message, as before), with
    /// the detail of a subscription check that confirmed nothing.
    pub(super) fn file_claude_completion(
        &self,
        id: &str,
        completion: &mut ActorCompletion,
        completed: bool,
        report: Option<ChildReport>,
        model: &dyn ModelReservation,
    ) -> AgentResult<(Option<String>, Option<Value>)> {
        let state = self.state_unchecked(id)?;
        let cancelled = state.logic_view()["cancelRequested"] == true && !completion.answered_at_stop;
        let identity_refused = completion.failure.as_deref() == Some("claude_projection_refused")
            && report.as_ref().is_some_and(|r| r.identity_failure.is_some());
        if completion.failure.is_some() && !identity_refused {
            return Ok((None, None));
        }
        // The collector's identity refusal precedes a Stop in the incumbent's order.
        if cancelled && !identity_refused {
            completion.failure = Some("claude_cli_turn_cancelled_or_timed_out".into());
            return Ok((None, None));
        }
        if completed && !identity_refused {
            // #152: Claude has run on this app start; a later refusal is never excused as its start.
            self.claude_cold_start.note_turn_ran();
            return Ok((None, None));
        }
        if ended(state.logic_view()) && !identity_refused {
            return Ok((None, None));
        }
        let facts = model.facts();
        let (route, provider_label) = claude_failure::filing_route(&facts.choice.driver_id).ok_or_else(|| fail("native_plan_route_unported"))?;
        let filed = claude_failure::file_settled_child_labelled(
            &report.unwrap_or(ChildReport { exit_code: 1, ..Default::default() }),
            route,
            provider_label,
            Some(&self.claude_cold_start),
            // Admission ran only for a signed-in (verified) account.
            facts.connection["signedIn"] != false,
        );
        if filed.sign_in_refused {
            // Q53: the CLI's own verdict goes where AI Providers reads the sign-in state.
            model.record_sign_in_refused();
        }
        let detail = (filed.subscription_unconfirmed && filed.code == "claude_cli_not_signed_in")
            .then(|| json!({"code": filed.code, "detail": {"subscriptionStatus": "unconfirmed"}}));
        completion.failure = Some(super::provider_refusal::key_code(route, &filed.code, &filed.message).map_or(filed.code, str::to_owned));
        Ok((Some(filed.message), detail))
    }
}
