//! Plan validation before anything touches the disk.

use super::*;

/// Refuses a plan on everything that can be known without touching the disk.
///
/// Every check here is one that must happen before the lock is taken, because
/// each one describes a plan that could not have been executed correctly no
/// matter what the filesystem looked like.
pub fn validate_plan(plan: &TransactionPlan, limits: &FsLimits) -> FsResult<()> {
    // `TransactionId` is a public tuple struct, so a caller can build one
    // without going through `parse`. The id becomes a directory name, which
    // makes an unvalidated one a traversal primitive.
    match TransactionId::parse(plan.id.as_str()) {
        Some(parsed) if parsed == plan.id => {}
        _ => {
            return Err(FsError::invalid_path(
                plan.id.as_str(),
                "transaction id is not a safe filesystem component; it names the staging directory",
            ))
        }
    }

    limits.check_op_count(plan.ops.len())?;

    let mut payload: u64 = 0;
    for op in &plan.ops {
        if let FileOp::WriteFile { content, .. } | FileOp::CustodiedReplace { content, .. } = op {
            limits.check_file_bytes(content.len() as u64)?;
        }
        payload = payload.saturating_add(op.payload_bytes());
    }
    limits.check_transaction_bytes(payload)?;

    let mut claimed: BTreeMap<String, (usize, &'static str)> = BTreeMap::new();
    for (index, op) in plan.ops.iter().enumerate() {
        // Before the cross-operation conflict check, because a move onto itself
        // trips both and "you cannot move a directory inside itself" is the
        // sentence that tells the caller what to change.
        if let FileOp::Move { from, to, .. } = op {
            let from_rel = paths::validate_within(&plan.root, from)?;
            let to_rel = paths::validate_within(&plan.root, to)?;
            if is_at_or_under(&to_rel, &from_rel) {
                return Err(FsError::invalid_path(
                    to,
                    format!(
                        "operation {index} moves `{}` to `{}`, which is inside itself; no \
                         filesystem can express that and the undo has no source to point at",
                        from_rel.as_str(),
                        to_rel.as_str()
                    ),
                ));
            }
        }

        for raw in op.touched_paths() {
            let rel = paths::validate_within(&plan.root, raw)?;
            limits.check_depth(rel.depth())?;
            if rel.as_str().is_empty() {
                return Err(FsError::invalid_path(
                    raw,
                    "operation targets the transaction root itself, which no operation may \
                     create, delete, or replace",
                ));
            }
            // Folded, because on Windows and default macOS `A.txt` and `a.txt`
            // are one file — and two operations that believe they own separate
            // files while writing to the same one produce a result neither
            // caller asked for. `SafeRelPath` deliberately leaves this to the
            // caller, since folding the stored value would create the wrong
            // file on a case-sensitive host.
            let key = rel.as_str().to_ascii_lowercase();
            if let Some((first, first_label)) = claimed.get(&key) {
                let detail = if *first == index {
                    format!(
                        "operation {index} ({first_label}) names `{}` as both its source and its \
                         destination",
                        rel.as_str()
                    )
                } else {
                    format!(
                        "operation {first} ({first_label}) and operation {index} ({}) both touch \
                         `{}`; a transaction applies each path once so its pre-image means one \
                         thing",
                        op.label(),
                        rel.as_str()
                    )
                };
                return Err(FsError::conflicting_ops(rel.as_str(), detail));
            }
            claimed.insert(key, (index, op.label()));
        }
    }
    Ok(())
}

/// Refuses a plan whose root is spelled differently from the context's.
///
/// Two spellings of one root is how a replay lands somewhere else: the journal
/// records the plan's root and execution uses the context's, so a mismatch
/// means the recovery of this transaction operates on a different directory
/// than the transaction did.
pub(super) fn check_roots_agree(context_root: &Path, plan_root: &Path) -> FsResult<()> {
    let remainder = paths::validate_within(context_root, plan_root)?;
    if !remainder.as_str().is_empty() {
        return Err(FsError::invalid_path(
            plan_root,
            format!(
                "the plan's root resolves to `{}` inside the context root; a transaction runs \
                 against exactly one root",
                remainder.as_str()
            ),
        ));
    }
    Ok(())
}

/// Refuses any operation that reaches into the transaction's own bookkeeping.
///
/// A plan that rewrites the journal it is being journalled in, or deletes the
/// blob holding its own pre-image, destroys the evidence recovery needs while
/// recovery is still needed. When the state directory sits outside the root
/// there is nothing to check; when it cannot even be expressed as a root
/// relative path, no operation path can name it either, because operation paths
/// go through the same validator.
pub(super) fn check_state_dir_is_untouched(
    context: &TransactionContext,
    plan: &TransactionPlan,
) -> FsResult<()> {
    let Ok(state_rel) = paths::validate_within(&context.root, &context.state_dir) else {
        return Ok(());
    };
    if state_rel.as_str().is_empty() {
        return Err(FsError::invalid_path(
            &context.state_dir,
            "the state directory is the transaction root; every operation would be writing \
             inside the journal",
        ));
    }
    for op in &plan.ops {
        for raw in op.touched_paths() {
            let rel = paths::validate_within(&context.root, raw)?;
            if is_at_or_under(&rel, &state_rel) {
                return Err(FsError::invalid_path(
                    raw,
                    format!(
                        "operation targets `{}`, inside the transaction's own state directory \
                         `{}`",
                        rel.as_str(),
                        state_rel.as_str()
                    ),
                ));
            }
        }
    }
    Ok(())
}
