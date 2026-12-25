use super::*;
use crate::{
    http::runs::{edge, query, waiting_request},
    runtime::controls::current_approval_request,
};
use codevalanche_projects::studio::history::parse_schema;

fn input() -> Value {
    json!({"approvalId":"approval_1", "scope":"network", "grant":"auto"})
}

fn asked(seq: u64) -> Value {
    json!({"kind":"approval.requested", "runId":"run_1", "seq":seq,
        "payload":{"approvalId":"approval_1","scope":"network"}})
}

fn context() -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: Default::default(),
            profile_dir: Default::default(),
            home_dir: Default::default(),
            tenant_id: "fixture".into(),
            owner_id: "fixture".into(),
            now: String::new(),
            authorization: None,
        },
        request_id: "req_1".into(),
        now: String::new(),
    }
}

fn consume(response: ApproveResponse<'_>, status: u16) -> Value {
    let reply = response.respond(&context(), "run_1").unwrap();
    assert_eq!(reply.status, status);
    let value: Value = serde_json::from_slice(&reply.body).unwrap();
    let schema = response_schema();
    assert_eq!(parse_schema(&schema, &value).unwrap(), value);
    let matching = schema["oneOf"].as_array().unwrap().iter()
        .filter(|branch| parse_schema(branch, &value).is_ok()).count();
    assert_eq!(matching, 1, "{value}");
    value
}

