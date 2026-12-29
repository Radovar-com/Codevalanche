//! No service, storage, imports or live data. Inject before SerializeMap writes.
use super::*;
use codevalanche_projects::studio::history::parse_schema;
use std::cell::RefCell;

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault { Rename, Omit, Type }
#[derive(Default)]
struct Probe {
    change: Option<(usize, Fault)>,
    keys: Vec<&'static str>,
    status: bool,
}
thread_local! {
    static ACTIVE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}
pub(super) fn writing(key: &'static str) -> Option<Fault> {
    ACTIVE.with_borrow_mut(|probe| {
        let p = probe.as_mut()?;
        let i = p.keys.len();
        p.keys.push(key);
        p.change.filter(|(target, _)| *target == i).map(|(_, fault)| fault)
    })
}
pub(super) fn status(original: u16) -> u16 {
    if ACTIVE.with_borrow(|p| p.as_ref().is_some_and(|p| p.status)) { 503 } else { original }
}

fn emit(writer: &impl Fn() -> Response, probe: Probe) -> (Response, Probe) {
    struct Clear;
    impl Drop for Clear {
        fn drop(&mut self) { ACTIVE.take(); }
    }
    assert!(ACTIVE.replace(Some(probe)).is_none());
    let _reset = Clear;
    let response = writer();
    (response, ACTIVE.take().unwrap())
}

// Some fields are optional for old readers but present in the scenario.
// A changed writer must not silently drop one of these, even inside a list.
fn same_members(original: &Value, value: &Value) -> bool {
    match (original, value) {
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() &&
            a.iter().all(|(k, v)| b.get(k).is_some_and(|item| same_members(v, item))),
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() &&
            a.iter().zip(b).all(|(x, y)| same_members(x, y)),
        _ => true,
    }
}

fn probe<M>(contract: Value, count: usize, writer: impl Fn() -> Encoded<M>) -> usize {
    assert_eq!(contract["status"], 200);
    check(&contract["response"], SUCCESS, count, || Writer::<M>::send(writer()).unwrap())
}
fn check(schema: &Value, expected: u16, count: usize, writer: impl Fn() -> Response) -> usize {
    let (baseline, trace) = emit(&writer, Probe::default());
    let original: Value = serde_json::from_slice(&baseline.body).unwrap();
    let accepts = |reply: &Response| {
        let value: Value = serde_json::from_slice(&reply.body).unwrap();
        reply.status == expected &&
            reply.headers.len() == 1 &&
            reply.headers.get("content-type").map(String::as_str) == Some("application/json") &&
            parse_schema(schema, &value).is_ok_and(|parsed| parsed == value) &&
            same_members(&original, &value)
    };
    assert!(accepts(&baseline), "baseline {schema}: {original}");
    assert_eq!(trace.keys.len(), count, "{:?}", trace.keys);
    for (index, key) in trace.keys.iter().enumerate() {
        for fault in [Fault::Rename, Fault::Omit, Fault::Type] {
            let (response, _) = emit(&writer, Probe { change: Some((index, fault)), ..Probe::default() });
            assert!(!accepts(&response), "{key} {index} {fault:?}");
        }
    }
    assert!(!accepts(&emit(&writer, Probe { status: true, ..Probe::default() }).0));
    count * 3 + 1
}

fn run() -> ImportRun {
    ImportRun {
        id: "run".into(), source_id: "codex".into(), mode: "manual".into(),
        started_at: "start".into(), finished_at: "finish".into(),
        conversations_imported: 1, conversations_updated: 0, messages_imported: 17,
        conversations_forked: Some(0), conversations_skipped: Some(1), error: None,
    }
}

