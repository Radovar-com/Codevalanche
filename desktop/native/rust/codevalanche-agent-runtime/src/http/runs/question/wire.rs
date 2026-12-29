//! The desktop request projection and the narrower answer sent to the run owner.
use super::forms;
use codevalanche_agent_control::questions::{ANSWER_INVALID, MISSING_ANSWERS, MISSING_REQUEST};
use crate::http::runs::{action_reply::{receipt, state_schema, writers, Field, Flag}, shape};
use crate::projection::{js_string, truthy};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) const MAX_ID_SCALARS: usize = 512;
pub(super) const MCP_INPUT_UNIT: &str = "unicodeScalars";

trait InputField: DeserializeOwned {
    fn schema() -> Value;
}

impl InputField for String {
    fn schema() -> Value {
        json!({"type": "string"})
    }
}

impl InputField for i64 {
    fn schema() -> Value {
        json!({"type": "integer"})
    }
}

impl<T: InputField> InputField for Vec<T> {
    fn schema() -> Value {
        json!({"type": "array", "items": T::schema()})
    }
}

impl<T: InputField> InputField for Option<T> {
    fn schema() -> Value {
        T::schema()
    }
}

impl<V: InputField> InputField for BTreeMap<String, V> {
    fn schema() -> Value {
        json!({"type": "object", "additionalProperties": V::schema()})
    }
}

// Preserve historical absent, null, and non-string envelope IDs while enforcing
// the exported Unicode scalar bound during deserialization.
#[derive(Default, Serialize)]
#[serde(transparent)]
struct BoundedEnvelopeId<const MAX_SCALARS: usize>(Value);

impl<'de, const MAX_SCALARS: usize> Deserialize<'de> for BoundedEnvelopeId<MAX_SCALARS> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        if value.as_str().is_some_and(|s| s.chars().count() > MAX_SCALARS) {
            return Err(serde::de::Error::custom("envelope id exceeds scalar limit"));
        }
        Ok(Self(value))
    }
}

impl<const MAX_SCALARS: usize> InputField for BoundedEnvelopeId<MAX_SCALARS> {
    fn schema() -> Value {
        let mut text = <String as InputField>::schema();
        text["maxLength"] = json!(MAX_SCALARS);
        json!({"anyOf": [text, {"type": "null"}]})
    }
}

// Keep legacy truthy and string-coercion semantics so missing or empty request
// IDs continue producing the declared missing-field error codes.
#[derive(Default, Deserialize, Serialize)]
#[serde(transparent)]
struct RequestId(Value);

impl RequestId {
    fn into_non_empty(self) -> Option<String> {
        truthy(&self.0).then(|| js_string(&self.0))
    }
}

impl InputField for RequestId {
    fn schema() -> Value {
        let mut schema = <String as InputField>::schema();
        schema["minLength"] = json!(1);
        schema
    }
}

// Validate only object shape at the wire boundary. The owner validates action
// and content against the active form so invalid forms keep their structured
// 400 refusal details.
#[derive(Deserialize, Serialize)]
#[serde(transparent)]
struct ElicitationInput(serde_json::Map<String, Value>);

impl InputField for ElicitationInput {
    fn schema() -> Value {
        let mut action = <String as InputField>::schema();
        action["enum"] = json!(forms::ACTIONS);
        let mut text = <String as InputField>::schema();
        text["maxLength"] = json!(forms::MAX_INPUT_SCALARS);
        text["unit"] = json!(MCP_INPUT_UNIT);
        json!({
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": action,
                "content": {
                    "type": "object",
                    "additionalProperties": {
                        "anyOf": [text, {"type": "number"}, {"type": "boolean"}]
                    }
                }
            }
        })
    }
}

