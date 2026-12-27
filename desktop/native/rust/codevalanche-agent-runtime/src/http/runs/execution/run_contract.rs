use super::super::{
    action_reply::{receipt, state_schema, Field, Flag, Plain, Projected, Receipt, Writer},
    edge::INVALID_REQUEST_BODY,
    service::RUN_SCHEMA,
    shape,
};
use super::{FINISH_ACTION, FINISH_DEFAULT, RETIRED_CODE, RETIRED_MESSAGE};
use crate::{http::response::AgentResponse, kernel::WireProjection, AgentResult};
use serde_json::{json, Value};

pub(in crate::http) enum Execute {}
type Reply = Writer<Execute>;

const COMPLETION: u16 = 200;
const MISSING: u16 = 404;
const RETIRED: u16 = 409;
const THROWN: u16 = 500;

macro_rules! fixed_text {
    ($name:ident, $text:expr) => {
        pub(super) struct $name;
        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str($text)
            }
        }
        impl Field for $name {
            fn schema() -> Value {
                json!({"const":$text})
            }
        }
    };
}

fixed_text!(NotFound, "run_not_found");
fixed_text!(RetiredCode, RETIRED_CODE);
fixed_text!(RetiredMessage, RETIRED_MESSAGE);

receipt! { Finished<'a> {
    request_id: &'a str => "requestId",
    ok: Flag<true> => "ok",
    run_id: &'a str => "runId",
} }
receipt! { Refused<'a> {
    request_id: &'a str => "requestId",
    ok: Flag<false> => "ok",
    run_id: &'a str => "runId",
    error: &'a str => "error",
} }
receipt! { Missing<'a> {
    ok: Flag<false> => "ok",
    run_id: &'a str => "runId",
    error: NotFound => "error",
} }
receipt! { Retired<'a> {
    ok: Flag<false> => "ok",
    run_id: &'a str => "runId",
    code: RetiredCode => "code",
    error: RetiredMessage => "error",
} }
receipt! { Thrown<'a> {
    ok: Flag<false> => "ok",
    error: &'a str => "error",
} }

impl Receipt for Finished<'_> { type Route = Execute; }
impl Projected for Finished<'_> {}
impl Receipt for Refused<'_> { type Route = Execute; }
impl Plain for Refused<'_> {}
impl Receipt for Missing<'_> { type Route = Execute; }
impl Plain for Missing<'_> {}
impl Receipt for Retired<'_> { type Route = Execute; }
impl Plain for Retired<'_> {}
impl Receipt for Thrown<'_> { type Route = Execute; }
impl Plain for Thrown<'_> {}

pub(super) fn finished(request_id: &str, run_id: &str, state: &WireProjection) -> AgentResult<AgentResponse> {
    Reply::send_state(COMPLETION, Finished { request_id, ok: Flag, run_id }, Some(state))
}

pub(super) fn refused(request_id: &str, run_id: &str, error: &str) -> AgentResponse {
    Reply::send(COMPLETION, Refused { request_id, ok: Flag, run_id, error })
}

pub(super) fn missing(run_id: &str) -> AgentResponse {
    Reply::send(MISSING, Missing { ok: Flag, run_id, error: NotFound })
}

pub(super) fn retired(run_id: &str) -> AgentResponse {
    Reply::send(RETIRED, Retired { ok: Flag, run_id, code: RetiredCode, error: RetiredMessage })
}

pub(super) fn thrown(error: &str) -> AgentResponse {
    Reply::send(THROWN, Thrown { ok: Flag, error })
}

// Direct writes only, before the shared journal check. The shared completion
// composer and older adapters still use the revision-2 API response type.
fn response_schema() -> Value {
    let mut finished = Finished::schema();
    finished["properties"]["state"] = state_schema();
    shape::require(&mut finished, "state");
    json!({
        "finished":{"status":COMPLETION,"body":finished},
        "refused":{"status":COMPLETION,"body":Refused::schema()},
        "missing":{"status":MISSING,"body":Missing::schema()},
        "retired":{"status":RETIRED,"body":Retired::schema()},
        "thrown":{"status":THROWN,"body":Thrown::schema()}
    })
}

