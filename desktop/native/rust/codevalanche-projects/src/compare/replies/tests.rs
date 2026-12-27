use super::*;
use crate::{http, studio::history::parse_schema, ProjectsError};
use std::cell::Cell;

#[derive(Clone, Copy)]
enum Fault { Rename, Omit, WrongType }

type Trace = (usize, Option<(usize, Fault)>, Option<&'static str>);

thread_local! {
    static PROBE: Cell<Option<Trace>> = const { Cell::new(None) };
}

// Mutate one insertion, after its children have been written. Omitting a
// parent must not change the ordinals of its children or later siblings.
pub(super) fn intercept(out: &mut Object, key: &'static str, value: &Value) -> bool {
    PROBE.with(|probe| {
        let Some((index, fault, key_written)) = probe.get() else { return false };
        probe.set(Some((index + 1, fault, key_written)));
        let Some((target, fault)) = fault else { return false };
        if target != index { return false; }
        probe.set(Some((index + 1, Some((target, fault)), Some(key))));
        match fault {
            Fault::Rename => { out.insert("_renamed".into(), value.clone()); }
            Fault::Omit => {}
            Fault::WrongType => {
                let other = if value.is_number() { json!(false) } else { json!(17) };
                out.insert(key.into(), other);
            }
        }
        true
    })
}

fn probe(writer: &impl Fn() -> Value, fault: Option<(usize, Fault)>) -> (Value, usize, Option<&'static str>) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) { PROBE.set(None); }
    }
    assert!(PROBE.replace(Some((0, fault, None))).is_none());
    let _reset = Reset;
    let body = writer();
    let (count, _, key) = PROBE.get().unwrap();
    (body, count, key)
}

fn verify(schema: &Value, members: usize, supplied: &[&str], writer: impl Fn() -> Value) -> usize {
    let (body, count, _) = probe(&writer, None);
    assert_eq!(count, members);
    assert_eq!(parse_schema(schema, &body).unwrap(), body);
    let mut omissions = Vec::new();
    for index in 0..count {
        for fault in [Fault::Rename, Fault::Omit, Fault::WrongType] {
            let (changed, calls, key) = probe(&writer, Some((index, fault)));
            assert_eq!(calls, count);
            assert_ne!(body, changed);
            if parse_schema(schema, &changed).is_ok() {
                // Only an explicitly supplied optional member may disappear.
                assert!(matches!(fault, Fault::Omit), "accepted mutation {index}: {changed}");
                omissions.push(key.unwrap());
            }
        }
    }
    assert_eq!(omissions.as_slice(), supplied);
    count * 3
}

fn map(v: Value) -> Object { object(v).unwrap() }

#[test]
fn export_compare_search_replies() {
    let rows = contracts();
    let mut keys = std::collections::BTreeSet::new();
    for row in rows.as_array().unwrap() {
        let method = row["method"].as_str().unwrap();
        let path = row["path"].as_str().unwrap().replace(":param", "w");
        let route = http::route_for(&path).unwrap();
        assert_eq!(route.workspace_id, Some("w"));
        assert!(route.definition.action(method).is_some());
        assert!(keys.insert((method, path)));
    }
    assert_eq!(keys.len(), 5);
    println!("\nCV_COMPARE_SEARCH {rows}");
}

