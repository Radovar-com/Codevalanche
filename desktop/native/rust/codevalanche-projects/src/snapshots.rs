use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    path::PathBuf,
    rc::Rc,
};

pub fn sha256(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}
pub fn id(manifest: &Value) -> &str {
    manifest["id"].as_str().unwrap_or("")
}
fn directory(ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<PathBuf> {
    crate::fs::checked_path(&ctx.metadata_root(manifest)?, ".creator/snapshots", true)
}
fn valid_id(value: &str) -> bool {
    crate::context::valid_workspace_id(value)
}
fn existing_index_path(ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Option<PathBuf>> {
    let path = directory(ctx, manifest)?.join("index.json");
    Ok(path.exists().then_some(path))
}

fn empty_index(manifest: &Value) -> Value {
    json!({"workspaceId":id(manifest),"snapshots":[],"retentionReceipt":null,"warnings":[]})
}

pub fn read_index(ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Value> {
    let Some(path) = existing_index_path(ctx, manifest)? else {
        return Ok(empty_index(manifest));
    };
    Ok(normalize_index(crate::fs::read_json(&path)?, manifest))
}

type IndexRevision = (u64, u64, u64, u64, i128, i128, i128);

fn index_revision(file: &File) -> Option<IndexRevision> {
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    crate::file_identity::file_signature_parts(file)
        .filter(|(_, file_id, _, _, _, changed, _)| *file_id != 0 && *changed > 0)
}

pub(crate) fn scoped_index_reader<'a>(
    ctx: &'a ProjectsContext,
    manifest: &'a Value,
) -> impl FnMut() -> ProjectsResult<Rc<Value>> + 'a {
    let mut cached: Option<(PathBuf, IndexRevision, Rc<Value>)> = None;
    move || {
        let Some(path) = existing_index_path(ctx, manifest)? else {
            cached = None;
            return Ok(Rc::new(empty_index(manifest)));
        };
        // Every caller still observes the checked path and its current open.
        // Only a revision measured on that same handle can reuse a parse.
        let mut file = crate::fs::open_verified(&path)?;
        let before = index_revision(&file);
        if let Some((cached_path, revision, value)) = &cached {
            if cached_path == &path && before.as_ref() == Some(revision) {
                return Ok(Rc::clone(value));
            }
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        let value = Rc::new(normalize_index(serde_json::from_slice(&bytes)?, manifest));
        cached = before
            .filter(|before| index_revision(&file).as_ref() == Some(before))
            .map(|revision| (path, revision, Rc::clone(&value)));
        Ok(value)
    }
}

fn normalize_index(mut raw: Value, manifest: &Value) -> Value {
    let mut invalid = Vec::new();
    let mut invalid_count = 0;
    let snapshots = raw["snapshots"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|s| {
            if s["workspaceId"] != id(manifest) || !valid_summary(&s) {
                invalid_count += 1;
                if let Some(v) = s["id"].as_str() {
                    if invalid.len() < 20 && !invalid.contains(&v.to_string()) {
                        invalid.push(v.to_string())
                    }
                };
                None
            } else {
                Some(s)
            }
        })
        .collect::<Vec<_>>();
    if invalid_count > 0 {
        raw = json!({"workspaceId":id(manifest),"snapshots":snapshots,"retentionReceipt":null,"warnings":[{"code":"snapshot_index_entries_invalid","invalidEntryCount":invalid_count,"invalidSnapshotIds":invalid,"omittedInvalidEntryCount":invalid_count-invalid.len()}]});
    } else {
        raw = json!({"workspaceId":raw["workspaceId"].as_str().unwrap_or(id(manifest)),"snapshots":snapshots,"retentionReceipt":raw.get("retentionReceipt").cloned().unwrap_or(Value::Null),"warnings":raw.get("warnings").cloned().unwrap_or(json!([]))});
    }
    raw
}
fn valid_summary(v: &Value) -> bool {
    valid_id(v["id"].as_str().unwrap_or(""))
        && [
            "id",
            "workspaceId",
            "source",
            "actor",
            "summary",
            "createdAt",
        ]
        .iter()
        .all(|k| v[k].as_str().is_some_and(|s| !s.is_empty()))
        && v["changedPaths"].as_array().is_some_and(|a| !a.is_empty())
        && v["fileCount"].as_u64().is_some_and(|n| n > 0)
}

#[cfg(test)]
mod index_read_tests {
    use super::*;

    #[test]
    fn scoped_index_reader_rechecks_regular_snapshot_index_between_reads() {
        let parent = std::env::var_os("FN1_TEST_ROOT").expect("synthetic projects fixture root");
        std::fs::create_dir_all(&parent).unwrap();
        let fixture = tempfile::tempdir_in(parent).unwrap();
        let ctx = ProjectsContext {
            storage_root: fixture.path().join("storage"),
            profile_dir: fixture.path().join("profile"),
            home_dir: fixture.path().join("home"),
            tenant_id: "fixture".into(),
            owner_id: "owner".into(),
            now: "2026-10-28T00:00:00.000Z".into(),
            authorization: None,
        };
        let root = ctx.workspace_dir("fixture").unwrap();
        let manifest = json!({"id":"fixture","rootDir":root,"gitManagement":"codevalanche"});
        let snapshots = root.join(".creator/snapshots");
        std::fs::create_dir_all(&snapshots).unwrap();
        crate::fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
        let index = snapshots.join("index.json");
        let mut read = scoped_index_reader(&ctx, &manifest);
        assert_eq!(*read().unwrap(), empty_index(&manifest));

        let publish = |receipt| {
            crate::fs::write_json(&index, &json!({"retentionReceipt": receipt})).unwrap();
        };
        publish("first");
        let first = read().unwrap();
        assert_eq!(first["retentionReceipt"], "first");
        assert_eq!(*read().unwrap(), *first);

        publish("later");
        assert_eq!(read().unwrap()["retentionReceipt"], "later");
        std::fs::write(&index, "{").unwrap();
        assert_eq!(read().unwrap_err().code, "invalid_json");
    }
}
pub fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(o) => {
            let mut m = serde_json::Map::new();
            let mut keys = o.keys().collect::<Vec<_>>();
            keys.sort_by(|a, b| crate::recovery::locale_compare(a, b));
            for k in keys {
                m.insert(k.clone(), canonical(&o[k]));
            }
            Value::Object(m)
        }
        Value::Array(a) => Value::Array(a.iter().map(canonical).collect()),
        _ => value.clone(),
    }
}
pub fn detail_hash(detail: &Value) -> String {
    sha256(crate::recovery::canonical_json(detail))
}
pub(super) fn invalid_id_error() -> ProjectsError {
    ProjectsError::new(400, "snapshot_id_invalid", "Invalid snapshot id")
}

