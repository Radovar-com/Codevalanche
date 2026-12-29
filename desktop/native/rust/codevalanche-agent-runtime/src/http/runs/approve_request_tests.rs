use super::*;
use crate::runtime::controls::current_approval_request;
use codevalanche_projects::studio::history::parse_schema;

fn base() -> Value {
    json!({"approvalId":"approval_1","scope":"network","grant":"auto"})
}

#[test]
fn request_declaration_drives_wire_policy_and_required_projections() {
    fn exportable<'a, T: RequestField<'a>>() {}
    exportable::<ApprovalId<'static>>();
    exportable::<ApprovalScope>();
    exportable::<ApprovalGrant>();
    exportable::<DenyReason<'static>>();
    exportable::<Supplied<'static, &'static str>>();
    exportable::<Supplied<'static, RequestRevision>>();

    // Independent spellings, even when the parser and exporter change together.
    assert_eq!(REQUEST_FIELDS, &["approvalId", "scope", "grant", "batched", "reason",
        "resumePrompt", "expectedRequestEventRef", "expectedRequestRevision"]);
    let op = Value::from(operation_contract());
    let wire = &op["request"];
    let policy = &op["policy"]["schemas"]["request"];
    assert_eq!(wire, &ApproveRequest::wire_schema());
    assert_eq!(policy, &ApproveRequest::policy_schema());
    assert_eq!(wire["properties"][BATCHED], <bool as Field>::schema());
    assert_eq!(wire["additionalProperties"], json!({}));
    assert_eq!(policy["additionalProperties"], false);
    for shape in [wire, policy] {
        let keys: Vec<_> = shape["properties"].as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys.as_slice(), REQUEST_FIELDS);
    }
    let required = json!(["approvalId","scope","grant"]);
    assert_eq!(json!(ApproveRequest::required()), required);
    assert_eq!(op["studio"]["required"], required);
    assert_eq!(policy["required"], required);
    let mut expected = wire.clone();
    expected["required"] = required;
    expected["additionalProperties"] = json!(false);
    expected["properties"][ID] = json!({"type":"string","minLength":1,"maxLength":512,
        "unit":"utf16","pattern":APPROVAL_PATTERN.as_str()});
    expected["properties"][SCOPE] = json!({"enum":["fs.write","remote.execute","terminal.exec","network","plugin.execute"]});
    expected["properties"][REVISION]["minimum"] = json!(1);
    assert_eq!(policy, &expected);
}

#[test]
fn renamed_request_field_breaks_parser_action_and_exported_schema() {
    let contract = Value::from(operation_contract());
    let schema = &contract["policy"]["schemas"]["request"];
    for (field, alias) in [(ID,"approval_id"), (SCOPE,"approvalScope"), (GRANT,"approvalGrant")] {
        let mut body = base();
        let value = body.as_object_mut().unwrap().remove(field).unwrap();
        body[alias] = value;
        assert!(ApproveRequest::read(&body).is_none());
        assert_eq!(decision(&body), json!({"ok":false,"error":INVALID}));
        assert!(parse_schema(schema, &body).is_err());
    }
    for (alias, value) in [
        ("isBatched", json!(true)), ("denyReason", json!("cannot allow")),
        ("nextPrompt", json!("resume here")), ("requestEventRef", json!("native-request:run_1:3")),
        ("requestRevision", json!(3)),
    ] {
        let mut body = base();
        body[alias] = value;
        assert!(parse_schema(schema, &body).is_err());
        let parsed = ApproveRequest::read(&body).unwrap();
        assert_eq!(parsed.resume_prompt, Supplied::Absent);
        assert_eq!(parsed.event_ref, Supplied::Absent);
        assert_eq!(parsed.revision, Supplied::Absent);
        assert_eq!(parsed.action(), json!({"action":"grant_approval","ok":true,"approvalId":"approval_1",
            "scope":"network","grant":"auto","decision":"allow_once","batched":false,"resumePrompt":null}));
    }
    let full = json!({"approvalId":"approval_1","scope":"terminal.exec","grant":"batch","batched":true,
        "reason":"allow session command","resumePrompt":"Continue verification",
        "expectedRequestEventRef":"native-request:run_1:3","expectedRequestRevision":3});
    assert!(ApproveRequest::read(&full).is_some());
    assert_eq!(parse_schema(schema, &full).unwrap(), full);
    for &field in REQUEST_FIELDS {
        let mut changed = schema.clone();
        let properties = changed["properties"].as_object_mut().unwrap();
        let value = properties.shift_remove(field).unwrap();
        let alias = format!("{field}_renamed");
        properties.insert(alias.clone(), value);
        for key in changed["required"].as_array_mut().unwrap() {
            if key.as_str() == Some(field) { *key = json!(alias); }
        }
        assert!(parse_schema(&changed, &full).is_err(), "{field}");
    }
}