#[test]
fn comparison_writes() {
    let schema = &Compare::export()["response"];
    let mut total = 0;
    for partial in [true, false] {
        let running = || {
            let mut summary = crate::compare::RunningReviewSummary::default();
            if partial {
                summary.record("a".into(), None);
                summary.skipped_file_count = 1;
            }
            Compare::write(Comparison::Running(Running { ok: Success, review: summary.finish() }))
        };
        let row = running();
        assert_eq!(row["runningReview"]["firstChangedPath"], if partial { json!("a") } else { Value::Null });
        assert!(row["runningReview"].get("firstChangedPath").is_some());
        for key in ["partialLineFileCount", "skippedFileCount"] {
            assert_eq!(row["runningReview"].get(key).is_some(), partial);
        }
        total += verify(schema, if partial { 8 } else { 6 }, if partial { &["skippedFileCount", "partialLineFileCount"] } else { &[] }, running);
        let full = || Compare::write(Comparison::Full(Full {
            ok: Success,
            report: DiffReport {
                workspace: "w".into(),
                base: Endpoint { kind: Side::Snapshot, snapshot: Some("s".into()), label: "Snapshot s".into() },
                target: Endpoint { kind: Side::Current, snapshot: None, label: "Current workspace".into() },
                summary: Counts { added: 1, removed: 0, modified: 0, unchanged: 0, changed: 1 },
                files: vec![map(json!({"path":"a"}))], created: "t".into(),
                skipped_files: partial.then(|| vec![Skipped { path: "b".into(), reason: "unreadable".into() }]),
                skipped_count: partial.then_some(1),
            },
            whitespace: Whitespace {
                ignore: partial, persisted: false,
                source: if partial { Source::Override } else { Source::Default },
            },
        }));
        total += verify(schema, if partial { 27 } else { 23 }, if partial { &["skippedFiles", "skippedFileCount"] } else { &[] }, full);
    }
    assert_eq!(total, 192);
}

#[test]
fn selective_writes() {
    let schema = &Select::export()["response"];
    let mut total = 0;
    for (name, members) in [("none", 5), ("delete", 7), ("write", 8), ("create", 8)] {
        let writer = || {
            let path = "a".into();
            let diff = "d".into();
            let receipt = map(json!({"action":name,"signature":"fixture"}));
            let proposal = match name {
                "none" => Proposal::None(Unchanged { action: NoChange::None, path, diff }),
                "delete" => Proposal::Delete(Delete {
                    action: Remove::Delete, path, diff, receipt, previous: "before".into(),
                }),
                _ => Proposal::Write(Write {
                    action: if name == "create" { Save::Create } else { Save::Write },
                    path, diff, receipt, content: String::new(),
                    previous: if name == "create" { "absent" } else { "before" }.into(),
                }),
            };
            Select::write(Selective { ok: Success, proposal })
        };
        let row = &writer()["proposal"];
        assert_eq!(row["action"], name);
        assert_eq!(row.get("receipt").is_some(), name != "none");
        assert_eq!(row.get("expectedContentSha256").is_some(), name == "delete");
        assert_eq!(row.get("content").is_some(), matches!(name, "write" | "create"));
        total += verify(schema, members, &[], writer);
    }
    assert_eq!(total, 84);
}

#[test]
fn search_writes() {
    let schema = &Find::export()["response"];
    let mut total = 0;
    for case in 0usize..3 {
        let writer = || {
            let files = if case == 0 { vec![] } else { vec![FileHits {
                path: "a".into(), size: 6, count: 1, hash: "a".repeat(64), truncated: case == 2,
                matches: vec![Hit {
                    byte_start: 2, byte_end: 6, start: 1, end: 3, line: 1, column: 2,
                    text: "🌏".into(), id: "a:1".into(), preview: "é🌏".into(), preview_start: 1, preview_end: 3,
                }],
            }] };
            Find::write(Search { ok: Success, workspace: "w".into(), report: Report {
                workspace: "w".into(), query: "🌏".into(), case: false, whole: true,
                includes: vec![], excludes: vec![], file_count: files.len(), count: files.len(), files,
                scanned: 2, truncated: case != 0,
                reason: match case { 0 => None, 1 => Some(Cap::Matches), _ => Some(Cap::File) },
                skipped: vec![Skipped { path: "b".into(), reason: "future".into() }], generated: "t".into(),
            } })
        };
        let row = &writer()["report"];
        assert_eq!(row["truncationReason"], json!([null,"match_cap","file_match_cap"])[case]);
        if case > 0 {
            let hit = &row["files"][0]["matches"][0];
            assert_eq!((hit["byteStart"].as_u64(), hit["startOffset"].as_u64()), (Some(2), Some(1)));
        }
        total += verify(schema, if case == 0 { 19 } else { 36 }, &[], writer);
    }
    assert_eq!(total, 273);
}

fn applied(verified: bool) -> Applied {
    Applied {
        ok: Success, run: "r".into(), snapshot: "s".into(), plan: map(json!({"planSha256":"p"})),
        changed: vec!["a".into()],
        verified: verified.then(|| vec![Verified { path: "a".into(), hash: "h".into() }]),
        created: verified.then(|| "t".into()),
    }
}