pub(super) fn invalid_record_error() -> ProjectsError {
    ProjectsError::new(
        500,
        "snapshot_record_invalid",
        "Invalid workspace snapshot detail",
    )
}

pub fn read_detail(
    ctx: &ProjectsContext,
    manifest: &Value,
    snapshot_id: &str,
    verified: bool,
) -> ProjectsResult<Value> {
    if !valid_id(snapshot_id) {
        return Err(invalid_id_error());
    }
    let detail =
        crate::fs::read_json(&directory(ctx, manifest)?.join(format!("{snapshot_id}.json")))?;

    if detail["id"] != snapshot_id {
        return Err(integrity("snapshot_detail_identity_mismatch", snapshot_id));
    }
    if detail["workspaceId"] != id(manifest) {
        return Err(ProjectsError::new(
            500,
            "snapshot_workspace_mismatch",
            format!(
                "Snapshot {snapshot_id} does not belong to workspace {}.",
                id(manifest)
            ),
        ));
    }
    if !valid_summary(&detail) || !detail["files"].as_array().is_some_and(|f| !f.is_empty()) {
        return Err(invalid_record_error());
    }
    if verified {
        let index = read_index(ctx, manifest)?;
        let expected = index["snapshots"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == snapshot_id)
            .and_then(|s| s["detailSha256"].as_str());
        match expected {
            None => return Err(integrity("snapshot_detail_integrity_unknown", snapshot_id)),
            Some(h) if h != detail_hash(&detail) => {
                return Err(integrity("snapshot_detail_integrity_mismatch", snapshot_id))
            }
            _ => {}
        }
    }
    Ok(detail)
}
fn integrity(code: &str, snapshot_id: &str) -> ProjectsError {
    let reason = match code {
        "snapshot_detail_identity_mismatch" => {
            "the snapshot detail identity does not match the requested snapshot"
        }
        "snapshot_detail_integrity_unknown" => {
            "the snapshot predates durable detail integrity metadata"
        }
        _ => "the snapshot detail no longer matches its capture-time integrity metadata",
    };
    ProjectsError::new(409, code, format!("{code}:{snapshot_id}:{reason}"))
}
pub fn record(
    ctx: &ProjectsContext,
    manifest: &Value,
    source: &str,
    actor: &str,
    summary: &str,
    files: Vec<Value>,
    turn_id: Option<&str>,
) -> ProjectsResult<Value> {
    if files.is_empty() {
        return Err(ProjectsError::new(
            500,
            "snapshot_record_files_required",
            "snapshot_record_files_required:a snapshot must capture at least one file",
        ));
    }
    if summary.is_empty()
        || turn_id.is_some_and(|s| s.is_empty())
        || ![
            "workspace_create",
            "file_save",
            "assistant_turn",
            "ai_usage",
            "agent_tool",
            "agent_coordination",
            "snapshot_restore",
            "file_operation",
        ]
        .contains(&source)
        || !["system", "user", "assistant"].contains(&actor)
        || files.iter().any(|f| !valid_file(f))
    {
        return Err(ProjectsError::new(500,"snapshot_record_invalid","snapshot_record_invalid:the snapshot record does not satisfy the workspace snapshot schema"));
    }
    let files=files.into_iter().map(|f|json!({"path":f["path"],"changeType":f["changeType"],"previousLineCount":f["previousLineCount"],"nextLineCount":f["nextLineCount"],"lineDelta":f["lineDelta"],"content":f["content"]})).collect::<Vec<_>>();
    let lease = crate::files::lease::DirectoryLease::acquire(
        ctx,
        &ctx.metadata_root(manifest)?,
        ".creator/snapshots/index.json.lock",
        "snapshot_index_lock_timeout",
    )?;
    let snapshot_id = format!("cwsn_{}", crate::identity_source::next_uuid()?);
    let mut detail = json!({"id":snapshot_id,"workspaceId":id(manifest),"source":source,"actor":actor,"summary":summary,"changedPaths":files.iter().map(|f|f["path"].clone()).collect::<Vec<_>>(),"fileCount":files.len(),"turnId":turn_id,"createdAt":ctx.timestamp()?,"actorUserId":ctx.owner_id,"actorTenantId":ctx.tenant_id,"requestId":"legacy:unknown","authProvider":"legacy:unknown","entitlementSource":"legacy:unknown"});
    for (k, v) in crate::files::actor_metadata(ctx).as_object().unwrap() {
        detail[k] = v.clone();
    }
    detail["files"] = serde_json::json!(files);
    let mut summary_value = detail.clone();
    for key in [
        "files",
        "actorUserId",
        "actorTenantId",
        "requestId",
        "authProvider",
        "entitlementSource",
    ] {
        summary_value.as_object_mut().unwrap().remove(key);
    }
    summary_value["detailSha256"] = json!(detail_hash(&detail));
    let mut index = read_index(ctx, manifest)?;
    let items = index["snapshots"].as_array_mut().unwrap();
    items.push(summary_value.clone());
    let removed = if items.len() > 40 {
        items.drain(..items.len() - 40).collect::<Vec<_>>()
    } else {
        vec![]
    };
    let removed_ids = removed.iter().map(|s| s["id"].clone()).collect::<Vec<_>>();
    let pending = if removed.is_empty() {
        Value::Null
    } else {
        json!({"evictedCount":removed.len(),"evictedSnapshotIds":removed_ids,"cleanupState":"incomplete","cleanupFailedSnapshotIds":removed_ids})
    };
    if !pending.is_null() {
        index["retentionReceipt"] = pending.clone();
        let warnings = index["warnings"].as_array_mut().unwrap();
        warnings.push(retention_warning(&pending));
        if warnings.len() > 50 {
            warnings.drain(..warnings.len() - 50);
        }
    }
    let dir = directory(ctx, manifest)?;
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{snapshot_id}.json"));
    crate::fs::write_json(&path, &detail)?;
    if let Err(e) = crate::fs::write_json(&dir.join("index.json"), &index) {
        let orphan = std::fs::remove_file(&path).is_err();
        let mut err=ProjectsError::new(500,"snapshot_index_write_failed","snapshot_index_write_failed:the snapshot detail was not committed to the authoritative index");
        err.details = Some(
            json!({"orphanedDetailIds":if orphan {vec![snapshot_id]}else{vec![]},"cause":e.message}),
        );
        return Err(err);
    }
    let mut receipt = Value::Null;
    if !removed.is_empty() {
        let metadata_root = ctx.metadata_root(manifest)?;
        let failed = removed
            .iter()
            .filter_map(|s| {
                let snapshot_id = s["id"].as_str().unwrap_or("");
                if !valid_id(snapshot_id) {
                    return Some(s["id"].clone());
                }
                let target = match crate::fs::checked_path(
                    &metadata_root,
                    &format!(".creator/snapshots/{snapshot_id}.json"),
                    true,
                ) {
                    Ok(path) => path,
                    Err(_) => return Some(s["id"].clone()),
                };
                match std::fs::remove_file(target) {
                    Ok(_) => None,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                    _ => Some(s["id"].clone()),
                }
            })
            .collect::<Vec<_>>();
        receipt = json!({"evictedCount":removed.len(),"evictedSnapshotIds":removed_ids,"cleanupState":if failed.is_empty(){"complete"}else{"incomplete"},"cleanupFailedSnapshotIds":failed});
        index["retentionReceipt"] = receipt.clone();
        index["warnings"]
            .as_array_mut()
            .unwrap()
            .retain(|w| w != &retention_warning(&pending));
        if !failed.is_empty() {
            index["warnings"]
                .as_array_mut()
                .unwrap()
                .push(retention_warning(&receipt));
        }
        if crate::fs::write_json(&dir.join("index.json"), &index).is_err() {
            receipt = pending;
        }
    }
    summary_value["retentionReceipt"] = receipt;
    lease.finish()?;
    Ok(summary_value)
}
fn retention_warning(r: &Value) -> Value {
    json!({"code":"snapshot_retention_cleanup_incomplete","evictedCount":r["evictedCount"],"evictedSnapshotIds":r["evictedSnapshotIds"],"cleanupFailedSnapshotIds":r["cleanupFailedSnapshotIds"]})
}
pub fn snapshot_file(path: &str, before: Option<&str>, after: Option<&str>) -> Value {
    let old = count_lines(before);
    let new = count_lines(after);
    json!({"path":path,"changeType":if before==after{"noop"}else if before.is_none(){"created"}else if after.is_none(){"deleted"}else{"updated"},"previousLineCount":old,"nextLineCount":new,"lineDelta":new as i64-old as i64,"content":after})
}
pub fn count_lines(content: Option<&str>) -> usize {
    content
        .map(|s| {
            if s.is_empty() {
                0
            } else {
                s.split('\n').count() - usize::from(s.ends_with('\n'))
            }
        })
        .unwrap_or(0)
}
pub fn restore(
    ctx: &ProjectsContext,
    manifest: &Value,
    snapshot_id: &str,
    authority: Option<&Value>,
) -> ProjectsResult<Value> {
    // The snapshot route promises the captured bytes. Editor-style Undo has
    // its own preimage contract and may intentionally preserve the editor EOL.
    let root = ctx.root(manifest)?;
    let detail = read_detail(ctx, manifest, snapshot_id, true)?;
    let files = detail["files"].as_array().ok_or_else(invalid_record_error)?;
    if !files.iter().all(valid_file) {
        return Err(invalid_record_error());
    }
    let transaction = restore_detail(ctx, manifest, detail, authority, true)?;
    Ok(verify_restore(&root, snapshot_id, transaction))
}

