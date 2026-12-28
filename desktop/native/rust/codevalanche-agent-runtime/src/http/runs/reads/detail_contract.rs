//! An existing screen-only GET. It does not participate in message-wire negotiation.
use super::super::action_routes::{RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED};
use super::super::query::{
    BAD_DETAIL_JOURNAL, BAD_DETAIL_OFFSET, BAD_DETAIL_SEQ, DETAIL_PAGE_REQUIRED,
    DETAIL_PAGE_UNSUPPORTED, READ_ID_MAX_SCALARS,
};
use super::{
    DETAIL_ENCODING, DETAIL_IDENTITY_MISMATCH, DETAIL_IDENTITY_TOO_LONG, DETAIL_INVALID_LOG,
    DETAIL_MISSING_EVENT, DETAIL_MISSING_RUN, LARGEST, MAX_BYTES, PAGE_VERSION, READ_ATTEMPT_MS,
    READ_SUCCESS,
};
use serde_json::{json, Value};

use super::super::action_reply::{receipt, writers, EventDetail, Field, Flag, Plain, Writer};
use crate::http::{response::AgentResponse, runs::shape};
use serde::{Serialize, Serializer};

// The public Value adapters and HTTP share one writer for each response body.
pub(in crate::http::runs) trait Output: Sized {
    fn send<T: Plain<Route = EventDetail>>(status: u16, body: T) -> Self;
}

impl Output for Value {
    fn send<T: Plain<Route = EventDetail>>(status: u16, body: T) -> Self {
        json!({"status":status,"body":body})
    }
}

impl Output for AgentResponse {
    fn send<T: Plain<Route = EventDetail>>(status: u16, body: T) -> Self {
        Writer::<EventDetail>::send_cached(status, body)
    }
}

pub(in crate::http::runs) struct Version;
impl Serialize for Version {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u8(PAGE_VERSION)
    }
}
impl Field for Version {
    fn schema() -> Value { json!({"const":PAGE_VERSION}) }
}

pub(in crate::http::runs) struct Encoding;
impl Serialize for Encoding {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(DETAIL_ENCODING)
    }
}
impl Field for Encoding {
    fn schema() -> Value { json!({"const":DETAIL_ENCODING}) }
}

// journalLogId was always first when supplied. The two writers preserve the
// order of both shapes without serializing an absent journal as null.
receipt! {
    BoundRef<'a> {
        journal: &'a str => "journalLogId",
        run_id: &'a str => "runId",
        seq: u64 => "seq",
    }
}
receipt! {
    BareRef<'a> {
        run_id: &'a str => "runId",
        seq: u64 => "seq",
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub(in crate::http::runs) enum Reference<'a> {
    Bound(BoundRef<'a>),
    Bare(BareRef<'a>),
}

impl<'a> Reference<'a> {
    pub(super) fn new(run_id: &'a str, seq: u64, journal: Option<&'a str>) -> Self {
        match journal {
            Some(journal) => Self::Bound(BoundRef { journal, run_id, seq }),
            None => Self::Bare(BareRef { run_id, seq }),
        }
    }
}

impl Field for Reference<'_> {
    fn schema() -> Value {
        let mut schema = BoundRef::schema();
        schema["required"] = BareRef::schema()["required"].clone();
        schema
    }
}

receipt! {
    Chunk<'a> {
        version: Version => "v",
        reference: Reference<'a> => "ref",
        offset: u64 => "offset",
        next: usize => "nextOffset",
        total: usize => "totalBytes",
        complete: bool => "complete",
        hash: &'a str => "sha256",
        encoding: Encoding => "encoding",
        chunk: &'a str => "chunk",
    }
}
receipt! {
    Found<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<true> => "ok",
        run_id: &'a str => "runId",
        detail: Chunk<'a> => "detail",
    }
}
receipt! {
    Refused<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<false> => "ok",
        run_id: &'a str => "runId",
        error: &'a str => "error",
    }
}
receipt! {
    QueryRefused<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
    }
}

writers! {
    EventDetail {
        Found: Plain,
        Refused: Plain,
        QueryRefused: Plain,
    }
}

