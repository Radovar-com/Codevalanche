//! Bounded Files reads and the shared durable mutation owner.
use crate::{compare, fs, git, snapshots, ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
#[path = "files_agent_authority.rs"]
pub mod agent_authority;
#[path = "files_conformance.rs"]
mod conformance;
#[path = "files_lease.rs"]
pub mod lease;
#[path = "files_owners.rs"]
mod owners;
#[path = "files_templates.rs"]
mod templates;
#[path = "files_tree.rs"]
pub mod tree;
#[path = "files_validation.rs"]
pub mod validation;
pub use agent_authority::{
    mutate_with_authority, AgentMutation, AgentMutationEdit, AgentMutationScope,
    MaterializedAgentFile, MaterializedAgentMutation, NativeAgentMutationAuthority,
    NativeAgentMutationReservation,
};
pub use owners::{mutation_lock, project_mutation_lock, MutationGuard};
pub fn list_tree(ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Value> {
    tree::tree(ctx, manifest, None)
}
pub fn is_protected_path(path: &str) -> bool {
    tree::protected(path)
}
fn actor_key(ctx: &ProjectsContext) -> String {
    format!(
        "{}\0{}\0{}",
        ctx.storage_root.display(),
        ctx.tenant_id,
        ctx.owner_id
    )
}
thread_local! {static ACTORS:std::cell::RefCell<BTreeMap<String,Value>>=std::cell::RefCell::new(BTreeMap::new());}
/// Synchronous authenticated host scope. Request JSON cannot supply audit claims.
pub fn with_actor_metadata<T>(
    ctx: &ProjectsContext,
    metadata: Value,
    operation: impl FnOnce() -> ProjectsResult<T>,
) -> ProjectsResult<T> {
    if !metadata.is_object()
        || metadata["actorUserId"] != ctx.owner_id
        || metadata["actorTenantId"] != ctx.tenant_id
        || ["requestId", "authProvider", "entitlementSource"]
            .iter()
            .any(|k| metadata[*k].as_str().is_none_or(|s| s.is_empty()))
    {
        return Err(ProjectsError::new(
            400,
            "actor_metadata_invalid",
            "Trusted activity actor metadata is invalid.",
        ));
    }
    let key = actor_key(ctx);
    let metadata = json!({"actorUserId":metadata["actorUserId"],"actorTenantId":metadata["actorTenantId"],"requestId":metadata["requestId"],"authProvider":metadata["authProvider"],"entitlementSource":metadata["entitlementSource"]});
    let previous = ACTORS.with(|a| a.borrow_mut().insert(key.clone(), metadata));
    struct Restore(String, Option<Value>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTORS.with(|a| {
                let mut a = a.borrow_mut();
                if let Some(v) = self.1.take() {
                    a.insert(self.0.clone(), v);
                } else {
                    a.remove(&self.0);
                }
            })
        }
    }
    let _restore = Restore(key, previous);
    operation()
}
pub fn actor_metadata(ctx: &ProjectsContext) -> Value {
    ACTORS.with(|a|a.borrow().get(&actor_key(ctx)).cloned()).unwrap_or_else(||json!({"actorUserId":ctx.owner_id,"actorTenantId":ctx.tenant_id,"requestId":"legacy:unknown","authProvider":"legacy:unknown","entitlementSource":"legacy:unknown"}))
}
fn text<'a>(v: &'a Value, key: &str) -> ProjectsResult<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ProjectsError::new(400, "invalid_request", format!("Invalid {key}")))
}
fn sha(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn err(status: u16, code: &str, message: String) -> ProjectsError {
    ProjectsError::new(status, code, message)
}
fn conflict(path: &str, deleting: bool) -> ProjectsError {
    err(
        409,
        "workspace_file_conflict",
        if deleting {
            format!("{path} changed outside this review. The file was not deleted; reload the diff and decide again.")
        } else {
            format!("{path} changed outside this editor. Your unsaved buffer was kept; reload the file and merge before saving again.")
        },
    )
}
fn receipt_error(mut error: ProjectsError, deleting: bool) -> ProjectsError {
    if error.code == "selective_apply_receipt_rejected" {
        let reason = error
            .details
            .as_ref()
            .and_then(|v| v["reason"].as_str())
            .unwrap_or("invalid_shape");
        error.message = format!(
            "Selective apply receipt rejected ({reason}); the file was not {}.",
            if deleting { "deleted" } else { "modified" }
        );
    }
    error
}
pub fn handle(
    ctx: &ProjectsContext,
    manifest: &Value,
    method: &str,
    tail: &str,
    query: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    validation::validate(method, tail.trim_matches('/'), body)?;
    match (method, tail.trim_matches('/')) {
        ("GET", "files/status") => {
            let path = query.get("path").filter(|s| !s.is_empty()).ok_or_else(|| {
                ProjectsError::new(400, "invalid_request", "path query parameter is required")
            })?;
            if path.chars().count() > 4096 {
                return Err(ProjectsError::new(
                    400,
                    "invalid_request",
                    "path query parameter is too long",
                ));
            }
            let normalized = tree::readable(path)?;
            let root = ctx.root(manifest)?;
            let probe = tree::read_at(&fs::checked_path(&root, &normalized, false)?, true)?;
            Ok(json!({"ok":true,"path":path,"probe":probe}))
        }
        ("GET", "files") => {
            let Some(path) = query.get("path").filter(|s| !s.is_empty()) else {
                return Ok(
                    json!({"ok":true,"workspaceId":manifest["id"],"templates":templates::list()}),
                );
            };
            let normalized = tree::readable(path)?;
            let root = ctx.root(manifest)?;
            let mut read = tree::read_at(&fs::checked_path(&root, &normalized, false)?, false)?;
            if read["state"] == "absent" {
                return Err(err(
                    404,
                    "workspace_file_not_found",
                    format!("Workspace file not found: {path}"),
                ));
            }
            if read["kind"] != "text" {
                let message = match read["kind"].as_str().unwrap_or("") {
                    "binary" => format!("{path} is a binary file and cannot be edited as text."),
                    "not_utf8" => format!("{path}: {}", tree::NOT_UTF8),
                    _ => format!("{path} is too large for the code editor."),
                };
                let mut e = err(422, "workspace_file_unsupported", message);
                e.details = Some(json!({"kind":read["kind"],"sizeBytes":read["sizeBytes"]}));
                return Err(e);
            }
            let mut response = json!({"ok":true,"path":path});
            response["content"] = read["content"].take();
            Ok(response)
        }
        ("POST", "files") => {
            let path = tree::readable(text(body, "path")?)?;
            let kind = body
                .get("templateId")
                .and_then(Value::as_str)
                .unwrap_or("route_page");
            if !["route_page", "component", "contract"].contains(&kind)
                || body
                    .get("title")
                    .is_some_and(|v| v.as_str().is_none_or(|s| s.chars().count() > 120))
            {
                return Err(ProjectsError::new(
                    400,
                    "invalid_request",
                    "Invalid file create request",
                ));
            }
            let root = ctx.root(manifest)?;
            let target = fs::checked_path(&root, &path, true)?;
            if target.exists() {
                return Err(err(
                    409,
                    "workspace_file_exists",
                    format!("Workspace file already exists: {path}"),
                ));
            }
            let content = templates::build(&path, kind, body["title"].as_str());
            let result = apply_mutation_labeled(
                ctx,
                manifest,
                "file_save",
                "user",
                &format!("Created {path} from {kind} template."),
                vec![(path.clone(), Some(content.clone()), Some("absent".into()))],
                None,
                &format!("workspace template create for {path}"),
            )?;
            Ok(
                json!({"ok":true,"workspace":result["workspace"],"path":path,"content":content,"fileChanges":result["fileChanges"],"createdAt":result["createdAt"]}),
            )
        }
        ("PUT", "files") => {
            let raw = text(body, "path")?;
            if tree::protected(raw) {
                return Err(ProjectsError::new(403,"protected_workspace_path","Secret, credential, and internal workspace state files cannot be edited from Files."));
            }
            let path = tree::normalize(raw);
            let content = body["content"].as_str().ok_or_else(|| {
                ProjectsError::new(400, "invalid_request", "Invalid file write request")
            })?;
            let expected = text(body, "expectedPreviousContentSha256")?;
            if expected != "absent" && !sha(expected) {
                return Err(ProjectsError::new(
                    400,
                    "invalid_request",
                    "Invalid file write request",
                ));
            }
            let verified = if let Some(receipt) = body.get("selectiveApplyReceipt") {
                Some(
                    compare::verify_consume_receipt(
                        ctx,
                        manifest,
                        receipt,
                        raw,
                        if expected == "absent" {
                            "create"
                        } else {
                            "write"
                        },
                        Some(&tree::hash(content.as_bytes())),
                        expected,
                    )
                    .map_err(|e| receipt_error(e, false))?,
                )
            } else {
                None
            };
            let summary = verified
                .as_ref()
                .map(|r| {
                    format!(
                        "Applied reviewed hunk selection to {raw} (run {}).",
                        r["runId"].as_str().unwrap_or("")
                    )
                })
                .unwrap_or_else(|| format!("Saved {path}."));
            let result = apply_mutation_with_options(
                ctx,
                manifest,
                "file_save",
                "user",
                &summary,
                vec![(path, Some(content.into()), Some(expected.into()))],
                verified.as_ref().and_then(|r| r["runId"].as_str()),
                &format!("workspace file save for {raw}"),
                MutationOptions {
                    preserve_mixed_utf8: verified.is_none(),
                    ..MutationOptions::default()
                },
            )?;
            let mut out = json!({"ok":true,"workspace":result["workspace"],"path":raw});
            completion(ctx, manifest, verified, &result, &mut out)?;
            Ok(out)
        }
        ("POST", "files/operation") => operation(ctx, manifest, body),
        _ => Err(ProjectsError::new(
            404,
            "route_not_found",
            "Projects route not found.",
        )),
    }
}
fn completion(
    ctx: &ProjectsContext,
    m: &Value,
    verified: Option<Value>,
    result: &Value,
    out: &mut Value,
) -> ProjectsResult<()> {
    if let Some(receipt) = verified {
        let verdict = compare::record_completion(ctx, m, &receipt, &result["mutationReceipt"])?;
        out["selectiveApplyCompletion"] = verdict.get("artifact").cloned().unwrap_or(Value::Null);
        out["selectiveApplyCompletionRefusal"] =
            verdict.get("reason").cloned().unwrap_or(Value::Null);
    }
    Ok(())
}
fn required_bytes(root: &Path, path: &str) -> ProjectsResult<Vec<u8>> {
    let target = fs::checked_path(root, path, false)?;
    let metadata = std::fs::metadata(&target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            err(
                404,
                "workspace_file_not_found",
                format!("Workspace file not found: {path}"),
            )
        } else {
            e.into()
        }
    })?;
    if !metadata.is_file() {
        return Err(err(
            500,
            "workspace_file_not_file",
            format!("Workspace path is not a file: {path}"),
        ));
    }
    Ok(std::fs::read(target)?)
}
fn decode(bytes: &[u8], path: &str) -> ProjectsResult<String> {
    String::from_utf8(bytes.to_vec()).map_err(|_| {
        err(
            422,
            "workspace_file_not_utf8",
            format!("{} Path: {path}", tree::NOT_UTF8),
        )
    })
}
fn case_rename_alias(root: &Path, source: &str, target: &str) -> ProjectsResult<bool> {
    if !cfg!(windows) || source.to_lowercase() != target.to_lowercase() {
        return Ok(false);
    }
    let from = fs::checked_path(root, source, false)?;
    let to = fs::checked_path(root, target, true)?;
    if !to.exists() || from.canonicalize()? != to.canonicalize()? {
        return Ok(false);
    }
    let name = to.file_name().unwrap();
    Ok(!std::fs::read_dir(to.parent().unwrap())?.any(|e| e.is_ok_and(|e| e.file_name() == name)))
}
fn operation(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    let op = text(body, "operation")?;
    if !["duplicate", "rename", "delete"].contains(&op) {
        return Err(ProjectsError::new(
            400,
            "invalid_request",
            "Invalid file operation request",
        ));
    }
    let raw = text(body, "path")?;
    let expected = body["expectedContentSha256"].as_str();
    let verified = if op == "delete" {
        if let Some(receipt) = body.get("selectiveApplyReceipt") {
            let Some(expected) = expected else {
                return Err(ProjectsError::new(403,"selective_apply_receipt_rejected","A selective-apply delete requires the exact current content hash; the file was not deleted.").with_details(json!({"reason":"preimage_mismatch"})));
            };
            Some(
                compare::verify_consume_receipt(ctx, m, receipt, raw, "delete", None, expected)
                    .map_err(|e| receipt_error(e, true))?,
            )
        } else {
            None
        }
    } else {
        None
    };
    let path = tree::readable(raw)?;
    let root = ctx.root(m)?;
    let bytes = required_bytes(&root, &path)?;
    if expected.is_some_and(|s| !sha(s)) {
        return Err(ProjectsError::new(
            400,
            "invalid_request",
            "Invalid file operation request",
        ));
    }
    let (mut edits, content, target, summary, label) = if op == "delete" {
        (
            vec![(
                path.clone(),
                None,
                Some(
                    expected
                        .map(str::to_owned)
                        .unwrap_or_else(|| tree::hash(&bytes)),
                ),
            )],
            Value::Null,
            path.clone(),
            format!("Deleted {path}."),
            format!("workspace file delete for {path}"),
        )
    } else {
        let target = tree::readable(text(body, "targetPath")?)?;
        if path == target {
            return Err(err(
                400,
                "unsafe_workspace_path",
                format!(
                    "{} target path must be different from source path.",
                    if op == "rename" {
                        "Rename"
                    } else {
                        "Duplicate"
                    }
                ),
            ));
        }
        let content = decode(&bytes, &path)?;
        let target_file = fs::checked_path(&root, &target, true)?;
        let case_rename = op == "rename" && case_rename_alias(&root, &path, &target)?;
        if target_file.exists() && !case_rename {
            return Err(err(
                409,
                "workspace_file_exists",
                format!("Workspace file already exists: {target}"),
            ));
        }
        let mut edits = Vec::new();
        if op == "rename" {
            edits.push((path.clone(), None, Some(tree::hash(&bytes))));
        }
        edits.push((target.clone(), Some(content.clone()), Some("absent".into())));
        (
            edits,
            json!(content),
            target.clone(),
            format!(
                "{} {path} to {target}.",
                if op == "rename" {
                    "Renamed"
                } else {
                    "Duplicated"
                }
            ),
            format!(
                "workspace file {} from {path} to {target}",
                if op == "rename" {
                    "rename"
                } else {
                    "duplicate"
                }
            ),
        )
    };
    let result = if op == "rename" && case_rename_alias(&root, &path, &target)? {
        let _guard = mutation_lock();
        let temporary = format!(
            "cv-rename-{}-{}",
            uuid::Uuid::new_v4(),
            path.rsplit('/').next().unwrap_or("file")
        );
        let temporary = path
            .rsplit_once('/')
            .map(|(p, _)| format!("{p}/{temporary}"))
            .unwrap_or(temporary);
        let first = apply_locked(
            ctx,
            m,
            "file_operation",
            "user",
            &summary,
            vec![
                (path.clone(), None, Some(tree::hash(&bytes))),
                (
                    temporary.clone(),
                    content.as_str().map(str::to_owned),
                    Some("absent".into()),
                ),
            ],
            None,
            &label,
        )?;
        let second = apply_locked(
            ctx,
            &first["workspace"],
            "file_operation",
            "user",
            &summary,
            vec![
                (temporary.clone(), None, Some(tree::hash(&bytes))),
                (
                    target.clone(),
                    content.as_str().map(str::to_owned),
                    Some("absent".into()),
                ),
            ],
            None,
            &label,
        )
        .map_err(|e| {
            err(
                500,
                "rename_incomplete",
                format!(
                    "Rename could not finish. Recover the file at {temporary}. {}",
                    e.message
                ),
            )
        })?;
        let mut result = second.clone();
        result["fileChanges"] = json!([first["fileChanges"][0], second["fileChanges"][1]]);
        result
    } else {
        apply_mutation_labeled(
            ctx,
            m,
            "file_operation",
            "user",
            &summary,
            std::mem::take(&mut edits),
            None,
            &label,
        )
        .map_err(|e| {
            if e.code == "workspace_file_conflict" && op == "delete" {
                conflict(&path, true)
            } else {
                e
            }
        })?
    };
    let mut out = json!({"ok":true,"operation":op,"workspace":result["workspace"],"path":target,"content":content,"fileChanges":result["fileChanges"],"createdAt":result["createdAt"]});
    completion(ctx, m, verified, &result, &mut out)?;
    Ok(out)
}
pub fn change(path: &str, previous: Option<&str>, next: Option<&str>) -> Value {
    fn count(s: Option<&str>) -> usize {
        s.filter(|s| !s.is_empty())
            .map(|s| s.split('\n').count() - usize::from(s.ends_with('\n')))
            .unwrap_or(0)
    }
    let before = count(previous);
    let after = count(next);
    json!({"path":path,"changeType":if previous==next{"noop"}else if next.is_none(){"deleted"}else if previous.is_none(){"created"}else{"updated"},"previousLineCount":before,"nextLineCount":after,"lineDelta":after as i64-before as i64})
}
/// Matches workspaceMutationEngine.toCodevalancheWorkspaceRustBatchId.
pub fn mutation_transaction_id(raw: &str) -> String {
    let folded = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '-'
            }
        })
        .collect::<String>();
    let bounded = folded
        .trim_start_matches('.')
        .chars()
        .take(64)
        .collect::<String>();
    if bounded.is_empty() {
        "codevalanche-mutation".into()
    } else {
        bounded
    }
}
pub fn apply_mutation(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn_id: Option<&str>,
) -> ProjectsResult<Value> {
    apply_mutation_labeled(
        ctx,
        m,
        source,
        "user",
        summary,
        edits,
        turn_id,
        "generated write",
    )
}
/// Compose an explicitly authorized user operation with its domain transition.
/// Both callbacks and publication run under the canonical mutation mutex.
/// A commit error retains the exact durable mutation receipt for recovery.
pub fn apply_mutation_serialized(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn: Option<&str>,
    label: &str,
    validate: impl FnOnce() -> ProjectsResult<()>,
    commit: impl FnOnce(&Value) -> ProjectsResult<()>,
) -> ProjectsResult<Value> {
    if source == "agent_tool" {
        return Err(ProjectsError::new(500,"","authority.denied: agent-sourced workspace mutation requires a replayable AuthorityGrant at the mutation boundary."));
    }
    if edits.is_empty() {
        return Err(ProjectsError::new(500,"","Workspace mutation must include at least one file."));
    }
    let hint=crate::registry::read_manifest_raw(ctx,m["id"].as_str().unwrap_or(""))?;
    ctx.authorize_workspace(&hint,"workspace.edit")?;
    let durability = crate::studio::durability(ctx,m)?;
    if durability["interruptedMutation"] == true || durability["rustRecovery"]["failed"].as_array().is_some_and(|f|!f.is_empty()) {
        return Err(ProjectsError::new(500,"mutation_recovery_failed","Workspace mutation recovery did not complete."));
    }
    let _guard=mutation_lock();
    let current=crate::registry::read_manifest_raw(ctx,m["id"].as_str().unwrap_or(""))?;
    ctx.authorize_workspace(&current,"workspace.edit")?;
    validate()?;
    ctx.authorize_workspace(&current,"workspace.edit")?;
    let result=apply_locked(ctx,m,source,"user",summary,edits,turn,label)?;
    if let Err(mut error)=commit(&result) {
        let mut details=error.details.take().and_then(|v|v.as_object().cloned()).unwrap_or_default();
        details.insert("durableMutation".into(),result.clone());error.details=Some(Value::Object(details));return Err(error);
    }
    Ok(result)
}
thread_local! {static ALLOW_EXISTING_CONFORMANCE:std::cell::Cell<bool>=const{std::cell::Cell::new(false)};}
pub(super) fn allow_existing_conformance() -> bool {
    ALLOW_EXISTING_CONFORMANCE.with(std::cell::Cell::get)
}
/// Shared domain callers supply the incumbent policy label and whether the
/// existing findings floor is allowed (checkpoint restore's explicit policy).
pub fn apply_mutation_with_label(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn: Option<&str>,
    label: &str,
    allow_existing: bool,
) -> ProjectsResult<Value> {
    let previous = ALLOW_EXISTING_CONFORMANCE.with(|c| c.replace(allow_existing));
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            ALLOW_EXISTING_CONFORMANCE.with(|c| c.set(self.0));
        }
    }
    let _restore = Restore(previous);
    apply_mutation_labeled(ctx, m, source, "user", summary, edits, turn, label)
}
pub fn mutate(
    ctx: &ProjectsContext,
    m: &Value,
    files: &[Value],
    source: &str,
    actor: &str,
    summary: &str,
    turn_id: Option<&str>,
) -> ProjectsResult<Value> {
    let edits = files
        .iter()
        .map(|f| {
            Ok((
                text(f, "relativePath")?.to_owned(),
                f["content"].as_str().map(str::to_owned),
                f["expectedPreviousContentSha256"]
                    .as_str()
                    .map(str::to_owned),
            ))
        })
        .collect::<ProjectsResult<Vec<_>>>()?;
    apply_mutation_labeled(
        ctx,
        m,
        source,
        actor,
        summary,
        edits,
        turn_id,
        "generated write",
    )
}
fn apply_mutation_labeled(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    actor: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn: Option<&str>,
    label: &str,
) -> ProjectsResult<Value> {
    apply_mutation_authorized(ctx, m, source, actor, summary, edits, turn, label, None)
}
fn apply_mutation_authorized(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    actor: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn: Option<&str>,
    label: &str,
    authority: Option<&dyn NativeAgentMutationAuthority>,
) -> ProjectsResult<Value> {
    apply_mutation_with_options(
        ctx,
        m,
        source,
        actor,
        summary,
        edits,
        turn,
        label,
        MutationOptions {
            authority,
            ..MutationOptions::default()
        },
    )
}
#[derive(Default)]
struct MutationOptions<'a> {
    authority: Option<&'a dyn NativeAgentMutationAuthority>,
    preserve_mixed_utf8: bool,
}
fn apply_mutation_with_options(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    actor: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn: Option<&str>,
    label: &str,
    options: MutationOptions<'_>,
) -> ProjectsResult<Value> {
    if edits.is_empty() {
        return Err(ProjectsError::new(
            500,
            "",
            "Workspace mutation must include at least one file.",
        ));
    }
    if source == "agent_tool" && actor != "assistant" {
        return Err(ProjectsError::new(
            500,
            "",
            "authority.denied: agent_tool workspace mutations must use the assistant actor.",
        ));
    }
    if source == "agent_tool" && options.authority.is_none() {
        return Err(ProjectsError::new(500,"","authority.denied: agent-sourced workspace mutation requires a replayable AuthorityGrant at the mutation boundary."));
    }
    let durability = crate::studio::durability(ctx, m)?;
    if durability["interruptedMutation"] == true
        || durability["rustRecovery"]["failed"]
            .as_array()
            .is_some_and(|f| !f.is_empty())
    {
        return Err(ProjectsError::new(
            500,
            "mutation_recovery_failed",
            "Workspace mutation recovery did not complete.",
        ));
    }
    let _guard = mutation_lock();
    apply_locked_authorized(ctx, m, source, actor, summary, edits, turn, label, options)
}
fn apply_locked(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    actor: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn: Option<&str>,
    label: &str,
) -> ProjectsResult<Value> {
    apply_locked_authorized(
        ctx,
        m,
        source,
        actor,
        summary,
        edits,
        turn,
        label,
        MutationOptions::default(),
    )
}
fn apply_locked_authorized(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    actor: &str,
    summary: &str,
    edits: Vec<(String, Option<String>, Option<String>)>,
    turn: Option<&str>,
    label: &str,
    options: MutationOptions<'_>,
) -> ProjectsResult<Value> {
    use codevalanche_fs_journal::{
        ops::Precondition,
        txn::{execute, TransactionContext},
        FileOp, FsLimits, TransactionId, TransactionPlan,
    };
    // A formerly admitted manifest is not authority to recreate a deleted
    // registry. Deletion shares this mutex, so the fresh read precedes every
    // lease side effect and remains current through the mutation.
    let current = crate::registry::read_manifest_raw(ctx, m["id"].as_str().unwrap_or(""))?;
    let m = &current;
    let root = ctx.root(m)?;
    let authority = options.authority;
    let mut seen = BTreeSet::new();
    let edits = edits
        .into_iter()
        .map(|(path, content, expected)| {
            let path = if authority.is_some() {
                agent_authority::project_path(&path)?
            } else {
                tree::readable(&path)?
            };
            let key = if cfg!(windows) {
                path.to_lowercase()
            } else {
                path.clone()
            };
            if !seen.insert(key) {
                return Err(ProjectsError::new(
                    500,
                    "",
                    format!("Duplicate normalized workspace mutation path: {path}"),
                ));
            }
            Ok((path, content, expected))
        })
        .collect::<ProjectsResult<Vec<_>>>()?;
    let scope = authority.map(|_| AgentMutationScope {
        tenant_id: ctx.tenant_id.clone(),
        owner_id: ctx.owner_id.clone(),
        workspace_id: m["id"].as_str().unwrap_or("").into(),
        workspace_root: root.clone(),
        manifest: m.clone(),
        mutation: AgentMutation {
            files: edits
                .iter()
                .map(|(path, content, expected)| AgentMutationEdit {
                    relative_path: path.clone(),
                    content: content.clone(),
                    expected_previous_content_sha256: expected.clone(),
                })
                .collect(),
            source: source.into(),
            actor: actor.into(),
            summary: summary.into(),
            turn_id: turn.map(str::to_owned),
            source_label: label.into(),
        },
    });
    let mut reservation = match (authority, scope.as_ref()) {
        (Some(authority), Some(scope)) => {
            let guard = authority.admit(ctx, scope)?;
            agent_authority::ensure_scope(guard.as_ref(), scope)?;
            Some(guard)
        }
        _ => None,
    };
    let lease = lease::DirectoryLease::workspace(ctx, m)?;
    let now = ctx.timestamp()?;
    let mut normalized = Vec::new();
    let mut materialized = Vec::new();
    let mut previous = Vec::new();
    let mut changes = Vec::new();
    for (path, content, expected) in edits {
        let target = fs::checked_path(&root, &path, true)?;
        let before = match std::fs::read(&target) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        if let Some(expected) = expected.as_ref() {
            let actual = before
                .as_ref()
                .map(|b| tree::hash(b))
                .unwrap_or("absent".into());
            if expected != &actual {
                return Err(conflict(&path, false));
            }
        }
        if content.is_none() && before.is_none() {
            return Err(err(
                404,
                "workspace_file_not_found",
                format!("Workspace file does not exist: {path}"),
            ));
        }
        if content.is_some() {
            if let Some(bytes) = &before {
                decode(bytes, &path)?;
            }
        }
        let before_text = before
            .as_ref()
            .map(|b| String::from_utf8_lossy(b).into_owned());
        let summary = change(&path, before_text.as_deref(), content.as_deref());
        if reservation.is_some() {
            let previous_hash = before.as_ref().map(|bytes| tree::hash(bytes));
            materialized.push(MaterializedAgentFile {
                relative_path: path.clone(),
                previous_bytes: before.clone(),
                previous_content_sha256: previous_hash.clone(),
                written_content_sha256: if summary["changeType"] == "noop" && content.is_some() {
                    previous_hash
                } else {
                    None
                },
                effective: summary["changeType"] != "noop",
            });
        }
        if summary["changeType"] != "noop" {
            changes.push(summary);
            previous.push(before);
            normalized.push((path, content, expected));
        }
    }
    if let (Some(guard), Some(scope)) = (reservation.as_mut(), scope.as_ref()) {
        guard.prepare(
            ctx,
            &MaterializedAgentMutation {
                scope,
                files: &materialized,
            },
        )?;
        agent_authority::ensure_scope(guard.as_ref(), scope)?;
    }
    if normalized.is_empty() {
        if let (Some(guard), Some(scope)) = (reservation.as_mut(), scope.as_ref()) {
            guard.assert_current(
                ctx,
                &MaterializedAgentMutation {
                    scope,
                    files: &materialized,
                },
            )?;
            agent_authority::ensure_scope(guard.as_ref(), scope)?;
        }
        lease.finish()?;
        let result = json!({"workspace":m,"fileChanges":[],"createdAt":now,"mutationReceipt":null,"preimageReceipt":{"files":[],"mutationReceipt":null}});
        return if let (Some(guard), Some(scope)) = (reservation.as_mut(), scope.as_ref()) {
            agent_authority::commit_with_proof(ctx, scope, guard.as_mut(), result)
        } else {
            Ok(result)
        };
    }
    for (a, _, _) in &normalized {
        for (b, _, _) in &normalized {
            if a != b
                && b.to_lowercase()
                    .starts_with(&format!("{}/", a.to_lowercase()))
            {
                return Err(err(
                    500,
                    "workspace_paths_overlap",
                    format!("Workspace mutation paths overlap: {a} is an ancestor of {b}."),
                ));
            }
        }
    }
    conformance::assert_writes(&root, &normalized, label)?;
    if normalized.len() > 512 {
        return Err(ProjectsError::new(
            500,
            "mutation_engine_failed",
            "the Rust mutation engine refused the transaction: batch exceeds its maxEdits limit",
        ));
    }
    let mut ops = Vec::new();
    for ((path, content, _), before) in normalized.iter().zip(&previous) {
        let target = fs::checked_path(&root, path, true)?;
        if std::fs::metadata(&target).is_ok_and(|m| m.permissions().readonly()) {
            return Err(ProjectsError::new(500,"mutation_engine_failed","the Rust mutation engine refused the transaction: workspace mutation refuses a read-only target"));
        }
        if before.as_ref().is_some_and(|b| b.len() > 16 * 1024 * 1024) {
            return Err(ProjectsError::new(500,"mutation_engine_failed","the Rust mutation engine refused the transaction: file exceeds its maxFileBytes limit"));
        }
        let precondition = before
            .as_ref()
            .map(|b| Precondition::ContentHash {
                sha256: tree::hash(b),
            })
            .unwrap_or(Precondition::Absent);
        fs::checked_path(&root, path, true)?;
        if let Some(content) = content {
            use codevalanche_text_core::{
                encoding::{decode, encode_like, ByteOrderMark, DecodeOptions, Newline},
                TextLimits,
            };
            let limits = TextLimits {
                max_document_bytes: 16 * 1024 * 1024,
                ..TextLimits::default()
            };
            let failure = |e: codevalanche_text_core::TextError| {
                err(
                    500,
                    "mutation_engine_failed",
                    format!("the Rust mutation engine refused the transaction: {e}"),
                )
            };
            let incoming =
                decode(content.as_bytes(), &DecodeOptions::STRICT, &limits).map_err(failure)?;
            let bytes = if let Some(before) = before {
                let decoded = decode(before, &DecodeOptions::STRICT, &limits).map_err(failure)?;
                // An explicit mix supplies the line boundaries that normalized editor text lacks.
                if options.preserve_mixed_utf8
                    && matches!(decoded.bom, ByteOrderMark::None | ByteOrderMark::Utf8)
                    && matches!(decoded.newline, Newline::Mixed(_))
                    && matches!(incoming.newline, Newline::Mixed(_))
                {
                    let body = &content.as_bytes()[incoming.bom.bytes().len()..];
                    [decoded.bom.bytes(), body].concat()
                } else {
                    encode_like(&incoming.text, &decoded)
                }
            } else {
                encode_like(&incoming.text, &incoming)
            };
            ops.push(FileOp::WriteFile {
                path: path.into(),
                content: {
                    if let Some(file) = materialized.iter_mut().find(|f| f.relative_path == *path) {
                        file.written_content_sha256 = Some(tree::hash(&bytes));
                    }
                    bytes
                },
                precondition,
                create_parents: true,
            });
        } else {
            ops.push(FileOp::DeleteFile {
                path: path.into(),
                precondition,
            });
        }
    }
    if let (Some(guard), Some(scope)) = (reservation.as_mut(), scope.as_ref()) {
        agent_authority::ensure_scope(guard.as_ref(), scope)?;
        guard.assert_current(
            ctx,
            &MaterializedAgentMutation {
                scope,
                files: &materialized,
            },
        )?;
        agent_authority::ensure_scope(guard.as_ref(), scope)?;
    }
    // The retained store prepares all contained parents before entering the
    // kernel. Missing directories therefore do not become transaction Undo
    // records; preflight above must finish for the complete batch first.
    for (path, content, _) in &normalized {
        if content.is_some() {
            let target = fs::checked_path(&root, path, true)?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            fs::checked_path(&root, path, true)?;
        }
    }
    let state = fs::checked_path(&root, ".creator/mutations", true)?;
    if state.exists() {
        let limits = FsLimits::default();
        let report = codevalanche_fs_journal::recovery::recover(
            &root,
            &state,
            chrono::DateTime::parse_from_rfc3339(&now)
                .unwrap()
                .timestamp_millis(),
            &limits,
        )
        .map_err(|e| err(500, "mutation_engine_failed", e.to_string()))?;
        if !report.failed.is_empty() {
            return Err(ProjectsError::new(
                500,
                "mutation_recovery_failed",
                "Workspace mutation recovery did not complete.",
            ));
        }
    }
    let batch_id = turn
        .map(str::to_owned)
        .unwrap_or_else(|| format!("cwm-{now}"));
    let id = TransactionId::parse(&mutation_transaction_id(&batch_id)).unwrap();
    let receipt = execute(
        TransactionContext {
            root: root.clone(),
            state_dir: state,
            limits: FsLimits::default(),
            commit_observer: None,
        },
        TransactionPlan {
            id,
            root: root.clone(),
            ops,
            summary: summary.into(),
        },
        chrono::DateTime::parse_from_rfc3339(&now)
            .unwrap()
            .timestamp_millis(),
    )
    .map_err(|e| {
        err(
            500,
            "mutation_engine_failed",
            format!("the Rust mutation engine refused the transaction: {e}"),
        )
    })?;
    if !receipt.is_success() {
        return Err(ProjectsError::new(
            500,
            "mutation_engine_failed",
            "the Rust mutation engine refused the transaction",
        ));
    }
    let mut receipt_files = Vec::new();
    let mut preimage_files = Vec::new();
    let binary_previous = previous
        .iter()
        .flatten()
        .any(|b| std::str::from_utf8(b).is_err());
    for ((path, content, _), before) in normalized.iter().zip(&previous) {
        let actual = std::fs::read(fs::checked_path(&root, path, false)?).ok();
        let expected = content.as_ref().map(|s| tree::hash(s.as_bytes()));
        let actual_hash = actual
            .as_ref()
            .map(|b| tree::hash(String::from_utf8_lossy(b).as_bytes()));
        receipt_files.push(json!({"relativePath":path,"action":if content.is_some(){"write"}else{"delete"},"expectedContentSha256":expected,"actualContentSha256":actual_hash,"previousContentSha256":before.as_ref().map(|b|tree::hash(String::from_utf8_lossy(b).as_bytes())),"verified":actual_hash==expected}));
        if !binary_previous {
            let before_text = before
                .as_ref()
                .map(|b| String::from_utf8_lossy(b).into_owned());
            let mut f = change(path, None, before_text.as_deref());
            f["content"] = json!(before_text);
            preimage_files.push(f);
        }
    }
    let verified = receipt_files.iter().all(|f| f["verified"] == true);
    let mutation_receipt =
        json!({"version":1,"createdAt":now,"runId":turn,"files":receipt_files,"verified":verified});
    let mut workspace = m.clone();
    workspace["updatedAt"] = json!(now);
    let metadata = ctx.metadata_root(m)?.join(".creator");
    fs::write_json(&metadata.join("workspace.json"), &workspace)?;
    record_activity(
        ctx, &workspace, source, actor, summary, &changes, turn, &now, None,
    )?;
    let files = normalized
        .iter()
        .zip(&changes)
        .map(|((_, content, _), change)| {
            let mut f = change.clone();
            f["content"] = json!(content);
            f
        })
        .collect();
    snapshots::record(ctx, &workspace, source, actor, summary, files, turn)?;
    if workspace["gitInitialized"] == true && workspace["gitManagement"] == "codevalanche" {
        let paths = normalized.iter().map(|f| f.0.clone()).collect::<Vec<_>>();
        if let Some(commit) = git::commit_snapshot(&root, summary, &paths)? {
            workspace["latestCommitSha"] = json!(commit);
            fs::write_json(&metadata.join("workspace.json"), &workspace)?;
        }
    }
    lease.finish()?;
    let result = json!({"workspace":workspace,"fileChanges":changes,"createdAt":now,"mutationReceipt":mutation_receipt,"preimageReceipt":{"files":preimage_files,"mutationReceipt":mutation_receipt}});
    if let (Some(guard), Some(scope)) = (reservation.as_mut(), scope.as_ref()) {
        agent_authority::commit_with_proof(ctx, scope, guard.as_mut(), result)
    } else {
        Ok(result)
    }
}
pub fn record_activity(
    ctx: &ProjectsContext,
    m: &Value,
    source: &str,
    actor: &str,
    summary: &str,
    changes: &[Value],
    turn: Option<&str>,
    now: &str,
    metadata: Option<Value>,
) -> ProjectsResult<Value> {
    let root = ctx.metadata_root(m)?;
    let lease = lease::DirectoryLease::acquire(
        ctx,
        &root,
        ".creator/activity.json.lock",
        "codevalanche_workspace_ledger_lock_timeout",
    )?;
    let path = ctx.metadata_root(m)?.join(".creator/activity.json");
    let old = if path.exists() {
        if std::fs::read_to_string(&path)?.trim().is_empty() {
            json!({"workspaceId":m["id"],"entries":[]})
        } else {
            fs::read_json(&path)?
        }
    } else {
        json!({"workspaceId":m["id"],"entries":[]})
    };
    let mut entries = old["entries"]
        .as_array()
        .cloned()
        .ok_or_else(|| ProjectsError::new(500, "", "Invalid workspace activity document."))?;
    for e in &entries {
        if ["id", "workspaceId", "summary", "createdAt"]
            .iter()
            .any(|k| e[*k].as_str().is_none_or(|s| s.is_empty()))
            || !e["fileChanges"].is_array()
            || !["system", "user", "assistant"].contains(&e["actor"].as_str().unwrap_or(""))
        {
            return Err(ProjectsError::new(
                500,
                "",
                "Invalid workspace activity entry.",
            ));
        }
    }
    let mut entry = json!({"id":format!("cwae_{}",uuid::Uuid::new_v4()),"workspaceId":m["id"],"source":source,"actor":actor,"summary":summary,"fileChanges":changes,"turnId":turn,"createdAt":now});
    for (key, value) in actor_metadata(ctx).as_object().unwrap() {
        entry[key] = value.clone();
    }
    if let Some(metadata) = metadata {
        entry["metadata"] = metadata;
    }
    entries.push(entry.clone());
    if entries.len() > 80 {
        entries.drain(..entries.len() - 80);
    }
    fs::write_json(&path, &json!({"workspaceId":m["id"],"entries":entries}))?;
    lease.finish()?;
    Ok(entry)
}