#[test]
fn replacement_writes() {
    // The request selects the variant. An undo result is owned by Undo,
    // never use its open object to validate an Apply receipt.
    let routes = &Replace::export()["response"]["anyOf"];
    let plan = verify(&routes[0], 3, &[], || Replace::write(Replacement::Plan(Planned {
        ok: Success, workspace: "w".into(), plan: map(json!({"files":[]})),
    })));
    let apply = verify(&routes[1], 12, &["verifiedFiles", "createdAt"], || Replace::write(Replacement::Apply(Written {
        ok: Success, workspace: "w".into(), result: applied(true),
    })));
    let undo = verify(&routes[2], 3, &[], || Replace::write(Replacement::Undo(Restored {
        ok: Success, workspace: "w".into(), result: map(json!({"ok":true,"restoredPaths":[]})),
    })));
    let after_write = verify(&routes[1]["properties"]["result"], 5, &[], || applied(false).encode());
    assert_eq!(plan + apply + undo + after_write, 69);
}

#[test]
fn panel_writes() {
    assert_eq!(verify(&Panels::export()["response"], 13, &[], || Panels::write(PanelReply {
        ok: Success,
        panels: PanelStatus {
            preview: map(json!({"status":"idle"})),
            snapshot: Some("s".into()),
            durability: Durability {
                interrupted: true, journal: Journal::Present, run: Some("r".into()), count: 1,
                files: vec![JournalFile { path: "a".into(), action: Step::Delete }],
            },
            ledger: map(json!({"entries":[]})),
        },
    })), 39);
}

#[test]
fn an_unknown_recovery_status_is_never_shown_as_nothing_interrupted() {
    let present = json!({"interruptedMutation":true,"journal":{"status":"present","journal":{
        "runId":"r","files":[{"relativePath":"a","action":"delete"}]
    }}});
    let read = |status: &Value| Durability::read(status, false).map(Field::encode);
    assert_eq!(read(&present), Some(json!({
        "interruptedMutation":true,"journalStatus":"present","runId":"r","fileCount":1,
        "files":[{"relativePath":"a","action":"delete"}]
    })));
    for (path, value) in [
        ("/interruptedMutation", Value::Null),
        ("/journal/status", json!("later")),
        ("/journal/journal/files/0/action", json!("move")),
        ("/journal/journal/files/0/relativePath", Value::Null),
    ] {
        let mut status = present.clone();
        *status.pointer_mut(path).unwrap() = value;
        assert!(read(&status).is_none(), "{path}");
    }
}

#[test]
fn routed_errors_keep_status_and_visibility() {
    for (tail, method, status, code, public) in [
        ("compare", "GET", 400, "", false),
        ("compare/selective-apply", "POST", 422, "selective_apply_refused", false),
        ("compare/selective-apply", "POST", 409, "stale_diff", false),
        ("search-replace", "GET", 400, "search_request_invalid", true),
        ("search-replace", "POST", 409, "undo_stale", true),
        ("search-replace", "POST", 500, "verification_failed", true),
        ("search-replace", "POST", 500, "io_error", false),
        ("studio-panels", "GET", 500, "preview_state_unavailable", false),
    ] {
        let path = format!("/api/codevalanche/workspaces/w/{tail}");
        let mut error = ProjectsError::new(status, code, "failed");
        if code == "verification_failed" {
            error.details = Some(json!({"result":applied(false).encode()}));
        }
        let response = http::route_error_response(&http::route_for(&path).unwrap(), method, error);
        assert_eq!(response.status, status);
        assert_eq!(response.headers["content-type"], "application/json");
        assert!(!response.headers.contains_key("cache-control"));
        assert_eq!(response.body["ok"], false);
        assert_eq!(response.body.get("code").and_then(Value::as_str), public.then_some(code));
        if code == "verification_failed" {
            assert_eq!(response.body["result"]["undoSnapshotId"], "s");
            assert!(response.body["result"].get("verifiedFiles").is_none());
            assert!(response.body["result"].get("createdAt").is_none());
        }
    }
}