fn verify_restore(root: &std::path::Path, snapshot_id: &str, mut transaction: Value) -> Value {
    let mut result = transaction["result"].take();
    let checks = result["snapshot"]["files"].as_array().into_iter().flatten().map(|file| {
        let path = file["path"].as_str().unwrap_or("");
        let expected = file["content"].as_str().map(str::as_bytes);
        let verified = crate::fs::checked_path(root, path, false).is_ok_and(|target| {
            snapshot_bytes(&target, expected.map_or(0, |b| b.len()))
                .is_ok_and(|bytes| bytes.as_deref() == expected)
        });
        json!({"path":path,"verified":verified})
    }).collect::<Vec<_>>();
    if checks.is_empty() || checks.iter().any(|file| file["verified"] != true) {
        let report = &mut result["recoveryReport"];
        report["result"] = json!("failed");
        report["completedIntendedScope"] = json!(false);
        for surface in report["surfaces"].as_array_mut().into_iter().flatten() {
            if surface["surface"] == "filesystem" {
                surface["state"] = json!("unverified");
            }
        }
    } else if result["fileChanges"].as_array().is_some_and(Vec::is_empty)
        && transaction["preimageReceipt"]["mutationReceipt"].is_null()
    {
        // The writer emits no receipt on an unchanged file. Every path has
        // just been verified on disk, including those captured as absent.
        result["recoveryReport"] = restore_report(None, snapshot_id);
    }
    if result["recoveryReport"]["result"] != "full" {
        result["fileChecks"] = Value::Array(checks);
    }
    result
}