#[test]
fn request_limits_and_units_enforce_utf16_versus_unicode_scalars() {
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["request"];
    let limits = &op["policy"]["limits"];
    assert_eq!(limits[ID], json!({"value":512,"unit":"utf16"}));
    assert_eq!(limits["denyReason"], json!({"value":1000,"unit":"unicodeScalars"}));
    assert_eq!(schema["properties"][ID]["maxLength"], limits[ID]["value"]);
    assert_eq!(schema["properties"][ID]["unit"], limits[ID]["unit"]);
    let pair = "\u{1f642}";
    let mut body = base();
    for at in ["a".repeat(512), pair.repeat(256)] {
        assert_eq!(at.encode_utf16().count(), 512);
        if at.starts_with(pair) {
            assert!(at.len() > 512);
            assert!(at.chars().count() < 512);
        }
        for (id, accepted) in [(&at, true), (&format!("{at}a"), false)] {
            body[ID] = json!(id);
            assert_eq!(ApproveRequest::read(&body).is_some(), accepted);
            assert_eq!(id.encode_utf16().count(), if accepted { 512 } else { 513 });
            if at.is_ascii() { assert_eq!(parse_schema(schema, &body).is_ok(), accepted); }
        }
    }
    let reason = pair.repeat(1000);
    assert_eq!(reason.chars().count(), 1000);
    assert!(reason.encode_utf16().count() > 1000 && reason.len() > 1000);
    let mut body = base();
    for candidate in [&reason, &format!("{reason}{pair}")] {
        body[REASON] = json!(candidate);
        assert_eq!(ApproveRequest::read(&body).unwrap().action()[REASON], json!(reason));
    }
    assert_eq!(schema["properties"][REVISION]["minimum"], 1);
    assert_eq!(RequestRevision::MIN, 1);
    body[REVISION] = json!(1);
    assert!(parse_schema(schema, &body).is_ok());
    assert_eq!(ApproveRequest::read(&body).unwrap().revision, Supplied::Typed(RequestRevision(1)));
}