macro_rules! input_object {
    ($name:ident { $($field:ident: $ty:ty => $key:literal,)+ }) => {
        #[derive(serde::Deserialize, serde::Serialize)]
        struct $name {
            $(#[serde(rename = $key)] $field: $ty,)+
        }

        impl InputField for $name {
            fn schema() -> serde_json::Value {
                serde_json::json!({
                    "type": "object",
                    "properties": { $($key: <$ty as InputField>::schema(),)+ }
                })
            }
        }
    };
}

input_object! {
    Choice {
        selected_option_ids: Option<Vec<String>> => "selectedOptionIds",
        free_text: Option<String> => "freeText",
    }
}

// Derive the exported request schema directly from the deserialized input types
// and wire keys. The event reference and revision belong to the transport only.
// They are never added to a stored answer.
macro_rules! request_fields {
    ($name:ident {
        required { $($req:ident: $req_ty:ty => $req_key:literal,)+ }
        one_of { $($alt:ident: $alt_ty:ty => $alt_key:literal,)+ }
        optional { $($opt:ident: $opt_ty:ty => $opt_key:literal,)* }
    }) => {
        #[derive(serde::Deserialize, serde::Serialize)]
        struct $name {
            $(#[serde(default, rename = $req_key)] $req: $req_ty,)+
            $(#[serde(default, rename = $alt_key)] $alt: $alt_ty,)+
            $(#[serde(default, rename = $opt_key)] $opt: $opt_ty,)*
        }

        impl InputField for $name {
            fn schema() -> serde_json::Value {
                serde_json::json!({
                    "type": "object",
                    "properties": {
                        $($req_key: <$req_ty as InputField>::schema(),)+
                        $($alt_key: <$alt_ty as InputField>::schema(),)+
                        $($opt_key: <$opt_ty as InputField>::schema(),)*
                    },
                    "required": [$($req_key),+],
                    "oneOf": [$({"required": [$alt_key]}),+],
                    "additionalProperties": false
                })
            }
        }
    };
}

request_fields! {
    Input {
        required {
            id: BoundedEnvelopeId<MAX_ID_SCALARS> => "id",
            request_id: RequestId => "requestId",
        }
        one_of {
            answers: Option<BTreeMap<String, Choice>> => "answers",
            elicitation: Option<ElicitationInput> => "elicitation",
        }
        optional {
            resume_prompt: Option<String> => "resumePrompt",
            expected_request_event_ref: Option<String> => "expectedRequestEventRef",
            expected_request_revision: Option<i64> => "expectedRequestRevision",
        }
    }
}

pub(super) fn request_schema() -> Value {
    <Input as InputField>::schema()
}

pub(super) struct QuestionRequest<'a> {
    pub request_id: String,
    pub answers: &'a Value,
    pub elicitation: &'a Value,
    pub resume_prompt: &'a Value,
}

impl<'a> QuestionRequest<'a> {
    pub fn envelope_id(body: &Value) -> Option<String> {
        truthy(&body["id"]).then(|| js_string(&body["id"]))
    }

    pub fn read(body: &'a Value) -> Result<Self, String> {
        let input = Input::deserialize(body).map_err(|_| ANSWER_INVALID)?;
        let request_id = match (
            input.request_id.into_non_empty(),
            input.answers.is_some(),
            input.elicitation.is_some(),
        ) {
            (None, false, false) => return Err(format!("{MISSING_REQUEST},{MISSING_ANSWERS}")),
            (None, _, _) => return Err(MISSING_REQUEST.into()),
            (Some(_), false, false) => return Err(MISSING_ANSWERS.into()),
            (Some(_), true, true) => return Err(ANSWER_INVALID.into()),
            (Some(request_id), true, false) | (Some(request_id), false, true) => request_id,
        };
        // Keep the original answer objects (including omitted and null fields).
        // The owner validates choices against the actual pending question, and
        // validates an elicitation against its form before committing anything.
        Ok(Self {
            request_id,
            answers: &body["answers"],
            elicitation: &body["elicitation"],
            resume_prompt: &body["resumePrompt"],
        })
    }

    pub fn payload(&self) -> Value {
        json!({
            "action":"answer_user_question", "requestId":self.request_id,
            "answers":self.answers, "elicitation":self.elicitation,
            "resumePrompt":self.resume_prompt
        })
    }
}

#[cfg(test)]
#[path = "wire_request_tests.rs"]
mod request_tests;

receipt! {
    Recorded<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<true> => "ok",
        run_id: &'a str => "runId",
    }
}

receipt! {
    Carried<'a> {
        ok: Flag<true> => "ok",
        run_id: &'a str => "runId",
        delivered: Flag<false> => "delivered",
        resumed: Flag<true> => "resumed",
        next_run_id: &'a str => "nextRunId",
    }
}

receipt! {
    FormIssue<'a> {
        field: &'a str => "field",
        rule: &'a str => "rule",
    }
}

