use super::*;
use crate::{notifications as source, studio::history::parse_schema};
use std::cell::RefCell;

#[derive(Default)]
struct Trace {
    active: bool,
    fault: Option<(usize, u8)>,
    keys: Vec<&'static str>,
}

thread_local! {
    static TRACE: RefCell<Trace> = RefCell::new(Trace::default());
}

pub(super) fn writing(key: &'static str) -> Option<u8> {
    TRACE.with(|trace| {
        let mut trace = trace.borrow_mut();
        if !trace.active {
            return None;
        }
        let index = trace.keys.len();
        trace.keys.push(key);
        trace
            .fault
            .filter(|(target, _)| *target == index)
            .map(|(_, mode)| mode)
    })
}

pub(super) fn change_status() -> bool {
    TRACE.with(|trace| trace.borrow().fault == Some((0, 3)))
}

fn export<T>(read: &PanelRead<T>) -> Value {
    (read.export)(read)
}

#[test]
fn export_panel_reads() {
    assert_eq!(INBOX.tail(), "activity-inbox");
    assert_eq!(UNREAD.tail(), "unread-notifications");
    for read in [export(&INBOX), export(&UNREAD)] {
        let route = crate::http::route_for(read["path"].as_str().unwrap()).unwrap();
        assert_eq!(route.definition.methods, &[("GET", "workspace.read")]);
        assert_eq!(
            route.definition.action(read["method"].as_str().unwrap()),
            read["action"].as_str()
        );
    }
    let contract = json!({
        "attention":export(&ATTENTION), "stream":export(&STREAM),
        "inbox":export(&INBOX), "unread":export(&UNREAD), "refusals":refusals()
    });
    println!("\nCV_PANEL_READS {contract}");
}

type Writer = fn() -> (u16, Value);

fn probe_plain(writer: Writer, fault: Option<(usize, u8)>) -> (u16, Value, Vec<&'static str>) {
    TRACE.with(|trace| {
        trace.replace(Trace {
            active: true,
            fault,
            keys: Vec::new(),
        })
    });
    let (status, body) = writer();
    let trace = TRACE.with(|trace| trace.take());
    (status, body, trace.keys)
}

fn same_keys(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|other| same_keys(v, other)))
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| same_keys(x, y))
        }
        (Value::Object(_) | Value::Array(_), _) => false,
        _ => true,
    }
}

fn verify_message<T>(read: &PanelRead<T>, writer: Writer, members: usize) -> usize {
    let contract = export(read);
    let count = verify_emission(&contract, writer, members);
    assert_eq!(export(read), contract);
    count
}

fn verify_emission(contract: &Value, writer: Writer, members: usize) -> usize {
    let shape = &contract["response"];
    let (status, original, keys) = probe_plain(writer, None);
    assert_eq!(contract["status"], status);
    assert_eq!(keys.len(), members);
    parse_schema(shape, &original).unwrap();
    let mut total = 0;
    for (index, key) in keys.iter().enumerate() {
        for mode in 0..3 {
            let (code, changed, _) = probe_plain(writer, Some((index, mode)));
            assert_eq!(code, status);
            assert_ne!(original, changed, "{key} {mode}");
            // An omitted optional member is legal in another fixture.
            assert!(
                parse_schema(shape, &changed).is_err() || (mode == 1 && !same_keys(&original, &changed)),
                "{key} {mode}"
            );
            total += 1;
        }
    }
    let (code, body, _) = probe_plain(writer, Some((0, 3)));
    assert_ne!(code, status);
    assert_eq!(body, original);
    total + 1
}

fn native(response: NativeResponse) -> (u16, Value) {
    assert_eq!(response.headers["content-type"], "application/json");
    let bytes = response.encoded_body();
    (response.status, serde_json::from_slice(&bytes).unwrap())
}

fn workspace() -> source::WorkspaceProjection {
    serde_json::from_value(json!({
        "workspace":{"id":"w 1","name":"Project"},
        "conversations":[{"id":"c+1","title":"Question","updatedAt":"now",
            "lastActivityId":"event","lastRunId":"run"}],
        "activeRuns":[], "terminalRuns":[],
        "pausedRuns":[{"pausedRunId":"run","conversationId":"c+1",
            "createdAt":"then","state":"waiting_for_answers"}]
    }))
    .unwrap()
}

