//! Interrupt exactly one call to the production map or status writer.
use super::*;
use codevalanche_projects::studio::history::parse_schema;
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
};

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault {
    Rename,
    Omit,
    Type,
}

#[derive(Clone, Copy, Debug)]
enum Change {
    Member(usize, Fault),
    Status,
}

#[derive(Default)]
struct Trace {
    change: Option<Change>,
    case: Option<&'static str>,
    keys: Vec<&'static str>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Trace>> = const { RefCell::new(None) };
}

pub(super) fn begin(case: &'static str, status: u16) -> u16 {
    ACTIVE.with_borrow_mut(|probe| {
        let Some(p) = probe else { return status };
        assert!(p.case.replace(case).is_none());
        if matches!(p.change, Some(Change::Status)) {
            if status == 200 {
                201
            } else {
                200
            }
        } else {
            status
        }
    })
}

pub(super) fn writing(key: &'static str) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|probe| {
        let p = probe.as_mut()?;
        let i = p.keys.len();
        p.keys.push(key);
        match p.change {
            Some(Change::Member(index, fault)) if i == index => Some(fault),
            _ => None,
        }
    })
}

fn emit(writer: &impl Fn() -> Result<Response>, change: Option<Change>) -> (Response, Trace) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            ACTIVE.take();
        }
    }
    assert!(ACTIVE
        .replace(Some(Trace {
            change,
            ..Trace::default()
        }))
        .is_none());
    let _reset = Reset;
    let response = writer().unwrap();
    (response, ACTIVE.take().unwrap())
}

fn check(
    contracts: &[Value],
    case: &str,
    status: u16,
    headers: &[(&str, &str)],
    expected: Value,
    writer: impl Fn() -> Result<Response>,
) -> usize {
    let contract = contracts.iter().find(|c| c["case"] == case).unwrap();
    assert_eq!(contract["status"], status);
    let shape = &contract["response"];
    let (baseline, trace) = emit(&writer, None);
    assert_eq!(trace.case, Some(case));
    assert_eq!(baseline.status, status);
    let mut exact = BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]);
    for &(key, value) in headers {
        exact.insert(key.to_owned(), value.to_owned());
    }
    assert_eq!(baseline.headers, exact, "{case}");
    assert_eq!(baseline.body, serde_json::to_vec(&expected).unwrap(), "{case}");
    assert_eq!(parse_schema(shape, &expected).unwrap(), expected);
    assert_eq!(json!(trace.keys), shape["required"]);
    let mut changes = vec![Change::Status];
    for i in 0..trace.keys.len() {
        for fault in [Fault::Rename, Fault::Omit, Fault::Type] {
            changes.push(Change::Member(i, fault));
        }
    }
    for &change in &changes {
        let (altered, observed) = emit(&writer, Some(change));
        assert_eq!(observed.case, trace.case);
        assert_eq!(observed.keys, trace.keys);
        assert_eq!(altered.headers, baseline.headers);
        let body: Value = serde_json::from_slice(&altered.body).unwrap();
        match change {
            Change::Status => {
                assert_ne!(altered.status, status);
                assert_eq!(altered.body, baseline.body);
            }
            Change::Member(i, _) => {
                assert_eq!(altered.status, status);
                assert_ne!(body.get(trace.keys[i]), expected.get(trace.keys[i]));
                for &key in &trace.keys {
                    if key != trace.keys[i] {
                        assert_eq!(body.get(key), expected.get(key));
                    }
                }
                assert!(parse_schema(shape, &body).is_err(), "{case} {change:?}");
            }
        }
        println!(
            "\nCV_CONVERSATION_SAMPLE {}",
            json!({
                "case":case,"valid":false,"status":altered.status,"body":body
            })
        );
    }
    println!(
        "\nCV_CONVERSATION_SAMPLE {}",
        json!({
            "case":case,"valid":true,"status":status,"body":expected
        })
    );
    changes.len()
}

