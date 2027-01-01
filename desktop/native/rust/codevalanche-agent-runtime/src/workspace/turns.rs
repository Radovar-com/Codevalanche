mod proof;
use super::ports::TurnMutationOwner;
use codevalanche_fs_journal::{
    error::{FsError, FsErrorCode},
    paths::SafeRelPath,
    turn::{scopes_overlap, UndoPreparation, TurnRecord, TurnStatus, TurnStore},
};
use codevalanche_projects::{http::NativeResponse, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// The route's one wire sentence for a journal it cannot read or lock (the Node route's words).
const JOURNAL_UNAVAILABLE: &str = "Turn journal is unavailable.";
fn journal_unavailable() -> NativeResponse {
    NativeResponse::json(503, json!({"ok":false,"error":JOURNAL_UNAVAILABLE}))
}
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
    let mut body = json!({"ok":false,"error":if conflict{"Files changed since this turn."}else{JOURNAL_UNAVAILABLE}});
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
/// A finished Undo or Redo, with the files the person saved while it ran: those stayed theirs.
fn finished(turn: TurnRecord) -> NativeResponse {
    let mut body = json!({"ok":true,"turn":turn});
    if !turn.changed_meanwhile.is_empty() {
        body["conflicts"] = json!(turn.changed_meanwhile);
    }
    NativeResponse::json(200, body)
}
/// Undo and Redo wait for the turns still open in the folder. That refusal names no path; a
/// lock held for a moment names its file. A turn left open by a crash also refuses, but
/// nobody works there and waiting does not help: it keeps the plain answer.
fn change_failure(error: FsError, store: &TurnStore, id: &str) -> NativeResponse {
    let agent_working = error.code == FsErrorCode::LockBusy && error.path.is_none()
        && store.list().is_ok_and(|turns| {
            let own = turns.iter().find(|turn| turn.id == id);
            turns.iter().any(|turn| {
                turn.id != id
                    && turn.status == TurnStatus::Active
                    && own.is_none_or(|own| scopes_overlap(&own.scope, &turn.scope))
                    && store.owner_alive(turn).unwrap_or(false)
            })
        });
    let mut response = failure(error);
    if agent_working {
        response.body["error"] = json!("agent_working");
        response.body["agentWorking"] = Value::Bool(true);
    }
    response
}
/// How many of the files that stayed as they are the row names; the rest are counted.
const KEPT_SHOWN: usize = 20;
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
        "kept": { "files": turn.kept.iter().take(KEPT_SHOWN).collect::<Vec<_>>(), "total": turn.kept.len() },
        "partial": !turn.undone_selection.is_empty(),
        "canSelect": matches!(turn.status, TurnStatus::Complete | TurnStatus::Undone) && turn.changes.len() > 1,
        "counts": { "created": created, "modified": modified, "deleted": deleted, "renamed": renamed }
    });
    if turn.status == TurnStatus::Complete && changed(true) && changed(false) {
        summary["tests"] = Value::Bool(true);
    }
    Some(summary)
}

/// Whether this project's run did nothing but answer in words or look at files. The turn that
/// holds the folder has no overlap note either then; doubt counts as work.
pub fn spoke_only(journal: &crate::RuntimeStore, manifest: &Value, id: &str) -> bool {
    use crate::runtime::text_only::{changed_nothing, has_worked, only_answered};
    let (Ok(ended), Ok(events)) = (journal.run_ended(id), journal.read_run(id)) else { return false };
    events.first().is_some_and(|event| event["payload"]["workspace"]["id"] == manifest["id"])
        && (changed_nothing(&events) || if ended { only_answered(&events) } else { !has_worked(&events) })
}

