//! The desktop request projection and the narrower answer sent to the run owner.
use super::forms;
use codevalanche_agent_control::questions::{ANSWER_INVALID, MISSING_ANSWERS, MISSING_REQUEST};
use crate::projection::{js_string, truthy};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) const MAX_ID_SCALARS: usize = 512;
pub(super) const MCP_INPUT_UNIT: &str = "unicodeScalars";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Choice<Ids, Text> {
    selected_option_ids: Ids,
    free_text: Text,
}

type SubmittedChoice = Choice<Option<Vec<String>>, Option<String>>;

// Reuse the wire names for parsing and export. The event reference and revision
// belong to the transport only. They are never added to a stored answer.
macro_rules! request_fields {
    ($($name:ident: $ty:ty => $key:literal, $shape:expr;)*) => {
        #[derive(Deserialize, Serialize)]
        struct Input {
            $(#[serde(default, rename = $key)] $name: $ty,)*
        }

        pub(super) fn request_schema() -> Value {
            json!({
                "type": "object",
                "properties": { $($key: $shape),* },
                "required": ["id","requestId"],
                "oneOf":[{"required":["answers"]},{"required":["elicitation"]}],
                "additionalProperties": false
            })
        }
    };
}

request_fields! {
    id: Value => "id", json!({"anyOf":[{"type":"string","maxLength":MAX_ID_SCALARS},{"type":"null"}]});
    request_id: Value => "requestId", json!({"type":"string","minLength":1});
    answers: Option<BTreeMap<String, SubmittedChoice>> => "answers", json!({
        "type":"object", "additionalProperties":{
            "type":"object", "properties":Choice {
                selected_option_ids: json!({"type":"array","items":{"type":"string"}}),
                free_text: json!({"type":"string"}),
            }
        }
    });
    elicitation: Option<serde_json::Map<String, Value>> => "elicitation", json!({
        "type":"object", "required":["action"], "properties":{
            "action":{"type":"string","enum":forms::ACTIONS},
            "content":{"type":"object","additionalProperties":{"anyOf":[
                {"type":"string","maxLength":forms::MAX_INPUT_SCALARS,"unit":MCP_INPUT_UNIT},
                {"type":"number"},{"type":"boolean"}
            ]}}
        }
    });
    resume_prompt: Option<String> => "resumePrompt", json!({"type":"string"});
    expected_request_event_ref: Option<String> => "expectedRequestEventRef", json!({"type":"string"});
    expected_request_revision: Option<i64> => "expectedRequestRevision", json!({"type":"integer"});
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
        if input.id.as_str().is_some_and(|s| s.chars().count() > MAX_ID_SCALARS) {
            return Err(ANSWER_INVALID.into());
        }
        let missing_request = !truthy(&input.request_id);
        match (missing_request, input.answers.is_some(), input.elicitation.is_some()) {
            (true, false, false) => return Err(format!("{MISSING_REQUEST},{MISSING_ANSWERS}")),
            (true, _, _) => return Err(MISSING_REQUEST.into()),
            (_, false, false) => return Err(MISSING_ANSWERS.into()),
            (_, true, true) => return Err(ANSWER_INVALID.into()),
            _ => {}
        }
        // Keep the original answer objects (including omitted and null fields).
        // The owner validates choices against the actual pending question, and
        // validates an elicitation against its form before committing anything.
        Ok(Self {
            request_id: js_string(&input.request_id),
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

// The same field names serialize an actual receipt and its schema projection.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct QuestionReceipt<S, B> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<S>,
    pub ok: B,
    pub run_id: S,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Handoff<S, B> {
    pub delivered: B,
    pub resumed: B,
    pub next_run_id: S,
}

#[derive(Serialize)]
pub(super) struct QuestionFailure<S, D> {
    pub error: S,
    // Outer None omits the field. A closed form returns explicit null.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<D>,
}

#[derive(Serialize)]
pub(super) struct AnswerEnvelope<S, B, T> {
    #[serde(flatten)]
    pub receipt: QuestionReceipt<S, B>,
    #[serde(flatten)]
    pub outcome: T,
}

pub(super) fn response_schema() -> Value {
    #[derive(Serialize)]
    struct Extensions {
        state: Value,
        #[serde(flatten)]
        failure: QuestionFailure<Value, Value>,
        #[serde(flatten)]
        handoff: Handoff<Value, Value>,
    }

    let text = || json!({"type":"string"});
    let flag = || json!({"type":"boolean"});
    let properties = json!(AnswerEnvelope {
        receipt: QuestionReceipt {
            request_id: Some(text()),
            ok: flag(),
            run_id: json!({"anyOf":[text(),{"type":"null"}]}),
        },
        outcome: Extensions {
            state: json!({
                "type":"object", "required":["status"],
                "properties":{"runId":text(),"status":text()}
            }),
            failure: QuestionFailure {
                error: text(),
                details: Some(json!({"anyOf":[
                    {"type":"object","properties":{"field":text(),"rule":text()}},
                    {"type":"null"}
                ]})),
            },
            handoff: Handoff { delivered: flag(), resumed: flag(), next_run_id: text() },
        },
    });
    let run = json!({"type":"string","minLength":1});
    json!({
        "type":"object","required":["ok"],"properties":properties,
        "oneOf":[
            {"type":"object","required":["runId","state"],"additionalProperties":false,
             "properties":{
                "ok":{"const":true},"runId":run,"requestId":properties["requestId"],
                "state":properties["state"]
            }},
            {"type":"object","required":["runId","delivered","resumed","nextRunId"],
             "additionalProperties":false,"properties":{
                "ok":{"const":true},"runId":run,"requestId":properties["requestId"],
                "delivered":{"const":false},"resumed":{"const":true},"nextRunId":run
            }},
            {"type":"object","required":["error"],"properties":{
                "ok":{"const":false},"error":properties["error"]
            }}
        ]
    })
}
