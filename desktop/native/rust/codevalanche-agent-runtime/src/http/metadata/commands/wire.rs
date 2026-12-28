//! HTTP projection of the already-discovered catalog. The cache and adapters
//! keep their original values. No command is looked up or run by this writer.
use super::super::service::MetadataResponse;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

trait Wire {
    fn shape() -> Value;
}
impl Wire for String {
    fn shape() -> Value { json!({"type":"string"}) }
}
impl Wire for bool {
    fn shape() -> Value { json!({"type":"boolean"}) }
}
impl<T: Wire> Wire for Option<T> {
    fn shape() -> Value { json!({"anyOf":[T::shape(),{"type":"null"}]}) }
}
impl<T: Wire> Wire for Vec<T> {
    fn shape() -> Value { json!({"type":"array","items":T::shape()}) }
}

macro_rules! record {
    ($name:ident { $($member:ident: $ty:ty => $key:literal,)+ }) => {
        #[derive(Serialize, Deserialize)]
        #[serde(deny_unknown_fields)]
        struct $name { $(#[serde(rename = $key)] $member: $ty,)+ }
        impl Wire for $name {
            fn shape() -> Value {
                json!({"type":"object","additionalProperties":false,
                    "required":[$($key),+],"properties":{ $($key: <$ty>::shape(),)+ }})
            }
        }
    };
}

macro_rules! variants {
    ($name:ident { $($variant:ident),+ }) => {
        #[derive(Serialize, Deserialize)]
        #[serde(untagged)]
        enum $name { $($variant($variant)),+ }
        impl Wire for $name {
            fn shape() -> Value { json!({"anyOf":[$($variant::shape()),+]}) }
        }
    };
}

record!(Identity {
    workspace: String => "workspaceRoot", driver: String => "driverId",
    harness: String => "harnessId", connection: String => "connectionId",
    model: Option<String> => "modelConnectionId", account: Option<String> => "nativeAccountRef",
    requested: Option<String> => "requestedHarnessVersion", runtime: Option<String> => "runtimeVersion",
    fingerprint: Option<String> => "runtimeFingerprint",
});
record!(Origin { kind: String => "kind", source: Option<String> => "source", });
record!(Native { kind: String => "kind", });
record!(Control { kind: String => "kind", target: String => "target", });
record!(Custom { kind: String => "kind", source: String => "sourceId", });
record!(Unsupported { kind: String => "kind", reason: String => "reason", });
variants!(Delivery { Native, Control, Custom, Unsupported });
record!(Command {
    name: String => "name", description: Option<String> => "description",
    provenance: String => "provenance", delivery: Delivery => "delivery",
});
record!(Catalog {
    schema: String => "schema", status: String => "status",
    harness: String => "harnessId", connection: String => "connectionId",
    identity: Identity => "identity", commands: Vec<Command> => "commands",
    observed: Option<String> => "observedAt", limitations: Vec<String> => "limitations",
    provenance: Origin => "provenance",
});
record!(Reason { error: String => "error", });
record!(Issue { code: String => "code", path: Vec<String> => "path", message: String => "message", });
record!(Issues { ok: bool => "ok", error: String => "error", issues: Vec<Issue> => "issues", });
variants!(Refusal { Reason, Issues });

record!(Prompt { kind: String => "kind", text: String => "text", identity: Identity => "identity", });

macro_rules! replies {
    ($($name:ident: $verb:literal $status:literal => $ty:ident,)+) => {
        $(fn $name(body: $ty) -> MetadataResponse {
            MetadataResponse::command_json($status, json!(body))
        })+
        pub fn command_reply_contracts() -> Value {
            json!({ $( (stringify!($name)): {"method":$verb,"status":$status,"body":$ty::shape()},)+ })
        }
    };
}
replies! {
    catalog_ok: "GET" 200 => Catalog,
    query_error: "GET" 400 => Refusal,
    discovery_error: "GET" 503 => Reason,
    prompt_ok: "POST" 200 => Prompt,
    input_error: "POST" 400 => Refusal,
    expansion_error: "POST" 409 => Reason,
}

pub(in crate::http::metadata) fn catalog(value: Value) -> MetadataResponse {
    match serde_json::from_value(value) {
        Ok(body) => catalog_ok(body),
        Err(_) => unavailable("native-command-discovery-unavailable".into()),
    }
}
pub(in crate::http::metadata) fn bad_query(value: Value) -> MetadataResponse {
    query_error(serde_json::from_value(value).unwrap_or_else(|_| Refusal::Reason(Reason {
        error: "exact_harness_workspace_connection_required".into(),
    })))
}
pub(in crate::http::metadata) fn unavailable(error: String) -> MetadataResponse {
    discovery_error(Reason { error })
}

pub(in crate::http::metadata) fn prompt(value: Value) -> MetadataResponse {
    match serde_json::from_value(value) {
        Ok(body) => prompt_ok(body),
        Err(_) => rejected("prompt-expansion-unavailable".into()),
    }
}
pub(in crate::http::metadata) fn bad_input(value: Value) -> MetadataResponse {
    input_error(serde_json::from_value(value).unwrap_or_else(|_| Refusal::Reason(Reason {
        error: "prompt-input-invalid".into(),
    })))
}
pub(in crate::http::metadata) fn rejected(error: String) -> MetadataResponse {
    expansion_error(Reason { error })
}