/// When the agent of `turn` was last heard: its last output saved before anything the app wrote
/// about the crash afterwards.
pub fn last_sign_ms(journal: &crate::RuntimeStore, turn: &str) -> crate::AgentResult<Option<i64>> {
    let Some(run) = journal.listed_run_ids()?.into_iter().find(|run| turn_id(run) == turn) else { return Ok(None) };
    let said = |event: &Value| matches!(event["kind"].as_str(), Some("tool.stdout" | "tool.stderr"));
    let ended = |event: &Value| matches!(event["kind"].as_str(), Some("tool.exited" | "tool.failed" | "run.recovery.decision"));
    Ok(journal.read_run(&run)?.iter().take_while(|event| !ended(event)).filter(|event| said(event)).last()
        .and_then(|event| chrono::DateTime::parse_from_rfc3339(event["ts"].as_str()?).ok())
        .map(|at| at.timestamp_millis()))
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
    // While the turn runs, the note waits until it did more than answer in words or look at files.
    let overlap = if live_overlap && !journal.run_ended(id).map_err(unavailable)? {
        let events = journal.read_run(id).map_err(unavailable)?;
        crate::runtime::text_only::has_worked(&events) && !crate::runtime::text_only::changed_nothing(&events)
    } else {
        journal.recorded_undo_hint(id, &manifest["id"], "undoBlockedByOverlap").map_err(unavailable)?
    };
    if overlap { run_conversation(journal, ctx, manifest, id) } else { Ok(None) }
}

/// The conversation of a run that changed files by a command and has no snapshot to put them back from.
pub fn commands_conversation(journal: &crate::RuntimeStore, ctx: &ProjectsContext, manifest: &Value, id: &str, lost: bool) -> ProjectsResult<Option<String>> {
    let told = journal.recorded_undo_hint(id, &manifest["id"], "commandsWithoutUndo").map_err(unavailable)?
        || (lost && journal.run_ended(id).map_err(unavailable)?
            && crate::runtime::text_only::ran_command(&journal.read_run(id).map_err(unavailable)?));
    if told { run_conversation(journal, ctx, manifest, id) } else { Ok(None) }
}

/// Why the changes of a run cannot be undone, and its conversation. A run that changed nothing has no reason.
pub fn unavailable_conversation(journal: &crate::RuntimeStore, ctx: &ProjectsContext, manifest: &Value, id: &str, lost: bool) -> ProjectsResult<Option<(&'static str, String)>> {
    let hint = |hint| journal.recorded_undo_hint(id, &manifest["id"], hint).map_err(unavailable);
    let reason = if lost {
        let changed = journal.run_ended(id).map_err(unavailable)?
            && crate::runtime::text_only::may_have_changed_files(&journal.read_run(id).map_err(unavailable)?);
        changed.then_some("lost")
    } else if hint("undoCopyLate")? {
        Some("copy_late")
    } else {
        hint("undoCopyNone")?.then_some("copy_none")
    };
    let Some(reason) = reason else { return Ok(None) };
    Ok(run_conversation(journal, ctx, manifest, id)?.map(|conversation| (reason, conversation)))
}

/// A provisional read must retry after journal verification. A successful
/// empty summary would end polling for a completed run.
fn unavailable(_: crate::AgentError) -> codevalanche_projects::ProjectsError {
    codevalanche_projects::ProjectsError::new(503, "turn_run_unavailable", "turn_run_unavailable")
}