const REASON_MAX: usize = 4096;
pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method":"POST", "path":"/api/codevalanche-desktop/agent/runs/{runId}/run", "action":"agent.run",
        "nativeSchema":RUN_SCHEMA,
        "request":{
            "$schema":"https://json-schema.org/draft/2020-12/schema","type":"object",
            "properties":{
                "id":{"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "timestamp":{"anyOf":[{"type":"string","maxLength":128},{"type":"null"}]},
                "action":{"anyOf":[{"type":"string","maxLength":64},{"type":"null"}]},
                "reason":{"anyOf":[{"type":"string","maxLength":REASON_MAX},{"type":"null"}]}
            },
            "additionalProperties":{}
        },
        "studio":{},
        "response":{"$type":"CodevalancheAgentApiResponse"},
        "browser":{"params":{"runId":"id"},"payload":{"id":"json","timestamp":"json","action":"json","reason":"json","result":"json"},
            "requiredPayload":[],"query":[],"kind":"http"},
        "policy":{
            "response":{"direct":(response_schema()),"quotaCheckpoint":{
                "type":"object",
                "properties":{
                    "checkpointId":{"type":"string","pattern":"^csq_[0-9a-f]{40}$"},
                    "status":{"enum":["paused_quota","claimed","started","resumed","completed","ambiguous","cancelled"]},
                    "provider":{"type":"string","minLength":1},
                    "modelId":{"type":"string","minLength":1},
                    "authRoute":{"type":"string","minLength":1},
                    "resetAt":{"type":["string","null"],"format":"date-time"},
                    "rateLimitType":{"type":["string","null"]},
                    "resumePolicy":{"enum":["redispatch_same_request","continue_exact_inflight","user_review_required"]},
                    "physicalAttemptCount":{"type":"integer","minimum":1}
                },
                "required":["checkpointId","status","provider","modelId","authRoute","resetAt","rateLimitType","resumePolicy","physicalAttemptCount"]
            }},
            "errors":[INVALID_REQUEST_BODY],
            "limits":{"reason":{"value":REASON_MAX,"unit":"unicodeScalars"}},
            "values":{"successStatus":COMPLETION,"finish":FINISH_ACTION,"defaultReason":FINISH_DEFAULT},
            "deadlines":{"engine":{"value":null,"unit":"ms"},"clientAttempt":{"value":null,"unit":"ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_run() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.execute"]);
    assert_eq!(op["request"], schemas[RUN_SCHEMA]);
    tests::direct_replies_match_export();
    let query = |length| super::super::edge::schema(RUN_SCHEMA, &json!({
        "action":FINISH_ACTION,"reason":"😀".repeat(length)
    }), INVALID_REQUEST_BODY, None, &[]);
    assert_eq!(query(REASON_MAX)["ok"], true);
    assert_eq!(query(REASON_MAX + 1)["ok"], false);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::runs::{action_reply::mutations::verify_message, probe_plain};
    use codevalanche_projects::studio::history::parse_schema;

    #[test]
    fn export_message_samples() {
        crate::http::runs::action_reply::mutations::export_samples(
            "runs.execute", &[success, failures], 53,
        );
    }

    fn failures() -> Vec<AgentResponse> {
        vec![
            refused("req_1", "run_1", "owner refused"),
            missing("run_1"),
            retired("run_1"),
            thrown("execution failed"),
        ]
    }

    fn success() -> Vec<AgentResponse> {
        let mut state = WireProjection::empty();
        state.state = json!({"runId":"run_1","status":"finished"}).into();
        vec![finished("req_1", "run_1", &state).unwrap()]
    }

    fn check(row: &AgentResponse, branch: &Value, status: u16, expected: Value) {
        let old = AgentResponse::json(status, &expected);
        assert_eq!(row.status, old.status);
        assert_eq!(row.headers.len(), 1);
        assert_eq!(row.headers["content-type"], "application/json");
        assert_eq!(row.body, old.body);
        assert_eq!(branch["status"], status);
        assert!(parse_schema(&branch["body"], &expected).is_ok());
    }

    #[test]
    pub(super) fn direct_replies_match_export() {
        let op = (operation_contract().export)();
        let direct = &op["policy"]["response"]["direct"];
        assert_eq!(direct.as_object().unwrap().len(), 5);
        let (rows, shapes, _) = probe_plain(failures, None);
        for (i, name) in ["refused", "missing", "retired", "thrown"].iter().enumerate() {
            assert_eq!(shapes[i], direct[*name]["body"]);
        }
        check(&rows[0], &direct["refused"], 200,
            json!({"requestId":"req_1","ok":false,"runId":"run_1","error":"owner refused"}));
        check(&rows[1], &direct["missing"], 404,
            json!({"ok":false,"runId":"run_1","error":"run_not_found"}));
        check(&rows[2], &direct["retired"], 409,
            json!({"ok":false,"runId":"run_1","code":"codevalanche_internal_loop_run_retired",
                "error":RETIRED_MESSAGE}));
        check(&rows[3], &direct["thrown"], 500, json!({"ok":false,"error":"execution failed"}));
        assert_eq!(verify_message("runs.execute", failures, 13), 43);

        // send_state appends the projection outside SerializeMap. Check the
        // complete response against the exported branch, including that tail.
        let branch = &direct["finished"];
        let (original, shapes, keys) = probe_plain(success, None);
        assert_eq!(keys, [(0, "requestId"), (0, "ok"), (0, "runId")]);
        check(&original[0], branch, 200, json!({"requestId":"req_1","ok":true,"runId":"run_1",
            "state":{"runId":"run_1","status":"finished"}}));
        // Older adapters may omit the projection. A native success cannot.
        let legacy = json!({"requestId":"req_1","ok":true,"runId":"run_1"});
        assert!(parse_schema(&shapes[0], &legacy).is_ok());
        assert!(parse_schema(&branch["body"], &legacy).is_err());
        let mut count = 0;
        for mode in 0..=3 {
            let writes = if mode == 3 { 1 } else { keys.len() };
            for index in 0..writes {
                let (changed, probe, _) = probe_plain(success, Some((index, mode)));
                assert_eq!(probe, shapes);
                let row = &changed[0];
                assert_eq!(row.headers, original[0].headers);
                if mode == 3 {
                    assert_eq!(row.body, original[0].body);
                    assert_ne!(branch["status"], row.status);
                } else {
                    assert_eq!(row.status, original[0].status);
                    let body: Value = serde_json::from_slice(&row.body).unwrap();
                    assert_ne!(row.body, original[0].body);
                    assert!(parse_schema(&branch["body"], &body).is_err(), "{index}/{mode}");
                }
                count += 1;
            }
        }
        assert_eq!(count, 10);
    }

    #[test]
    fn exact_legacy_state_survives_fragment_marker_collision() {
        let mut state = WireProjection::empty();
        state.state = json!({"runId":"run_1","status":"completed","tail":"legacy_tail"}).into();
        std::sync::Arc::make_mut(&mut state.shadows).insert("legacy_tail".into(), vec![0xd800]);
        let row = finished("__fn3_http_fragment_0_0__", "run_1", &state).unwrap();
        assert_eq!(row.status, 200);
        assert_eq!(row.headers, AgentResponse::json(200, &Value::Null).headers);
        let expected = concat!(
            r#"{"requestId":"__fn3_http_fragment_0_0__","ok":true,"runId":"run_1","#,
            r#""state":{"runId":"run_1","status":"completed","tail":"\ud800"}}"#,
        );
        assert_eq!(row.body.as_slice(), expected.as_bytes());
    }
}
