use super::*;

fn receipt(response: AgentResponse, expected: u16) -> Value {
    assert_eq!(response.status, expected);
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn the_wire_projection_matches_the_existing_message_contract() {
    let source: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut exported = Value::from(operation_contract());
    exported.as_object_mut().unwrap().remove("policy");
    assert_eq!(exported, source["operations"]["runs.question"]);
}

#[test]
fn policy_separates_counts_bytes_scalars_and_waits() {
    let operation = Value::from(operation_contract());
    let policy = &operation["policy"];
    let limits = &policy["limits"];
    assert_eq!(limits["questionOptions"], json!({"value":20,"unit":"items"}));
    assert_eq!(limits["questionId"], json!({"value":160,"unit":"bytes"}));
    assert_eq!(limits["id"], json!({"value":512,"unit":"unicodeScalars"}));
    assert_eq!(limits["optionLabel"], json!({"value":500,"unit":"utf16"}));
    assert_eq!(limits["elicitationOptions"], json!({"value":50,"unit":"items"}));
    assert_eq!(limits["elicitationInput"], json!({"value":16000,"unit":"unicodeScalars"}));
    let waits = &policy["deadlines"];
    assert_eq!(waits["engine"], json!({"value":null,"unit":"ms"}));
    for (name, value) in [
        ("clientAttempt", 300_000_i64), ("nativeReply", 6_000), ("actorExit", 6_000),
        ("recoveryStart", 30_000), ("recoveryLock", 30_000), ("commandWait", 30_000), ("receiptLifetime", 900_000),
        ("cardLifetime", 3_153_600_000_000),
    ] {
        assert_eq!(waits[name], json!({"value":value,"unit":"ms"}), "{name}");
    }
    let errors = policy["errors"].as_array().unwrap();
    for code in [
        "ask_user_question_identity_mismatch", "ask_user_question_answer_invalid",
        "ask_user_question_already_settled", "native_approval_not_delivered",
        "elicitation_closed", "elicitation_content_invalid",
        "missing_user_question_request_id", "missing_user_question_answers",
        "missing_user_question_request_id,missing_user_question_answers",
        "run_id_invalid", "codevalanche_agent_run_workspace_not_authorized",
        "command_id_conflict", "command_in_progress", "command_id_invalid",
    ] {
        assert_eq!(errors.iter().filter(|v| v.as_str() == Some(code)).count(), 1, "{code}");
    }
}

#[test]
fn question_error_groups_match_the_receipts_and_exclude_delivery_failures() {
    let contract = Value::from(operation_contract());
    let policy = &contract["policy"];
    let all = policy["errors"].as_array().unwrap();
    let values = &policy["values"];
    let closed = &values["closedRequestErrors"];
    let invalid = &values["invalidFormErrors"];
    assert_eq!(closed, &json!([
        questions::IDENTITY_MISMATCH, questions::ALREADY_SETTLED, forms::CLOSED
    ]));
    assert_eq!(invalid, &json!([forms::CONTENT_INVALID]));

    let closed = closed.as_array().unwrap();
    let invalid = invalid.as_array().unwrap();
    for code in closed.iter().chain(invalid) {
        assert_eq!(all.iter().filter(|item| *item == code).count(), 1);
        assert_eq!(closed.iter().chain(invalid).filter(|item| *item == code).count(), 1);
    }
    for code in [questions::IDENTITY_MISMATCH, questions::ALREADY_SETTLED] {
        let reply = receipt(refused("request", "run", code), 200);
        assert!(closed.contains(&reply["error"]));
    }
    let gone = receipt(form_refusal("request", "run", &forms::closed()), 409);
    assert!(closed.contains(&gone["error"]));
    assert!(!invalid.contains(&gone["error"]));
    let problem = crate::AgentError::new(400, forms::CONTENT_INVALID, forms::CONTENT_INVALID);
    let rejected = receipt(form_refusal("request", "run", &problem), 400);
    assert!(invalid.contains(&rejected["error"]));
    assert!(!closed.contains(&rejected["error"]));

    for code in [questions::ANSWER_INVALID, crate::runtime::controls::NATIVE_APPROVAL_NOT_DELIVERED] {
        let reply = receipt(refused("request", "run", code), 200);
        assert!(all.contains(&reply["error"]));
        assert!(!closed.contains(&reply["error"]));
        assert!(!invalid.contains(&reply["error"]));
    }
}

#[test]
fn generated_alternatives_describe_the_two_requests_and_three_receipts() {
    let contract = Value::from(operation_contract());
    let schemas = &contract["policy"]["schemas"];
    let request = &schemas["request"];
    assert_eq!(request["required"], json!(["id","requestId"]));
    assert_eq!(request["oneOf"], json!([{"required":["answers"]},{"required":["elicitation"]}]));
    let choice = &request["properties"]["answers"]["additionalProperties"]["properties"];
    assert_eq!(choice["selectedOptionIds"], json!({"type":"array","items":{"type":"string"}}));
    assert_eq!(choice["freeText"]["type"], "string");
    let form = &request["properties"]["elicitation"];
    assert_eq!(form["required"], json!(["action"]));
    assert_eq!(form["properties"]["action"]["enum"], json!(["accept","decline","cancel"]));
    let response = &schemas["response"];
    assert_eq!(response["required"], json!(["ok"]));
    assert_eq!(response["properties"]["ok"]["type"], "boolean");
    assert_eq!(response["properties"]["state"]["required"], json!(["status"]));
    assert_eq!(response["oneOf"][0]["required"], json!(["runId","state"]));
    assert_eq!(response["oneOf"][1]["required"], json!(["runId","delivered","resumed","nextRunId"]));
    assert_eq!(response["oneOf"][2]["properties"]["ok"], json!({"const":false}));
}

#[test]
fn answer_dispatch_preserves_the_original_map_and_keeps_transport_metadata_out() {
    let body = json!({
        "id":"http", "requestId":"card", "resumePrompt":"Continue",
        "expectedRequestEventRef":"event", "expectedRequestRevision":2,
        "answers":{"q":{"freeText":"typed","selectedOptionIds":null,"extension":42}}
    });
    let parsed = QuestionRequest::read(&body).unwrap();
    assert_eq!(QuestionRequest::envelope_id(&body).as_deref(), Some("http"));
    assert_eq!(parsed.payload(), json!({
        "action":"answer_user_question","requestId":"card","answers":body["answers"],
        "elicitation":null,"resumePrompt":"Continue"
    }));
    for envelope in [json!({}), json!({"id":null}), json!({"id":""})] {
        let mut legacy = envelope;
        legacy["requestId"] = json!("card");
        legacy["answers"] = json!({"q":{"selectedOptionIds":["last"]}});
        assert!(QuestionRequest::envelope_id(&legacy).is_none());
        assert_eq!(QuestionRequest::read(&legacy).unwrap().payload()["answers"], legacy["answers"]);
    }
}

#[test]
fn malformed_answers_are_refused_before_any_owner_call() {
    let invalid = |body: Value| QuestionRequest::read(&body).err().unwrap();
    assert_eq!(invalid(json!({})), "missing_user_question_request_id,missing_user_question_answers");
    assert_eq!(invalid(json!({"answers":{}})), "missing_user_question_request_id");
    assert_eq!(invalid(json!({"requestId":"ask"})), "missing_user_question_answers");
    for body in [
        json!({"requestId":"ask","answers":[]}),
        json!({"requestId":"ask","answers":{"q":{"selectedOptionIds":[1]}}}),
        json!({"requestId":"ask","answers":{"q":{"freeText":false}}}),
        json!({"requestId":"ask","answers":{},"elicitation":{"action":"accept"}}),
        json!({"requestId":"ask","elicitation":"accept"}),
        json!({"requestId":"ask","answers":{},"expectedRequestRevision":0.1}),
    ] {
        assert_eq!(invalid(body), "ask_user_question_answer_invalid");
    }
    let mut limit = json!({"id":"\u{1f642}".repeat(512),"requestId":"ask","answers":{}});
    assert!(QuestionRequest::read(&limit).is_ok());
    limit["id"] = json!("\u{1f642}".repeat(513));
    assert_eq!(invalid(limit), "ask_user_question_answer_invalid");
}

#[test]
fn the_owner_checks_the_form_instead_of_trusting_the_submitted_fields() {
    let card = json!({"mode":"form","fields":[{"name":"n","type":"integer","required":true}]});
    for action in ["accept", "decline", "cancel", "approve"] {
        let body = json!({"requestId":"ask","elicitation":{"action":action,"content":{"n":3}}});
        let payload = QuestionRequest::read(&body).unwrap().payload();
        assert_eq!(payload["elicitation"], body["elicitation"]);
        assert!(payload["answers"].is_null());
        let form = &payload["elicitation"];
        let result = forms::response(&card, form["action"].as_str().unwrap(), &form["content"]);
        match action {
            "accept" => assert_eq!(result.unwrap(), form.clone()),
            "approve" => assert_eq!(result.unwrap_err(), (String::new(), "action")),
            _ => assert_eq!(result.unwrap(), json!({"action":action,"content":null})),
        }
    }
}

#[test]
fn typed_question_replies_match_emitted_bodies_and_export() {
    use codevalanche_projects::studio::history::parse_schema;

    let contract = Value::from(operation_contract());
    let schema = &contract["policy"]["schemas"]["response"];
    let branches = schema["oneOf"].as_array().expect("question alternatives");
    let samples = emission_samples();
    assert_eq!(samples.len(), 5);
    assert_eq!(branches.len(), 3);
    let mut state = WireProjection::empty();
    std::sync::Arc::make_mut(&mut state.state)["runId"] = json!("run_1");
    // A matching run with a tool list receives both public verdict fields.
    let mut expected_state = state.logic_view().clone();
    expected_state["turnModel"] = Value::Null;
    expected_state["stopBoundary"] = json!({"phase":"none"});
    let expected = [
        (200, 0, json!({"requestId":"req_1","ok":true,"runId":"run_1","state":expected_state})),
        (200, 1, json!({"ok":true,"runId":"run_1","delivered":false,"resumed":true,"nextRunId":"run_2"})),
        (200, 2, json!({"requestId":"req_1","ok":false,"runId":"run_1","error":"ask_user_question_already_settled"})),
        (409, 2, json!({"requestId":"req_1","ok":false,"runId":"run_1","error":"elicitation_closed","details":null})),
        (400, 2, json!({"requestId":"req_1","ok":false,"runId":"run_1","error":"elicitation_content_invalid",
            "details":{"field":"n","rule":"required"}})),
    ];
    for (response, (status, branch, expected)) in samples.into_iter().zip(expected) {
        let body = receipt(response, status);
        assert_eq!(body, expected);
        // parse_schema follows oneOf first. Check the common fields too,
        // including the details that are optional on the legacy error branch.
        for (key, value) in body.as_object().unwrap() {
            let field = schema["properties"].get(key).expect("exported response field");
            parse_schema(field, value).unwrap();
        }
        let matches: Vec<_> = branches.iter().enumerate()
            .filter_map(|(i, alternative)| parse_schema(alternative, &body).is_ok().then_some(i))
            .collect();
        assert_eq!(matches, vec![branch], "{body}");
    }
}

#[test]
fn ordinary_carried_and_refused_receipts_keep_their_distinct_fields() {
    let state = WireProjection::empty();
    let answer = receipt(answered("request", "run", &state).unwrap(), 200);
    assert_eq!(answer["requestId"], "request");
    assert_eq!(answer["ok"], true);
    assert_eq!(answer["runId"], "run");
    assert_eq!(&answer["state"], state.logic_view());
    assert!(answer.get("nextRunId").is_none());
    assert_eq!(receipt(carried("run", "next"), 200), json!({
        "ok":true,"runId":"run","delivered":false,"resumed":true,"nextRunId":"next"
    }));
    assert_eq!(receipt(refused("request", "run", questions::ALREADY_SETTLED), 200), json!({
        "requestId":"request","ok":false,"runId":"run","error":"ask_user_question_already_settled"
    }));
}

#[test]
fn closed_and_invalid_forms_keep_status_and_explicit_details() {
    let closed = receipt(form_refusal("request", "run", &forms::closed()), 409);
    assert_eq!(closed, json!({
        "requestId":"request","ok":false,"runId":"run","error":"elicitation_closed","details":null
    }));
    let mut error = crate::AgentError::new(400, forms::CONTENT_INVALID, forms::CONTENT_INVALID);
    error.details = Some(json!({"field":"n","rule":"required"}));
    let invalid = receipt(form_refusal("request", "run", &error), 400);
    assert_eq!(invalid, json!({
        "requestId":"request","ok":false,"runId":"run","error":"elicitation_content_invalid",
        "details":{"field":"n","rule":"required"}
    }));
}

#[test]
fn question_form_details_require_both_emitted_strings_but_keep_the_legacy_reader() {
    use crate::http::runs::action_reply::Field;
    use codevalanche_projects::studio::history::parse_schema;

    let producer = wire::Refused::schema();
    let reader = wire::response_schema();
    let details = &reader["properties"]["details"];
    assert_eq!(details, &json!({"anyOf":[
        {"type":"object","properties":{"field":{"type":"string"},"rule":{"type":"string"}}},
        {"type":"null"}
    ]}));
    let mut invalid = crate::AgentError::new(400, forms::CONTENT_INVALID, "invalid field");
    for field in ["n", ""] {
        invalid.details = Some(json!({"field":field,"rule":"required"}));
        let body = receipt(form_refusal("request", "run", &invalid), 400);
        assert_eq!(body["error"], forms::CONTENT_INVALID);
        assert_eq!(body["details"], json!({"field":field,"rule":"required"}));
        assert_eq!(parse_schema(&producer, &body).unwrap(), body);
        for key in ["field", "rule"] {
            let mut partial = body.clone();
            partial["details"].as_object_mut().unwrap().remove(key).unwrap();
            assert!(parse_schema(&producer, &partial).is_err());
            assert!(parse_schema(details, &partial["details"]).is_ok());
        }
    }
}

#[test]
fn question_form_refusal_preserves_unknown_details_without_promoting_them_to_known_issues() {
    use crate::http::runs::action_reply::Field;
    use codevalanche_projects::studio::history::parse_schema;

    let producer = wire::Refused::schema();
    let mut error = crate::AgentError::new(400, forms::CONTENT_INVALID, "invalid field");
    for extension in [
        json!({"field":"n","rule":"required","extra":1}),
        json!({"field":"n"}), json!({"rule":"required"}),
        json!({"field":7,"rule":"required"}), json!({"field":"n","rule":null}),
        json!(["other"]), json!("other"),
    ] {
        error.details = Some(extension.clone());
        let body = receipt(form_refusal("request", "run", &error), 400);
        assert_eq!(body["details"], extension);
        assert_eq!(body["error"], forms::CONTENT_INVALID);
        assert!(parse_schema(&producer, &body).is_err());
    }
    for value in [None, Some(Value::Null)] {
        error.details = value;
        let body = receipt(form_refusal("request", "run", &error), 400);
        assert_eq!(body.get("details"), Some(&Value::Null));
        assert_eq!(parse_schema(&producer, &body).unwrap(), body);
    }
    let body = receipt(refused("request", "run", questions::ALREADY_SETTLED), 200);
    assert!(body.get("details").is_none());
}

#[test]
fn the_exported_option_boundary_matches_each_adapter_before_admission() {
    let exported = Value::from(operation_contract());
    let max = exported["policy"]["limits"]["questionOptions"]["value"].as_u64().unwrap() as usize;
    for count in [max, max + 1] {
        let labels: Vec<_> = (0..count).map(|i| format!("Choice {i}")).collect();
        let options: Vec<_> = labels.iter().map(|label| json!({"label":label})).collect();
        let input = json!({"itemId":"item","questions":[{"question":"Choose","options":options}]});
        let mut claude = codevalanche_claude_adapter::Collector::with_clock(json!({}), || 0);
        claude.frame(json!({"type":"assistant","message":{"content":[{
            "type":"tool_use","id":"ask","name":"AskUserQuestion","input":input
        }]}}));
        let snapshot = claude.snapshot();
        let pi = crate::pi::client::QuestionRequest {
            session_id: "fixture".into(),
            method: "select".into(),
            title: "Choose".into(),
            options: Some(labels),
            placeholder: None,
            prefill: None,
        };
        let cards = [
            ("Claude", snapshot["question"].as_object().map(|o| Value::Object(o.clone()))),
            ("Codex", crate::runtime::native_controls::codex_question(&input)),
            ("OpenCode", crate::actors::opencode::question_card(&input, "ask").map(|(card, _)| card)),
            ("Pi", crate::actors::pi::question_card(&pi, "ask")),
        ];
        for (source, card) in cards {
            assert_eq!(card.is_some(), count == max, "{source} at {count}");
            if let Some(card) = card {
                let rows = &card["questions"];
                assert_eq!(rows[0]["options"].as_array().unwrap().len(), count, "{source}");
                assert!(questions::valid_definition(rows), "{source}");
            }
        }
    }
}

/// A Codex question reaches the person up to the engine's own limits; a header
/// or a description that is too long is left out, not the question.
#[test]
fn a_codex_question_is_carried_up_to_the_exported_limits_and_not_past_them() {
    let limits = &Value::from(operation_contract())["policy"]["limits"];
    let max = |name: &str| limits[name]["value"].as_u64().unwrap() as usize;
    let long = |count: usize| "x".repeat(count);
    let card = |change: Value, count: usize| {
        let mut question = json!({"question":"Continue?","options":[{"label":"Yes","description":"Go on"}]});
        question.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        crate::runtime::native_controls::codex_question(&json!({"itemId":"item","questions":vec![question; count]}))
    };
    let one = |change: Value| card(change, 1);
    assert_eq!(card(json!({}), max("questions")).unwrap()["questions"].as_array().unwrap().len(), max("questions"));
    assert!(card(json!({}), max("questions") + 1).is_none());
    for (field, limit) in [("question", "questionPrompt"), ("label", "optionLabel")] {
        let with = |count| if field == "question" { json!({"question":long(count)}) } else { json!({"options":[{"label":long(count)}]}) };
        assert!(one(with(max(limit))).is_some(), "{field}");
        assert!(one(with(max(limit) + 1)).is_none(), "{field}");
    }
    let header = |count| one(json!({"header":long(count)})).unwrap()["questions"][0]["header"].is_string();
    assert_eq!((header(max("questionHeader")), header(max("questionHeader") + 1)), (true, false));
    let description = |count| one(json!({"options":[{"label":"Yes","description":long(count)}]})).unwrap()["questions"][0]["options"][0]["description"].is_string();
    assert_eq!((description(max("optionDescription")), description(max("optionDescription") + 1)), (true, false));
}

#[test]
fn form_options_and_text_have_their_own_boundaries() {
    let make = |count: usize| {
        let values: Vec<_> = (0..count).map(|n| format!("item-{n}")).collect();
        forms::card(&json!({"mode":"form","requestedSchema":{
            "type":"object","properties":{"pick":{"enum":values}}
        }}), "ask")
    };
    assert_eq!(make(50)["fields"][0]["options"].as_array().unwrap().len(), 50);
    let fallback = make(51);
    assert_eq!(fallback["unsupported"], true);
    assert_eq!(forms::response(&fallback, "accept", &Value::Null).unwrap_err().1, "unsupported");
    let form = json!({"fields":[{"name":"words","type":"string","required":true}]});
    let text = "\u{1f642}".repeat(16_000);
    assert!(forms::response(&form, "accept", &json!({"words":text})).is_ok());
    let over = json!({"words":format!("{text}x")});
    assert_eq!(forms::response(&form, "accept", &over).unwrap_err(), ("words".to_owned(), "invalid"));
}

#[test]
fn the_client_bounds_only_form_strings_by_the_native_input_limit() {
    let contract = Value::from(operation_contract());
    let policy = &contract["policy"];
    let limit = &policy["limits"]["elicitationInput"];
    let fields = &policy["schemas"]["request"]["properties"];
    let content = &fields["elicitation"]["properties"]["content"]["additionalProperties"];
    let variants = content["anyOf"].as_array().unwrap();
    let strings: Vec<_> = variants.iter().filter(|v| v["type"] == "string").collect();
    assert_eq!(strings.len(), 1);
    assert_eq!(strings[0]["maxLength"], limit["value"]);
    assert_eq!(strings[0]["unit"], limit["unit"]);
    assert_eq!(limit["value"], forms::MAX_INPUT_SCALARS);
    assert_eq!(limit["unit"], "unicodeScalars");
    assert!(variants.iter().any(|v| v == &json!({"type":"boolean"})));
    assert!(variants.iter().any(|v| v == &json!({"type":"number"})));
    let choice = &fields["answers"]["additionalProperties"]["properties"];
    assert_eq!(choice["freeText"], json!({"type":"string"}));
    assert_eq!(contract["request"]["properties"]["elicitation"], json!({"type":"object"}));
}

#[test]
fn form_strings_are_counted_per_field_and_server_bounds_still_apply() {
    let full = "e\u{301}".repeat(8_000);
    let form = json!({"fields":[
        {"name":"first","type":"string","maxLength":16001},
        {"name":"second","type":"string"},
        {"name":"short","type":"string","minLength":1,"maxLength":1}
    ]});
    let mut content = json!({"first":full,"second":full,"short":"\u{1f642}"});
    let accepted = forms::response(&form, "accept", &content).unwrap();
    assert_eq!(accepted["content"], content);
    content["short"] = json!("e\u{301}");
    assert_eq!(forms::response(&form, "accept", &content).unwrap_err(), ("short".to_owned(), "invalid"));
    content["short"] = json!("x");
    content["first"] = json!(format!("{full} "));
    assert_eq!(forms::response(&form, "accept", &content).unwrap_err(), ("first".to_owned(), "invalid"));
}

#[test]
fn form_defaults_follow_the_same_scalar_bound_as_submitted_values() {
    let default = "\u{1f642}".repeat(16_000);
    let card = forms::card(&json!({"mode":"form","requestedSchema":{
        "type":"object","properties":{
            "at":{"type":"string","default":default},
            "over":{"type":"string","default":format!("{default}x")}
        }
    }}), "ask");
    let fields = card["fields"].as_array().unwrap();
    let at = fields.iter().find(|f| f["name"] == "at").unwrap();
    let over = fields.iter().find(|f| f["name"] == "over").unwrap();
    assert_eq!(at["default"], default);
    assert!(over.get("default").is_none());
}

#[test]
fn question_reader_failures_are_declared_before_dispatch() {
    let contract = Value::from(operation_contract());
    let errors = contract["policy"]["errors"].as_array().unwrap();
    for (input, expected) in [
        (json!({}), "missing_user_question_request_id,missing_user_question_answers"),
        (json!({"answers":{}}), "missing_user_question_request_id"),
        (json!({"requestId":"q"}), "missing_user_question_answers"),
        (json!({"requestId":"q","answers":{},"elicitation":{"action":"accept"}}),
            "ask_user_question_answer_invalid"),
    ] {
        let actual = QuestionRequest::read(&input).err().expect("refusal");
        assert_eq!(actual, expected);
        assert_eq!(errors.iter().filter(|v| v.as_str() == Some(actual.as_str())).count(), 1);
    }
}