pub(super) fn success<R: Output>(request_id: &str, run_id: &str, detail: Chunk<'_>) -> R {
    R::send(READ_SUCCESS, Found { request_id, ok: Flag::<true>, run_id, detail })
}

pub(super) fn refuse<R: Output>(request_id: &str, run_id: &str, status: u16, error: &str) -> R {
    R::send(status, Refused { request_id, ok: Flag::<false>, run_id, error })
}

pub(in crate::http::runs) fn query_refusal(query: &Value) -> AgentResponse {
    let error = query["error"].as_str().unwrap_or(DETAIL_PAGE_UNSUPPORTED);
    AgentResponse::send(400, QueryRefused { ok: Flag::<false>, error })
}

fn response_properties() -> Value {
    // The existing reader accepts both JSON outcomes, nullable run IDs
    // and additional properties. Each producer still has a closed schema.
    let mut fields = Found::schema()["properties"].clone();
    let failure = Refused::schema();
    fields["ok"] = bool::schema();
    fields["runId"] = json!({"type":[failure["properties"]["runId"]["type"],"null"]});
    fields["error"] = QueryRefused::schema()["properties"]["error"].clone();
    let detail = &mut fields["detail"];
    shape::open(detail);
    shape::open(&mut detail["properties"]["ref"]);
    fields
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": "/api/codevalanche-desktop/agent/runs/{runId}/events/detail",
        "action": "agent.run",
        "querySchema": {
            "type": "object",
            "properties": {
                "pageVersion": {"const": PAGE_VERSION},
                "seq": {"type": "integer", "minimum": 1, "maximum": LARGEST},
                "offset": {"type": "integer", "minimum": 0, "maximum": LARGEST},
                "journalLogId": {"type": "string", "maxLength": READ_ID_MAX_SCALARS}
            },
            "required": ["pageVersion", "seq", "offset"]
        },
        "response": {
            "type": "object",
            "properties": response_properties(),
            "required": ["ok"]
        },
        "policy": {
            "values": {"successStatus": READ_SUCCESS},
            "errors": [DETAIL_PAGE_REQUIRED, DETAIL_PAGE_UNSUPPORTED, BAD_DETAIL_SEQ, BAD_DETAIL_OFFSET,
                BAD_DETAIL_JOURNAL, DETAIL_MISSING_RUN, DETAIL_INVALID_LOG, DETAIL_MISSING_EVENT,
                DETAIL_IDENTITY_MISMATCH, DETAIL_IDENTITY_TOO_LONG, RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED],
            "limits": {
                "id": {"unit": "unicodeScalars", "value": READ_ID_MAX_SCALARS},
                "sequence": {"unit": "sequence", "value": LARGEST},
                "offset": {"unit": "bytes", "value": LARGEST},
                "chunk": {"unit": "bytes", "value": MAX_BYTES}
            },
            "deadlines": {"engine": {"value": null, "unit": "ms"}, "clientAttempt": {"value": READ_ATTEMPT_MS, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(super) fn verify_detail() {
    let op = (operation_contract().export)();
    let projection: Value = serde_json::from_str(include_str!("../../event_detail.json")).unwrap();
    assert_eq!(op, projection);
    let query = super::super::query::detail(&[
        ("pageVersion".to_owned(), PAGE_VERSION.to_string()),
        ("seq".to_owned(), "3".to_owned()),
        ("offset".to_owned(), "1".to_owned()),
        ("journalLogId".to_owned(), "journal".to_owned()),
    ]);
    assert_eq!(query, json!({"ok":true, "seq":3, "offset":1, "journalLogId":"journal"}));
    let response = super::detail_encoded("request", "run", b"event", 3, 1, Some("journal")).unwrap();
    assert_eq!(response["status"], op["policy"]["values"]["successStatus"]);
    let body = &response["body"];
    let detail = &body["detail"];
    let schema = &op["response"]["properties"]["detail"];
    for (fields, actual) in [(&schema["properties"], detail), (&schema["properties"]["ref"]["properties"], &detail["ref"])] {
        let properties = fields.as_object().unwrap();
        assert_eq!(actual.as_object().unwrap().len(), properties.len());
        assert!(properties.keys().all(|key| actual.get(key.as_str()).is_some()));
    }
    assert_eq!(detail["v"], schema["properties"]["v"]["const"]);
    assert_eq!(detail["encoding"], schema["properties"]["encoding"]["const"]);
    assert_eq!(detail["ref"], json!({"runId":"run","seq":3,"journalLogId":"journal"}));
    assert_eq!(detail["offset"], 1);
    assert_eq!(detail["nextOffset"], 5);
    assert_eq!(detail["totalBytes"], 5);
    assert_eq!(detail["complete"], true);
    assert_eq!(detail["chunk"], "dmVudA==");
    let refusal = super::detail_encoded("request", "run", b"event", 3, 5, None).unwrap();
    assert_eq!(refusal["body"]["error"], BAD_DETAIL_OFFSET);
    emission::verify();
}

#[cfg(test)]
mod emission {
    use super::*;
    use super::super::{detail_encoded_as, detail_wire_as, encoded};
    use crate::{http::runs::{action_reply::mutations::verify_message, query}, kernel::WireEvent};
    use base64::Engine;
    use sha2::{Digest, Sha256};

    fn event(journal: bool) -> WireEvent {
        let mut start = json!({"v":1,"seq":1,"runId":"run_1","kind":"run.started",
            "ts":"2026-01-01T00:00:00Z","payloadV":1,"payload":{}});
        if journal {
            start["payload"]["nativeRunBinding"] = json!({"runId":"run_1","journalLogId":"journal"});
        }
        WireEvent::new(start, Default::default())
    }

    fn query_error(pairs: &[(&str, &str)]) -> AgentResponse {
        let pairs = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Vec<_>>();
        let query = query::detail(&pairs);
        assert_eq!(query["ok"], false);
        query_refusal(&query)
    }

    #[test]
    fn export_message_samples() {
        crate::http::runs::action_reply::mutations::export_samples(
            "runs.events.detail", &[samples], 208,
        );
    }

    fn samples() -> Vec<AgentResponse> {
        let send = |events: &[WireEvent], seq, offset, journal: Option<&str>| {
            detail_wire_as::<AgentResponse>("req_1", "run_1", events, seq, offset, journal).unwrap()
        };
        let mut broken = event(false);
        broken.value["seq"] = json!(2);
        vec![
            send(&[event(true)], 1, 1, Some("journal")),
            send(&[event(false)], 1, 0, None),
            send(&[], 1, 0, None),
            send(&[broken], 1, 0, None),
            send(&[event(false)], 2, 0, None),
            send(&[event(false)], 1, 0, Some("other")),
            send(&[event(false)], 1, LARGEST, None),
            // Exercise the guard itself once below, outside the mutation loop.
            refuse("req_1", "run_1", 400, DETAIL_IDENTITY_TOO_LONG),
            query_error(&[]),
            query_error(&[("pageVersion","2")]),
            query_error(&[("pageVersion","1"),("seq","0")]),
            query_error(&[("pageVersion","1"),("seq","1"),("offset","-1")]),
            query_error(&[("pageVersion","1"),("seq","1"),("offset","0"),("journalLogId","")]),
        ]
    }

    fn exact(response: &AgentResponse, status: u16, expected: Value) {
        assert_eq!(response.status, status);
        assert_eq!(response.headers.len(), 2);
        assert_eq!(response.headers["content-type"], "application/json");
        assert_eq!(response.headers["cache-control"], "no-store, max-age=0");
        assert_eq!(response.body.as_slice(), encoded(&expected).as_bytes());
    }

    pub(super) fn verify() {
        let answers = samples();
        assert_eq!(answers.len(), 13);
        for (index, journal, offset) in [(0, true, 1_usize), (1, false, 0)] {
            let raw = event(journal).json_stringify();
            let bytes = raw.as_bytes();
            let reference = if journal {
                json!({"journalLogId":"journal","runId":"run_1","seq":1})
            } else {
                json!({"runId":"run_1","seq":1})
            };
            let expected = json!({"requestId":"req_1","ok":true,"runId":"run_1","detail":{
                "v":1,"ref":reference,"offset":offset,"nextOffset":bytes.len(),"totalBytes":bytes.len(),
                "complete":true,"sha256":format!("{:x}", Sha256::digest(bytes)),"encoding":"base64",
                "chunk":base64::engine::general_purpose::STANDARD.encode(&bytes[offset..])
            }});
            exact(&answers[index], 200, expected.clone());
            let legacy = super::super::detail_wire("req_1", "run_1", &[event(journal)], 1,
                offset as u64, journal.then_some("journal")).unwrap();
            assert_eq!(legacy, json!({"status":200,"body":expected}));
        }
        for (response, (status, error)) in answers[2..8].iter().zip([
            (404, DETAIL_MISSING_RUN), (409, DETAIL_INVALID_LOG), (404, DETAIL_MISSING_EVENT),
            (409, DETAIL_IDENTITY_MISMATCH), (400, BAD_DETAIL_OFFSET), (400, DETAIL_IDENTITY_TOO_LONG),
        ]) {
            exact(response, status, json!({"requestId":"req_1","ok":false,"runId":"run_1","error":error}));
        }
        for (response, error) in answers[8..].iter().zip([
            DETAIL_PAGE_REQUIRED, DETAIL_PAGE_UNSUPPORTED, BAD_DETAIL_SEQ, BAD_DETAIL_OFFSET, BAD_DETAIL_JOURNAL,
        ]) {
            exact(response, 400, json!({"ok":false,"error":error}));
        }
        let oversize = "j".repeat(MAX_BYTES);
        let refused = detail_encoded_as::<AgentResponse>("req_1", "run_1", b"x", 1, 0, Some(&oversize)).unwrap();
        exact(&refused, 400, json!({"requestId":"req_1","ok":false,"runId":"run_1","error":DETAIL_IDENTITY_TOO_LONG}));
        assert_eq!(verify_message("runs.events.detail", samples, 65), 208);
    }

    #[test]
    fn event_detail_mutates_live_receipts_and_preserves_wire_order() {
        verify();
    }

    #[test]
    fn event_detail_budget_keeps_whole_base64_groups_and_exact_offsets() {
        let bytes = vec![b'x'; MAX_BYTES];
        let first = detail_encoded_as::<AgentResponse>("req_1", "run_1", &bytes, 1, 1, None).unwrap();
        assert!(first.body.len() <= MAX_BYTES);
        let value: Value = serde_json::from_slice(&first.body).unwrap();
        let detail = &value["detail"];
        let next = detail["nextOffset"].as_u64().unwrap() as usize;
        assert!(next > 1 && next < bytes.len());
        assert_eq!(detail["complete"], false);
        assert_eq!(detail["totalBytes"], bytes.len());
        assert_eq!((next - 1) % 3, 0);
        let mut budget = value.clone();
        for field in ["offset", "nextOffset", "totalBytes"] {
            budget["detail"][field] = json!(LARGEST);
        }
        budget["detail"]["chunk"] = json!("");
        assert_eq!(next - 1, (MAX_BYTES - encoded(&budget).len()) / 4 * 3);
        let last = detail_encoded_as::<AgentResponse>("req_1", "run_1", &bytes, 1, next as u64, None).unwrap();
        assert!(last.body.len() <= MAX_BYTES);
        let tail: Value = serde_json::from_slice(&last.body).unwrap();
        assert_eq!(tail["detail"]["offset"], next);
        assert_eq!(tail["detail"]["nextOffset"], bytes.len());
        assert_eq!(tail["detail"]["complete"], true);
        assert_eq!(tail["detail"]["sha256"], detail["sha256"]);
        let decode = |row: &Value| base64::engine::general_purpose::STANDARD
            .decode(row["chunk"].as_str().unwrap()).unwrap();
        assert_eq!([decode(detail), decode(&tail["detail"])].concat(), bytes[1..]);
    }
}
