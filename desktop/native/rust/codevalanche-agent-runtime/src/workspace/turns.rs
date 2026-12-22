mod proof;
use super::ports::TurnMutationOwner;
use codevalanche_fs_journal::{
    error::FsError,
    paths::SafeRelPath,
    turn::{TurnRecord, TurnStatus, TurnStore},
};
use codevalanche_projects::{http::NativeResponse, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
pub fn turn_id(run_id: &str) -> String {
    if run_id.len() <= 64
        && run_id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && run_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        run_id.into()
    } else {
        format!("{:x}", Sha256::digest(run_id.as_bytes()))
    }
}
fn failure(error: FsError) -> NativeResponse {
    let code = error.code.as_str();
    let conflict = code.contains("conflict") || code == "stale_baseline" || code == "lock_busy";
    let mut body = json!({"ok":false,"error":if conflict{"Files changed since this turn."}else{"Turn journal is unavailable."}});
    if conflict {
        if let Some(path) = error.path.filter(|p| {
            !p.starts_with(['/', '\\'])
                && !p.contains(':')
                && !p.split(['/', '\\']).any(|p| p == "..")
        }) {
            body["conflicts"] = json!([path]);
        }
    }
    NativeResponse::json(if conflict { 409 } else { 503 }, body)
}
/// The transcript needs aggregate counts and status. File paths and process
/// identity remain in the journal. Old clients retain the full GET response.
fn summary(turn: &TurnRecord) -> Option<Value> {
    let (mut created, mut modified, mut deleted, mut renamed) = (0usize, 0usize, 0usize, 0usize);
    for change in &turn.changes {
        if !turn.undone_selection.is_empty() && !turn.undone_selection.contains(&change.path) {
            continue;
        }
        SafeRelPath::parse(&change.path).ok()?;
        match change.kind.as_str() {
            "created" => created += 1,
            "modified" => modified += 1,
            "deleted" => deleted += 1,
            "renamed" => {
                SafeRelPath::parse(change.from_path.as_deref()?).ok()?;
                renamed += 1;
            }
            _ => return None,
        }
    }
    // 1.1.89.3: only a finished turn that also changed code and its tests is asked about.
    let changed = |test: bool| turn.changes.iter().any(|change| {
        change.kind != "deleted" && change.path.to_str().is_some_and(|path| {
            codevalanche_projects::test_changes::is_test_file(&path.replace('\\', "/")) == test
        })
    });
    let mut summary = json!({
        "status": turn.status,
        "partial": !turn.undone_selection.is_empty(),
        "canSelect": matches!(turn.status, TurnStatus::Complete | TurnStatus::Undone) && turn.changes.len() > 1,
        "counts": { "created": created, "modified": modified, "deleted": deleted, "renamed": renamed }
    });
    if turn.status == TurnStatus::Complete && changed(true) && changed(false) {
        summary["tests"] = Value::Bool(true);
    }
    Some(summary)
}

/// The skip reason is keyed by run, not by project. Check the recorded
/// admission before showing it, without copying a resident conversation.
pub fn overlap_conversation(
    journal: &crate::RuntimeStore,
    ctx: &ProjectsContext,
    manifest: &Value,
    id: &str,
    live_overlap: bool,
) -> ProjectsResult<Option<String>> {
    // A provisional read must retry after journal verification. A successful
    // empty summary would end polling for a completed run.
    let unavailable = |_| codevalanche_projects::ProjectsError::new(503, "turn_run_unavailable", "turn_run_unavailable");
    if !live_overlap && !journal.recorded_undo_overlap(id, &manifest["id"]).map_err(unavailable)? {
        return Ok(None);
    }
    let matches = |event: &Value| {
        let binding = &event["payload"]["nativeRunBinding"];
        let cid = event["payload"]["workspace"]["conversationId"].as_str().filter(|cid| !cid.is_empty())?;
        (event["kind"] == "run.started"
            && event["payload"]["workspace"]["id"] == manifest["id"]
            && binding["tenantId"] == ctx.tenant_id
            && binding["userId"] == ctx.owner_id
            && binding["workspaceId"] == manifest["id"]
            && binding["runId"] == id
            && binding["conversationId"] == cid).then(|| cid.to_owned())
    };
    match journal.with_resident_run_start(id, matches).map_err(unavailable)? {
        Some(conversation) => Ok(conversation),
        None => Ok(journal.read_run(id).map_err(unavailable)?.first().and_then(matches)),
    }
}