#[test]
fn snapshot_verification_refuses_a_later_mismatch_despite_a_successful_receipt() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("first.txt"), "verified").unwrap();
    std::fs::write(root.path().join("second.txt"), "changed").unwrap();
    let mutation = json!({"mutationReceipt":{"verified":true}});
    let outcome = verify_restore(root.path(), "snap", json!({
        "result": {
            "snapshot":{"files":[
                {"path":"first.txt","content":"verified"},
                {"path":"second.txt","content":"expected"}
            ]},
            "recoveryReport":restore_report(Some(&mutation),"snap")
        }
    }));
    assert_eq!(outcome["recoveryReport"]["result"], "failed");
    assert_eq!(outcome["recoveryReport"]["completedIntendedScope"], false);
    assert_eq!(outcome["recoveryReport"]["surfaces"][0]["state"], "unverified");
    assert_eq!(outcome["fileChecks"], json!([
        {"path":"first.txt","verified":true},
        {"path":"second.txt","verified":false}
    ]));
}
/// Restore the state captured from disk before an Undo, byte for byte.
pub fn restore_captured(
    ctx: &ProjectsContext,
    manifest: &Value,
    snapshot_id: &str,
    authority: Option<&Value>,
) -> ProjectsResult<Value> {
    Ok(restore_detail(ctx, manifest, read_detail(ctx, manifest, snapshot_id, true)?, authority, true)?["result"].clone())
}
/// Return only the preimage accepted by the same native mutation transaction.
pub fn restore_with_preimage(
    ctx: &ProjectsContext,
    manifest: &Value,
    snapshot_id: &str,
    authority: Option<&Value>,
) -> ProjectsResult<Value> {
    restore_detail(ctx, manifest, read_detail(ctx, manifest, snapshot_id, true)?, authority, false)
}
// Bound both the initial review and the final reread, even if a different
// file appears or the file grows between getting its size and reading it.
fn snapshot_bytes(target: &std::path::Path, limit: usize) -> ProjectsResult<Option<Vec<u8>>> {
    let refused = || ProjectsError::new(500, "mutation_engine_failed", "snapshot_preimage_invalid");
    match target.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
        Ok(meta) if !meta.is_file() || meta.len() > limit as u64 => return Err(refused()),
        Ok(_) => {}
    }
    let file = crate::fs::open_verified(target)?;
    if !file.metadata()?.is_file() {
        return Err(refused());
    }
    let mut bytes = Vec::new();
    file.take((limit as u64).saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(refused());
    }
    Ok(Some(bytes))
}

