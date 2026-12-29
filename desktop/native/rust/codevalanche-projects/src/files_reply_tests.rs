use super::*;
use crate::{http::{route_for, NativeResponse}, studio::history::parse_schema};
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault { Rename, Omit, Type, Status }

#[derive(Default)]
struct Trace {
    fault: Option<(usize, Fault)>,
    keys: Vec<&'static str>,
}

thread_local! {
    static TRACE: RefCell<Option<Trace>> = const { RefCell::new(None) };
}

pub(super) fn writing(key: &'static str) -> Option<Fault> {
    TRACE.with_borrow_mut(|probe| {
        let p = probe.as_mut()?;
        let i = p.keys.len();
        p.keys.push(key);
        p.fault.filter(|(index, _)| *index == i).map(|(_, mode)| mode)
    })
}

pub(super) fn status(code: u16) -> u16 {
    TRACE.with_borrow(|probe| match probe.as_ref().and_then(|p| p.fault) {
        Some((_, Fault::Status)) => 503,
        _ => code,
    })
}

fn probe_plain(writer: &impl Fn() -> NativeResponse, fault: Option<(usize, Fault)>) -> (NativeResponse, Trace) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) { TRACE.take(); }
    }
    assert!(TRACE.replace(Some(Trace { fault, ..Trace::default() })).is_none());
    let _reset = Reset;
    (writer(), TRACE.take().unwrap())
}

fn same_keys(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Object(a), Value::Object(b)) => a.len() == b.len()
            && a.iter().all(|(k, v)| b.get(k).is_some_and(|other| same_keys(v, other))),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len()
            && a.iter().zip(b).all(|(x, y)| same_keys(x, y)),
        (Value::Array(_) | Value::Object(_), _) => false,
        _ => true,
    }
}

fn verify_message(spec: &Value, name: &str, action: &str, expected: u16,
                  members: usize, emit: impl Fn() -> Value) -> usize {
    let contract = &spec[name];
    let method = contract["method"].as_str().unwrap();
    let tail = contract["tail"].as_str().unwrap().replace("[snapshotId]", "snap");
    let path = if tail.starts_with('/') { tail.clone() } else { format!("/api/codevalanche/workspaces/ws/{tail}") };
    let route = route_for(&path).unwrap();
    assert!(route.definition.action(method).is_some());
    let writer = || {
        let body = emit();
        let request = json!({"action":action});
        let selector = if tail.starts_with('/') { &body } else { &request };
        let code = super::status(method, route.definition.path, selector).unwrap();
        NativeResponse::json(code, body)
    };
    let shape = &contract["response"];
    let valid = |row: &NativeResponse| row.status == expected
        && parse_schema(shape, &row.body).is_ok_and(|parsed| parsed == row.body);
    let (baseline, trace) = probe_plain(&writer, None);
    assert_eq!(trace.keys.len(), members, "{name} {:?}", trace.keys);
    assert_eq!(contract["status"], expected);
    assert!(valid(&baseline), "{name} {}", baseline.body);
    assert_eq!(baseline.headers["content-type"], "application/json");
    if matches!(name, "Indexed" | "Detail" | "Reviewed") {
        assert!(trace.keys.contains(&"changedPaths"));
    }
    if name == "Reviewed" {
        assert_eq!(baseline.body["ok"], baseline.body["result"]["fileChecks"].is_null());
    }
    for (i, key) in trace.keys.iter().enumerate() {
        for mode in [Fault::Rename, Fault::Omit, Fault::Type] {
            let (changed, after) = probe_plain(&writer, Some((i, mode)));
            assert_eq!(trace.keys, after.keys);
            // A mutated folder discriminator no longer selects the refusal status.
            let expected = if tail.starts_with('/') && *key == "ok" { 200 } else { baseline.status };
            assert_eq!(changed.status, expected);
            assert_ne!(baseline.body, changed.body, "inactive {name} {key} {mode:?}");
            // An omitted optional member can be legitimate in another case.
            assert!(!valid(&changed) || (!matches!(mode, Fault::Type)
                && !same_keys(&baseline.body, &changed.body)), "{name} {key} {mode:?}");
        }
    }
    let (changed, _) = probe_plain(&writer, Some((usize::MAX, Fault::Status)));
    assert_eq!(baseline.body, changed.body);
    assert_eq!(baseline.headers, changed.headers);
    assert!(!valid(&changed));
    members * 3 + 1
}

