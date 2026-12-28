use super::super::{is_transfer_id, ACTIVE, ASSISTANT, FORMAT, ID_PREFIX, UNREPRESENTABLE, USER};
use super::*;
use crate::routes::{
    RouteId::{ConversationExport, ConversationImport, ConversationImportPreview},
    DEFINITIONS,
};
use codevalanche_projects::studio::history::parse_schema;
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault {
    Rename,
    Omit,
    Type,
}

#[derive(Default)]
struct Probe {
    change: Option<(usize, Fault)>,
    status: bool,
    route: Option<RouteId>,
    schema: Value,
    keys: Vec<String>,
}
thread_local! {
    static PROBE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(super) fn writing(key: &str) -> Option<Fault> {
    PROBE.with_borrow_mut(|state| {
        let p = state.as_mut()?;
        let i = p.keys.len();
        p.keys.push(key.into());
        p.change.filter(|(n, _)| *n == i).map(|(_, fault)| fault)
    })
}

pub(super) fn begin<T: Field>(route: RouteId, status: u16) -> u16 {
    PROBE.with_borrow_mut(|state| {
        let Some(p) = state else { return status };
        assert!(p.route.replace(route).is_none());
        p.schema = T::schema();
        if p.status {
            599
        } else {
            status
        }
    })
}

fn operation<T: Operation>() -> Value {
    let def = DEFINITIONS.iter().find(|def| def.id == T::ROUTE).unwrap();
    let [method] = def.methods else {
        panic!("ambiguous archive operation")
    };
    let response: fn() -> Value = T::schema;
    json!({
        "method":method, "path":def.path, "status":T::STATUS,
        "noStore":no_store(T::ROUTE), "response":response(),
        "refusal":Refusal::schema()
    })
}

fn message() -> TransferMessage {
    TransferMessage {
        role: "user".into(),
        title: "Subject".into(),
        body: "Text".into(),
        created_at: "2026-01-01T00:00:00Z".into(),
    }
}

fn file() -> Archive {
    Archive {
        format: FORMAT.into(),
        sha256: "a".repeat(64),
        transcript: Transcript {
            title: "Example".into(),
            messages: vec![message()],
        },
    }
}

// Keep validation in the native owner. Exercise the boundary with synthetic
// values only. Neither hashing nor a project or a file is needed here.
#[test]
fn export_studio_archive_contract() {
    let roles = [USER, ASSISTANT];
    let title_utf16 = 120;
    let label_points = 160;
    let digest_digits = 64;
    for role in roles {
        let mut row = message();
        row.role = role.into();
        row.title = "🦊".repeat(label_points).into();
        let mut t = Transcript {
            title: "🦊".repeat(title_utf16 / 2).into(),
            messages: vec![row],
        };
        t.validate().unwrap();
        t.title = "x".repeat(title_utf16 + 1).into();
        assert!(t.validate().is_err());
        t.title = "title".into();
        t.messages[0].title = "x".repeat(label_points + 1).into();
        assert!(t.validate().is_err());
    }
    for (field, invalid) in [
        ("role", "agent"),
        ("title", ""),
        ("body", ""),
        ("createdAt", "2026-02-30T00:00:00Z"),
    ] {
        let mut t = file().transcript;
        let row = &mut t.messages[0];
        match field {
            "role" => row.role = invalid.into(),
            "title" => row.title = invalid.into(),
            "body" => row.body = invalid.into(),
            _ => row.created_at = invalid.into(),
        }
        assert!(t.validate().is_err());
    }
    let id = |digest: String| is_transfer_id(&format!("{ID_PREFIX}{digest}"));
    assert!(id("f".repeat(digest_digits)));
    assert!(!id("f".repeat(digest_digits - 1)) && !id("f".repeat(digest_digits + 1)));
    assert!(!id("g".repeat(digest_digits)) && !id("F".repeat(digest_digits)));
    let contract = json!({
        "export":operation::<Archive>(), "preview":operation::<Preview<'_>>(),
        "import":operation::<Imported>(), "handoff":operation::<Handoff>(),
        "report":operation::<History>(), "deleted":Deleted::schema(),
        "allQuery":format!("?{ENTRY_QUERY}={ALL}"),
        "entryLimit":projection::ReportOptions::default().entry_limit,
        "format":FORMAT, "bytes":TRANSFER_JSON_BYTES,
        "idPrefix":ID_PREFIX, "digestDigits":digest_digits,
        "titleUtf16":title_utf16, "labelCodePoints":label_points, "roles":roles,
        "errors":[UNREPRESENTABLE,ACTIVE],
    });
    println!("\nCV_STUDIO_ARCHIVE {contract}");
}

fn history() -> projection::Report {
    let entry = Entry {
        id: "m".into(),
        kind: "user".into(),
        title: "Title".into(),
        body: "Text".into(),
        status: "neutral".into(),
        changed_paths: vec!["p".into()],
        changed_files: vec![],
        changed_file_diffs: vec![],
        coordination_file_diffs: vec![],
        related_id: None,
        origin: Some(Origin {
            task_id: "t".into(),
            provider_id: None,
            task_title: Some("Task".into()),
        }),
        created_at: "now".into(),
        steer_segment_lead: Some("lead".into()),
        extra: serde_json::from_str(r#"{"attachments":[]}"#).unwrap(),
    };
    projection::Report {
        resume_origin: Some(json!({"conversationId":"c","sourceConversationId":"s","firstEntryId":null})),
        workspace_id: "w".into(),
        workspace_name: "Project".into(),
        template_id: "a".into(),
        readiness_status: "ok".into(),
        entries: vec![entry],
        entry_total: 1,
        entry_limit: None,
        entries_truncated: false,
        prompt_presets: vec![],
        generated_at: "now".into(),
        model_id: None,
        model_preference: None,
        reasoning_effort: None,
        permission_mode: None,
        projectless_task: false,
    }
}

fn source() -> HandoffSource {
    HandoffSource {
        entries: vec![HandoffEntry {
            kind: "agent".into(),
            body: "Result".into(),
            changed_paths: vec![],
            status: "success".into(),
        }],
        execution_context: None,
    }
}

#[test]
fn archive_bytes_match_legacy_serde() {
    let mut archive = file();
    archive.transcript.messages[0].body = JsString::from_units(vec![0xd800]);
    let bytes = serde_json::to_vec(&archive).unwrap();
    let page = Preview {
        title: &archive.transcript.title,
        messages: archive.transcript.messages.iter().collect(),
        total: 1,
        pending: 1,
        will_create_conversation: true,
    };
    let expected = serde_json::to_vec(&page).unwrap();
    assert_eq!(preview(page).unwrap().body, expected);
    assert_eq!(export(archive).unwrap().body, bytes);

    let mut data = history();
    data.entries[0].body = JsString::from_units(vec![0xdc00]);
    let runs: Vec<Json> = serde_json::from_str(r#"[{"id":"r","body":"\ud800"}]"#).unwrap();
    for omitted in [false, true] {
        if omitted {
            data.entries[0].origin = None;
            data.entries[0].steer_segment_lead = None;
            data.entry_limit = Some(80);
        }
        let expected = format!(
            r#"{{"ok":true,"report":{},"agentLoopHistory":{}}}"#,
            serde_json::to_string(&data).unwrap(),
            serde_json::to_string(&runs).unwrap()
        );
        assert_eq!(
            report(data.clone(), runs.clone()).unwrap().body,
            expected.as_bytes()
        );
    }
    let mut hand = source();
    hand.execution_context = Some(json!({"additionalFolderPaths":[],"environment":null}));
    let expected = format!(
        r#"{{"ok":true,"source":{}}}"#,
        serde_json::to_string(&hand).unwrap()
    );
    assert_eq!(handoff(hand).unwrap().body, expected.as_bytes());
    assert_eq!(
        imported("x".into(), 3, 2, false).unwrap().body,
        br#"{"conversationId":"x","total":3,"pending":0,"imported":2,"createdConversation":false}"#
    );
}

// The historical extras and raw JSON values have no closed vocabulary.
// Preserve presence and JSON kind for these and for optional members.
fn same_layout(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|other| same_layout(v, other)))
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| same_layout(x, y))
        }
        _ => std::mem::discriminant(a) == std::mem::discriminant(b),
    }
}