/// The same restore, for a caller that already holds the verified detail. `exact`
/// is for contents read from disk: a point recorded by an editor save holds the
/// editor's line endings, not the file's.
pub(crate) fn restore_detail(
    ctx: &ProjectsContext,
    manifest: &Value,
    snapshot: Value,
    authority: Option<&Value>,
    exact: bool,
) -> ProjectsResult<Value> {
    let snapshot_id = snapshot["id"].as_str().unwrap_or("");
    let root = ctx.root(manifest)?;
    let mut conflicts = vec![];
    let mut edits = vec![];
    for file in snapshot["files"].as_array().into_iter().flatten() {
        let path = file["path"].as_str().unwrap_or("");
        let target = crate::fs::checked_path(&root, path, false)?;
        // Same ceiling as the mutation writer's preimage limit.
        let current = snapshot_bytes(&target, 16 * 1024 * 1024)?
            .map(|b| String::from_utf8_lossy(&b).into_owned());
        let current_hash = current
            .as_ref()
            .map(|s| sha256(s.as_bytes()))
            .unwrap_or("absent".to_string());
        let desired = file["content"].as_str();
        if current.as_deref() != desired {
            conflicts.push(json!({"path":path,"expectedCurrentContentSha256":current_hash}));
        }
        if !(current.is_none() && desired.is_none()) {
            edits.push((
                path.to_string(),
                desired.map(str::to_string),
                Some(current_hash),
            ));
        }
    }
    conflicts.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    let expected = json!({"kind":"reviewed_snapshot_conflicts","workspaceId":id(manifest),"snapshotId":snapshot_id,"snapshotDetailSha256":detail_hash(&snapshot),"conflicts":conflicts});
    let code = if authority.is_some_and(|a| a != &expected) {
        Some("snapshot_restore_conflict_authority_stale")
    } else if !conflicts.is_empty() && authority.is_none() {
        Some("snapshot_restore_conflicts_unreviewed")
    } else {
        None
    };
    if let Some(code) = code {
        let reason = if code.ends_with("unreviewed") {
            "current file conflicts require explicit reviewed overwrite authority"
        } else {
            "the reviewed conflict authority no longer matches the snapshot or current files"
        };
        let message = format!("{code}:{snapshot_id}:{reason}");
        let mut e = ProjectsError::new(409, code, &message);
        e.details = Some(
            json!({"conflict":{"code":code,"reason":message,"reviewedConflictAuthority":expected}}),
        );
        return Err(e);
    }
    let mutation = if edits.is_empty() {
        json!({"workspace":manifest,"fileChanges":[],"createdAt":ctx.timestamp()?,"preimageReceipt":{"files":[],"mutationReceipt":null}})
    } else {
        let summary = format!("Restored captured files from snapshot {snapshot_id}.");
        let label = format!("snapshot restore {snapshot_id}");
        if exact {
            crate::files::apply_mutation_exact(ctx, manifest, "snapshot_restore", &summary, edits, None, &label)?
        } else {
            crate::files::apply_mutation_with_label(
                ctx, manifest, "snapshot_restore", &summary, edits, None, &label, false,
            )?
        }
    };
    Ok(
        json!({"result":{"workspace":mutation["workspace"],"snapshot":snapshot,"fileChanges":mutation["fileChanges"],"createdAt":mutation["createdAt"],"recoveryReport":restore_report(Some(&mutation),snapshot_id)},"preimageReceipt":mutation["preimageReceipt"]}),
    )
}
pub fn handle(
    ctx: &ProjectsContext,
    manifest: &Value,
    method: &str,
    tail: &str,
    _query: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    handle_with_sources(ctx, manifest, method, tail, _query, body, None)
}
pub fn handle_with_sources(
    ctx: &ProjectsContext,
    manifest: &Value,
    method: &str,
    tail: &str,
    _query: &BTreeMap<String, String>,
    body: &Value,
    sources: Option<&CheckpointRuntimeSources>,
) -> ProjectsResult<Value> {
    let snapshot_id = tail.strip_prefix("snapshots/");
    if snapshot_id.is_some_and(|s| !valid_id(s)) {
        return Err(ProjectsError::new(400, "", "Invalid snapshot id"));
    }
    if method == "POST" {
        validate_post(snapshot_id, body)?;
    }
    match (method, snapshot_id) {
        ("GET", None) => {
            let index = read_index(ctx, manifest)?;
            Ok(
                json!({"ok":true,"snapshotIndex":index,"retentionReceipt":index["retentionReceipt"],"warnings":index["warnings"]}),
            )
        }
        ("POST", None) => match body["action"].as_str() {
            Some("capture-checkpoint-bundle") => Ok(
                json!({"ok":true,"bundle":capture_checkpoint_with_sources(ctx,manifest,sources.ok_or_else(||ProjectsError::new(503,"checkpoint_runtime_sources_unavailable","Checkpoint runtime sources are not available from their native owner."))?)?}),
            ),
            Some("plan-checkpoint-restore") => Ok(
                json!({"ok":true,"preflight":plan_checkpoint(ctx,manifest,body["bundleId"].as_str().unwrap_or(""))?}),
            ),
            Some("apply-checkpoint-restore") => Ok(
                json!({"ok":true,"restore":apply_checkpoint(ctx,manifest,body["bundleId"].as_str().unwrap_or(""),body["expectedPlanSha256"].as_str())?}),
            ),
            _ => Err(ProjectsError::new(400, "", "Invalid checkpoint request.")),
        },
        ("GET", Some(s)) => Ok(json!({"ok":true,"snapshot":read_detail(ctx,manifest,s,false)?})),
        ("POST", Some(s)) if body["action"] == "restore" => {
            let result = restore(ctx, manifest, s, body.get("reviewedConflictAuthority"))?;
            let report = &result["recoveryReport"];
            let ok = report["result"] == "full" && report["completedIntendedScope"] == true;
            Ok(json!({"ok":ok,"result":result}))
        }
        _ => Err(ProjectsError::new(
            400,
            "snapshot_request_invalid",
            "Invalid checkpoint request.",
        )),
    }
}

