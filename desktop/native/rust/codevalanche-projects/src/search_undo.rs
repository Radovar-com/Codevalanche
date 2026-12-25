//! Undo of one search and replace run, over exactly the files the person was shown.
use crate::snapshots::{self, id, sha256};
use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};

pub fn undo(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    let sid = body["undoSnapshotId"].as_str().unwrap_or("");
    let detail = snapshots::read_detail(ctx, m, sid, true)?;
    let run = detail["turnId"].as_str().ok_or_else(|| super::undo_unavailable(super::UNBOUND))?;
    let index = snapshots::read_index(ctx, m)?;
    let posts = index["snapshots"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["turnId"] == run && s["id"] != sid)
        .filter_map(|s| s["id"].as_str())
        .collect::<Vec<_>>();
    let [post] = posts[..] else {
        return Err(super::undo_unavailable(super::NO_AFTER_STATE));
    };
    let post = snapshots::read_detail(ctx, m, post, true)?;
    let root = ctx.root(m)?;
    let mut diverged = vec![];
    let mut conflicts = vec![];
    let mut reviewed = vec![];
    let mut overwritten = vec![];
    for f in detail["files"].as_array().into_iter().flatten() {
        let p = f["path"].as_str().unwrap_or("");
        let bytes = std::fs::read(crate::fs::checked_path(&root, p, false)?).ok();
        reviewed.push(json!([p, bytes.as_ref().map(sha256)]));
        let current = bytes.and_then(|b| String::from_utf8(b).ok());
        let expected_post = post["files"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|v| v["path"] == p)
            .and_then(|v| v["content"].as_str());
        if current.as_deref() != f["content"].as_str() {
            conflicts.push(json!({"path":p,"expectedCurrentContentSha256":current.as_ref().map(sha256).unwrap_or("absent".into())}));
        }
        if current.as_deref() != expected_post {
            diverged.push(p.to_string());
            if let Some(current) = &current {
                overwritten.push(snapshots::snapshot_file(p, None, Some(current)));
            }
        }
    }
    // A yes covers the files as they were when it was asked for, the ones the
    // warning did not name included. Any later edit asks again.
    let reviewed = sha256(json!([sid, reviewed]).to_string());
    if !diverged.is_empty()
        && (body["acknowledgeExternalChanges"] != true || body["reviewedStateSha256"] != reviewed)
    {
        let mut e = ProjectsError::new(
            409,
            "undo_stale",
            format!("{} file(s) changed after this replace; undo was refused.", diverged.len()),
        );
        e.details = Some(json!({"divergedPaths":diverged,"reviewedStateSha256":reviewed}));
        return Err(e);
    }
    // The edits the person agreed to discard stay in the project's history.
    if !overwritten.is_empty() {
        snapshots::record(
            ctx,
            m,
            "file_operation",
            "user",
            &format!("Captured later edits before undoing search and replace run {run}."),
            overwritten,
            None,
        )?;
    }
    conflicts.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    let authority = json!({"kind":"reviewed_snapshot_conflicts","workspaceId":id(m),"snapshotId":sid,"snapshotDetailSha256":snapshots::detail_hash(&detail),"conflicts":conflicts});
    // The capture above may have pushed this undo point out of the kept history.
    let restored = snapshots::restore_detail(ctx, m, detail, Some(&authority), true)?;
    let result = &restored["result"];
    if result["recoveryReport"]["completedIntendedScope"] != true {
        return Err(ProjectsError::new(500,"verification_failed",super::UNVERIFIED));
    }
    Ok(
        json!({"ok":true,"undoSnapshotId":sid,"restoredPaths":result["fileChanges"].as_array().into_iter().flatten().map(|f|f["path"].clone()).collect::<Vec<_>>(),"createdAt":result["createdAt"]}),
    )
}
