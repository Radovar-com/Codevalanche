//! Current writer schema, legacy requests and mutations of the real input macros.
use super::*;
use codevalanche_projects::studio::history::parse_schema;
use std::collections::BTreeSet;

type Envelope = BoundedEnvelopeId<MAX_ID_SCALARS>;
type Answers<C = Choice> = BTreeMap<String, C>;

// parse_schema returns at a union. Validate the sibling object rules first,
// then count matches of this schema's required-key alternatives.
fn accepts(schema: &Value, body: &Value) -> bool {
    let mut object = schema.clone();
    let branches = object.as_object_mut().unwrap().remove("oneOf").expect("alternatives");
    parse_schema(&object, body).is_ok() && branches.as_array().unwrap().iter().filter(|branch| {
        branch["required"].as_array().unwrap().iter()
            .all(|key| body.get(key.as_str().unwrap()).is_some())
    }).count() == 1
}

fn keys(object: &Value) -> BTreeSet<&str> {
    object.as_object().unwrap().keys().map(String::as_str).collect()
}

#[test]
fn request_schema_is_produced_from_input_and_choice_types() {
    let schema = request_schema();
    assert_eq!(schema, Input::schema());
    assert_eq!(schema["required"], json!(["id", "requestId"]));
    assert_eq!(schema["oneOf"], json!([{"required":["answers"]},{"required":["elicitation"]}]));
    assert_eq!(schema["additionalProperties"], false);
    let p = &schema["properties"];
    assert_eq!(p["id"], Envelope::schema());
    assert_eq!(p["requestId"], RequestId::schema());
    assert_eq!(p["answers"], <Option<Answers> as InputField>::schema());
    assert_eq!(p["answers"]["additionalProperties"], Choice::schema());
    assert_eq!(p["elicitation"], <Option<ElicitationInput> as InputField>::schema());
    for name in ["resumePrompt", "expectedRequestEventRef"] {
        assert_eq!(p[name], <Option<String> as InputField>::schema());
    }
    assert_eq!(p["expectedRequestRevision"], <Option<i64> as InputField>::schema());
    let choice = &Choice::schema()["properties"];
    assert_eq!(choice["selectedOptionIds"], <Option<Vec<String>> as InputField>::schema());
    assert_eq!(choice["selectedOptionIds"], json!({"type":"array","items":{"type":"string"}}));
    assert_eq!(choice["freeText"], <Option<String> as InputField>::schema());
    assert_eq!(choice["freeText"], json!({"type":"string"}));

    for sample in [
        json!({"id":"env_1","requestId":"card_1","resumePrompt":"Continue",
            "answers":{"q1":{"selectedOptionIds":["opt_1"],"freeText":"typed"}},
            "expectedRequestEventRef":"native-request:run_1:3","expectedRequestRevision":3}),
        json!({"id":null,"requestId":"card_2",
            "elicitation":{"action":"accept","content":{"name":"a","count":2,"ok":true}}}),
    ] {
        let parsed = Input::deserialize(&sample).unwrap();
        let serialized = serde_json::to_value(parsed).unwrap();
        assert_eq!(keys(&serialized), keys(p));
        for (name, value) in sample.as_object().unwrap() {
            assert_eq!(&serialized[name.as_str()], value, "{name}");
        }
    }
}

#[test]
fn valid_answer_and_elicitation_requests_match_exported_schema_and_reader() {
    let schema = request_schema();
    let text = "\u{1f642}".repeat(usize::try_from(forms::MAX_INPUT_SCALARS).unwrap());
    for sample in [
        json!({"id":"req_question_1","requestId":"card_1","resumePrompt":"Continue after answer",
            "expectedRequestEventRef":"native-request:run_1:4","expectedRequestRevision":4,
            "answers":{"q1":{"selectedOptionIds":["opt_1","opt_2"],"freeText":"extra"},
                "q2":{"selectedOptionIds":["opt_3"]},"q3":{"freeText":"only text"},"q4":{}}}),
        json!({"id":null,"requestId":"card_2","answers":{"q1":{"selectedOptionIds":[]}}}),
        json!({"id":"req_form_1","requestId":"card_3","expectedRequestRevision":5,
            "expectedRequestEventRef":"native-request:run_1:5",
            "elicitation":{"action":"accept","content":{"words":text,"count":42,"ratio":0.5,"confirm":true}}}),
        json!({"id":"req_form_2","requestId":"card_4","elicitation":{"action":"decline"}}),
        json!({"id":null,"requestId":"card_5","elicitation":{"action":"cancel"}}),
    ] {
        assert!(accepts(&schema, &sample), "schema rejected {sample}");
        let parsed = QuestionRequest::read(&sample).unwrap();
        assert_eq!(parsed.request_id, sample["requestId"].as_str().unwrap());
        let payload = parsed.payload();
        for field in ["answers", "elicitation", "resumePrompt"] {
            assert_eq!(payload[field], sample[field], "{field}");
        }
    }
}

