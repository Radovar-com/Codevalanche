use crate::workspace::http::prompt_queue::{
    ATTEMPT_MS, ENQUEUE_KEY, FIRST_RECEIPT, INVALID_GENERATION, OBSERVED, PATH,
};
use crate::http::runs::shape;
use serde_json::{json, Value};

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET", "path": PATH, "action": "workspace.read",
        "querySchema": {
            "type": "object",
            "properties": {
                "conversationId": {"type": "string"},
                "observedGeneration": {"type": "string", "pattern": OBSERVED},
                "enqueueReceiptKey": {"type": "string", "pattern": ENQUEUE_KEY}
            }
        },
        "response": (response_schema()),
        "policy": {
            "errors": [INVALID_GENERATION],
            "limits": {"firstReceipt": {"value": FIRST_RECEIPT, "unit": "integer"}},
            "deadlines": {"engine": {"value": null, "unit": "ms"}, "clientAttempt": {"value": ATTEMPT_MS, "unit": "ms"}},
            "values": {"successStatus": SUCCESS}
        }
    })
}

use super::super::action_reply::{receipt, Field, Flag, Plain, Receipt, Writer};
use codevalanche_projects::http::NativeResponse;
use serde::Serialize;

pub(in crate::http) enum Read {}
const SUCCESS: u16 = 200;

#[derive(Serialize)]
#[serde(transparent)]
pub(in crate::http) struct Snapshot<'a>(pub(super) &'a Value);
impl Field for Snapshot<'_> {
    fn schema() -> Value { json!({"type":"object"}) }
}

#[derive(Serialize)]
#[serde(transparent)]
pub(in crate::http) struct Sequence(u64);
impl Field for Sequence {
    fn schema() -> Value { json!({"type":"integer","minimum":FIRST_RECEIPT}) }
}

receipt! { Enqueued {
    sequence: Sequence => "sequence",
} }
receipt! { Observed<'a> {
    ok: Flag<true> => "ok",
    snapshot: Snapshot<'a> => "snapshot",
    optional {
        receipt: Option<Enqueued> => "enqueueReceipt",
    }
} }
receipt! { Invalid<'a> {
    ok: Flag<false> => "ok",
    optional {
        error: &'a str => "error",
    }
} }

impl Receipt for Observed<'_> { type Route = Read; }
impl Plain for Observed<'_> {}
impl Receipt for Invalid<'_> { type Route = Read; }
impl Plain for Invalid<'_> {}

// Revision 2 leaves the snapshot opaque and allows older receipts with metadata.
fn response_schema() -> Value {
    let mut shape = Observed::schema();
    let invalid = Invalid::schema();
    let names = shape::required(&shape);
    let [ok, snapshot] = [0, 1].map(|at| names.get(at).and_then(Value::as_str).unwrap_or_default());
    shape["required"] = json!([ok]);
    shape["properties"][ok] = bool::schema();
    shape["properties"][snapshot] = json!({});
    for field in shape["properties"].as_object_mut().into_iter().flat_map(|fields| fields.values_mut()) {
        if let Some(object) = field.get_mut("anyOf").and_then(|v| v.get_mut(0)) {
            shape::open(object);
        }
    }
    for (key, field) in shape::fields(&invalid) {
        if key != ok { shape["properties"][key] = field.clone(); }
    }
    shape::open(&mut shape);
    shape
}

pub(crate) fn success(snapshot: &Value, receipt: Option<Option<u64>>) -> NativeResponse {
    let (status, body) = Writer::<Read>::metadata(SUCCESS, Observed {
        ok: Flag, snapshot: Snapshot(snapshot),
        receipt: receipt.map(|value| value.map(|sequence| Enqueued { sequence: Sequence(sequence) })),
    });
    let mut response = NativeResponse::json(status, body);
    if receipt.is_some() {
        response.headers.insert("cache-control".into(), "no-store".into());
    }
    response
}

pub(crate) fn invalid(error: Option<&str>) -> NativeResponse {
    let (status, body) = Writer::<Read>::metadata(400, Invalid { ok: Flag, error });
    NativeResponse::json(status, body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{response::AgentResponse, runs::action_reply::mutations::verify_message};

    fn samples() -> Vec<AgentResponse> {
        let state = json!({"sequence":8,"rows":[]});
        vec![success(&state, None).into(), success(&state, Some(None)).into(),
            success(&state, Some(Some(8))).into(), invalid(None).into(), invalid(Some(INVALID_GENERATION)).into()]
    }

    #[test]
    fn read_receipts() {
        let rows = samples();
        let body = |i: usize| serde_json::from_slice::<Value>(&rows[i].body).unwrap();
        assert_eq!(body(0), json!({"ok":true,"snapshot":{"sequence":8,"rows":[]}}));
        assert_eq!(body(1)["enqueueReceipt"], Value::Null);
        assert!(body(1).get("enqueueReceipt").is_some());
        assert_eq!(body(2)["enqueueReceipt"], json!({"sequence":8}));
        assert_eq!(body(3), json!({"ok":false}));
        assert_eq!(body(4), json!({"ok":false,"error":INVALID_GENERATION}));
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row.status, if i < 3 { 200 } else { 400 });
            let mut headers = NativeResponse::json(row.status, Value::Null).headers;
            if i == 1 || i == 2 { headers.insert("cache-control".into(), "no-store".into()); }
            assert_eq!(row.headers, headers);
        }
        assert_eq!(verify_message("promptQueue.read", samples, 12), 41);
    }
}