#[path = "snapshots_checkpoint.rs"]
mod checkpoint;
pub use checkpoint::{
    apply as apply_checkpoint, capture as capture_checkpoint,
    capture_with_sources as capture_checkpoint_with_sources, plan as plan_checkpoint,
    CheckpointRuntimeSources,
};

fn restore_report(mutation: Option<&Value>, snapshot_id: &str) -> Value {
    let receipt = mutation.and_then(|m| m.get("mutationReceipt"));
    let absent = receipt.is_none();
    let receipt = receipt.unwrap_or(&Value::Null);
    let verified = receipt["verified"] == true;
    let mut surfaces = vec![];
    for s in [
        "filesystem",
        "git",
        "run-events",
        "conversation-projection",
        "sandbox",
        "browser",
        "database",
        "external-services",
        "memory",
    ] {
        let mut v = json!({"surface":s,"state":"not-covered"});
        if s == "filesystem" {
            v["state"] = json!(if absent || verified {
                "verified"
            } else {
                "unverified"
            });
            v["evidenceRef"] = json!(if absent {
                format!("snapshot:{snapshot_id}:already-restored")
            } else if receipt.is_null() {
                "receipt:missing".into()
            } else {
                format!(
                    "receipt:{}:{}",
                    receipt["createdAt"].as_str().unwrap_or(""),
                    receipt["runId"].as_str().unwrap_or("no-run")
                )
            });
        }
        if s == "git" && !absent {
            if let Some(sha) = mutation.and_then(|m| m["workspace"]["latestCommitSha"].as_str()) {
                v["state"] = json!("verified");
                v["evidenceRef"] = json!(format!("git:{sha}"));
            }
        }
        surfaces.push(v);
    }
    json!({"version":1,"operation":"snapshot-restore","result":if absent||verified{"full"}else if !receipt.is_null(){"failed"}else{"partial"},"completedIntendedScope":absent||verified,"surfaces":surfaces})
}