// Every mutant goes through the production macros, including Serde.
// Columns name the seven wire fields in declaration order.
macro_rules! mutant {
    ($name:ident, $id:ty, $request:ty, $answers:ty, $form:ty, $prompt:ty, $event:ty, $rev:ty) => {
        request_fields! {
            $name {
                required { id: $id => "id", request_id: $request => "requestId", }
                one_of {
                    answers: Option<$answers> => "answers",
                    elicitation: Option<$form> => "elicitation",
                }
                optional {
                    resume_prompt: Option<$prompt> => "resumePrompt",
                    expected_request_event_ref: Option<$event> => "expectedRequestEventRef",
                    expected_request_revision: Option<$rev> => "expectedRequestRevision",
                }
            }
        }
    };
}

fn rejects_baseline<T: InputField>(sample: &Value) {
    let name = std::any::type_name::<T>();
    let changed = T::schema();
    assert_ne!(changed, request_schema(), "{name}");
    assert!(T::deserialize(sample).is_err(), "reader {name}");
    assert!(!accepts(&changed, sample), "schema {name}");
}

#[test]
fn choice_type_and_key_mutations_diverge_from_exported_schema() {
    macro_rules! choice_variant {
        ($name:ident, $choice:ident, $ids:ty, $key:literal, $text:ty) => {
            input_object! {
                $choice {
                    selected_option_ids: Option<$ids> => $key,
                    free_text: Option<$text> => "freeText",
                }
            }
            mutant!($name, Envelope, RequestId, Answers<$choice>, ElicitationInput, String, String, i64);
        };
    }
    choice_variant!(IntIds, IntegerIds, Vec<i64>, "selectedOptionIds", String);
    choice_variant!(ScalarIds, Scalar, String, "selectedOptionIds", String);
    choice_variant!(IntText, NumericText, Vec<String>, "selectedOptionIds", i64);
    choice_variant!(Renamed, OtherKey, Vec<String>, "optionIds", String);
    let sample = json!({"id":"env_1","requestId":"card_1",
        "answers":{"q1":{"selectedOptionIds":["opt_1"],"freeText":"typed"}}});
    assert!(accepts(&request_schema(), &sample));
    assert!(Input::deserialize(&sample).is_ok());
    rejects_baseline::<IntIds>(&sample);
    rejects_baseline::<ScalarIds>(&sample);
    rejects_baseline::<IntText>(&sample);

    let renamed = Renamed::schema();
    assert_ne!(renamed, request_schema());
    let props = &renamed["properties"]["answers"]["additionalProperties"]["properties"];
    assert!(props.get("optionIds").is_some());
    assert!(props.get("selectedOptionIds").is_none());
    let parsed = Renamed::deserialize(&sample).unwrap();
    assert_eq!(parsed.answers.unwrap()["q1"].selected_option_ids, None);
}

#[test]
fn request_field_type_and_bound_mutations_diverge_from_exported_schema() {
    type Form = ElicitationInput;
    mutant!(Short, BoundedEnvelopeId<4>, RequestId, Answers, Form, String, String, i64);
    mutant!(Loose, Envelope, Option<String>, Answers, Form, String, String, i64);
    mutant!(List, Envelope, RequestId, Vec<Choice>, Form, String, String, i64);
    mutant!(TextForm, Envelope, RequestId, Answers, String, String, String, i64);
    mutant!(Prompt, Envelope, RequestId, Answers, Form, i64, String, i64);
    mutant!(Event, Envelope, RequestId, Answers, Form, String, i64, i64);
    mutant!(Revision, Envelope, RequestId, Answers, Form, String, String, String);

    let answer = json!({"id":"env_12","requestId":"card_1","resumePrompt":"Continue",
        "answers":{"q1":{"selectedOptionIds":["opt_1"]}},
        "expectedRequestEventRef":"native-request:run_1:2","expectedRequestRevision":2});
    let form = json!({"id":"env_1","requestId":"card_1",
        "elicitation":{"action":"accept","content":{"name":"a"}}});
    for sample in [&answer, &form] {
        assert!(accepts(&request_schema(), sample));
        assert!(QuestionRequest::read(sample).is_ok());
    }
    assert_eq!(Short::schema()["properties"]["id"]["anyOf"][0]["maxLength"], json!(4));
    rejects_baseline::<Short>(&answer);
    rejects_baseline::<List>(&answer);
    rejects_baseline::<TextForm>(&form);
    rejects_baseline::<Prompt>(&answer);
    rejects_baseline::<Event>(&answer);
    rejects_baseline::<Revision>(&answer);

    let loose = Loose::schema();
    assert_ne!(loose, request_schema());
    assert_eq!(loose["properties"]["requestId"], json!({"type":"string"}));
    let empty = json!({"id":"env_1","requestId":"","answers":{}});
    assert!(Loose::deserialize(&empty).is_ok());
    assert!(accepts(&loose, &empty));
    assert!(!accepts(&request_schema(), &empty));
    assert_eq!(QuestionRequest::read(&empty).err().as_deref(), Some(MISSING_REQUEST));
}

