//! The native scheduler wakes the queue with one UUID. No renderer initiates this request.
use super::{zod_uuid, BodyState, PROMPT_QUEUE_TICK_PATH};
use crate::http::runs::shape;
use serde_json::{json, Value};

const WAKE_ID: &str = "wakeId";
const FIELDS: usize = 1;
pub(super) const INVALID_WAKE: &str = "invalid_queue_wake";
pub(super) const WAKE_FAILED: &str = "queue_wake_failed";

pub(super) fn wake_id(body: &BodyState) -> Option<&str> {
    match body {
        BodyState::Json(Value::Object(body)) if body.len() == FIELDS => {
            body.get(WAKE_ID).and_then(Value::as_str).filter(|id| zod_uuid(id))
        }
        _ => None,
    }
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "POST",
        "path": PROMPT_QUEUE_TICK_PATH,
        "action": "agent.run",
        "policy": {
            "request": {"field": WAKE_ID, "format": "uuid"},
            "response": (response_schema()),
            "errors": [INVALID_WAKE, WAKE_FAILED],
            "limits": {"request": {"value": FIELDS, "unit": "fields"}},
            "deadlines": {"engine": {"value": null, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_tick() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["promptQueue.tick"]);
    let id = "88888888-9999-4444-aaaa-bbbbbbbbbbbb";
    assert_eq!(wake_id(&BodyState::Json(json!({"wakeId":id}))), Some(id));
    for malformed in [json!({"wakeId":id,"other":0}), json!({"wakeId":"bad"}), json!({"wakeId":1}), json!({})] {
        assert!(wake_id(&BodyState::Json(malformed)).is_none());
    }
}

use super::super::action_reply::{receipt, Field, Flag, Plain, Receipt, Writer};
use crate::{http::response::AgentResponse, workspace::queue_tick::Totals};

pub(in crate::http) enum Tick {}
pub(super) const SUCCESS: u16 = 200;
type Counter = u64;

receipt! { Summary<'a> {
    ok: Flag<true> => "ok",
    wake: &'a str => "wakeId",
    inspected: Counter => "inspected",
    dispatched: Counter => "dispatched",
    idle: Counter => "idle",
    refused: Counter => "refused",
    unknown: Counter => "unknown",
    executing: Counter => "executing",
} }
receipt! { Failed<'a> {
    ok: Flag<false> => "ok",
    error: &'a str => "error",
} }
receipt! { Refused<'a> {
    ok: Flag<false> => "ok",
    reason: &'a str => "reason",
} }
impl Receipt for Summary<'_> { type Route = Tick; }
impl Plain for Summary<'_> {}
impl Receipt for Failed<'_> { type Route = Tick; }
impl Plain for Failed<'_> {}
impl Receipt for Refused<'_> { type Route = Tick; }
impl Plain for Refused<'_> {}

fn response_schema() -> Value {
    let mut identity = shape::required(&Summary::schema());
    let counters = identity.split_off(2.min(identity.len()));
    json!({
        "status":SUCCESS, "fields":identity, "counters":counters,
        "counterType":std::any::type_name::<Counter>(),
        "refusal":[Failed::schema()["required"][1], Refused::schema()["required"][1]]
    })
}

// The background worker also serves in-process callers expecting the same JSON value.
pub(crate) fn summary(wake: &str, counts: Totals, executing: Counter) -> (u16, Value) {
    let Totals { inspected, dispatched, idle, refused, unknown } = counts;
    Writer::<Tick>::metadata(SUCCESS, Summary {
        ok: Flag, wake, inspected, dispatched, idle, refused, unknown, executing,
    })
}

pub(super) fn failed(status: u16, error: &str) -> AgentResponse {
    Writer::<Tick>::send_no_store(status, Failed { ok: Flag, error })
}

pub(super) fn refused(status: u16, reason: &str) -> AgentResponse {
    Writer::<Tick>::send_no_store(status, Refused { ok: Flag, reason })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::runs::action_reply::mutations::verify_message;

    fn samples() -> Vec<AgentResponse> {
        let totals = Totals { inspected: 11, dispatched: 2, idle: 3, refused: 4, unknown: 5 };
        let (status, body) = summary("88888888-9999-4444-aaaa-bbbbbbbbbbbb", totals, 6);
        vec![super::super::reply(status, &body), refused(400, INVALID_WAKE),
             refused(403, "native_current_session_required"), failed(401, "authenticated_session_required"),
             failed(500, WAKE_FAILED)]
    }

    #[test]
    fn tick_receipts() {
        let rows = samples();
        let body = |i: usize| serde_json::from_slice::<Value>(&rows[i].body).unwrap();
        assert_eq!(body(0), json!({
            "ok":true, "wakeId":"88888888-9999-4444-aaaa-bbbbbbbbbbbb",
            "inspected":11,"dispatched":2,"idle":3,"refused":4,"unknown":5,"executing":6
        }));
        assert_eq!(body(1), json!({"ok":false,"reason":INVALID_WAKE}));
        assert_eq!(body(2), json!({"ok":false,"reason":"native_current_session_required"}));
        assert_eq!(body(3), json!({"ok":false,"error":"authenticated_session_required"}));
        assert_eq!(body(4), json!({"ok":false,"error":WAKE_FAILED}));
        for (row, status) in rows.iter().zip([200,400,403,401,500]) {
            assert_eq!(row.status, status);
            assert_eq!(row.headers, super::super::reply(status, &Value::Null).headers);
        }
        assert_eq!(verify_message("promptQueue.tick", samples, 16), 53);
    }
}
