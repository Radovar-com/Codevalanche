use crate::snapshots::{id, sha256};
use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::{Path, PathBuf},
};
fn failure(code: &str) -> ProjectsError {
    ProjectsError::new(500, "", code)
}
fn hash(v: &Value) -> String {
    sha256(crate::recovery::canonical_json(v))
}
fn metadata(ctx: &ProjectsContext, m: &Value, relative: &str) -> ProjectsResult<PathBuf> {
    crate::fs::checked_path(
        &ctx.metadata_root(m)?,
        &format!(".creator/{relative}"),
        true,
    )
}
fn file_tree(root: &Path) -> ProjectsResult<Value> {
    let first = tree_pass(root)?;
    let second = tree_pass(root)?;
    if first != second {
        return Err(failure("workspace_changed_during_checkpoint_capture"));
    }
    Ok(first)
}
fn tree_pass(root: &Path) -> ProjectsResult<Value> {
    fn walk(root: &Path, p: &str, files: &mut Vec<Value>) -> ProjectsResult<()> {
        let dir = if p.is_empty() {
            root.to_path_buf()
        } else {
            crate::fs::checked_path(root, p, false)?
        };
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let name = e.file_name().to_string_lossy().into_owned();
            let path = if p.is_empty() {
                name.clone()
            } else {
                format!("{p}/{name}")
            };
            let meta = std::fs::symlink_metadata(e.path())?;
            let link = codevalanche_platform::paths::is_link_or_reparse(&meta);
            if link {
                continue;
            }
            if meta.is_dir() {
                if !crate::files::tree::generated(&name, p) {
                    walk(root, &path, files)?
                }
            } else if meta.is_file() && crate::search::readable(&path) {
                let b = std::fs::read(crate::fs::checked_path(root, &path, false)?)?;
                files.push(json!({"path":path,"bytes":b.len(),"sha256":sha256(&b)}));
            }
        }
        Ok(())
    }
    let mut files = vec![];
    walk(root, "", &mut files)?;
    files.sort_by(|a, b| {
        a["path"]
            .as_str()
            .unwrap()
            .encode_utf16()
            .cmp(b["path"].as_str().unwrap().encode_utf16())
    });
    Ok(tree_of(files))
}
fn tree_of(files: Vec<Value>) -> Value {
    let total = files
        .iter()
        .filter_map(|f| f["bytes"].as_u64())
        .sum::<u64>();
    json!({"fileCount":files.len(),"totalBytes":total,"rootSha256":hash(&json!(files)),"files":files})
}
/// The rule that decided which paths a capture includes. Versions up to 1.1.90
/// wrote no marker and skipped every path containing "..". 1.1.91 wrote no
/// marker either, but skipped nothing.
const PATH_RULE: u64 = 2;
/// Whether this bundle may lack a path containing ".." only because its version
/// skipped it. One such path in it proves that it did not.
fn skipped_dotted(bundle: &Value) -> bool {
    bundle["pathRule"].is_null()
        && !bundle["fileTree"]["files"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|f| f["path"].as_str().is_some_and(|p| p.contains("..")))
}
/// The part of the current tree that such a capture would include, and the
/// paths of the rest. Such a capture says nothing about the rest, so its
/// absence there is no reason to delete a file.
fn covered(tree: Value, skipped_dotted: bool) -> (Value, Vec<Value>) {
    if !skipped_dotted {
        return (tree, vec![]);
    }
    let (files, rest): (Vec<Value>, Vec<Value>) = tree["files"]
        .as_array()
        .into_iter()
        .flatten()
        .cloned()
        .partition(|f| !f["path"].as_str().is_some_and(|p| p.contains("..")));
    let rest = rest.iter().map(|f| f["path"].clone()).collect();
    (tree_of(files), rest)
}
fn immutable(path: &Path, bytes: &[u8]) -> ProjectsResult<()> {
    let parent = path.parent().unwrap();
    std::fs::create_dir_all(parent)?;
    crate::fs::assert_physical_directory(parent)?;
    let stage = parent.join(format!(".pending-{}", uuid::Uuid::new_v4()));
    let mut file = codevalanche_fs_journal::atomic::create_new_handle(&stage)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    let linked = codevalanche_fs_journal::atomic::link_new(&stage, path);
    let _ = std::fs::remove_file(&stage);
    match linked {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if std::fs::read(path)? == bytes {
                Ok(())
            } else {
                Err(failure("checkpoint_bundle_immutable_collision"))
            }
        }
        Err(e) => Err(e.into()),
    }
}
fn snapshot_git(ctx: &ProjectsContext, m: &Value, tree: &Value) -> ProjectsResult<Value> {
    let lease = crate::files::lease::DirectoryLease::acquire(
        ctx,
        &ctx.metadata_root(m)?,
        ".creator/checkpoint-git/capture.lock",
        "checkpoint_git_capture_lock_timeout",
    )?;
    let root = ctx.root(m)?;
    let store = metadata(ctx, m, "checkpoint-git/store.git")?;
    std::fs::create_dir_all(&store)?;
    crate::fs::assert_physical_directory(&store)?;
    if !store.join("HEAD").exists() {
        crate::git::run(&store, &["init", "--bare", "."])?;
    }
    let head = std::fs::read_to_string(store.join("HEAD"))?;
    if !head.starts_with("ref: ") {
        return Err(failure("checkpoint_git_repository_head_invalid"));
    }
    let scratch = metadata(ctx, m, "checkpoint-git/scratch-indexes")?;
    std::fs::create_dir_all(&scratch)?;
    let index = scratch.join(format!("{}.index", uuid::Uuid::new_v4()));
    let result = (|| {
        crate::git::checkpoint_run(&root, &store, &index, &["read-tree", "--empty"], None)?;
        let mut entries = Vec::new();
        for f in tree["files"].as_array().unwrap() {
            let p = f["path"].as_str().unwrap();
            let bytes = std::fs::read(crate::fs::checked_path(&root, p, false)?)?;
            if f["bytes"] != bytes.len() || f["sha256"] != sha256(&bytes) {
                return Err(failure(&format!("checkpoint_git_file_changed:{p}")));
            }
            let oid = crate::git::checkpoint_run(
                &root,
                &store,
                &index,
                &["hash-object", "-w", "--stdin"],
                Some(&bytes),
            )?;
            let oid = String::from_utf8_lossy(&oid).trim().to_string();
            if oid.len() != 40 {
                return Err(failure("checkpoint_git_hash_output_invalid"));
            }
            entries.extend_from_slice(format!("100644 {oid}\t{p}\0").as_bytes());
        }
        if !entries.is_empty() {
            crate::git::checkpoint_run(
                &root,
                &store,
                &index,
                &["update-index", "-z", "--index-info"],
                Some(&entries),
            )?;
        }
        let tree_sha = crate::git::checkpoint_run(&root, &store, &index, &["write-tree"], None)?;
        let tree_sha = String::from_utf8_lossy(&tree_sha).trim().to_string();
        let reference = format!(
            "refs/codevalanche/checkpoints/{}",
            tree["rootSha256"].as_str().unwrap()
        );
        let refpath = crate::fs::checked_path(&store, &reference, true)?;
        immutable(&refpath, format!("{tree_sha}\n").as_bytes())?;
        Ok(
            json!({"repository":"codevalanche-internal:checkpoint-git/store.git","objectFormat":"sha1","ref":reference,"treeSha1":tree_sha,"fileTreeRootSha256":tree["rootSha256"],"fileCount":tree["fileCount"]}),
        )
    })();
    let _ = std::fs::remove_file(&index);
    result.and_then(|v| {
        lease.finish()?;
        Ok(v)
    })
}
fn surface(name: &str, state: &str, note: &str, artifacts: Vec<Value>) -> Value {
    json!({"name":name,"state":state,"note":note,"artifacts":artifacts})
}
fn artifact(path: &Path, reference: &str) -> ProjectsResult<Option<Value>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(
            json!({"ref":reference,"bytes":bytes.len(),"sha256":sha256(bytes),"itemCount":1}),
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn file_surface(
    ctx: &ProjectsContext,
    m: &Value,
    name: &str,
    file: &str,
    note: &str,
    state: &str,
) -> ProjectsResult<Value> {
    let path = metadata(ctx, m, file)?;
    Ok(
        if let Some(a) = artifact(&path, &format!("metadata:{file}"))? {
            surface(name, state, note, vec![a])
        } else {
            surface(
                name,
                "not-collected",
                &format!("{note} Artifact is absent."),
                vec![],
            )
        },
    )
}
fn dir_artifacts(ctx: &ProjectsContext, m: &Value, relative: &str) -> ProjectsResult<Vec<Value>> {
    let root = metadata(ctx, m, relative)?;
    if !root.exists() {
        return Ok(vec![]);
    }
    fn walk(root: &Path, p: &Path, reference: &str, out: &mut Vec<Value>) -> ProjectsResult<()> {
        for e in std::fs::read_dir(p)? {
            let e = e?;
            let meta = std::fs::symlink_metadata(e.path())?;
            if meta.file_type().is_symlink() {
                return Err(failure("checkpoint_metadata_link_refused"));
            }
            let child = e.path();
            if meta.is_dir() {
                walk(root, &child, reference, out)?
            } else if meta.is_file() {
                let nested = child
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                if let Some(a) = artifact(&child, &format!("metadata:{reference}/{nested}"))? {
                    out.push(a)
                }
            }
        }
        Ok(())
    }
    let mut out = vec![];
    walk(&root, &root, relative, &mut out)?;
    out.sort_by(|a, b| a["ref"].as_str().cmp(&b["ref"].as_str()));
    Ok(out)
}
#[derive(Debug, Clone)]
pub struct CheckpointRuntimeSources {
    pub tool_approval: Value,
    pub usage_budget: Value,
    pub runtime_generation: Value,
    pub mcp_operations: Value,
}
pub fn capture(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    capture_inner(ctx, m, None)
}
pub fn capture_with_sources(
    ctx: &ProjectsContext,
    m: &Value,
    sources: &CheckpointRuntimeSources,
) -> ProjectsResult<Value> {
    for p in [
        &sources.tool_approval,
        &sources.usage_budget,
        &sources.runtime_generation,
        &sources.mcp_operations,
    ] {
        if !p["state"]
            .as_str()
            .is_some_and(|s| ["partial", "not-collected", "corrupt"].contains(&s))
            || p["note"].as_str().is_none_or(|s| s.is_empty())
            || p["artifacts"].as_array().is_none()
        {
            return Err(ProjectsError::new(
                503,
                "checkpoint_runtime_sources_invalid",
                "Trusted checkpoint runtime sources are invalid.",
            ));
        }
    }
    capture_inner(ctx, m, Some(sources))
}

fn capture_inner(
    ctx: &ProjectsContext,
    m: &Value,
    sources: Option<&CheckpointRuntimeSources>,
) -> ProjectsResult<Value> {
    let runtime = sources.is_some();
    let root = ctx.root(m)?;
    let tree = file_tree(&root)?;
    let git = snapshot_git(ctx, m, &tree)?;
    let mut surfaces = vec![surface(
        "file-tree",
        "captured",
        "Complete visible authored file-tree hashes.",
        vec![
            json!({"ref":"workspace:file-tree","bytes":tree["totalBytes"],"sha256":tree["rootSha256"],"itemCount":tree["fileCount"]}),
        ],
    )];
    surfaces.push(file_surface(
        ctx,
        m,
        "workspace-manifest",
        "workspace.json",
        "Current Codevalanche workspace manifest bytes.",
        "captured",
    )?);
    let journal = metadata(ctx, m, "mutation-journal.json")?;
    surfaces.push(if let Some(a)=artifact(&journal,"metadata:mutation-journal.json")?{let valid=crate::fs::read_json(&journal).is_ok();surface("mutation-journal",if valid{"captured"}else{"corrupt"},if valid{"Validated in-flight mutation journal bytes."}else{"Mutation journal exists but failed closed JSON/schema validation."},vec![a])}else{surface("mutation-journal","captured","Journal is explicitly clear.",vec![json!({"ref":"metadata:mutation-journal:clear","bytes":0,"sha256":hash(&json!({"status":"clear"})),"itemCount":0})])});
    for(name,file,note,state)in[("conversation-projection","assistant-history.json","Projection only; the canonical append-only event ledger is not captured by this artifact.","partial"),("operation-history","operation-history.json","Current undo-operation history bytes.","captured"),("file-review-decisions","ai-review-decisions.json","Current file-review annotation ledger bytes.","captured")]{surfaces.push(file_surface(ctx,m,name,file,note,state)?)}
    let usage = dir_artifacts(ctx, m, "subscription-quota")?;
    let mut evidence = dir_artifacts(ctx, m, "browser-evidence")?;
    evidence.extend(dir_artifacts(ctx, m, "visual-diffs")?);
    evidence.sort_by(|a, b| a["ref"].as_str().cmp(&b["ref"].as_str()));
    let drivers = dir_artifacts(ctx, m, "agent-loop-drivers")?;
    surfaces.push(surface(
        "tool-approval",
        "not-collected",
        if runtime {
            "No Agent tool/approval receipts were observed for this workspace."
        } else {
            "Canonical tool-call approval state has no bundle adapter yet."
        },
        vec![],
    ));
    surfaces.push(surface("usage-budget",if usage.is_empty(){"not-collected"}else{"partial"},if runtime{if usage.is_empty(){"No workspace quota or Agent usage/budget receipts were observed."}else{"Workspace quota inventories plus validated digest-only Agent usage/budget receipts; global spend ledger bytes are not captured."}}else{"Workspace quota checkpoints only; global usage and spend ledgers are not captured."},usage));
    surfaces.push(surface(
        "evidence",
        if evidence.is_empty() {
            "not-collected"
        } else {
            "partial"
        },
        "Known browser and visual-diff artifact inventories only.",
        evidence,
    ));
    surfaces.push(surface(
        "provider-auth",
        "not-collected",
        "Provider secrets and auth material are intentionally excluded.",
        vec![],
    ));
    surfaces.push(surface("runtime-generation",if drivers.is_empty(){"not-collected"}else{"partial"},if runtime{if drivers.is_empty(){"No agent-loop driver or Agent runtime-generation receipts were observed."}else{"Agent-loop driver inventories plus validated digest-only Agent runtime-generation receipts; no process quiesce or resume authority."}}else{"Agent-loop driver artifact inventory only; no process quiesce or resume authority."},drivers));
    surfaces.push(surface(
        "children-mcp",
        "not-collected",
        "No validated harness MCP operation receipts were observed for this workspace.",
        vec![],
    ));
    surfaces.push(surface(
        "environment",
        "not-collected",
        "No ambient environment values are captured.",
        vec![],
    ));
    if let Some(sources) = sources {
        for(name,projection,partial_note,absent_note)in[("tool-approval",&sources.tool_approval,"Validated digest-only Agent tool/approval receipts; canonical event bytes remain in the Agent ledger.","No Agent tool/approval receipts were observed for this workspace."),("usage-budget",&sources.usage_budget,"Workspace quota inventories plus validated digest-only Agent usage/budget receipts; global spend ledger bytes are not captured.","No workspace quota or Agent usage/budget receipts were observed."),("runtime-generation",&sources.runtime_generation,"Agent-loop driver inventories plus validated digest-only Agent runtime-generation receipts; no process quiesce or resume authority.","No agent-loop driver or Agent runtime-generation receipts were observed.")]{let target=surfaces.iter_mut().find(|s|s["name"]==name).unwrap();let mut artifacts=target["artifacts"].as_array().cloned().unwrap_or_default();artifacts.extend(projection["artifacts"].as_array().cloned().unwrap_or_default());artifacts.sort_by(|a,b|a["ref"].as_str().cmp(&b["ref"].as_str()));let(state,note)=if projection["state"]=="corrupt"{("corrupt",format!("{}{}",projection["note"].as_str().unwrap(),if artifacts.is_empty(){""}else{" Workspace-local artifacts remain independently inventoried."}))}else if artifacts.is_empty(){("not-collected",absent_note.into())}else{("partial",partial_note.into())};*target=surface(name,state,&note,artifacts);}
        let p = &sources.mcp_operations;
        let artifacts = p["artifacts"].as_array().cloned().unwrap_or_default();
        let (state, note) = if p["state"] == "corrupt" {
            ("corrupt","Harness MCP event history failed closed validation; independently validated digests remain inventoried.")
        } else if artifacts.is_empty() {
            (
                "not-collected",
                "No validated harness MCP operation receipts were observed for this workspace.",
            )
        } else {
            ("partial","Validated digest-only harness MCP operation receipts; no process, connection, secret, or resume authority is captured.")
        };
        *surfaces
            .iter_mut()
            .find(|s| s["name"] == "children-mcp")
            .unwrap() = surface("children-mcp", state, note, artifacts);
    }
    let mut bundle = json!({"version":2,"pathRule":PATH_RULE,"workspaceId":id(m),"createdAt":ctx.timestamp()?,"status":"capture-only","consistency":"double-read-consistent","fileTree":tree,"gitSnapshotRef":git,"surfaces":surfaces});
    bundle["id"] = json!(format!("cwcb_{}", &hash(&bundle)[..32]));
    bundle["bundleSha256"] = json!(hash(&bundle));
    verify_bundle(&bundle, m)?;
    let path = metadata(
        ctx,
        m,
        &format!("checkpoint-bundles/{}.json", bundle["id"].as_str().unwrap()),
    )?;
    let mut bytes = crate::fs::json_stringify(&bundle, true).into_bytes();
    bytes.push(b'\n');
    immutable(&path, &bytes)?;
    Ok(bundle)
}
fn verify_bundle(b: &Value, m: &Value) -> ProjectsResult<()> {
    let sha = |v: &Value, n: usize| {
        v.as_str().is_some_and(|s| {
            s.len() == n
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    };
    let surfaces = [
        "file-tree",
        "workspace-manifest",
        "mutation-journal",
        "conversation-projection",
        "operation-history",
        "file-review-decisions",
        "tool-approval",
        "usage-budget",
        "evidence",
        "provider-auth",
        "runtime-generation",
        "children-mcp",
        "environment",
    ];
    let entries = b["surfaces"]
        .as_array()
        .ok_or_else(|| failure("checkpoint_bundle_surfaces_mismatch"))?;
    if entries.len() != surfaces.len() || entries.iter().zip(surfaces).any(|(s, n)| s["name"] != n)
    {
        return Err(failure("checkpoint_bundle_surfaces_mismatch"));
    }
    for s in entries {
        if !s["state"]
            .as_str()
            .is_some_and(|s| ["captured", "partial", "not-collected", "corrupt"].contains(&s))
            || s["note"].as_str().is_none_or(str::is_empty)
        {
            return Err(failure("checkpoint_bundle_surface_invalid"));
        }
        let a = s["artifacts"]
            .as_array()
            .ok_or_else(|| failure("checkpoint_bundle_artifacts_invalid"))?;
        if s["state"] == "not-collected" && !a.is_empty() {
            return Err(failure("checkpoint_bundle_not_collected_has_artifacts"));
        }
        let mut last = None;
        for a in a {
            let reference = a["ref"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| failure("checkpoint_bundle_artifacts_invalid"))?;
            if last.is_some_and(|s: &str| {
                s.encode_utf16().cmp(reference.encode_utf16()) != std::cmp::Ordering::Less
            }) || !sha(&a["sha256"], 64)
                || a["bytes"].as_u64().is_none_or(|n| n > 9007199254740991)
                || a["itemCount"].as_u64().is_none_or(|n| n > 9007199254740991)
            {
                return Err(failure("checkpoint_bundle_artifacts_invalid"));
            }
            last = Some(reference);
        }
    }
    let g = &b["gitSnapshotRef"];
    if b["version"] == 2
        && (g["repository"] != "codevalanche-internal:checkpoint-git/store.git"
            || g["objectFormat"] != "sha1"
            || !sha(&g["treeSha1"], 40)
            || !sha(&g["fileTreeRootSha256"], 64))
    {
        return Err(failure("checkpoint_bundle_integrity_git_snapshot"));
    }
    let files = b["fileTree"]["files"]
        .as_array()
        .ok_or_else(|| failure("checkpoint_bundle_integrity_file_tree"))?;
    let mut total = 0u64;
    for f in files {
        if !sha(&f["sha256"], 64) {
            return Err(failure("checkpoint_bundle_integrity_file_tree"));
        }
        let n = f["bytes"]
            .as_u64()
            .filter(|n| *n <= 9007199254740991)
            .ok_or_else(|| failure("checkpoint_bundle_integrity_file_tree"))?;
        total = total
            .checked_add(n)
            .filter(|n| *n <= 9007199254740991)
            .ok_or_else(|| failure("checkpoint_bundle_size_overflow"))?;
    }
    if b["workspaceId"] != id(m) {
        return Err(failure("checkpoint_bundle_workspace_mismatch"));
    }
    let mut unsigned = b.clone();
    unsigned
        .as_object_mut()
        .ok_or_else(|| failure("checkpoint_bundle_integrity_manifest"))?
        .remove("bundleSha256");
    if b["bundleSha256"] != hash(&unsigned) {
        return Err(failure("checkpoint_bundle_integrity_manifest"));
    }
    unsigned.as_object_mut().unwrap().remove("id");
    if b["id"] != format!("cwcb_{}", &hash(&unsigned)[..32]) {
        return Err(failure("checkpoint_bundle_integrity_manifest"));
    }
    if !b["pathRule"].is_null() && b["pathRule"] != PATH_RULE {
        return Err(failure("checkpoint_restore_path_rule_unsupported"));
    }
    let files = b["fileTree"]["files"]
        .as_array()
        .ok_or_else(|| failure("checkpoint_bundle_integrity_file_tree"))?;
    if b["fileTree"]["rootSha256"] != hash(&json!(files))
        || b["fileTree"]["fileCount"] != files.len()
        || b["fileTree"]["totalBytes"]
            != files
                .iter()
                .map(|f| f["bytes"].as_u64().unwrap_or(u64::MAX))
                .sum::<u64>()
    {
        return Err(failure("checkpoint_bundle_integrity_file_tree"));
    }
    let mut seen = BTreeSet::new();
    let mut last: Option<&str> = None;
    for f in files {
        let p = f["path"].as_str().unwrap_or("");
        if !crate::search::readable(p)
            || crate::files::tree::normalize(p) != p
            || !seen.insert(p.to_lowercase())
            || last
                .is_some_and(|s| s.encode_utf16().cmp(p.encode_utf16()) != std::cmp::Ordering::Less)
        {
            return Err(failure(&format!(
                "checkpoint_restore_target_path_refused:{p}"
            )));
        }
        let mut parent = String::new();
        let parts = p.split('/').collect::<Vec<_>>();
        for part in parts.iter().take(parts.len().saturating_sub(1)) {
            if crate::files::tree::generated(part, &parent) {
                return Err(failure(&format!(
                    "checkpoint_restore_target_path_refused:{p}"
                )));
            }
            if !parent.is_empty() {
                parent.push('/')
            }
            parent.push_str(part)
        }
        last = Some(p)
    }
    if b["version"] != 2 {
        return Err(failure("checkpoint_restore_requires_v2"));
    }
    let g = &b["gitSnapshotRef"];
    if g["fileTreeRootSha256"] != b["fileTree"]["rootSha256"]
        || g["fileCount"] != b["fileTree"]["fileCount"]
        || g["ref"]
            != format!(
                "refs/codevalanche/checkpoints/{}",
                b["fileTree"]["rootSha256"].as_str().unwrap_or("")
            )
    {
        return Err(failure("checkpoint_bundle_integrity_git_snapshot"));
    }
    Ok(())
}
fn read_bundle(ctx: &ProjectsContext, m: &Value, sid: &str) -> ProjectsResult<Value> {
    if !regex::Regex::new(r"^cwcb_[a-f0-9]{32}$")
        .unwrap()
        .is_match(sid)
    {
        return Err(failure("checkpoint_bundle_id_invalid"));
    }
    let bundle = crate::fs::read_json(&metadata(
        ctx,
        m,
        &format!("checkpoint-bundles/{sid}.json"),
    )?)?;
    verify_bundle(&bundle, m)?;
    Ok(bundle)
}
fn verify_git(ctx: &ProjectsContext, m: &Value, b: &Value) -> ProjectsResult<()> {
    let root = ctx.root(m)?;
    let store = metadata(ctx, m, "checkpoint-git/store.git")?;
    let index = metadata(ctx, m, "checkpoint-git/preflight-read-only.index")?;
    let reference = b["gitSnapshotRef"]["ref"].as_str().unwrap();
    for _ in 0..2 {
        let resolved = crate::git::checkpoint_run(
            &root,
            &store,
            &index,
            &["rev-parse", "--verify", &format!("{reference}^{{tree}}")],
            None,
        )?;
        if String::from_utf8_lossy(&resolved).trim()
            != b["gitSnapshotRef"]["treeSha1"].as_str().unwrap()
        {
            return Err(failure("checkpoint_git_ref_tree_mismatch"));
        }
        crate::git::checkpoint_run(
            &root,
            &store,
            &index,
            &[
                "cat-file",
                "-e",
                b["gitSnapshotRef"]["treeSha1"].as_str().unwrap(),
            ],
            None,
        )?;
    }
    Ok(())
}
pub fn plan(ctx: &ProjectsContext, m: &Value, sid: &str) -> ProjectsResult<Value> {
    let first = read_bundle(ctx, m, sid)?;
    verify_git(ctx, m, &first)?;
    let current = file_tree(&ctx.root(m)?)?;
    let second = read_bundle(ctx, m, sid)?;
    if first != second {
        return Err(failure("checkpoint_restore_bundle_changed"));
    }
    verify_git(ctx, m, &second)?;
    let (current, not_covered) = covered(current, skipped_dotted(&second));
    let target = &second["fileTree"];
    let cur = current["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| {
            (
                v["path"].as_str().unwrap(),
                json!({"bytes":v["bytes"],"sha256":v["sha256"]}),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let tar = target["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| {
            (
                v["path"].as_str().unwrap(),
                json!({"bytes":v["bytes"],"sha256":v["sha256"]}),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let mut entries = vec![];
    let mut summary = json!({"restoreAdd":0,"restoreReplace":0,"restoreDelete":0,"unchanged":0,"changedEntries":0,"currentBytes":current["totalBytes"],"targetBytes":target["totalBytes"]});
    for p in cur
        .keys()
        .chain(tar.keys())
        .copied()
        .collect::<BTreeSet<_>>()
    {
        let c = cur.get(p);
        let t = tar.get(p);
        let (action, key) = match (c, t) {
            (None, Some(_)) => ("restore-add", "restoreAdd"),
            (Some(_), None) => ("restore-delete", "restoreDelete"),
            (Some(a), Some(b)) if a == b => ("unchanged", "unchanged"),
            _ => ("restore-replace", "restoreReplace"),
        };
        summary[key] = json!(summary[key].as_u64().unwrap() + 1);
        if action != "unchanged" {
            summary["changedEntries"] = json!(summary["changedEntries"].as_u64().unwrap() + 1)
        }
        entries.push(json!({"path":p,"action":action,"current":c,"target":t}));
    }
    let mut blockers = vec![];
    let surfaces = second["surfaces"]
        .as_array()
        .ok_or_else(|| failure("checkpoint_bundle_surfaces_mismatch"))?;
    let file_captured = surfaces
        .iter()
        .any(|s| s["name"] == "file-tree" && s["state"] == "captured");
    if !file_captured {
        blockers.push(json!({"code":"checkpoint_restore_file_tree_surface_unavailable"}))
    }
    for s in surfaces {
        if s["name"] != "file-tree" && s["state"] != "captured" {
            blockers.push(json!({"code":"checkpoint_surface_incomplete","surface":s["name"],"state":s["state"]}))
        }
    }
    let mut value = json!({"version":1,"status":if file_captured{"executable"}else{"blocked"},"canExecute":file_captured,"workspaceId":id(m),"bundle":{"id":second["id"],"bundleSha256":second["bundleSha256"],"version":2,"skippedDotted":skipped_dotted(&second),"createdAt":second["createdAt"]},"target":{"rootSha256":target["rootSha256"],"fileCount":target["fileCount"],"totalBytes":target["totalBytes"],"gitSnapshotRef":second["gitSnapshotRef"]},"current":{"rootSha256":current["rootSha256"],"fileCount":current["fileCount"],"totalBytes":current["totalBytes"]},"entries":entries,"notCovered":not_covered,"summary":summary,"blockers":blockers});
    value["planSha256"] = json!(hash(&value));
    Ok(value)
}
fn refusal(code: &str, detail: Option<&str>) -> ProjectsError {
    ProjectsError::new(
        409,
        code,
        if let Some(d) = detail {
            format!("{code}:{d}")
        } else {
            code.into()
        },
    )
}
/// Remove the intent of this checkpoint, if it is still there. Another one may
/// have replaced it since the restore began, and is not ours to remove.
fn clear_intent(path: &Path, sid: &str) -> ProjectsResult<()> {
    let missing = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    let bytes = match std::fs::read(path) {
        Err(e) if missing(&e) => return Ok(()),
        read => read?,
    };
    let ours = serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| v["bundleId"] == sid);
    if !ours {
        return Ok(());
    }
    match std::fs::remove_file(path) {
        Err(e) if !missing(&e) => return Err(e.into()),
        _ => {}
    }
    if let Some(folder) = path.parent() {
        let _ = std::fs::remove_dir(folder);
    }
    Ok(())
}
/// The copy taken before the first attempt at an interrupted restore. Only it
/// has the person's own files; a later copy has what that attempt left.
fn original_rescue(intent: &Value) -> Option<Value> {
    ["originalRescue", "rescue"]
        .into_iter()
        .map(|key| &intent[key])
        .find(|copy| copy["bundleId"].is_string())
        .cloned()
}
fn with_original(mut value: Value, original: Option<Value>) -> Value {
    if let Some(copy) = original {
        value["originalRescue"] = copy;
    }
    value
}
pub fn apply(
    ctx: &ProjectsContext,
    m: &Value,
    sid: &str,
    expected: Option<&str>,
) -> ProjectsResult<Value> {
    let preflight = plan(ctx, m, sid)?;
    if preflight["canExecute"] != true {
        return Err(refusal(
            "checkpoint_restore_plan_not_executable",
            Some("checkpoint_restore_file_tree_surface_unavailable"),
        ));
    }
    if expected.is_some_and(|s| preflight["planSha256"] != s) {
        return Err(refusal("checkpoint_restore_plan_stale", None));
    }
    let journal = metadata(ctx, m, "mutation-journal.json")?;
    if journal.exists() {
        return Err(refusal(
            "checkpoint_restore_workspace_dirty",
            Some(if crate::fs::read_json(&journal).is_ok() {
                "present"
            } else {
                "corrupt"
            }),
        ));
    }
    let intent_path = metadata(ctx, m, "checkpoint-restore/restore-intent.json")?;
    let mut original = None;
    if intent_path.exists() {
        match crate::fs::read_json(&intent_path) {
            Ok(v) if v["version"] == 1 && v["bundleId"] == sid => original = original_rescue(&v),
            Ok(v) => {
                return Err(refusal(
                    "checkpoint_restore_intent_conflict",
                    Some(v["bundleId"].as_str().unwrap_or("corrupt")),
                ))
            }
            Err(_) => {
                return Err(refusal(
                    "checkpoint_restore_intent_conflict",
                    Some("corrupt"),
                ))
            }
        }
    }
    let root = ctx.root(m)?;
    let store = metadata(ctx, m, "checkpoint-git/store.git")?;
    let index = metadata(ctx, m, "checkpoint-git/restore-read-only.index")?;
    let tree = preflight["target"]["gitSnapshotRef"]["treeSha1"]
        .as_str()
        .unwrap();
    let changed = preflight["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["action"] != "unchanged")
        .collect::<Vec<_>>();
    let mut edits = vec![];
    for e in &changed {
        let p = e["path"].as_str().unwrap();
        let content =
            if e["action"] == "restore-delete" {
                None
            } else {
                let bytes = crate::git::checkpoint_run(
                    &root,
                    &store,
                    &index,
                    &["cat-file", "blob", &format!("{tree}:{p}")],
                    None,
                )?;
                if e["target"]["bytes"] != bytes.len() || e["target"]["sha256"] != sha256(&bytes) {
                    return Err(failure(&format!(
                        "checkpoint_restore_content_digest_mismatch:{p}"
                    )));
                }
                Some(String::from_utf8(bytes).map_err(|_| {
                    failure(&format!("checkpoint_restore_content_digest_mismatch:{p}"))
                })?)
            };
        edits.push((
            p.to_string(),
            content,
            Some(
                e["current"]["sha256"]
                    .as_str()
                    .unwrap_or("absent")
                    .to_string(),
            ),
        ));
    }
    check_space(
        &root,
        changed
            .iter()
            .filter_map(|e| e["target"]["bytes"].as_u64())
            .sum(),
    )?;
    let rescue_bundle = capture_inner(ctx, m, None)?;
    let rescue = json!({"bundleId":rescue_bundle["id"],"ref":rescue_bundle["gitSnapshotRef"]["ref"],"rootSha256":rescue_bundle["fileTree"]["rootSha256"]});
    if changed.is_empty() {
        // Left by a restore that stopped after its last write.
        clear_intent(&intent_path, sid)?;
        return Ok(with_original(
            json!({"status":"already-current","workspaceId":id(m),"bundleId":sid,"planSha256":preflight["planSha256"],"restoredRootSha256":preflight["target"]["rootSha256"],"rescue":rescue,"applied":{"added":0,"replaced":0,"deleted":0}}),
            original,
        ));
    }
    let intent = json!({"version":1,"status":"in-flight","workspaceId":id(m),"bundleId":sid,"planSha256":preflight["planSha256"],"targetRootSha256":preflight["target"]["rootSha256"],"rescue":rescue,"entries":changed.iter().map(|e|json!({"path":e["path"],"action":e["action"]})).collect::<Vec<_>>(),"createdAt":ctx.timestamp()?});
    let intent = with_original(intent, original.clone());
    crate::fs::write_json(&intent_path, &intent)?;
    crate::files::apply_mutation_with_label(
        ctx,
        m,
        "snapshot_restore",
        &format!("Restored workspace files from checkpoint {sid}."),
        edits,
        None,
        &format!("checkpoint restore {sid}"),
        true,
    )?;
    let (restored, _) = covered(file_tree(&root)?, preflight["bundle"]["skippedDotted"] == true);
    if restored["rootSha256"] != preflight["target"]["rootSha256"] {
        return Err(refusal(
            "checkpoint_restore_post_state_mismatch",
            restored["rootSha256"].as_str(),
        ));
    }
    clear_intent(&intent_path, sid)?;
    Ok(with_original(
        json!({"status":"restored","workspaceId":id(m),"bundleId":sid,"planSha256":preflight["planSha256"],"restoredRootSha256":restored["rootSha256"],"rescue":rescue,"applied":{"added":preflight["summary"]["restoreAdd"],"replaced":preflight["summary"]["restoreReplace"],"deleted":preflight["summary"]["restoreDelete"]}}),
        original,
    ))
}

#[cfg(windows)]
fn check_space(root: &Path, required: u64) -> ProjectsResult<()> {
    use std::os::windows::ffi::OsStrExt;
    let path = root
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let mut available = 0u64;
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 && available < required.saturating_mul(2) {
        return Err(refusal(
            "checkpoint_restore_insufficient_disk",
            Some(&format!("{available}<{}", required.saturating_mul(2))),
        ));
    }
    Ok(())
}
#[cfg(not(windows))]
fn check_space(_: &Path, _: u64) -> ProjectsResult<()> {
    Ok(())
}

#[cfg(test)]
#[path = "snapshots_checkpoint_tests.rs"]
mod tests;