fn valid_file(f: &Value) -> bool {
    f["path"].as_str().is_some_and(|s| !s.is_empty())
        && f["changeType"]
            .as_str()
            .is_some_and(|s| ["created", "updated", "deleted", "noop"].contains(&s))
        && f["previousLineCount"].as_u64().is_some()
        && f["nextLineCount"].as_u64().is_some()
        && f["lineDelta"].as_i64().is_some()
        && f.get("content")
            .is_some_and(|v| v.is_null() || v.is_string())
}

fn validate_post(snapshot_id: Option<&str>, body: &Value) -> ProjectsResult<()> {
    use crate::search::validation as v;
    let message = if snapshot_id.is_some() {
        "Invalid snapshot restore request"
    } else {
        "Invalid checkpoint request."
    };
    let mut issues = vec![];
    if !body.is_object() {
        return Err(v::fail(
            message,
            vec![v::type_issue("object", Some(body), json!([]))],
        ));
    }
    let action = body["action"].as_str().unwrap_or("");
    if snapshot_id.is_some() {
        if action != "restore" {
            issues.push(json!({"code":"invalid_value","values":["restore"],"path":["action"],"message":"Invalid input: expected \"restore\""}))
        }
        if let Some(a) = body.get("reviewedConflictAuthority") {
            if !a.is_object() {
                issues.push(v::type_issue(
                    "object",
                    Some(a),
                    json!(["reviewedConflictAuthority"]),
                ))
            } else {
                let base = |k: &str| json!(["reviewedConflictAuthority", k]);
                if a["kind"] != "reviewed_snapshot_conflicts" {
                    issues.push(json!({"code":"invalid_value","values":["reviewed_snapshot_conflicts"],"path":base("kind"),"message":"Invalid input: expected \"reviewed_snapshot_conflicts\""}))
                }
                for k in ["workspaceId", "snapshotId"] {
                    v::string(a.get(k), base(k), 1, usize::MAX, &mut issues)
                }
                v::hash(
                    a.get("snapshotDetailSha256"),
                    base("snapshotDetailSha256"),
                    &mut issues,
                );
                if let Some(c) = v::array(
                    a.get("conflicts"),
                    base("conflicts"),
                    0,
                    usize::MAX,
                    &mut issues,
                ) {
                    for (i, c) in c.iter().enumerate() {
                        v::string(
                            c.get("path"),
                            json!(["reviewedConflictAuthority", "conflicts", i, "path"]),
                            1,
                            usize::MAX,
                            &mut issues,
                        );
                        if c["expectedCurrentContentSha256"] != "absent" {
                            v::hash(
                                c.get("expectedCurrentContentSha256"),
                                json!([
                                    "reviewedConflictAuthority",
                                    "conflicts",
                                    i,
                                    "expectedCurrentContentSha256"
                                ]),
                                &mut issues,
                            )
                        }
                        v::unknown(
                            c,
                            &["path", "expectedCurrentContentSha256"],
                            json!(["reviewedConflictAuthority", "conflicts", i]),
                            &mut issues,
                        )
                    }
                }
                v::unknown(
                    a,
                    &[
                        "kind",
                        "workspaceId",
                        "snapshotId",
                        "snapshotDetailSha256",
                        "conflicts",
                    ],
                    json!(["reviewedConflictAuthority"]),
                    &mut issues,
                )
            }
        }
        v::unknown(
            body,
            &["action", "reviewedConflictAuthority"],
            json!([]),
            &mut issues,
        );
    } else {
        if ![
            "capture-checkpoint-bundle",
            "plan-checkpoint-restore",
            "apply-checkpoint-restore",
        ]
        .contains(&action)
        {
            issues.push(json!({"code":"invalid_union","errors":[],"note":"No matching discriminator","discriminator":"action","options":["capture-checkpoint-bundle","plan-checkpoint-restore","apply-checkpoint-restore"],"path":["action"],"message":"Invalid discriminator value. Expected 'capture-checkpoint-bundle' | 'plan-checkpoint-restore' | 'apply-checkpoint-restore'"}));
        } else {
            let mut keys = vec!["action"];
            if action != "capture-checkpoint-bundle" {
                keys.push("bundleId");
                if let Some(s) = body["bundleId"].as_str() {
                    if !regex::Regex::new(r"^cwcb_[a-f0-9]{32}$")
                        .unwrap()
                        .is_match(s)
                    {
                        issues.push(json!({"origin":"string","code":"invalid_format","format":"regex","pattern":"/^cwcb_[a-f0-9]{32}$/","path":["bundleId"],"message":"Invalid string: must match pattern /^cwcb_[a-f0-9]{32}$/"}))
                    }
                } else {
                    issues.push(v::type_issue(
                        "string",
                        body.get("bundleId"),
                        json!(["bundleId"]),
                    ))
                }
                if action == "apply-checkpoint-restore" {
                    keys.push("expectedPlanSha256");
                    if body.get("expectedPlanSha256").is_some() {
                        v::hash(
                            body.get("expectedPlanSha256"),
                            json!(["expectedPlanSha256"]),
                            &mut issues,
                        )
                    }
                }
            }
            v::unknown(body, &keys, json!([]), &mut issues)
        }
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(v::fail(message, issues))
    }
}