fn check(
    route: RouteId,
    status: u16,
    count: usize,
    send: impl Fn() -> HttpResult<Response>,
) -> usize {
    let probe = |change, flip| {
        PROBE.set(Some(Probe {
            change,
            status: flip,
            ..Default::default()
        }));
        let reply = send().unwrap();
        let observed = PROBE.take().unwrap();
        assert_eq!(observed.route, Some(route));
        let body: Value = serde_json::from_slice(&reply.body).unwrap();
        (reply, observed, body)
    };
    let (base, original, body) = probe(None, false);
    assert_eq!(base.status, status);
    assert_eq!(base.headers["content-type"], "application/json");
    assert_eq!(
        base.headers.len(),
        if route == RouteId::Report { 1 } else { 2 }
    );
    if route != RouteId::Report {
        assert_eq!(base.headers["cache-control"], "no-store");
    }
    assert_eq!(original.keys.len(), count, "{route:?} {:?}", original.keys);
    let declaration = match route {
        ConversationExport => operation::<Archive>(),
        ConversationImportPreview => operation::<Preview<'_>>(),
        ConversationImport => operation::<Imported>(),
        RouteId::Report => operation::<History>(),
        RouteId::Handoff => operation::<Handoff>(),
        _ => unreachable!(),
    };
    let deleted = Deleted::schema();
    let expected = if declaration["status"] == status {
        &declaration["response"]
    } else if route == RouteId::Report && status == 410 {
        &deleted
    } else {
        &declaration["refusal"]
    };
    assert_eq!(&original.schema, expected);
    parse_schema(expected, &body).unwrap();
    let (changed, probe_status, _) = probe(None, true);
    assert_eq!(probe_status.schema, original.schema);
    assert_ne!(changed.status, status);
    assert_eq!(changed.body, base.body);
    assert_eq!(changed.headers, base.headers);
    for (i, key) in original.keys.iter().enumerate() {
        for fault in [Fault::Rename, Fault::Omit, Fault::Type] {
            let (changed, seen, value) = probe(Some((i, fault)), false);
            assert_eq!(seen.schema, original.schema);
            assert_eq!(changed.status, status);
            assert_eq!(changed.headers, base.headers);
            assert_ne!(value, body, "{route:?}/{key}/{fault:?} inactive");
            assert!(
                parse_schema(&original.schema, &value).is_err() || !same_layout(&body, &value),
                "{route:?}/{key}/{fault:?} survived"
            );
        }
    }
    3 * count + 1
}

