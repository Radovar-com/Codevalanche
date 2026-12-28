//! The interrupted run's read is independent of the POST decision.
//! Keep transport projection and local wait policy separate on the wire.
use super::super::{
    action_reply::{receipt, writers, Field, Flag, RecoveryState, Writer},
    action_routes::{RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED},
    query::{READ_ID_DELETE, READ_ID_FIRST_PRINTABLE, READ_ID_MAX_SCALARS},
};
use super::{DECISIONS, OUTCOME_UNKNOWN};
use crate::http::{routes::{listed_path, ROUTES}, response::AgentResponse, runs::shape};
use serde_json::{json, Value};

pub(super) const RECOVERY_OK: u16 = 200;
const READ_METHOD: &str = "GET";
const READ_PATH: &str = listed_path(ROUTES, "/runs/[runId]/recover");
pub(in crate::http::runs) const KEY: (&str, &str) = (READ_METHOD, READ_PATH);

#[derive(serde::Serialize)]
#[serde(transparent)]
pub(in crate::http::runs) struct Choices<'a>(&'a [&'static str]);

impl Field for Choices<'_> {
    fn schema() -> Value {
        json!({"type":"array","items":{"enum":DECISIONS}})
    }
}

pub(in crate::http::runs) struct OutcomeUnknown;

impl serde::Serialize for OutcomeUnknown {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(OUTCOME_UNKNOWN)
    }
}

impl Field for &OutcomeUnknown {
    fn schema() -> Value {
        json!({"const":OUTCOME_UNKNOWN})
    }
}

receipt! {
    Available<'a> {
        ok: Flag<true> => "ok",
        outcome_unknown: bool => "outcomeUnknown",
        choices: Choices<'a> => "choices",
    }
}

receipt! {
    Unavailable<'a> {
        ok: Flag<false> => "ok",
        error: &'a OutcomeUnknown => "error",
    }
}

type Reply = Writer<RecoveryState>;
writers! { RecoveryState {
    Available: Plain,
    Unavailable: Plain,
} }

pub(super) fn success(unknown: bool, choices: Vec<&'static str>) -> AgentResponse {
    Reply::send(RECOVERY_OK, Available {
        ok: Flag::<true>,
        outcome_unknown: unknown,
        choices: Choices(&choices),
    })
}

pub(super) fn unavailable() -> AgentResponse {
    Reply::send(503, Unavailable { ok: Flag::<false>, error: &OutcomeUnknown })
}

// The open reader also sees common run refusals. Keep only the shared
// requirements and generalize the literal flags and error code on this side.
fn response_schema() -> Value {
    let available = Available::schema();
    let unavailable = Unavailable::schema();
    let mut fields = available["properties"].clone();
    for (name, field) in shape::fields(&unavailable) {
        fields[name] = match field.get("const") {
            Some(Value::Bool(_)) => bool::schema(),
            Some(Value::String(_)) => <&str as Field>::schema(),
            _ => field.clone(),
        };
    }
    let shared = shape::required(&unavailable);
    let mut required = shape::required(&available);
    required.retain(|name| shared.contains(name));
    json!({"type":available["type"], "properties":fields, "required":required})
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": READ_METHOD,
        "path": READ_PATH,
        "action": "agent.run",
        "response": (response_schema()),
        "browser": {"params": {"runId": "id"}, "payload": null, "requiredPayload": [], "query": [], "kind": "http"},
        "policy": {
            "request": {"type": "object", "properties": {"runId": {"type": "string", "minLength": 1, "maxLength": READ_ID_MAX_SCALARS}}, "required": ["runId"]},
            "errors": [RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED, OUTCOME_UNKNOWN],
            "values": {"successStatus": RECOVERY_OK},
            "controlCharacters": {"firstPrintable": READ_ID_FIRST_PRINTABLE, "delete": READ_ID_DELETE},
            "limits": {"runId": {"value": READ_ID_MAX_SCALARS, "unit": "unicodeScalars"}},
            "deadlines": {
                "engine": {"value": null, "unit": "ms"},
                "clientAttempt": {"value": 60000, "unit": "ms"},
                "poll": {"value": 5000, "unit": "ms"}
            }
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn emission_samples() -> Vec<AgentResponse> {
    use crate::runtime::recovery::choices;
    let interrupted = json!({
        "status":"interrupted",
        "recovery":{"uncertainToolCallId":"call"},
        "workspace":{"rootRef":"local:fixture"},
        "toolCalls":[{
            "toolCallId":"call","capabilityId":"external_agent.run","providerId":"external-agent",
            "input":{"prompt":"fixture","selectedModelId":"fixture"}
        }]
    });
    let offered = choices(&interrupted, &[]);
    assert_eq!(offered.as_slice(), DECISIONS.as_slice());
    vec![success(true, offered), success(false, vec![]), unavailable()]
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_read() {
    use crate::http::runs::action_reply::mutations::verify_message;
    use codevalanche_projects::studio::history::parse_schema;

    let contract: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    let policy = op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(policy["limits"]["runId"]["value"], READ_ID_MAX_SCALARS);
    assert_eq!(policy["errors"][2], OUTCOME_UNKNOWN);
    op["path"] = json!(READ_PATH.replace("[runId]", "{runId}"));
    assert_eq!(op, contract["operations"]["runs.recoveryState"]);
    assert_eq!(
        op["response"].to_string(),
        contract["operations"]["runs.recoveryState"]["response"].to_string()
    );
    let samples = emission_samples();
    let cases = [
        (200, Available::schema(), r#"{"ok":true,"outcomeUnknown":true,"choices":["continue","verify","repeat","stop"]}"#),
        (200, Available::schema(), r#"{"ok":true,"outcomeUnknown":false,"choices":[]}"#),
        (503, Unavailable::schema(), r#"{"ok":false,"error":"recovery_outcome_unknown"}"#),
    ];
    assert_eq!(samples.len(), cases.len());
    for (sample, (status, shape, expected)) in samples.iter().zip(cases) {
        assert_eq!(sample.status, status);
        assert_eq!(sample.headers.len(), 1);
        assert_eq!(sample.headers["content-type"], "application/json");
        assert_eq!(sample.body.as_slice(), expected.as_bytes());
        let body: Value = serde_json::from_slice(&sample.body).unwrap();
        assert_eq!(parse_schema(&shape, &body).unwrap(), body);
        assert_eq!(parse_schema(&op["response"], &body).unwrap(), body);
    }
    assert_eq!(verify_message("runs.recoveryState", emission_samples, 8), 27);
}

#[test]
fn recovery_read_rejects_mutations_in_live_writers() {
    verify_read();
}

#[test]
fn recovery_read_preserves_choice_order_and_distinguishes_common_refusals() {
    use codevalanche_projects::studio::history::parse_schema;
    let late = success(true, vec!["stop", "verify"]);
    assert_eq!(late.body.as_slice(), br#"{"ok":true,"outcomeUnknown":true,"choices":["stop","verify"]}"#);
    let known = Available::schema();
    let rejected = Unavailable::schema();
    let reader = response_schema();
    for code in [RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED] {
        let common = json!({"ok":false,"error":code});
        assert_eq!(parse_schema(&reader, &common).unwrap(), common);
        assert!(parse_schema(&rejected, &common).is_err());
    }
    let old = json!({"ok":true});
    assert_eq!(parse_schema(&reader, &old).unwrap(), old);
    assert!(parse_schema(&known, &old).is_err());
    assert!(parse_schema(&known, &json!({"ok":true,"outcomeUnknown":false,"choices":["other"]})).is_err());
}

#[cfg(test)]
#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.recoveryState", &[emission_samples], 27,
    );
}