fn snapshot(detail: bool) -> Value {
    let mut row = json!({"id":"snap","workspaceId":"ws","source":"file_save","actor":"user",
        "summary":"save","changedPaths":["a"],"fileCount":1,"createdAt":"now"});
    if detail {
        row["turnId"] = Value::Null;
        let mut file = crate::files::change("a", Some("old"), None);
        file["content"] = Value::Null;
        row["files"] = json!([file]);
    } else {
        row["detailSha256"] = json!("digest");
    }
    row
}

fn review(full: bool) -> Value {
    let mut result = json!({"workspace":{"id":"ws"},"snapshot":snapshot(true),
        "fileChanges":[],"createdAt":"now","recoveryReport":{
            "version":1,"operation":"snapshot-restore","result":if full {"full"} else {"failed"},
            "completedIntendedScope":full,"surfaces":[{"surface":"filesystem",
            "state":if full {"verified"} else {"unverified"},"evidenceRef":"receipt"}]}});
    if !full { result["fileChecks"] = json!([{"path":"a","verified":false}]); }
    Writer::<SnapshotRestore>::send(Reviewed { ok: full, result: Restoration(result) })
}

#[test]
fn file_snapshot_http_writers() {
    let spec = export();
    assert_eq!(spec.as_object().unwrap().len(), 18);
    let workspace = || Workspace(json!({"id":"ws","future":1}));
    let changes = || json!([crate::files::change("a", Some("old"), None)]).into();
    let mut n = 0;
    macro_rules! case {
        ($name:ident, $members:literal, $route:ident, $value:expr $(, $action:literal)?) => {
            n += verify_message(&spec, stringify!($name), concat!($($action)?),
                if stringify!($name) == "Created" { 201 } else { 200 },
                $members, || Writer::<$route>::send($value));
        };
    }
    case!(Text, 3, ReadFile, Text { ok: Yes, path: "./a".into(), content: json!("\u{feff}\r\n").into() });
    case!(Templates, 15, ReadFile, Templates { ok: Yes, workspace_id: json!("ws").into(),
        templates: crate::files::templates::list() });
    case!(Status, 4, FileStatus, Status { ok: Yes, path: "a".into(), probe: Probe(json!({"state":"absent"})) });
    for (kind, sha) in [("text", json!("a".repeat(64))), ("too_large", Value::Null)] {
        case!(Status, 7, FileStatus, Status { ok: Yes, path: "a".into(),
            probe: Probe(json!({"state":"present","kind":kind,"sizeBytes":17,"sha256":sha})) });
    }
    case!(Created, 12, CreateFile, Created { ok: Yes, workspace: workspace(), path: "a".into(),
        content: "".into(), changes: changes(), created_at: json!("now").into() });
    case!(Saved, 4, SaveFile, Saved { ok: Yes, workspace: workspace(), path: "./a".into(),
        content: None, completion: None, refusal: None });
    case!(Saved, 13, SaveFile, Saved { ok: Yes, workspace: workspace(), path: "a".into(),
        content: Some("\r\n".into()), completion: Some(Some(Artifact(json!({
            "kind":"review.apply_set_materialized","workspaceId":"ws","path":"a","selfSha256":"s",
            "mutationReceiptSha256":"m","appliedResultSha256":null})))),
        refusal: Some(Value::Null.into()) });
    case!(Operated, 15, FileOperation, Operated { ok: Yes, operation: "delete".into(),
        workspace: workspace(), path: "a".into(), content: None, changes: changes(),
        created_at: json!("now").into(), completion: Some(None), refusal: Some(json!("reason").into()) });
    for (op, text) in [("duplicate", None), ("rename", Some("text"))] {
        case!(Operated, 8, FileOperation, Operated { ok: Yes, operation: op.into(),
            workspace: workspace(), path: "b".into(), content: text.map(str::to_owned),
            changes: json!([]).into(), created_at: json!("now").into(), completion: None, refusal: None });
    }
    case!(Listing, 5, StudioFiles, Listing { ok: Yes, folder: Folder {
        path: "src".into(), entries: json!([]).into(), truncated: true } });
    case!(Selected, 14, StudioFiles, Selected { ok: Yes, details: Selection(json!({
        "tree":[],"treeTruncated":false,"intakeReport":{"workspaceId":"ws"},"selectedPath":"a",
        "latestReviewCompare":{"workspaceId":"ws"},"latestReviewRunId":null,"selectedFileContent":null,
        "selectedFileUnsupported":{"kind":"binary","sizeBytes":17}})) });
    case!(Detail, 18, SnapshotDetail, Detail { ok: Yes, snapshot: Snapshot(snapshot(true)) });
    n += verify_message(&spec, "Reviewed", "restore", 200, 32, || review(true));
    n += verify_message(&spec, "Reviewed", "restore", 200, 35, || review(false));
    case!(DesktopFolders, 8, BrowseFolders, DesktopFolders {
        ok: Yes, parent: Some("/root".into()), group: "system".into(), path: "/root/here".into(),
        entries: vec![DesktopFolder { name: "Δ".into(), path: "/root/here/Δ".into(), git: true }],
    });
    n += verify_message(&spec, "FolderRefusal", "", 400, 3, || Writer::<BrowseFolders>::send(
        FolderRefusal { ok: No, reason: "unreadable".into(), message: "detail".into() }));
    n += verify_message(&spec, "FolderQueryInvalid", "", 400, 2, || Writer::<BrowseFolders>::send(
        FolderQueryInvalid { ok: No, error: "folders_query_invalid".into() }));
    assert_eq!(n, 658);
    println!("\nCV_FILES_CONTRACT {spec}");
}