pub(crate) fn verify(failure: fn(RouteId, &str, Error) -> HttpResult<Response>) {
    let mut total = check(ConversationExport, 200, 9, || export(file()));
    total += check(ConversationImportPreview, 200, 9, || {
        let data = file().transcript;
        preview(Preview {
            title: &data.title,
            messages: data.messages.iter().collect(),
            total: 2,
            pending: 1,
            will_create_conversation: false,
        })
    });
    total += check(ConversationImport, 200, 5, || {
        imported(format!("{ID_PREFIX}{}", "1".repeat(64)), 2, 1, false)
    });
    total += check(RouteId::Handoff, 200, 8, || handoff(source()));
    total += check(RouteId::Report, 200, 36, || report(history(), vec![]));
    for (route, status, code) in [
        (ConversationExport, 409, ACTIVE),
        (
            ConversationImportPreview,
            400,
            "conversation_transfer_invalid",
        ),
        (ConversationImport, 409, "conversation_transfer_lock_held"),
    ] {
        total += check(route, status, 3, || {
            native_error(route, Error::new(status, code, "refused"))
        });
    }
    for (route, input, expected, code, message, fields) in [
        (
            RouteId::Report,
            410,
            410,
            "conversation_permanently_deleted",
            "gone",
            3,
        ),
        (
            RouteId::Report,
            404,
            404,
            "workspace_not_found",
            "missing",
            3,
        ),
        (RouteId::Report, 400, 400, "invalid", "invalid", 2),
        (RouteId::Report, 409, 404, "other", "ENOENT", 2),
        (RouteId::Report, 409, 500, "other", "history", 2),
        (
            RouteId::Handoff,
            404,
            409,
            "workspace_not_found",
            "missing",
            2,
        ),
        (RouteId::Handoff, 409, 409, "", "studio.handoff.changed", 2),
    ] {
        total += check(route, expected, fields, || {
            failure(route, "GET", Error::new(input, code, message))
        });
    }
    for route in [RouteId::Handoff, RouteId::Report] {
        for status in [401, 403, 503] {
            total += check(route, status, 4, || {
                failure(
                    route,
                    "GET",
                    Error::new(status, "refused", "no").with_details(json!({"reason":"test"})),
                )
            });
        }
    }
    assert_eq!(total, 369);
    let read = |route, status, code, message| {
        let reply = failure(route, "GET", Error::new(status, code, message)).unwrap();
        serde_json::from_slice::<Value>(&reply.body).unwrap()
    };
    assert_eq!(
        read(
            RouteId::Report,
            410,
            "conversation_permanently_deleted",
            "gone"
        ),
        json!({"ok":false,"code":"conversation_permanently_deleted","error":"gone"})
    );
    assert_eq!(
        read(RouteId::Report, 404, "workspace_not_found", "gone"),
        json!({"ok":false,"errorCode":"workspace_not_found","error":"gone"})
    );
    assert_eq!(
        read(RouteId::Handoff, 409, "", "studio.handoff.stopUnconfirmed"),
        json!({"ok":false,"error":"studio.handoff.stopUnconfirmed"})
    );
    assert_eq!(
        read(RouteId::Handoff, 404, "workspace_not_found", "missing"),
        json!({"ok":false,"error":"studio.handoff.historyFailed"})
    );
}
