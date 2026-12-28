//! Typed response emission and single-source contract derivation for `runs.running`.
//!
//! One typed declaration drives both the live JSON writer and the schema exported
//! by `operation_contract`. Individual elements of `runs` remain explicitly opaque
//! JSON row values produced by `history_running` and `automation_origins`; this
//! contract covers the `runs` array container, never the internal shape of row objects.
use super::{raw_json, NO_STORE, RUNNING_PATH};
use super::super::{
    action_reply::{Field, Flag},
    service::reply,
    shape,
};
use crate::{http::response::AgentResponse, projection::js_trim};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};

#[cfg(test)]
#[path = "running_contract/mutations_tests.rs"]
mod mutations;

pub(super) const UNCHANGED: u16 = 304;

pub(super) struct TimestampMs(pub(super) i64);

impl Serialize for TimestampMs {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_i64(self.0)
    }
}

impl Field for TimestampMs {
    fn schema() -> Value {
        json!({"type": "integer"})
    }
}

pub(super) struct Count(pub(super) u64);

impl Serialize for Count {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u64(self.0)
    }
}

impl Field for Count {
    fn schema() -> Value {
        json!({"type": "integer", "minimum": 0})
    }
}

/// Explicitly opaque `runs` row array.
///
/// Row entries are generic `Value` objects assembled by `history_running` and
/// `automation_origins` (and may carry legacy UTF-16 shadow handles). This wrapper
/// enforces only that the wire member is a JSON array (`items: {}`), without
/// claiming internal schema coverage over individual row objects.
pub(super) struct OpaqueRunningRows<'a>(pub(super) &'a [Value]);

impl Serialize for OpaqueRunningRows<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(serializer)
    }
}

impl Field for OpaqueRunningRows<'_> {
    fn schema() -> Value {
        json!({"type": "array", "items": {}})
    }
}

#[cfg(test)]
fn wrong_type_for<T: Field>() -> Value {
    if T::schema()["type"] == "string" {
        json!(17_i32)
    } else {
        json!("wrong_type")
    }
}

// Single emission seam for every typed member write, mirroring `action_reply::member`.
fn member<M: SerializeMap, T: Field>(
    map: &mut M,
    key: &'static str,
    value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match mutations::writing(key) {
        Some(mutations::Fault::Rename) => return map.serialize_entry("_unexpected", value),
        Some(mutations::Fault::Omit) => return Ok(()),
        Some(mutations::Fault::WrongType) => {
            let wrong = wrong_type_for::<T>();
            return map.serialize_entry(key, &wrong);
        }
        None => {}
    }
    map.serialize_entry(key, value)
}

macro_rules! running_object {
    ($name:ident $(<$lt:lifetime>)? { $($field:ident: $ty:ty => $key:literal,)+ }) => {
        pub(super) struct $name $(<$lt>)? {
            $(pub(super) $field: $ty,)+
        }

        impl $(<$lt>)? Serialize for $name $(<$lt>)? {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                $(member(&mut map, $key, &self.$field)?;)+
                map.end()
            }
        }

        impl $(<$lt>)? Field for $name $(<$lt>)? {
            fn schema() -> Value {
                json!({
                    "type": "object",
                    "properties": { $($key: <$ty as Field>::schema()),+ },
                    "required": [$($key),+],
                    "additionalProperties": false
                })
            }
        }
    };
}

running_object! {
    RunningCounts {
        live: Count => "live",
        stale: Count => "stale",
    }
}

running_object! {
    RunningScanned {
        runs: Count => "runs",
        replayed: Count => "replayed",
    }
}

running_object! {
    RunningReply<'a> {
        ok: Flag<true> => "ok",
        server_now_ms: TimestampMs => "serverNowMs",
        stale_after_ms: TimestampMs => "staleAfterMs",
        runs: OpaqueRunningRows<'a> => "runs",
        counts: RunningCounts => "counts",
        scanned: RunningScanned => "scanned",
    }
}

running_object! {
    RunningFailure<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        runs: OpaqueRunningRows<'a> => "runs",
    }
}

