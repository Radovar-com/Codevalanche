use super::*;
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault {
    Rename,
    Omit,
    WrongType,
}

#[derive(Default)]
struct Probe {
    fault: Option<(usize, Fault)>,
    change_status: bool,
    keys: Vec<&'static str>,
}

thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(super) fn writing(key: &'static str) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|probe| {
        let p = probe.as_mut()?;
        let i = p.keys.len();
        p.keys.push(key);
        p.fault.filter(|(target, _)| *target == i).map(|(_, mode)| mode)
    })
}

pub(super) fn status(actual: u16) -> u16 {
    ACTIVE.with_borrow(|p| {
        if p.as_ref().is_some_and(|p| p.change_status) {
            if actual == 503 { 200 } else { 503 }
        } else { actual }
    })
}

// Only the closed vocabulary emitted by Field is accepted here.
pub(super) fn accepts(shape: &Value, value: &Value) -> bool {
    if let Some(flag) = shape.get("const") { return flag == value; }
    if let Some(options) = shape["oneOf"].as_array() {
        return options.iter().filter(|s| accepts(s, value)).count() == 1;
    }
    if let Some(options) = shape["anyOf"].as_array() {
        return options.iter().any(|s| accepts(s, value));
    }
    match shape["type"].as_str() {
        Some("object") => {
            let Some(fields) = value.as_object() else { return false };
            let Some(properties) = shape["properties"].as_object() else { return true };
            shape["additionalProperties"] == false
                && shape["required"].as_array().unwrap().iter().all(|k| fields.contains_key(k.as_str().unwrap()))
                && fields.iter().all(|(k, v)| properties.get(k).is_some_and(|s| accepts(s, v)))
        }
        Some("array") => value.as_array().is_some_and(|rows| rows.iter().all(|r| accepts(&shape["items"], r))),
        Some("integer") => value.is_u64() || value.is_i64(),
        Some("null") => value.is_null(),
        Some("string") => value.is_string(),
        Some("boolean") => value.is_boolean(),
        _ => panic!("missing schema: {shape}"),
    }
}

fn view() -> PublicView {
    let a: Automation = serde_json::from_value(json!({
        "id":"a","slug":"daily","name":"Daily","description":"","instructions":"Review",
        "workspaceRoot":"/w","workspaceId":"w","executionLocality":"local","runMode":"local",
        "trigger":{"type":"manual"},"modelId":"","enabled":true,"createdAt":AT,"updatedAt":AT
    })).unwrap();
    (&a).into()
}

const AT: &str = "2026-01-02T00:00:00Z";

fn health() -> Object {
    Object(json!({"schedulerAlive":false,"lastTickAt":null,"lastTickFired":0,
        "lastTickSkipped":0,"runningCount":0,"runningRunIds":[]}))
}

fn page(recovery: bool) -> Page {
    Page {
        ok: Flag, root: "/w".into(), zone: "UTC".into(), health: health(),
        items: vec![Item {
            automation: view(), schedule_label: "Manual".into(), next_run_at: None, running: true,
            running_run_id: Some("r".into()), cancel_requested: false, last_run: None,
            current_attempt: 1, exhausted: false, cooldown_until: None, scheduler_error: None,
            pending_retry: recovery.then(|| Pending {
                run_id: StoredText(json!("previous")), attempt: 2, at: StoredText(json!(AT)),
            }),
            evidence_errors: if recovery { vec![Evidence {
                workspace_root: "/w".into(), automation_id: "a".into(), operation: "read".into(),
                code: "success_evidence_io".into(), run_id: None, at: AT.into(),
            }] } else { vec![] },
            recovery: recovery.then_some(Flag), admission: (!recovery).then_some(Flag),
        }],
    }
}

fn beat(busy: bool) -> Beat {
    let mut tick = Tick {
        ok: Flag, tick_at: AT.into(), scanned: 0, considered: 0, fired: vec![], retried: vec![],
        skipped: vec![], interrupted: 0, running: 1, busy: busy.then_some(Flag), errors: None,
    };
    if !busy {
        tick.scanned = 1;
        tick.considered = 4;
        tick.fired.push(Fired {
            automation: "a".into(), root: "/w".into(), run_id: "r".into(), scheduled: AT.into(),
        });
        tick.skipped.push(Skipped {
            automation: "b".into(), root: "/w".into(), reason: "cooldown".into(), scheduled: AT.into(),
        });
        tick.retried.push(Retried {
            automation: "c".into(), root: "/w".into(), run_id: "next".into(), source: "old".into(), attempt: 2,
        });
        tick.errors = Some(vec![TickError {
            automation: "d".into(), root: "/w".into(), code: "refused".into(), at: AT.into(),
        }]);
    }
    Beat { tick: tick.encode(), archive: Object(json!({})) }
}

