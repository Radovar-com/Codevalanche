use crate::workspace::http::prompt_queue::{
    ATTEMPT_MS, EDIT_SCALARS, ID, INVALID_INTENT, LEGACY_ROWS, PATH, RESUME_ID, SEQUENCE, SHORT_ID,
};
use crate::http::runs::shape;
use serde_json::{json, Value};

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "POST", "path": PATH, "action": "workspace.edit",
        "request": {
            "type": "object",
            "properties": {
                "kind": {"enum":["pause","clear","resume","enqueue","edit","begin_edit","save_edit","cancel_edit","remove","promote","retry","move","claim","renew_claim","start_claim","release_claim","complete_claim","rebind_claim","cancel_conversation","import_legacy"]},
                "conversationId": {"type":"string"},
                "expectedGeneration": {"type":"string"},
                "idempotencyKey": {"type":"string"},
                "onlyIfPausedFor": {"type":"string"},
                "rowId": {"type":"string"},
                "claimantId": {"type":"string"},
                "claimId": {"type":"string"},
                "serverRunId": {"type":"string"},
                "serverRunKind": {"type":"string"},
                "pausedRunId": {"type":"string"},
                "resumeAttemptId": {"type":"string"},
                "previousServerRunId": {"type":"string"},
                "expectedSequence": {"type":"integer"},
                "targetIndex": {"type":"integer"},
                "expectedRowRevision": {"type":"integer"},
                "priority": {},
                "payload": {},
                "rows": {"type":"array","items":{}}
            },
            "additionalProperties": false
        },
        "studio": {"required": ["kind", "conversationId", "expectedGeneration", "idempotencyKey"]},
        "policy": {
            "response": (response_schema()),
            "errors": [INVALID_INTENT],
            "fields": {
                "pause": [],
                "clear": [],
                "resume": ["onlyIfPausedFor"],
                "enqueue": ["priority","payload"],
                "edit": ["rowId","expectedRowRevision","payload"],
                "save_edit": ["rowId","expectedRowRevision","payload"],
                "begin_edit": ["rowId","expectedRowRevision"],
                "cancel_edit": ["rowId","expectedRowRevision"],
                "remove": ["rowId","expectedRowRevision"],
                "promote": ["rowId"],
                "retry": ["rowId"],
                "move": ["rowId","targetIndex"],
                "claim": ["claimantId","claimId","rowId"],
                "renew_claim": ["claimantId","claimId","rowId"],
                "start_claim": ["claimantId","claimId","rowId","serverRunId","serverRunKind"],
                "release_claim": ["claimantId","claimId","rowId","serverRunId"],
                "complete_claim": ["claimantId","claimId","rowId","serverRunId"],
                "rebind_claim": ["claimantId","claimId","rowId","pausedRunId","previousServerRunId","resumeAttemptId","serverRunId","serverRunKind"],
                "cancel_conversation": ["serverRunId","serverRunKind"],
                "import_legacy": ["rows"]
            },
            "limits": {
                "shortId": {"value": SHORT_ID, "unit": "unicodeScalars"},
                "resumeId": {"value": RESUME_ID, "unit": "unicodeScalars"},
                "id": {"value": ID, "unit": "unicodeScalars"},
                "sequence": {"value": SEQUENCE, "unit": "integer"},
                "saveEdit": {"value": EDIT_SCALARS, "unit": "unicodeScalars"},
                "legacyRows": {"value": LEGACY_ROWS, "unit": "rows"}
            },
            "deadlines": {"engine": {"value": null, "unit": "ms"}, "clientAttempt": {"value": ATTEMPT_MS, "unit": "ms"}},
            "values": {"successStatus": SUCCESS}
        }
    })
}

use super::super::action_reply::{receipt, Field, Flag, Plain, Receipt, Writer};
use super::read::Snapshot;
use codevalanche_projects::http::NativeResponse;

pub(in crate::http) enum Intent {}
pub(crate) const SUCCESS: u16 = 200;

#[derive(serde::Serialize)]
#[serde(transparent)]
pub(in crate::http) struct Disposition<'a>(&'a Value);
impl Field for Disposition<'_> {
    fn schema() -> Value { json!({"type":"object"}) }
}

receipt! { Applied<'a> {
    ok: Flag<true> => "ok",
    snapshot: Snapshot<'a> => "snapshot",
    optional { disposition: Disposition<'a> => "disposition", }
} }
receipt! { Refused<'a> {
    ok: Flag<false> => "ok",
    reason: &'a str => "reason",
} }
impl Receipt for Applied<'_> { type Route = Intent; }
impl Plain for Applied<'_> {}
impl Receipt for Refused<'_> { type Route = Intent; }
impl Plain for Refused<'_> {}

// The common workspace dispatcher can also return an error with extra details.
fn response_schema() -> Value {
    let mut shape = Applied::schema();
    let refused = Refused::schema();
    let required = shape::required(&shape);
    let ok = required.first().and_then(Value::as_str).unwrap_or_default();
    shape["required"] = json!([ok]);
    shape["properties"][ok] = bool::schema();
    for (name, field) in shape::fields(&refused) {
        if name != ok { shape["properties"][name] = field.clone(); }
    }
    shape["properties"]["error"] = <&str>::schema();
    shape::open(&mut shape);
    shape
}

pub(crate) fn applied(snapshot: &Value, disposition: Option<&Value>) -> (u16, Value) {
    Writer::<Intent>::metadata(SUCCESS, Applied {
        ok: Flag, snapshot: Snapshot(snapshot), disposition: disposition.map(Disposition),
    })
}

pub(crate) fn refused(status: u16, reason: &str) -> NativeResponse {
    let (status, body) = Writer::<Intent>::metadata(status, Refused { ok: Flag, reason });
    NativeResponse::json(status, body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{response::AgentResponse, runs::action_reply::mutations::verify_message};

    fn samples() -> Vec<AgentResponse> {
        let state = json!({"sequence":8,"rows":[]});
        let answer = |d: Option<&Value>| {
            let (status, body) = applied(&state, d);
            NativeResponse::json(status, body).into()
        };
        vec![answer(None), answer(Some(&json!({"kind":"claim_settled_unknown"}))),
             refused(409, "stale_sequence").into(), refused(422, "invalid_payload").into()]
    }

    #[test]
    fn intent_receipts() {
        let rows = samples();
        let body = |i: usize| serde_json::from_slice::<Value>(&rows[i].body).unwrap();
        assert_eq!(body(0), json!({"ok":true,"snapshot":{"sequence":8,"rows":[]}}));
        assert_eq!(body(1)["snapshot"], body(0)["snapshot"]);
        assert_eq!(body(1)["disposition"], json!({"kind":"claim_settled_unknown"}));
        assert_eq!(body(2), json!({"ok":false,"reason":"stale_sequence"}));
        assert_eq!(body(3), json!({"ok":false,"reason":"invalid_payload"}));
        for (row, status) in rows.iter().zip([200,200,409,422]) {
            assert_eq!(row.status, status);
            assert_eq!(row.headers, NativeResponse::json(status, Value::Null).headers);
        }
        assert_eq!(verify_message("promptQueue.intent", samples, 9), 31);
    }
}