fn encode_reply<T: Field>(body: &T) -> Value {
    #[cfg(test)]
    mutations::record_shape::<T>();
    json!(body)
}

pub(super) fn running_payload(
    server_now_ms: i64,
    stale_after_ms: i64,
    runs: &[Value],
    live: usize,
    stale: usize,
    scanned_runs: u64,
    scanned_replayed: u64,
) -> Value {
    let body = RunningReply {
        ok: Flag::<true>,
        server_now_ms: TimestampMs(server_now_ms),
        stale_after_ms: TimestampMs(stale_after_ms),
        runs: OpaqueRunningRows(runs),
        counts: RunningCounts {
            live: Count(live as u64),
            stale: Count(stale as u64),
        },
        scanned: RunningScanned {
            runs: Count(scanned_runs),
            replayed: Count(scanned_replayed),
        },
    };
    encode_reply(&body)
}

pub(super) fn respond_running(
    payload: &Value,
    etag: &str,
    if_none_match: Option<&str>,
    stringify: impl FnOnce(&Value) -> String,
) -> AgentResponse {
    let presented = if_none_match.map(js_trim).unwrap_or("");
    let unchanged = !presented.is_empty() && presented == etag;
    let headers = [("cache-control", NO_STORE), ("etag", etag)];
    let response = if unchanged {
        let mut response = raw_json(UNCHANGED, String::new(), &headers);
        response.headers.remove("content-type");
        response
    } else {
        raw_json(200, stringify(payload), &headers)
    };
    #[cfg(test)]
    let response = mutations::after_respond(response, unchanged);
    response
}

pub(super) fn respond_running_failure(error: &str) -> AgentResponse {
    let body = encode_reply(&RunningFailure {
        ok: Flag::<false>,
        error,
        runs: OpaqueRunningRows(&[]),
    });
    let response = reply(500, body, true);
    #[cfg(test)]
    let response = mutations::after_failure(response);
    response
}

// Derive the legacy public response projection directly from `RunningReply` and
// `RunningFailure` without repeating any field name or type literal.
fn wire_response_parts() -> (Value, Value, Value) {
    let success = RunningReply::schema();
    let failure = RunningFailure::schema();
    let shared = shape::required(&failure);
    let mut required = shape::required(&success);
    required.retain(|key| shared.contains(key));
    let mut properties = serde_json::Map::new();
    for name in required.iter().filter_map(Value::as_str) {
        let field = &success["properties"][name];
        let projected = if field["const"].is_boolean() {
            bool::schema()
        } else {
            field.clone()
        };
        properties.insert(name.to_owned(), projected);
    }
    for (name, field) in shape::fields(&failure) {
        if !properties.contains_key(name) {
            properties.insert(name.clone(), field.clone());
        }
    }
    (success["type"].clone(), Value::Object(properties), Value::Array(required))
}

fn wire_response_type() -> Value {
    wire_response_parts().0
}

fn wire_response_properties() -> Value {
    wire_response_parts().1
}

fn wire_response_required() -> Value {
    wire_response_parts().2
}

fn response_schema() -> Value {
    let success = RunningReply::schema();
    let failure = RunningFailure::schema();
    let (kind, mut properties, required) = wire_response_parts();
    for (name, field) in shape::fields(&success) {
        if properties.get(name).is_none() {
            properties[name] = field.clone();
        }
    }
    json!({
        "type": kind,
        "properties": properties,
        "required": required,
        "oneOf": [success, failure]
    })
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": RUNNING_PATH,
        "action": "agent.run",
        "response": {
            "type": wire_response_type(),
            "properties": wire_response_properties(),
            "required": wire_response_required()
        },
        "policy": {
            "response": {"envelope": (response_schema())},
            "unchanged": UNCHANGED,
            "errors": ["invalid_agent_protocol_response"],
            "limits": {"rows": {"value": null, "unit": "runs"}},
            "deadlines": {"engine": {"value": null, "unit": "ms"}, "clientAttempt": {"value": 15000, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_running() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    let policy = op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.running"]);
    assert_eq!(policy["unchanged"], json!(UNCHANGED));
    assert_eq!(UNCHANGED, 304);
    mutations::verify();
}