#[test]
fn archive_import_wire() {
    println!("\nCV_ARCHIVE_IMPORT {}", archive_import_contracts());
    let mut total = 0;
    total += probe(ImportSources::declaration(), 10, || ImportSources::encode(SourceList {
        ok: Success, manual_t3: Some(true), sources: vec![Detection {
            source_id: "codex".into(), label: "Example".into(), installed: true, available: true,
            unavailable_reason: None, conversation_count: 1, storage_path: None,
        }],
    }).unwrap());
    total += probe(ImportSources::declaration(), 11, || ImportSources::preview(Preview {
        ok: Success, manual_t3: true, t3_preview: None, sources: vec![PreviewSource {
            source_id: "t3-code".into(), label: "Example".into(), installed: false, available: false,
            unavailable_reason: Some("unavailable".into()), conversation_count: 0, storage_path: None,
        }],
    }).unwrap());
    total += probe(ImportSources::declaration(), 9, || ImportSources::candidates(Candidates {
        ok: Success, incomplete: false, conversations: vec![ImportCandidate {
            source_id: "codex".into(), external_id: "chat".into(), title: "Example".into(),
            source_path: None, updated_at: None, preview: "0".repeat(PREVIEW_HEX),
        }],
    }).unwrap());
    total += probe(ImportStatus::declaration(), 26, || ImportStatus::encode(Status {
        ok: Success, autosync: AutosyncState::default(),
        sync: Health { running: false, healthy: false, watched_path_count: 0, failed_path_count: 0, retry_scheduled: false },
        sources: IndexMap::from([("codex".into(), SourceState::default())]),
        mapped_conversation_count: 1, released_conversation_count: 0, history: vec![run()],
    }).unwrap());
    total += probe(ImportAutosync::declaration(), 4, || ImportAutosync::encode(Autosync {
        ok: Success, autosync: AutosyncState::default(),
    }).unwrap());
    total += probe(ImportRunPost::declaration(), 13, || ImportRunPost::encode(Runs {
        ok: Success, runs: vec![run()],
    }).unwrap());
    total += probe(ImportFile::declaration(), 13, || ImportFile::encode(FileRun {
        ok: Success, run: ImportRun { source_id: "chatgpt-export".into(), ..run() },
    }).unwrap());
    total += probe(ImportConversation::declaration(), 14, || ImportConversation::encode(Provenance {
        ok: Success, provenance: Some(ImportProvenance::default()),
    }).unwrap());
    total += probe(ImportSync::declaration(), 8, || ImportSync::encode(Sync {
        ok: Success, result: SyncRow {
            outcome: "up_to_date".into(), messages_imported: 0, tracking_conversation_id: "c".into(),
            forked_conversation_id: None, forked_title: None, error: None,
        },
    }).unwrap());
    total += probe(ArchiveProjects::declaration(), 15, || ArchiveProjects::encode(Projects {
        ok: Success, projects: vec![RemovedProject {
            workspace_id: "w".into(), name: "One".into(), kind: "in_app_data".into(),
            code_folder: "dir".into(), removed_at: "then".into(), cleanup_incomplete: Some(true),
        }], unlisted: vec![UnlistedProject {
            workspace_id: "v".into(), kind: "folder_missing".into(), path: "other".into(),
            reason: None, since: "then".into(), name: "Two".into(),
        }],
    }).unwrap());
    total += probe(ArchiveRemove::declaration(), 5, || ArchiveRemove::encode(DeletedProjects {
        ok: Success, deleted: vec!["w".into()],
        failed: vec![ProjectFailure { workspace_id: "v".into(), reason: "error".into() }],
    }).unwrap());
    total += probe(ArchiveDelete::declaration(), 8, || ArchiveDelete::encode(DeletedChats {
        ok: Success, deleted: vec![Reference { workspace_id: "w".into(), conversation_id: "a".into() }],
        failed: vec![Failed { workspace_id: "w".into(), conversation_id: "b".into(), reason: "running".into() }],
    }).unwrap());
    let plan = Plan {
        evaluated_at: "now".into(), threshold_days: 10, eligible_count: 1,
        eligible: vec![Eligible {
            workspace_id: "w".into(), workspace_name: "One".into(), workspace_root_dir: "dir".into(),
            conversation_id: "a".into(), title: "Test".into(), projectless: false,
            last_activity_at: "then".into(), inactive_days: 11, expected_updated_at: "then".into(),
        }],
        skipped: vec![Skipped {
            workspace_id: "w".into(), conversation_id: "b".into(),
            title: "Other".into(), reason: "active_run".into(),
        }],
    };
    total += probe(ArchiveSweep::declaration(), 48, || ArchiveSweep::encode(Sweep {
        ok: Success, plan: &plan, unevaluated_workspace_ids: vec!["v".into()],
        confirmation: Confirmation {
            requires_confirmation: true, eligible_count: 1, threshold_days: 10, project_count: 1, plan: &plan,
        },
        settings: ArchiveSettings::default(),
    }).unwrap());
    let plain = ImportFile::declaration();
    for code in [400, 404, 405, 409, 413, 500] {
        let contract = if code == 409 { ImportRunPost::declaration() } else { ImportFile::declaration() };
        assert!(contract["errors"].as_array().unwrap().contains(&json!(code)));
        total += check(&contract["failure"], code, 2, || reject(code, "refused").unwrap());
    }
    total += check(&plain["failure"], 400, 3, || invalid("invalid", vec![
        json!({"code":"invalid_type","path":["filePath"],"expected":"string"}),
    ]).unwrap());
    let deletion = ArchiveDelete::declaration();
    total += check(&deletion["failure"], 400, 2, || invalid_code("archive_delete_invalid").unwrap());
    assert_eq!(total, 624);
    println!("\nCV_ARCHIVE_IMPORT_MUTATIONS {total}");
}

#[test]
fn historical_bytes_and_nullable_fields() {
    let old = ImportRun { conversations_skipped: None, conversations_forked: None, ..run() };
    let expected = serde_json::to_string(&old).unwrap();
    assert_eq!(ImportRunPost::encode(Runs { ok: Success, runs: vec![old] }).unwrap().text(),
        format!(r#"{{"ok":true,"runs":[{expected}]}}"#));
    assert_eq!(ImportConversation::encode(Provenance { ok: Success, provenance: None }).unwrap().text(),
        r#"{"ok":true,"provenance":null}"#);
    let response = Writer::<ImportSync>::send(ImportSync::encode(Sync {
        ok: Success, result: SyncRow {
            outcome: "not_imported".into(), messages_imported: 0, tracking_conversation_id: vec![0xd800_u16].into(),
            forked_conversation_id: None, forked_title: None, error: Some("error".into()),
        },
    }).unwrap()).unwrap();
    assert_eq!(response.status, 200);
    assert!(String::from_utf8(response.body).unwrap().to_ascii_lowercase().contains(r#""trackingconversationid":"\ud800""#));
}