#[test]
fn historical_snapshot_and_copy_decorations_survive() {
    let mut old = snapshot(true);
    old["future"] = json!({"tag":"legacy"});
    old["changedPaths"] = json!(["a", null, "c"]);
    assert_eq!(Snapshot(old.clone()).emit().to_string(), old.to_string());
    let mut body = Writer::<ReadFile>::send(Text { ok: Yes, path: "p".into(), content: json!("").into() });
    assert!(body.get("agentCopy").is_none());
    let shape = &export()["Text"]["response"];
    for id in [Value::Null, json!("conversation")] {
        let mut manifest = json!({});
        manifest[crate::git::AGENT_COPY_CONVERSATION] = id.clone();
        crate::git::name_agent_copy(&manifest, &mut body);
        assert_eq!(body["agentCopy"], id);
        assert_eq!(parse_schema(shape, &body).unwrap(), body);
    }
}

#[test]
fn registry_replies_export() {
    println!("\nCV_REGISTRY_WIRE {}", super::registry_schema());
}

/// The reply is the stored manifest, checked by nobody on its way out: whatever a manifest may leave
/// empty, the reply must declare as possibly empty, or the screen refuses the saved project.
#[test]
fn the_project_reply_allows_every_empty_value_a_manifest_may_hold() {
    fn may_be_null(shape: &Value) -> bool {
        shape["type"] == "null" || shape["type"].as_array().is_some_and(|types| types.contains(&json!("null")))
            || shape["anyOf"].as_array().is_some_and(|shapes| shapes.iter().any(may_be_null))
    }
    let stored = crate::manifest_validation::schema();
    let reply = super::registry_schema()["CreatedProject"]["properties"]["workspace"].clone();
    let mut empty = 0;
    for (name, shape) in reply["properties"].as_object().unwrap() {
        let saved = &stored["properties"][name];
        if may_be_null(saved) {
            empty += 1;
            assert!(may_be_null(shape), "{name} can be saved as null");
        }
        let optional = !stored["required"].as_array().unwrap().contains(&json!(name));
        assert!(!optional || !reply["required"].as_array().unwrap().contains(&json!(name)), "{name} can be missing");
    }
    assert!(empty >= 5, "the manifest schema no longer names its empty values: {empty}");
}

#[test]
fn public_error_codes_still_depend_on_route_and_method() {
    for (tail, method, code, http, public) in [
        ("files", "GET", "workspace_file_not_found", 404, true),
        ("files", "GET", "workspace_file_unsupported", 422, true),
        ("files", "PUT", "protected_workspace_path", 403, true),
        ("files", "POST", "protected_workspace_path", 403, true),
        ("files", "GET", "protected_workspace_path", 403, false),
        ("files/operation", "POST", "workspace_file_conflict", 409, true),
        ("files/status", "GET", "invalid_request", 400, false),
        ("studio-files", "GET", "tree_folder_unavailable", 400, false),
        ("snapshots/snap", "POST", "snapshot_restore_conflicts_unreviewed", 409, false),
    ] {
        let path = format!("/api/codevalanche/workspaces/ws/{tail}");
        let route = route_for(&path).unwrap();
        let err = crate::ProjectsError::new(http, code, "failure");
        let answer = crate::http::route_error_response(&route, method, err);
        assert_eq!(answer.status, http);
        assert_eq!(answer.body["ok"], false);
        assert_eq!(answer.body["code"].as_str(), public.then_some(code));
        assert_eq!(answer.headers["content-type"], "application/json");
    }
}