pub fn handle(
    ctx: &ProjectsContext,
    m: &Value,
    owner: &dyn TurnMutationOwner,
    method: &str,
    run_id: Option<&str>,
    view: Option<&str>,
    body: &Value,
) -> ProjectsResult<NativeResponse> {
    let run = if method == "GET" {
        run_id
    } else {
        body["runId"].as_str()
    };
    let mutation = body
        .as_object()
        .is_some_and(|o| o.len() == 2 && o.contains_key("runId") && o.contains_key("action"))
        && ["undo", "redo", "restore", "recheck"].contains(&body["action"].as_str().unwrap_or(""));
    let selected = if method == "POST" && body["action"] == "undoSelected" {
        selected_request(body)
    } else {
        None
    };
    let Some(run) = run.filter(|s| {
        !s.is_empty()
            && codevalanche_ai_connections::zod_len(s) <= 200
            && (method == "GET" || mutation || selected.is_some())
    }) else {
        return Ok(NativeResponse::json(
            400,
            json!({"ok":false,"error":if method=="GET"{"Invalid turn identity."}else{"Invalid turn action."}}),
        ));
    };
    let id = turn_id(run);
    let root = ctx.root(m)?;
    let project_store = match TurnStore::open(&root, &ctx.profile_dir) {
        Ok(store) => store,
        Err(e) => return Ok(failure(e)),
    };
    let checkout = owner.snapshot_checkout(ctx, m, run)?;
    // A project may still hold a legacy snapshot from before per-worker
    // checkouts. A failed read must not redirect an action to a different tree.
    let project_record = if method == "GET" || checkout.is_some() {
        match project_store.record_with_overlap(&id) {
            Ok(record) => record,
            Err(error) => return Ok(failure(error)),
        }
    } else {
        None
    };
    let folder = checkout.clone().filter(|_| project_record.is_none()).unwrap_or(root);
    let (store, snapshot) = match checkout {
        Some(checkout) if project_record.is_none() => {
            let store = match TurnStore::open(&checkout, &ctx.profile_dir) {
                Ok(store) => store,
                Err(error) => return Ok(failure(error)),
            };
            let record = if method == "GET" {
                match store.record_with_overlap(&id) {
                    Ok(record) => record,
                    Err(error) => return Ok(failure(error)),
                }
            } else {
                None
            };
            (store, record)
        }
        _ => (project_store, project_record),
    };
    if method == "GET" {
        let (turn, shared) = snapshot.unzip();
        let needs_restore = turn.as_ref().is_some_and(|record| {
            record.status == TurnStatus::Active
                && owner
                    .reserve_recovery(ctx, m)
                    .is_ok_and(|guard| guard.owner_is_dead(record.owner_pid).unwrap_or(false))
        });
        let result = if view == Some("proof") {
            let proof = turn.as_ref().filter(|_| shared == Some(false))
                .and_then(|record| proof::read(&store, record));
            json!({"ok":true,"runId":run,"workspaceId":m["id"],"proof":proof})
        } else if view == Some("selection") {
            match store.undo_choices(&id) {
                Ok(choices) => json!({"ok":true,"selection":choices}),
                Err(error) => return Ok(failure(error)),
            }
        } else if view == Some("summary") {
            let summary = match &turn {
                None => Value::Null,
                Some(record) => match summary(record) {
                    Some(value) => value,
                    None => {
                        return Ok(NativeResponse::json(
                            503,
                            json!({"ok":false,"error":"Turn journal is unavailable."}),
                        ))
                    }
                },
            };
            let overlap = match &turn {
                Some(record) => shared == Some(true)
                    && record.changes.is_empty()
                    && matches!(record.status, TurnStatus::Active | TurnStatus::Complete),
                None => owner.undo_blocked_by_overlap(ctx, m, run)?,
            };
            let mut response = json!({"ok": true, "summary": summary, "needsRestore": needs_restore});
            if overlap && !needs_restore {
                response["undoBlockedByOverlap"] = Value::Bool(true);
            }
            response
        } else {
            json!({"ok": true, "turn": turn, "needsRestore": needs_restore})
        };
        let mut response = NativeResponse::json(200, result);
        response
            .headers
            .insert("cache-control".into(), "no-store".into());
        return Ok(response);
    }
    // 1.1.89.3: repeats this turn's own tests on copies of the old and new code.
    // It changes nothing in the project, and says nothing when it cannot tell.
    if body["action"] == "recheck" {
        let record = match store.record_with_overlap(&id) {
            Ok(record) => record.filter(|(_, shared)| !shared).map(|(record, _)| record),
            Err(error) => return Ok(failure(error)),
        };
        let found = match &record {
            Some(record) => owner.recheck(ctx, m, run, &store, record, &folder)?,
            None => None,
        };
        let recheck = found.and_then(|(fixed, tests)| {
            let name = proof::shown_title(tests.first()?);
            (!name.is_empty()).then(|| json!({"fixed":fixed,"name":name}))
        });
        return Ok(NativeResponse::json(200, json!({"ok":true,"recheck":recheck})));
    }
    if body["action"] == "restore" {
        let guard = match owner.reserve_recovery(ctx, m) {
            Ok(g) => g,
            Err(_) => {
                return Ok(NativeResponse::json(
                    503,
                    json!({"ok":false,"error":"Turn journal is unavailable."}),
                ))
            }
        };
        let selected = match store.record(&id) {
            Ok(Some(record)) => record,
            Ok(None) => {
                return Ok(NativeResponse::json(
                    409,
                    json!({"ok":false,"error":"The files could not be restored yet."}),
                ))
            }
            Err(error) => return Ok(failure(error)),
        };
        // A reservation is not evidence that every worker from this host
        // should be restored. An unknown owner is never treated as dead.
        let owner_dead = selected.status == TurnStatus::Active
            && guard.owner_is_dead(selected.owner_pid).unwrap_or(false);
        super::ledger::fresh(ctx, m, "workspace.edit")?;
        let now = ctx.timestamp_millis()?;
        return match store.recover_turn(&selected, now, owner_dead) {
            Ok(turn) => Ok(NativeResponse::json(200, json!({"ok":true,"turn":turn}))),
            Err(error) => Ok(failure(error)),
        };
    }
    let partial_redo = if body["action"] == "redo" {
        match store.record(&id) {
            Ok(Some(record)) => !record.undone_selection.is_empty(),
            Ok(None) => false,
            Err(error) => return Ok(failure(error)),
        }
    } else {
        false
    };
    if selected.is_some() || partial_redo {
        // A selection cannot first restore arbitrary other orphaned turns.
        // Hold the host reservation throughout validation and publication.
        let _reservation = match owner.reserve_recovery(ctx, m) {
            Ok(guard) => guard,
            Err(_) => {
                return Ok(NativeResponse::json(
                    503,
                    json!({"ok":false,"error":"Turn journal is unavailable."}),
                ))
            }
        };
        super::ledger::fresh(ctx, m, "workspace.edit")?;
        let now = ctx.timestamp_millis()?;
        let change = match selected {
            Some((revision, indices)) => store.undo_selected(&id, now, revision, &indices),
            None => store.redo(&id, now),
        };
        return Ok(match change {
            Ok(turn) => NativeResponse::json(200, json!({"ok":true,"turn":turn})),
            Err(error) => failure(error),
        });
    }
    if owner.prepare_mutation(ctx, m, &store, &id).is_err() {
        return Ok(NativeResponse::json(
            503,
            json!({"ok":false,"error":"Turn journal is unavailable."}),
        ));
    }
    super::ledger::fresh(ctx, m, "workspace.edit")?;
    let now = ctx.timestamp_millis()?;
    match if body["action"] == "undo" {
        store.undo(&id, now)
    } else {
        store.redo(&id, now)
    } {
        Ok(turn) if turn.id == id => Ok(NativeResponse::json(200, json!({"ok":true,"turn":turn}))),
        Ok(_) => Ok(NativeResponse::json(
            502,
            json!({"ok":false,"error":"Turn journal returned a different turn."}),
        )),
        Err(e) => Ok(failure(e)),
    }
}

fn selected_request(body: &Value) -> Option<(&str, Vec<usize>)> {
    let revision = body.get("revision")?.as_str()?;
    let indices = body.get("indices")?.as_array()?;
    if body.as_object()?.len() != 4
        || revision.len() != 64
        || !revision.bytes().all(|c| c.is_ascii_hexdigit())
        || indices.is_empty()
    {
        return None;
    }
    let indices = indices
        .iter()
        .map(|value| usize::try_from(value.as_u64()?).ok())
        .collect::<Option<Vec<_>>>()?;
    Some((revision, indices))
}