fn accepted(conversation: Option<&str>, attempt: u64) -> Accepted {
    Accepted {
        ok: Flag, run_id: "r".into(), conversation: conversation.map(|v| StoredText(json!(v))),
        attempt: Attempt::from_run(&json!({"attempt":attempt})),
    }
}

fn checked() -> CheckedAttempt {
    CheckedAttempt { ok: Flag, run_id: "r".into(), check: "changed".into(), attempt: 1 }
}

fn sample(i: usize, code: u16) -> Result<Reply, DomainError> {
    Ok(match i {
        0 | 1 => Reply::List(page(i == 0)),
        2 => Reply::Create(Saved { ok: Flag, automation: view() }),
        3 => Reply::Edit(Saved { ok: Flag, automation: view() }),
        4 => Reply::Delete(Deleted { ok: Flag }),
        5 => Reply::Run(Manual::Agent(accepted(None, 1)).without_attempt()),
        6 => Reply::Run(Manual::Local(checked()).without_attempt()),
        7 => Reply::Run(Started::Approved(accepted(Some("c"), 1))),
        8 => Reply::Run(Started::Refused(Declined { ok: Flag, run_id: "token".into() })),
        9 => Reply::Retry(Manual::Agent(accepted(None, 2))),
        10 => Reply::Retry(Manual::Local(checked())),
        11 | 12 => Reply::Cancel(Cancelled {
            ok: Flag, run_id: "r".into(), already_requested: (i == 12).then_some(false),
        }),
        13 | 14 => Reply::Runs(Runs::History(History {
            ok: Flag, runs: vec![Object(json!({"runId":"r"}))], occurrences: vec![],
            error: (i == 14).then(|| "automation_occurrences_unreadable".into()),
        })),
        15 => Reply::Runs(Runs::Ownership(Ownership {
            ok: Flag, workspaces: vec![
                WorkspaceRow::Read(Owner {
                    root: "/w".into(), ok: Flag, id: Some("w".into()),
                    runs: vec![Entry {
                        automation: StoredText(json!("a")), conversation: Some(StoredText(json!("c"))),
                        kind: Some(StoredText(json!("agent"))),
                    }],
                }),
                WorkspaceRow::Failed(Unreadable {
                    root: "/w".into(), ok: Flag, error: "automation_runs_unreadable".into(), id: Some("other".into()),
                }),
                WorkspaceRow::Read(Owner { root: "/old".into(), ok: Flag, runs: vec![], id: None }),
            ],
        })),
        16 => Reply::Health(Heartbeat { ok: Flag, health: health(), background: Object(json!({})) }),
        17 | 18 => Reply::Tick(beat(i == 18)),
        _ => return Err(DomainError::new(code, "refused")),
    })
}

fn probe_plain(i: usize, code: u16, probe: Probe) -> (RouteResponse, Vec<&'static str>) {
    struct Reset;
    impl Drop for Reset { fn drop(&mut self) { ACTIVE.take(); } }
    assert!(ACTIVE.replace(Some(probe)).is_none());
    let _reset = Reset;
    let response = send(AUTOMATION_ROUTES[0].0, sample(i, code));
    (response, ACTIVE.take().unwrap().keys)
}

fn supplied_keys(value: &Value) -> usize {
    match value {
        Value::Object(map) => map.len() + map.values().map(supplied_keys).sum::<usize>(),
        Value::Array(rows) => rows.iter().map(supplied_keys).sum(),
        _ => 0,
    }
}