#[test]
fn malformed_request_shapes_are_rejected() {
    let schema = request_schema();
    let invalid = |body: Value, code: &str| {
        assert!(!accepts(&schema, &body), "schema accepted {body}");
        assert_eq!(QuestionRequest::read(&body).err().as_deref(), Some(code), "{body}");
    };
    invalid(json!({"id":"env_1","requestId":"card_1"}), MISSING_ANSWERS);
    invalid(json!({"id":"env_1","requestId":"card_1","answers":{},
        "elicitation":{"action":"accept"}}), ANSWER_INVALID);
    let extra = json!({"id":"env_1","requestId":"card_1","answers":{},"unexpected":true});
    assert!(!accepts(&schema, &extra));
    assert!(QuestionRequest::read(&extra).is_ok());

    for fields in [
        json!({"answers":[]}), json!({"answers":{"q1":null}}), json!({"answers":{"q1":"raw"}}),
        json!({"answers":{"q1":{"selectedOptionIds":[1]}}}),
        json!({"answers":{"q1":{"selectedOptionIds":"opt_1"}}}),
        json!({"answers":{"q1":{"freeText":7}}}),
        json!({"elicitation":"accept"}), json!({"elicitation":[]}),
        json!({"answers":{},"resumePrompt":1}),
        json!({"answers":{},"expectedRequestEventRef":true}),
        json!({"answers":{},"expectedRequestRevision":0.5}),
        json!({"answers":{},"expectedRequestRevision":"2"}),
    ] {
        let mut body = json!({"id":"env_1","requestId":"card_1"});
        body.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        invalid(body, ANSWER_INVALID);
    }

    // Historical Choice accepted omitted object properties, but sequences
    // must supply both positions even when either value is null.
    for truncated in [json!([]), json!([null]), json!([["opt_1"]])] {
        let body = json!({"requestId":"card_1","answers":{"q1":truncated}});
        assert_eq!(QuestionRequest::read(&body).err().as_deref(), Some(ANSWER_INVALID));
    }
    for choice in [json!({}), json!([null, null]), json!([["opt_1"], "detail"])] {
        let body = json!({"requestId":"card_1","answers":{"q1":choice}});
        assert_eq!(QuestionRequest::read(&body).unwrap().payload()["answers"], body["answers"]);
    }

    // Only the owner can issue a structured form refusal.
    let over = "\u{1f642}".repeat(usize::try_from(forms::MAX_INPUT_SCALARS).unwrap() + 1);
    for form in [json!({"action":"approve"}), json!({"action":"accept","content":{"words":over}})] {
        let body = json!({"id":"env_1","requestId":"card_1","elicitation":form});
        assert!(!accepts(&schema, &body));
        let payload = QuestionRequest::read(&body).unwrap().payload();
        assert_eq!(payload["elicitation"], body["elicitation"]);
        assert!(payload["answers"].is_null());
    }
}