#[test]
fn legacy_wire_is_the_precise_contracts_existing_projection() {
    let document: Value = serde_json::from_str(include_str!("../message_contract.json")).unwrap();
    let mut operation = operation_contract();
    let policy = operation.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(operation, document["operations"]["runs.approve"]);
    assert_eq!(policy["schemas"]["request"]["required"], operation["studio"]["required"]);
    assert_eq!(policy["limits"]["approvalId"], json!({"unit":"utf16","value":512}));
    assert_eq!(policy["limits"]["denyReason"], json!({"unit":"unicodeScalars","value":1000}));
    assert_eq!(policy["limits"]["resumePrompt"], json!({"unit":"utf16","value":200}));
    assert_eq!(policy["deadlines"]["engine"], json!({"value":null,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["nativeReply"], json!({"value":6000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["clientAttempt"], json!({"value":300000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["commandWait"], json!({"value":30000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["recoveryStart"], json!({"value":30000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["recoveryLock"], json!({"value":30000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["receiptRetention"], json!({"value":900000,"unit":"ms"}));
    assert_eq!(policy["values"]["approvalScopes"],
        json!(["fs.write","remote.execute","terminal.exec","network","plugin.execute"]));
    assert_eq!(policy["values"]["approvalGrants"], json!(["auto","batch","deny"]));
    assert_eq!(policy["values"]["approvalDecisions"], json!(["allow_once","allow_session","deny"]));
    let codes = policy["errors"].as_array().expect("approval error vocabulary");
    for code in ["native_approval_input_invalid", "native_approval_not_delivered"] {
        assert_eq!(codes.iter().filter(|value| value.as_str() == Some(code)).count(), 1, "{code}");
    }
}

#[test]
fn all_advertised_scopes_and_grants_reach_only_the_declared_decision() {
    let contract = operation_contract();
    let policy = &contract["policy"];
    let catalog = &policy["values"];
    for scope in catalog["approvalScopes"].as_array().unwrap() {
        for (index, grant) in catalog["approvalGrants"].as_array().unwrap().iter().enumerate() {
            let mut raw = json!({"approvalId":"approval_1","scope":scope,"grant":grant,"batched":grant != "batch"});
            assert_eq!(parse_schema(&policy["schemas"]["request"], &raw).unwrap(), raw);
            raw["action"] = json!("foreign_action");
            raw["decision"] = json!("foreign_decision");
            raw["boundary"] = json!("global");
            raw["nativeRequest"] = json!({});
            let request = ApproveRequest::read(&raw).unwrap();
            assert_eq!(request.decision(), edge::approval(&raw));
            assert_eq!(request.action(), json!({
                "ok":true,"approvalId":"approval_1","scope":scope,"grant":grant,
                "decision":catalog["approvalDecisions"][index],"action":"grant_approval",
                "batched":grant == "batch","resumePrompt":null
            }));
        }
    }
}

#[test]
fn unsupported_or_malformed_input_never_defaults_to_a_grant() {
    let refused = json!({"ok":false,"error":"native_approval_input_invalid"});
    let contract = operation_contract();
    let codes = &contract["policy"]["values"]["invalidInputErrors"];
    assert_eq!(codes, &json!([refused["error"]]));
    assert_eq!(contract["policy"]["errors"].as_array().unwrap().iter().filter(|v| *v == &codes[0]).count(), 1);
    let schema = &contract["policy"]["schemas"]["request"];
    let reject = |body: Value| {
        assert!(ApproveRequest::read(&body).is_none(), "{body}");
        assert_eq!(edge::approval(&body), refused);
        assert!(parse_schema(schema, &body).is_err(), "{body}");
    };
    for bad in [Value::Null, json!(false), json!(7), json!("auto"), json!([]), json!({})] {
        reject(bad);
    }
    for key in ["approvalId", "scope", "grant"] {
        let mut missing = input();
        missing.as_object_mut().unwrap().remove(key);
        reject(missing);
        for bad in [Value::Null, json!(true), json!(0), json!([]), json!({"auto":null}), json!("")] {
            let mut value = input();
            value[key] = bad;
            reject(value);
        }
    }
    for (field, invalid) in [
        ("scope","once"), ("scope","command"), ("scope","Network"), ("scope","network "),
        ("grant","ask"), ("grant","allow_once"), ("grant","deny "), ("grant","future"),
        ("approvalId"," a"), ("approvalId","a "), ("approvalId","a\u{0000}b"), ("approvalId","a\u{007f}"),
    ] {
        let mut value = input();
        value[field] = json!(invalid);
        reject(value);
    }
    assert_eq!(consume(ApproveResponse::Refused(ApprovalFailure::InvalidInput), 400), refused);
}

#[test]
fn the_id_and_reason_have_distinct_unicode_units_and_different_overflow_behavior() {
    let mut body = input();
    let pair = "\u{1f642}";
    body["approvalId"] = json!(pair.repeat(256));
    body["reason"] = json!(format!("{}x", pair.repeat(1000)));
    let action = ApproveRequest::read(&body).unwrap().action();
    assert_eq!(action["approvalId"], body["approvalId"]);
    assert_eq!(action["reason"], json!(pair.repeat(1000)));
    body["approvalId"] = json!(format!("{}x", pair.repeat(256)));
    assert!(ApproveRequest::read(&body).is_none());
    assert!(query::read_id(&pair.repeat(512)));
    assert!(!query::read_id(&pair.repeat(513)));
    for valid in ["a b", "\u{85}", "a\u{feff}b", "e\u{301}"] {
        body["approvalId"] = json!(valid);
        assert_eq!(edge::approval(&body)["approvalId"], valid);
    }
    for invalid in ["\u{feff}a", "a\u{3000}", "\u{a0}a", "a\nb", "a\u{1f}b"] {
        body["approvalId"] = json!(invalid);
        assert!(ApproveRequest::read(&body).is_none());
    }
}

#[test]
fn id_pattern_keeps_the_existing_trim_and_control_rules_at_both_ends() {
    let contract = operation_contract();
    let schema = &contract["policy"]["schemas"]["request"];
    let mut body = input();
    for scalar in (0..=0xa0).chain(0x2000..=0x200b).chain([
        0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff, 0x1f642,
    ]) {
        let c = char::from_u32(scalar).unwrap();
        for id in [format!("{c}a"), format!("a{c}"), format!("a{c}b")] {
            let accepted = crate::projection::js_trim(&id) == id && !c.is_ascii_control();
            body["approvalId"] = json!(id);
            assert_eq!(ApproveRequest::read(&body).is_some(), accepted, "{id:?}");
            assert_eq!(parse_schema(schema, &body).is_ok(), accepted, "{id:?}");
        }
    }
}

#[test]
fn old_optional_fields_keep_their_original_action_shape() {
    let mut raw = input();
    raw["reason"] = json!(42);
    raw["batched"] = json!("true");
    raw["resumePrompt"] = json!({"legacy":true});
    let action = ApproveRequest::read(&raw).unwrap().action();
    assert!(action.get("reason").is_none());
    assert_eq!(action["batched"], false);
    assert_eq!(action["resumePrompt"], raw["resumePrompt"]);
    assert_eq!(action["decision"], "allow_once");
    assert!(parse_schema(&operation_contract()["policy"]["schemas"]["request"], &raw).is_err());
}

#[test]
fn an_invalid_occurrence_cannot_turn_into_an_omitted_legacy_occurrence() {
    let events = [asked(3)];
    let check = |body: &Value| {
        let action = ApproveRequest::read(body).unwrap().action();
        for field in ["expectedRequestEventRef", "expectedRequestRevision"] {
            assert_eq!(action.get(field), body.get(field));
            assert_eq!(edge::approval(body).get(field), body.get(field));
        }
        current_approval_request(&events, &action).map(|(index, _)| index)
    };
    let mut body = input();
    assert_eq!(check(&body).unwrap(), 0);
    for value in [Value::Null, json!(false), json!(-1), json!(0), json!(3.5), json!("3"), json!(4)] {
        body["expectedRequestRevision"] = value;
        assert_eq!(check(&body).unwrap_err().code, "codevalanche_agent_approval_not_pending");
    }
    body["expectedRequestRevision"] = json!(3);
    assert_eq!(check(&body).unwrap(), 0);
    for value in [Value::Null, json!(3), json!([]), json!("native-request:run_2:3")] {
        body["expectedRequestEventRef"] = value;
        assert_eq!(check(&body).unwrap_err().code, "codevalanche_agent_approval_not_pending");
    }
    body["expectedRequestEventRef"] = json!("native-request:run_1:3");
    assert_eq!(check(&body).unwrap(), 0);
    body.as_object_mut().unwrap().remove("expectedRequestRevision");
    assert_eq!(check(&body).unwrap(), 0);
    body["scope"] = json!("fs.write");
    assert_eq!(check(&body).unwrap_err().code, "codevalanche_agent_approval_scope_mismatch");
}

#[test]
fn journal_projection_and_owner_select_the_same_current_native_request() {
    let start = json!({"kind":"run.started","runId":"run_1","seq":1,
        "payload":{"runtimeContractVersion":1,"nativeRunBinding":{"runId":"run_1"}}});
    let mut unknown = asked(5);
    unknown["payload"] = json!({"approvalId":"other","scope":"future"});
    let events = [start, asked(2), asked(4), unknown];
    let state = json!({"pendingApprovalIds":["approval_1","other"],"toolCalls":[]});
    let (kind, id, revision) = waiting_request(&state, &events).unwrap();
    assert_eq!((kind, id.as_deref(), revision), ("approval", Some("approval_1"), Some(4)));
    let mut body = input();
    let act = |value: &Value| ApproveRequest::read(value).unwrap().action();
    assert_eq!(current_approval_request(&events, &act(&body)).unwrap_err().code, APPROVAL_NOT_PENDING);
    body["expectedRequestRevision"] = json!(revision);
    assert_eq!(current_approval_request(&events, &act(&body)).unwrap().0, 2);
    body["expectedRequestRevision"] = json!(2);
    assert_eq!(current_approval_request(&events, &act(&body)).unwrap_err().code, APPROVAL_NOT_PENDING);
}

#[test]
fn closed_approval_errors_match_only_final_refusals_of_the_current_request() {
    let contract = operation_contract();
    let policy = &contract["policy"];
    let catalog = policy["errors"].as_array().unwrap();
    let closed = &policy["values"]["closedRequestErrors"];
    let refusal = |error| ApproveResponse::Refused(ApprovalFailure::from_owner(error));
    let stale = consume(refusal(AgentError::new(409, "approval_not_pending", "stale")), 409);
    let expired = consume(refusal(AgentError::new(409, NATIVE_APPROVAL_EXPIRED, "expired")), 409);
    let mut lost = AgentError::new(409, NATIVE_APPROVAL_NOT_DELIVERED, "undelivered");
    lost.details = Some(json!({"decided":true,"delivered":false}));
    let lost = consume(refusal(lost), 409);
    assert_eq!(lost["decided"], true);
    assert_eq!(lost["delivered"], false);
    assert_eq!(closed, &json!([stale["error"], expired["code"], lost["code"]]));
    let entries = closed.as_array().unwrap();
    for code in entries {
        assert_eq!(entries.iter().filter(|v| *v == code).count(), 1);
        assert_eq!(catalog.iter().filter(|v| *v == code).count(), 1);
    }
    let mismatch = consume(refusal(AgentError::new(400, "approval_scope_mismatch", "wrong")), 400);
    let invalid = consume(ApproveResponse::Refused(ApprovalFailure::InvalidInput), 400);
    assert!(!entries.contains(&invalid["error"]));
    assert!(!entries.contains(&mismatch["error"]));
    let conflict = super::super::command_receipts::COMMAND_ID_CONFLICT;
    assert!(!entries.contains(&json!(conflict)));
}

#[test]
fn approval_receipts_are_disjoint_and_preserve_wire_state_and_native_details() {
    let mut state = WireProjection::empty();
    std::sync::Arc::make_mut(&mut state.state)["runId"] = json!("run_1");
    let recorded = consume(ApproveResponse::Recorded(&state), 200);
    assert_eq!(recorded["requestId"], "req_1");
    assert_eq!(recorded["state"]["runId"], "run_1");
    assert_eq!(recorded["state"]["status"], "idle");
    let resumed = consume(ApproveResponse::Resumed("run_2".into()), 200);
    assert_eq!(resumed, json!({"ok":true,"runId":"run_1","delivered":false,"resumed":true,"nextRunId":"run_2"}));
    let failure = |error| ApproveResponse::Refused(ApprovalFailure::from_owner(error));
    let expired = consume(failure(AgentError::new(409, NATIVE_APPROVAL_EXPIRED, "expired")), 409);
    assert_eq!(expired, json!({"ok":false,"code":"native_approval_expired","error":"expired"}));
    let mut lost = AgentError::new(409, NATIVE_APPROVAL_NOT_DELIVERED, "not delivered");
    lost.details = Some(json!({"decided":true,"delivered":false}));
    let lost = consume(failure(lost), 409);
    assert_eq!(lost, json!({"ok":false,"code":"native_approval_not_delivered",
        "error":"not delivered","decided":true,"delivered":false}));
    for (source, status, expected) in [
        ("approval_not_pending", 409, "codevalanche_agent_approval_not_pending"),
        ("approval_scope_mismatch", 400, "codevalanche_agent_approval_scope_mismatch"),
        ("run_terminal:run_1:run.failed", 409, "run_terminal:run_1:run.failed"),
        ("run_terminal", 200, "run_terminal"),
        ("other_owner_error", 200, "other_owner_error"),
    ] {
        let body = consume(failure(AgentError::new(409, source, source)), status);
        assert_eq!(body, json!({"requestId":"req_1","ok":false,"runId":"run_1","error":expected}));
    }
    let schema = response_schema();
    for bad in [
        json!({"ok":true}), json!({"ok":"true","state":{"status":"idle"}}),
        json!({"ok":true,"state":{}}), json!({"ok":true,"state":{"status":false}}),
        json!({"ok":false}), json!({"ok":false,"error":"failed","resumed":true}),
        json!({"ok":true,"runId":"run_1","delivered":true,"resumed":true,"nextRunId":"run_2"}),
        json!({"ok":true,"runId":"run_1","delivered":false,"resumed":true,"nextRunId":{}}),
        json!({"ok":false,"code":"native_approval_not_delivered","error":"failed","decided":true,"delivered":true}),
    ] {
        assert!(parse_schema(&schema, &bad).is_err(), "{bad}");
    }
}