// A form refusal always writes details, even when the owner supplied none.
// An ordinary refusal omits the entire field.
#[derive(Serialize)]
#[serde(untagged)]
pub(in crate::http::runs) enum Details<'a> {
    Known(Option<FormIssue<'a>>),
    Extension(&'a Value),
}

impl<'a> Details<'a> {
    pub(super) fn read(value: Option<&'a Value>) -> Self {
        let Some(value) = value.filter(|v| !v.is_null()) else {
            return Self::Known(None);
        };
        if let Some(fields) = value.as_object().filter(|fields| fields.len() == 2) {
            if let (Some(field), Some(rule)) = (
                fields.get("field").and_then(Value::as_str),
                fields.get("rule").and_then(Value::as_str),
            ) {
                return Self::Known(Some(FormIssue { field, rule }));
            }
        }
        Self::Extension(value)
    }
}

impl<'a> Field for Details<'a> {
    fn schema() -> Value {
        <Option<FormIssue<'a>> as Field>::schema()
    }
}

receipt! {
    Refused<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<false> => "ok",
        run_id: &'a str => "runId",
        error: &'a str => "error",
        optional {
            details: Details<'a> => "details",
        }
    }
}

writers! { Question {
    Recorded: Projected,
    Carried: Plain,
    Refused: Plain,
} }

// Older clients can omit requestId on both successes. The encoded state is a
// separate wire fragment so that historical UTF-16 tails survive serialization.
fn success(native: &Value, request: &Value, state: Option<&Value>) -> Value {
    let source = &native["properties"];
    let mut fields = json!({"ok":source["ok"],"runId":source["runId"],"requestId":request});
    let mut required = shape::required(native);
    required.retain(|name| name != "ok" && name != "requestId");
    for (name, field) in shape::fields(native) {
        if fields.get(name).is_none() {
            fields[name] = field.clone();
        }
    }
    for key in ["runId", "nextRunId"] {
        if let Some(id) = fields.get_mut(key) {
            id["minLength"] = json!(1);
        }
    }
    if let Some(state) = state {
        fields["state"] = state.clone();
        required.push(json!("state"));
    }
    json!({
        "type":"object", "required":required, "additionalProperties":false,
        "properties":fields
    })
}

pub(super) fn response_schema() -> Value {
    let recorded = Recorded::schema();
    let carried = Carried::schema();
    let refused = Refused::schema();
    let mut properties = recorded["properties"].clone();
    properties["state"] = state_schema();
    for variant in [&refused, &carried] {
        for (name, field) in shape::fields(variant) {
            if properties.get(name).is_none() {
                properties[name] = field.clone();
            }
        }
    }
    // The historical client accepts partial form diagnostics and extensions.
    let diagnostic = &mut properties["details"]["anyOf"][0];
    shape::open(diagnostic);
    shape::drop_key(diagnostic, "required");
    // The common projection predates the variants. Keep its nullable run
    // and widen the literal flags only here, never in the success branches.
    let run = properties["runId"].clone();
    properties["runId"] = json!({"anyOf":[run,{"type":"null"}]});
    for field in properties.as_object_mut().into_iter().flat_map(|fields| fields.values_mut()) {
        if field["const"].is_boolean() {
            *field = json!({"type":"boolean"});
        }
    }
    let request = &properties["requestId"];
    let failure = &refused["properties"];
    json!({
        "type":"object","required":["ok"],"properties":properties,
        "oneOf":[
            success(&recorded, request, Some(&properties["state"])),
            success(&carried, request, None),
            {"type":"object","required":["error"],"properties":{
                "ok":failure["ok"],"error":failure["error"]
            }}
        ]
    })
}