fn unread() -> (u16, Value) {
    let p = workspace();
    native(source::unread_reply(source::unread(
        &p.workspace,
        &p.conversations,
    )))
}

fn inbox() -> (u16, Value) {
    let items = source::inbox(source::InboxInput {
        current_workspace_id: Some("w 1".into()),
        current_conversation_id: Some("current".into()),
        scope: Some(OTHER.into()),
        workspaces: vec![workspace()],
        limit: Some(1),
    });
    native(source::inbox_reply(items, 1, "now".into()))
}

fn attention() -> (u16, Value) {
    ATTENTION.send(Attention {
        registry_revision: 3,
        materialization_revision: 3,
        ok: Success,
        blocks: vec![Block {
            block_ref: "block".into(),
            message_id: "post".into(),
            conversation_id: "room".into(),
            publication_receipt_ref: "block".into(),
            items: vec![AttentionItem {
                item_id: "missions:agent:run".into(),
                request_revision: 2,
                request_receipt_ref: "missions:agent".into(),
                item_revision: 1,
                status: Unresolved,
                label: "Question".into(),
                thread_id: "agent".into(),
                conversation_id: "child".into(),
                created_at: "now".into(),
                request_event_ref: Some("native-request:run:2".into()),
                request: Some(RequestCard(json!({"kind":"future"}))),
            }],
        }],
    })
}

fn stream() -> (u16, Value) {
    let bytes = STREAM.frame(7);
    let data = std::str::from_utf8(&bytes)
        .unwrap()
        .strip_prefix("data: ")
        .unwrap()
        .strip_suffix("\n\n")
        .unwrap();
    (STREAM.status(), serde_json::from_str(data).unwrap())
}

#[test]
fn panel_writers_mutate_each_emitted_member_and_status() {
    assert_eq!(verify_message(&INBOX, inbox, 20), 61);
    assert_eq!(verify_message(&UNREAD, unread, 11), 34);
    assert_eq!(verify_message(&ATTENTION, attention, 20), 61);
    assert_eq!(verify_message(&STREAM, stream, 2), 7);
    let errors = refusals();
    assert_eq!(verify_emission(&errors["missing"], missing_conversation, 3), 10);
    assert_eq!(verify_emission(&errors["forbidden"], forbidden, 1), 4);
    assert_eq!(errors, refusals());
}

#[test]
fn panel_native_identity_counts_links_and_nullable_fields() {
    assert_eq!(
        unread().1,
        json!({"ok":true,"unreadCount":1,"items":[{
            "workspaceId":"w 1","conversationId":"c+1","workspaceName":"Project",
            "title":"Question","updatedAt":"now","lastActivityId":"event","lastActivityOrder":null,
            "href":"/studio?workspaceId=w%201&conversationId=c%2B1"
        }]})
    );
    let page = inbox().1;
    assert_eq!(page["truncated"], true);
    assert_eq!(page["generatedAt"], "now");
    assert_eq!(page["unreadCount"], 1);
    assert_eq!(
        page["items"][0],
        json!({
            "id":"codevalanche-activity-inbox:paused:w 1:run",
            "href":"/studio?workspaceId=w+1&conversationId=c%2B1",
            "workspaceId":"w 1","workspaceName":"Project","conversationId":"c+1",
            "conversationTitle":"Question","runId":"run","driverRunId":null,
            "status":"needs_attention","title":"Task needs attention","detail":"Waiting for your input",
            "occurredAt":"then","lastActivityId":"event","unread":true,"waitingFor":"input"
        })
    );
    assert_eq!(
        source::inbox_reply(vec![], 1, "now".into()).body,
        json!({"ok":true,"unreadCount":0,"truncated":false,"items":[],"generatedAt":"now"})
    );
    assert_eq!(
        stream().1,
        json!({"registryRevision":7,"materializationRevision":7})
    );
    for (i, status) in [
        Attentiveness::NeedsAttention,
        Attentiveness::Working,
        Attentiveness::Error,
        Attentiveness::Done,
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(source::order(status), i);
        assert_eq!(source::rank(status), [2, 0, 3, 1][i]);
    }
}