#[test]
fn legacy_payloads_null_vs_absent_and_transport_isolation() {
    for (mut body, envelope, request) in [
        (json!({"requestId":"card_1"}), None, "card_1"),
        (json!({"id":null,"requestId":"card_1"}), None, "card_1"),
        (json!({"id":"","requestId":"card_1"}), None, "card_1"),
        (json!({"id":42,"requestId":123}), Some("42"), "123"),
    ] {
        body["answers"] = json!({"q1":{"selectedOptionIds":["a"]}});
        assert_eq!(QuestionRequest::envelope_id(&body).as_deref(), envelope);
        assert_eq!(QuestionRequest::read(&body).unwrap().request_id, request);
    }
    // Exact equality distinguishes omission from null and preserves extensions.
    for choice in [
        json!({"freeText":"typed"}),
        json!({"freeText":"typed","selectedOptionIds":null,"extension":42}),
        json!({"selectedOptionIds":["a"]}),
        json!({"selectedOptionIds":["a"],"freeText":null}),
    ] {
        let body = json!({"requestId":"card_1","answers":{"q1":choice}});
        let payload = QuestionRequest::read(&body).unwrap().payload();
        assert_eq!(payload["answers"]["q1"], choice);
    }
    for (answers, form) in [(Value::Null, json!({"action":"decline"})), (json!({"q1":{}}), Value::Null)] {
        let body = json!({"requestId":"card_1","answers":answers,"elicitation":form});
        let read = QuestionRequest::read(&body).unwrap();
        assert_eq!(read.elicitation.is_object(), form.is_object());
        let payload = read.payload();
        assert_eq!(payload.get("answers"), Some(&answers));
        assert_eq!(payload.get("elicitation"), Some(&form));
    }
    let neither = json!({"requestId":"card_1","answers":null,"elicitation":null});
    assert_eq!(QuestionRequest::read(&neither).err().as_deref(), Some(MISSING_ANSWERS));

    for body in [
        json!({"id":"env_transport_1","requestId":"card_owner_1","resumePrompt":"Resume",
            "answers":{"q1":{"selectedOptionIds":["opt_1"]}},
            "expectedRequestEventRef":"native-request:run_1:7","expectedRequestRevision":7}),
        json!({"id":"env_transport_2","requestId":"card_owner_2",
            "elicitation":{"action":"accept","content":{"field":"value"}},
            "expectedRequestEventRef":"native-request:run_1:8","expectedRequestRevision":8}),
    ] {
        let payload = QuestionRequest::read(&body).unwrap().payload();
        assert_eq!(payload, json!({"action":"answer_user_question","requestId":body["requestId"],
            "answers":body["answers"],"elicitation":body["elicitation"],"resumePrompt":body["resumePrompt"]}));
        for transport in ["id", "expectedRequestEventRef", "expectedRequestRevision"] {
            assert!(payload.get(transport).is_none());
        }
    }
}

#[test]
fn question_identity_and_unicode_scalar_boundaries() {
    let schema = request_schema();
    for body in [
        json!({"id":"env_1","answers":{}}), json!({"id":"env_1","requestId":null,"answers":{}}),
        json!({"id":"env_1","requestId":"","answers":{}}),
    ] {
        assert_eq!(QuestionRequest::envelope_id(&body).as_deref(), Some("env_1"));
        assert_eq!(QuestionRequest::read(&body).err().as_deref(), Some(MISSING_REQUEST));
    }
    for (at, suffix) in [
        ("\u{1f642}".repeat(MAX_ID_SCALARS), "\u{1f642}"),
        ("e\u{301}".repeat(MAX_ID_SCALARS / 2), "x"),
    ] {
        let over = format!("{at}{suffix}");
        assert_eq!(at.chars().count(), MAX_ID_SCALARS);
        assert_eq!(over.chars().count(), MAX_ID_SCALARS + 1);
        let mut body = json!({"id":at,"requestId":"card_unicode","answers":{}});
        assert!(accepts(&schema, &body));
        assert_eq!(QuestionRequest::envelope_id(&body).as_deref(), Some(at.as_str()));
        assert_eq!(QuestionRequest::read(&body).unwrap().request_id, "card_unicode");
        body["id"] = json!(over);
        assert!(!accepts(&schema, &body));
        assert_eq!(QuestionRequest::read(&body).err().as_deref(), Some(ANSWER_INVALID));
    }
    let body = json!({"id":"env-cafe\u{301}-\u{1f642}","requestId":"card-\u{00e9}-\u{1f680}",
        "answers":{"q-cafe\u{301}":{"selectedOptionIds":["opt-\u{1f642}","opt-e\u{301}"],
            "freeText":"Answer with e\u{301} and \u{1f642}"}},
        "resumePrompt":"Continue \u{2014} e\u{301} \u{1f642}",
        "expectedRequestEventRef":"native-request:run-\u{00e9}:1","expectedRequestRevision":1});
    assert!(accepts(&schema, &body));
    assert_eq!(QuestionRequest::envelope_id(&body).as_deref(), Some("env-cafe\u{301}-\u{1f642}"));
    let read = QuestionRequest::read(&body).unwrap();
    assert_eq!(read.request_id, "card-\u{00e9}-\u{1f680}");
    let payload = read.payload();
    assert_eq!(payload["requestId"], json!("card-\u{00e9}-\u{1f680}"));
    assert_eq!(payload["answers"], body["answers"]);
    assert_eq!(payload["resumePrompt"], body["resumePrompt"]);
}