fn run_conversation(journal: &crate::RuntimeStore, ctx: &ProjectsContext, manifest: &Value, id: &str) -> ProjectsResult<Option<String>> {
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

/// How long a preparation waits for the app to start or for an agent to finish.
const QUIET_WITHIN: std::time::Duration = std::time::Duration::from_secs(5 * 60);

/// The person is about to write: the copies the first turn needs are made meanwhile, one
/// project at a time and never beside a working agent. The answer waits for nothing, and a
/// failure costs only the time it would have saved.
pub fn prepare(ctx: &ProjectsContext, m: &Value, owner: std::sync::Arc<dyn TurnMutationOwner>) -> ProjectsResult<NativeResponse> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let (root, profile) = (ctx.root(m)?, ctx.profile_dir.clone());
    let _ = std::thread::Builder::new().name("undo-prepare".into()).spawn(move || {
        crate::journal_compaction::schedule::lower_priority();
        let _one = ONE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let until = std::time::Instant::now() + QUIET_WITHIN;
        while std::time::Instant::now() < until {
            if owner.quiet() {
                let done = TurnStore::open(&root, &profile)
                    .and_then(|store| store.prepare(&|| owner.quiet(), &crate::journal_compaction::schedule::lower_priority));
                if !matches!(done, Ok(UndoPreparation::Paused)) {
                    return;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    });
    Ok(NativeResponse::json(202, json!({"ok":true})))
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
        // An Undo or Redo cut off by a crash: the read says so and changes nothing.
        let halfway = snapshot.is_some() && store.restore_pending(&id).unwrap_or(false);
        let (turn, shared) = snapshot.unzip();
        let needs_restore = halfway || turn.as_ref().is_some_and(|record| {
            // A folder another run wrote in since cannot go back without losing its work.
            record.status == TurnStatus::Active
                && shared != Some(true)
                && owner
                    .reserve_recovery(ctx, m)
                    .is_ok_and(|guard| guard.owner_is_dead(&store, record).unwrap_or(false))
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
                        return Ok(journal_unavailable())
                    }
                },
            };
            let overlap = match &turn {
                Some(record) => shared == Some(true)
                    && record.changes.is_empty()
                    && matches!(record.status, TurnStatus::Active | TurnStatus::Complete)
                    && !owner.spoke_only(m, run),
                None => owner.undo_blocked_by_overlap(ctx, m, run)?,
            };
            let mut response = json!({"ok": true, "summary": summary, "needsRestore": needs_restore});
            if overlap && !needs_restore {
                response["undoBlockedByOverlap"] = Value::Bool(true);
            } else if !needs_restore && turn.as_ref().is_none_or(|record| record.status == TurnStatus::Unavailable) {
                if let Some(reason) = owner.undo_unavailable(ctx, m, run, turn.is_some())? {
                    response["undoUnavailable"] = json!(reason);
                }
                if owner.commands_without_undo(ctx, m, run, turn.is_some())? {
                    response["commandsWithoutUndo"] = Value::Bool(true);
                }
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
    // Undo or Redo pressed again after a crash is the one already under way.
    let resumes = selected.is_none() && matches!(body["action"].as_str(), Some("undo" | "redo"))
        && store.restore_pending(&id).unwrap_or(false);
    if resumes || body["action"] == "restore" {
        let guard = match owner.reserve_recovery(ctx, m) {
            Ok(g) => g,
            Err(_) => {
                return Ok(journal_unavailable())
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
            && guard.owner_is_dead(&store, &selected).unwrap_or(false);
        super::ledger::fresh(ctx, m, "workspace.edit")?;
        let now = ctx.timestamp_millis()?;
        let last_sign = if owner_dead { owner.last_sign_ms(&id)? } else { None };
        return match store.recover_turn(&selected, now, owner_dead, last_sign) {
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
                return Ok(journal_unavailable())
            }
        };
        super::ledger::fresh(ctx, m, "workspace.edit")?;
        let now = ctx.timestamp_millis()?;
        let change = match selected {
            Some((revision, indices)) => store.undo_selected(&id, now, revision, &indices),
            None => store.redo(&id, now),
        };
        return Ok(match change {
            Ok(turn) => finished(turn),
            Err(error) => change_failure(error, &store, &id),
        });
    }
    if owner.prepare_mutation(ctx, m, &store, &id).is_err() {
        return Ok(journal_unavailable());
    }
    super::ledger::fresh(ctx, m, "workspace.edit")?;
    let now = ctx.timestamp_millis()?;
    match if body["action"] == "undo" {
        store.undo(&id, now)
    } else {
        store.redo(&id, now)
    } {
        Ok(turn) if turn.id == id => Ok(finished(turn)),
        Ok(_) => Ok(NativeResponse::json(
            502,
            json!({"ok":false,"error":"Turn journal returned a different turn."}),
        )),
        Err(e) => Ok(change_failure(e, &store, &id)),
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