fn context() -> activity_context::Snapshot {
    activity_context::Snapshot {
        workspace_id: "w".into(),
        conversation_id: "c".into(),
        account_id: "local".into(),
        revision: 3,
        project_instructions: "instructions".into(),
        notes: "notes".into(),
        recap: activity_context::Recap {
            status: "empty".into(),
            text: JsString::default(),
            source_message_id: None,
            updated_at: "2026-01-02T03:04:05.123Z".into(),
        },
        pinned_messages: vec![],
        markers: vec![],
        updated_at: "2026-01-02T03:04:05.123Z".into(),
    }
}

fn report_fixture() -> projection::Report {
    projection::Report {
        resume_origin: None,
        workspace_id: "w".into(),
        workspace_name: "test".into(),
        template_id: "t".into(),
        readiness_status: "ready".into(),
        entries: vec![],
        entry_total: 0,
        entry_limit: Some(80),
        entries_truncated: false,
        prompt_presets: vec![],
        generated_at: "t".into(),
        model_id: None,
        model_preference: None,
        reasoning_effort: None,
        permission_mode: None,
        projectless_task: false,
    }
}

#[test]
fn export_conversation_replies() {
    let contracts = conversation_reply_contracts();
    let mut seen = BTreeSet::new();
    let mut total = 0;
    macro_rules! sample {
        ($name:literal, $status:literal, $headers:expr, $body:expr, $writer:expr) => {{
            seen.insert($name);
            total += check(&contracts, $name, $status, $headers, $body, || $writer);
        }};
    }
    let raw = r#"{"id":"c","title":"Title"}"#;
    let rows = format!("[{raw}]");
    let row: Value = serde_json::from_str(raw).unwrap();
    let one = json!({"ok":true,"conversation":row});
    sample!("create", 201, &[], one.clone(), created(raw));
    sample!("fork", 201, &[], one.clone(), forked(raw));
    sample!("update", 200, &[], one.clone(), updated(raw, None));
    sample!(
        "update",
        200,
        &[
            ("x-codevalanche-conversation-list-revision", "rev"),
            ("x-codevalanche-conversation-list-storage-stamp", "stamp"),
        ],
        one,
        updated(raw, Some(("rev".into(), "stamp".into())))
    );
    let deletion = Erased {
        row: true,
        message_stores: 1,
        left_for_later: 2,
        ..Default::default()
    };
    sample!(
        "erase",
        200,
        &[],
        json!({"ok":true,"erased":deletion}),
        erased(&deletion)
    );
    sample!(
        "list_full",
        200,
        &[],
        json!({"ok":true,"conversations":[]}),
        listed("[]", None)
    );
    sample!(
        "list_full",
        200,
        &[("x-codevalanche-conversation-list-revision", "rev")],
        json!({"ok":true,"conversations":[row]}),
        listed(&rows, Some("rev".into()))
    );
    for (enabled, next) in [(false, None), (true, None), (true, Some("next"))] {
        sample!(
            "list_page",
            200,
            &[],
            json!({
                "ok":true,"conversations":[row],"nextCursor":next,"totalCount":2,"paged":enabled
            }),
            paged(&rows, next, 2, enabled)
        );
    }
    let report = report_fixture();
    sample!(
        "read_report",
        200,
        &[],
        json!({"ok":true,"report":report}),
        super::report(&report)
    );
    let slice_value = json!({
        "selectedConversationId":"c","selectedConversationArchived":false,
        "agentLoopHistory":[],"startProvenance":null,"conversationReport":report
    });
    let raw_slice = serde_json::value::to_raw_value(&slice_value).unwrap();
    let page: Json = serde_json::from_str(r#"{"returned":0}"#).unwrap();
    let cache = ("cache-control", "no-store");
    let window = json!({"ok":true,"slice":slice_value,"revision":"body-rev","page":{"returned":0}});
    sample!(
        "read_slice",
        200,
        &[cache],
        window.clone(),
        slice(&raw_slice, &"body-rev".into(), &page, None)
    );
    sample!(
        "read_slice",
        200,
        &[cache, ("x-codevalanche-transcript-source-revision", "witness")],
        window,
        slice(&raw_slice, &"body-rev".into(), &page, Some("witness".into()))
    );
    sample!(
        "read_unchanged",
        200,
        &[cache, ("x-codevalanche-transcript-source-probes", "3")],
        json!({"ok":true,"unchanged":true}),
        unchanged(3)
    );
    sample!(
        "read_gone",
        410,
        &[],
        json!({
            "ok":false,"code":"conversation_permanently_deleted","error":"gone"
        }),
        super::super::failure(
            RouteId::Conversation,
            "GET",
            Error::new(410, "conversation_permanently_deleted", "gone")
        )
    );
    let message: Message = serde_json::from_str(
        r#"{"id":"m","conversationId":"c","role":"user","title":"t","body":"b","createdAt":"t"}"#,
    )
    .unwrap();
    sample!(
        "append_empty",
        200,
        &[],
        json!({"ok":true,"messages":[]}),
        appended(&[])
    );
    sample!(
        "append_rows",
        201,
        &[],
        json!({"ok":true,"messages":[message]}),
        appended(std::slice::from_ref(&message))
    );
    sample!(
        "remove_runs",
        200,
        &[],
        json!({"ok":true,"removedCount":0}),
        removed(0)
    );
    let goal = json!({"id":"g","status":"active","objective":"Plan","workspaceId":"w","conversationId":"c"});
    let listed_goals = json!({"goals":[goal],"activeGoal":goal});
    sample!("read_goals", 200, &[], json!({"ok":true,"goals":[goal],"activeGoal":goal}),
        goals::list(&listed_goals));
    sample!("read_goals", 200, &[], json!({"ok":true,"goals":[],"activeGoal":null}),
        goals::list(&json!({"goals":[],"activeGoal":null})));
    let read_error = |message| super::super::failure(RouteId::Goals, "GET", Error::new(500, "", message));
    sample!("goals_not_found", 404, &[], json!({"ok":false,"error":"not found","goals":[],"activeGoal":null}),
        read_error("not found"));
    sample!("goals_unavailable", 409, &[], json!({"ok":false,"error":"completion conflict","goals":[],"activeGoal":null}),
        read_error("completion conflict"));
    sample!("goals_failed", 500, &[], json!({"ok":false,"error":"invalid","goals":[],"activeGoal":null}),
        read_error("invalid"));
    sample!("write_goals", 200, &[], json!({"ok":true,"goals":[goal],"activeGoal":goal}),
        goals::write(&listed_goals, false));
    let written = json!({"goals":[goal],"activeGoal":goal,"goal":goal});
    sample!("set_goal", 201, &[], json!({"ok":true,"goals":[goal],"activeGoal":goal,"goal":goal}),
        goals::write(&written, true));
    let issue = json!({"path":["objective"],"code":"too_small"});
    sample!("goal_invalid", 400, &[], json!({"ok":false,"error":"invalid","issues":[issue]}),
        goals::invalid("invalid", std::slice::from_ref(&issue)));
    let write_error = |code, message| super::super::failure(RouteId::Goals, "POST", Error::new(500, code, message));
    sample!("goal_rejected", 400, &[], json!({"ok":false,"error":"goal_control_invalid"}),
        write_error("goal_control_invalid", "invalid"));
    sample!("goal_not_found", 404, &[], json!({"ok":false,"error":"not found"}),
        write_error("", "not found"));
    sample!("goal_conflict", 409, &[], json!({"ok":false,"error":"goal_capacity_reached"}),
        write_error(crate::goals::GOAL_CAPACITY_REACHED, "full"));
    sample!("goal_failed", 500, &[], json!({"ok":false,"error":"invalid"}),
        write_error("", "invalid"));
    let snapshot = context();
    sample!(
        "read_context",
        200,
        &[],
        json!({"ok":true,"context":snapshot}),
        loaded(&snapshot)
    );
    sample!(
        "save_context",
        200,
        &[],
        json!({"ok":true,"context":snapshot}),
        saved(&snapshot)
    );
    for current in [None, Some(4_u64)] {
        let failure = || {
            let error = Error::new(409, "", "stale");
            let error = match current {
                Some(n) => error.with_details(json!({"currentRevision":n})),
                None => error,
            };
            super::super::failure(RouteId::ActivityContext, "PATCH", error)
        };
        sample!(
            "context_conflict",
            409,
            &[],
            json!({
                "ok":false,"error":"Activity context changed in another request.","currentRevision":current
            }),
            failure()
        );
    }
    let hit = json!({
        "conversationId":"c","messageId":"m","role":"user","createdAt":"2026-01-02T03:04:05.123Z",
        "snippet":"abc","snippetMatchStart":0,"snippetMatchLength":3
    });
    for (results, next, count) in [(json!([]), None, 0), (json!([hit]), Some("n"), 2)] {
        let result = json!({"results":results,"nextCursor":next,"totalMatches":count});
        sample!(
            "find",
            200,
            &[],
            json!({
                "ok":true,"results":results,"nextCursor":next,"totalMatches":count
            }),
            search(&result)
        );
    }
    assert_eq!(seen.len(), contracts.len());
    let methods: BTreeSet<_> = contracts
        .iter()
        .map(|c| (c["path"].as_str().unwrap(), c["method"].as_str().unwrap()))
        .collect();
    let expected: BTreeSet<_> = routes::DEFINITIONS
        .iter()
        .filter(|r| {
            matches!(
                r.id,
                RouteId::Conversation
                    | RouteId::Conversations
                    | RouteId::ConversationById
                    | RouteId::Search
                    | RouteId::Goals
                    | RouteId::ActivityContext
                    | RouteId::Messages
                    | RouteId::Fork
            )
        })
        .flat_map(|r| r.methods.iter().map(move |&m| (r.path, m)))
        .collect();
    assert_eq!(methods, expected);
    assert_eq!(methods.len(), 13);
    assert_eq!(total, 348);
    println!(
        "\nCV_CONVERSATION_REPLIES {}",
        json!({"cases":contracts,"mutations":total})
    );
}

#[test]
fn legacy_text_and_null_cursors_remain_lossless() {
    let raw = r#"{"id":"c","title":"\ud800"}"#;
    let rows = format!("[{raw}]");
    let expected = format!(r#"{{"ok":true,"conversation":{raw}}}"#);
    for response in [created(raw), forked(raw), updated(raw, None)] {
        assert_eq!(response.unwrap().body, expected.as_bytes());
    }
    assert_eq!(
        listed(&rows, None).unwrap().body,
        format!(r#"{{"ok":true,"conversations":{rows}}}"#).as_bytes()
    );
    assert_eq!(
        paged(&rows, None, 1, false).unwrap().body,
        format!(r#"{{"ok":true,"conversations":{rows},"nextCursor":null,"totalCount":1,"paged":false}}"#)
            .as_bytes()
    );
    assert!(created("{").is_err());
    assert!(search(&json!({"results":[],"totalMatches":0})).is_err());
    assert!(search(&json!({"results":[],"nextCursor":false,"totalMatches":0})).is_err());
}

#[test]
fn older_conflicts_and_unpaired_slice_text_stay_on_the_wire() {
    let old = Error::new(409, "", "stale").with_details(json!({"currentRevision":"4"}));
    let response = super::super::failure(RouteId::ActivityContext, "PATCH", old).unwrap();
    assert_eq!(response.status, 409);
    assert_eq!(
        serde_json::from_slice::<Value>(&response.body).unwrap()["currentRevision"],
        "4"
    );
    let raw = r#"{"title":"\udfff"}"#;
    let page: Json = serde_json::from_str("{}").unwrap();
    let slice = slice(serde_json::from_str(raw).unwrap(), &"r".into(), &page, None).unwrap();
    assert_eq!(
        slice.body,
        format!(r#"{{"ok":true,"slice":{raw},"revision":"r","page":{{}}}}"#).as_bytes()
    );
}
