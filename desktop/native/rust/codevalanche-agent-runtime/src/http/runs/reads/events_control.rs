//! A control projection is emitted only for an events reader at the head.
use super::events::{fragment, Events, Version};
use crate::{
    http::runs::action_reply::{receipt, Field, Plain, Receipt},
    kernel::RunStatus,
    projection::{array, text},
};
use serde::Serialize;
use serde_json::{json, Value};

// A replay may contain a historical value of the wrong kind. Preserve it
// verbatim instead of silently turning it into null, false or an empty list.
#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Observed<'a, T> {
    Current(T),
    Legacy(&'a Value),
}
impl<T: Field> Field for Observed<'_, T> {
    fn schema() -> Value {
        T::schema()
    }
}

type Text<'a> = Observed<'a, &'a str>;
fn string(value: &Value) -> Text<'_> {
    value
        .as_str()
        .map_or(Observed::Legacy(value), Observed::Current)
}
fn nullable(value: &Value) -> Option<Text<'_>> {
    (!value.is_null()).then(|| string(value))
}

#[derive(Serialize)]
pub(super) struct Ids<'a>(Vec<Text<'a>>);
impl Field for Ids<'_> {
    fn schema() -> Value {
        json!({"type":"array","items":Text::schema()})
    }
}

receipt! {
    Revision {
        count: usize => "eventCount",
        last: u64 => "lastSeq",
    }
}
receipt! {
    Attempt<'a> {
        retry: Option<Text<'a>> => "retryOfRunId",
        calls: usize => "toolCalls",
        unsettled: Ids<'a> => "unsettledToolCallIds",
    }
}
receipt! {
    Question<'a> {
        request: Text<'a> => "requestId",
        tool: Text<'a> => "toolCallId",
        status: Text<'a> => "status",
    }
}
receipt! {
    Recovery<'a> {
        tool: Text<'a> => "uncertainToolCallId",
        decision: Option<Text<'a>> => "lastDecision",
        handoff: Option<Text<'a>> => "handoffRunId",
    }
}
receipt! {
    Pending<'a> {
        approvals: Observed<'a, Ids<'a>> => "approvalIds",
        question: Option<Question<'a>> => "userQuestion",
        external: Ids<'a> => "externalDiffApprovalIds",
        recovery: Option<Recovery<'a>> => "recovery",
    }
}
receipt! {
    Control<'a> {
        version: Version<1> => "v",
        run: Option<Text<'a>> => "runId",
        status: Text<'a> => "status",
        revision: Revision => "revision",
        attempt: Attempt<'a> => "attempt",
        pending: Pending<'a> => "pending",
        cancel: Observed<'a, bool> => "cancelRequested",
        terminal: bool => "terminal",
        finished: Option<Text<'a>> => "finishedAt",
        reason: Option<Text<'a>> => "failedReason",
        degraded: usize => "degradedEvents",
    }
}
impl Receipt for Control<'_> {
    type Route = Events;
}
impl Plain for Control<'_> {}

pub(super) fn schema() -> Value {
    Control::schema()
}

pub fn control(state: &Value, count: usize, last: u64) -> Value {
    let calls = array(&state["toolCalls"]);
    let question = &state["pendingUserQuestion"];
    let recovery = &state["recovery"];
    let approvals = &state["pendingApprovalIds"];
    let cancel = &state["cancelRequested"];
    fragment(Control {
        version: Version,
        run: nullable(&state["runId"]),
        status: string(&state["status"]),
        revision: Revision { count, last },
        attempt: Attempt {
            retry: nullable(&state["retryOfRunId"]),
            calls: calls.len(),
            unsettled: Ids(calls
                .iter()
                .filter(|t| {
                    matches!(
                        text(&t["status"]),
                        "requested" | "running" | "needs_verification"
                    )
                })
                .map(|t| string(&t["toolCallId"]))
                .collect()),
        },
        pending: Pending {
            approvals: match approvals.as_array() {
                Some(ids) => Observed::Current(Ids(ids.iter().map(string).collect())),
                None => Observed::Legacy(approvals),
            },
            question: (!question.is_null()).then(|| Question {
                request: string(&question["requestId"]),
                tool: string(&question["toolCallId"]),
                status: string(&question["status"]),
            }),
            external: Ids(array(&state["externalDiffDecisions"])
                .iter()
                .filter(|d| d["status"] == "requested")
                .map(|d| string(&d["approvalId"]))
                .collect()),
            recovery: (!recovery.is_null()).then(|| Recovery {
                tool: string(&recovery["uncertainToolCallId"]),
                decision: nullable(&recovery["lastDecision"]),
                handoff: nullable(&recovery["handoffRunId"]),
            }),
        },
        cancel: cancel
            .as_bool()
            .map_or(Observed::Legacy(cancel), Observed::Current),
        terminal: RunStatus::read(state).is_some_and(RunStatus::is_terminal),
        finished: nullable(&state["finishedAt"]),
        reason: nullable(&state["failedReason"]),
        degraded: array(&state["degradedEvents"]).len(),
    })
}