#[test]
fn supplied_variants_stay_distinct_and_refusals_never_become_acceptances() {
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["request"];
    let events = [json!({"kind":"approval.requested","runId":"run_1","seq":3,
        "payload":{"approvalId":"approval_1","scope":"network"}})];
    let mut body = base();
    let absent = ApproveRequest::read(&body).unwrap();
    assert_eq!(absent.resume_prompt, Supplied::Absent);
    assert_eq!(absent.event_ref, Supplied::Absent);
    assert_eq!(absent.revision, Supplied::Absent);
    assert!(absent.decision().get(REFERENCE).is_none() && absent.decision().get(REVISION).is_none());
    assert_eq!(absent.action().get(PROMPT), Some(&Value::Null));
    assert_eq!(current_approval_request(&events, &absent.action()).unwrap().0, 0);

    body[PROMPT] = json!("Continue after approval");
    body[REFERENCE] = json!("native-request:run_1:3");
    body[REVISION] = json!(3);
    assert_eq!(parse_schema(schema, &body).unwrap(), body);
    let typed = ApproveRequest::read(&body).unwrap();
    assert_eq!(typed.resume_prompt, Supplied::Typed("Continue after approval"));
    assert_eq!(typed.event_ref, Supplied::Typed("native-request:run_1:3"));
    assert_eq!(typed.revision, Supplied::Typed(RequestRevision(3)));
    let action = typed.action();
    for field in [PROMPT, REFERENCE, REVISION] { assert_eq!(action[field], body[field]); }
    assert_eq!(current_approval_request(&events, &action).unwrap().0, 0);

    for (field, invalid) in [
        (REFERENCE, vec![Value::Null, json!(3), json!(true), json!([]), json!({})]),
        (REVISION, vec![Value::Null, json!(0), json!(-1), json!(3.5), json!("3"), json!(false), json!([])]),
    ] {
        for value in invalid {
            let mut body = base();
            body[field] = value.clone();
            assert!(parse_schema(schema, &body).is_err());
            let parsed = ApproveRequest::read(&body).unwrap();
            if field == REFERENCE { assert_eq!(parsed.event_ref, Supplied::Legacy(&body[field])); }
            else { assert_eq!(parsed.revision, Supplied::Legacy(&body[field])); }
            assert_eq!(parsed.decision().get(field), Some(&value));
            let action = parsed.action();
            assert_eq!(action.get(field), Some(&value));
            assert_eq!(current_approval_request(&events, &action).unwrap_err().code, APPROVAL_NOT_PENDING);
        }
    }
    let mut legacy = base();
    legacy[PROMPT] = json!({"legacy":1});
    assert!(parse_schema(schema, &legacy).is_err());
    let parsed = ApproveRequest::read(&legacy).unwrap();
    assert_eq!(parsed.resume_prompt, Supplied::Legacy(&legacy[PROMPT]));
    assert_eq!(parsed.action()[PROMPT], legacy[PROMPT]);

    for grant in ["auto", "batch", "deny"] {
        let mut request = base();
        request[GRANT] = json!(grant);
        let expected = ApproveRequest::read(&request).unwrap().action();
        assert_eq!(expected[BATCHED], grant == "batch");
        for supplied in [json!(false), json!(true), Value::Null, json!(42), json!({})] {
            request[BATCHED] = supplied;
            assert_eq!(ApproveRequest::read(&request).unwrap().action(), expected);
        }
    }

    let mut extras = base();
    extras[BATCHED] = json!(true);
    extras[REASON] = json!(123);
    extras["unknownLegacyField"] = json!("ignored");
    assert!(parse_schema(schema, &extras).is_err());
    let action = ApproveRequest::read(&extras).unwrap().action();
    assert_eq!(action[BATCHED], false);
    assert_eq!(action["decision"], "allow_once");
    assert!(action.get(REASON).is_none() && action.get("unknownLegacyField").is_none());

    let refuse = |bad: Value| {
        assert!(ApproveRequest::read(&bad).is_none(), "{bad}");
        assert_eq!(decision(&bad), json!({"ok":false,"error":INVALID}));
        assert!(parse_schema(schema, &bad).is_err(), "{bad}");
    };
    for bad in [Value::Null, json!([]), json!(true), json!("approve"), json!({})] { refuse(bad); }
    for (field, value) in [(ID,""), (ID," approval_1"), (ID,"approval_1\n"), (ID,"\u{feff}approval_1"),
        (SCOPE,"future.scope"), (GRANT,"allow_once")] {
        let mut bad = base();
        bad[field] = json!(value);
        refuse(bad);
    }
    for field in [GRANT, SCOPE, ID] {
        let mut bad = base();
        bad.as_object_mut().unwrap().remove(field);
        refuse(bad);
    }
}