#[test]
fn verify_automation_reply_writers() {
    // Per example: exported operation, expected HTTP status, actual member writes.
    let cases = [
        ("List", 200, 28), ("List", 200, 19), ("Create", 200, 2), ("Edit", 200, 2), ("Delete", 200, 1),
        ("Run", 200, 3), ("Run", 200, 3), ("Run", 200, 4), ("Run", 200, 2),
        ("Retry", 200, 4), ("Retry", 200, 4), ("Cancel", 200, 2), ("Cancel", 200, 3),
        ("Runs", 200, 3), ("Runs", 200, 4), ("Runs", 200, 16), ("Health", 200, 3),
        ("Tick", 200, 28), ("Tick", 200, 11),
        ("", 400, 2), ("", 401, 2), ("", 403, 2), ("", 404, 2), ("", 405, 2), ("", 409, 2),
        ("", 500, 2), ("", 503, 2),
    ];
    let export = automation_response_contract();
    let mut mutations = 0;
    for (i, (name, code, members)) in cases.into_iter().enumerate() {
        let shape = if name.is_empty() { &export["error"] } else {
            &export["operations"].as_array().unwrap().iter().find(|r| r["name"] == name).unwrap()["response"]
        };
        let (original, keys) = probe_plain(i, code, Probe::default());
        assert_eq!(keys.len(), members, "sample {i}");
        assert_eq!(original.status, code);
        assert_eq!(original.allow.as_deref(), (code == 405).then_some("GET, POST"));
        assert!(accepts(shape, &original.body), "sample {i}: {}", original.body);
        match i {
            5 => assert_eq!(original.body, json!({"ok":true,"runId":"r","conversationId":null})),
            6 => assert_eq!(original.body, json!({"ok":true,"runId":"r","changeCheck":"changed"})),
            7 => assert_eq!(original.body["attempt"], 1),
            9 => assert_eq!(original.body["attempt"], 2),
            11 => assert!(original.body.get("alreadyRequested").is_none()),
            12 => assert_eq!(original.body["alreadyRequested"], false),
            14 => assert_eq!(original.body["occurrencesError"], "automation_occurrences_unreadable"),
            18 => assert!(original.body.get("automationErrors").is_none()),
            _ => {}
        }
        for (index, key) in keys.iter().enumerate() {
            for mode in [Fault::Rename, Fault::Omit, Fault::WrongType] {
                let (changed, _) = probe_plain(i, code, Probe {
                    fault: Some((index, mode)), ..Probe::default()
                });
                assert_eq!(changed.status, code);
                assert_eq!(changed.allow, original.allow);
                assert_ne!(changed.body, original.body, "inactive {i}/{index} {key} {mode:?}");
                // Optional in some scenarios does not mean optional when supplied.
                assert!(!accepts(shape, &changed.body) || (matches!(mode, Fault::Omit)
                    && supplied_keys(&changed.body) < supplied_keys(&original.body)),
                    "survivor {i}/{index} {key} {mode:?}");
                mutations += 1;
            }
        }
        let (changed, _) = probe_plain(i, code, Probe { change_status: true, ..Probe::default() });
        assert_ne!(changed.status, code);
        assert_eq!(changed.body, original.body);
        assert_eq!(changed.allow, original.allow);
        mutations += 1;
    }
    assert_eq!(mutations, 501);
    assert_eq!(automation_response_contract(), export);
}

#[test]
fn export_automation_response_contract() {
    use std::collections::BTreeSet;
    let export = automation_response_contract();
    assert_eq!(export["status"], 200);
    let mut expected = BTreeSet::new();
    for &(path, methods) in AUTOMATION_ROUTES {
        for method in methods.split(", ") { expected.insert((path, method)); }
        let response = send(path, Err(DomainError::new(405, "method_not_allowed")));
        assert_eq!(response.allow.as_deref(), Some(methods));
    }
    let operations = export["operations"].as_array().unwrap();
    assert_eq!(operations.len(), 10);
    for row in operations {
        let input = &row["request"];
        let source = if row["path"].as_str().unwrap().ends_with("/tick") {
            "Empty"
        } else if row["method"] == "GET" || row["method"] == "DELETE" {
            "Query"
        } else {
            "Body"
        };
        assert_eq!(input["source"], source);
        let required = input["required"].as_array().unwrap();
        assert_eq!(required.is_empty(), source == "Empty");
        if source != "Empty" {
            assert_eq!(required[0], "workspaceRoot");
            assert!(input["optional"].as_array().unwrap().contains(&json!("workspaceId")));
        }
        assert!(expected.remove(&(row["path"].as_str().unwrap(), row["method"].as_str().unwrap())));
    }
    assert!(expected.is_empty());
    println!("CV_AUTOMATION_RESPONSES {export}");
}
