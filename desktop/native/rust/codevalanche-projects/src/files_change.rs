//! How one file change is counted, how its transaction is named and what a
//! transaction that did not go through says.
use crate::{ProjectsError, ProjectsResult};
use codevalanche_fs_journal::{FsError, FsErrorCode, OpOutcome, TransactionReceipt};
use serde_json::{json, Value};
use std::path::Path;

/// A file someone else saved after it was read is a conflict the person can
/// solve, like the one found before the transaction began.
fn later_edit(code: FsErrorCode, path: Option<&Path>) -> Option<ProjectsError> {
    let changed = matches!(code, FsErrorCode::StaleBaseline | FsErrorCode::AlreadyExists);
    let path = path.filter(|path| changed && path.is_relative())?;
    Some(super::conflict(&path.to_string_lossy().replace('\\', "/"), false))
}
fn engine(detail: &str) -> ProjectsError {
    let message = format!("the Rust mutation engine refused the transaction{detail}");
    ProjectsError::new(500, "mutation_engine_failed", message)
}
pub fn refused(error: &FsError) -> ProjectsError {
    later_edit(error.code, error.path.as_deref().map(Path::new)).unwrap_or_else(|| engine(&format!(": {error}")))
}
pub fn settled(receipt: &TransactionReceipt) -> ProjectsResult<()> {
    if receipt.is_success() {
        return Ok(());
    }
    let later = receipt.outcomes.iter().find_map(|outcome| match outcome {
        OpOutcome::Refused { path, code, .. } => later_edit(*code, Some(path)),
        _ => None,
    });
    Err(later.unwrap_or_else(|| engine("")))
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

#[test]
fn a_file_saved_by_someone_else_during_a_write_is_named_as_a_conflict() {
    let refusal = |code, path: &str| OpOutcome::Refused { path: path.into(), code, detail: String::new() };
    let receipt = |outcomes| TransactionReceipt {
        id: codevalanche_fs_journal::TransactionId::parse("t1").unwrap(),
        state: codevalanche_fs_journal::TransactionState::RolledBack,
        outcomes, undo_blobs: Default::default(), started_ms: 0, finished_ms: 0, applied: 0, refused: 1, summary: String::new(),
    };
    let undone = refusal(FsErrorCode::TransactionState, "a.txt");
    let error = settled(&receipt(vec![undone.clone(), refusal(FsErrorCode::StaleBaseline, "src/b.txt")])).unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (409, "workspace_file_conflict"));
    assert!(error.message.starts_with("src/b.txt changed"), "{}", error.message);
    let error = settled(&receipt(vec![undone, refusal(FsErrorCode::Io, "src/b.txt")])).unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (500, "mutation_engine_failed"));
    assert_eq!(refused(&FsError::stale_baseline("b.txt", "changed")).status, 409);
    assert_eq!(refused(&FsError::new(FsErrorCode::Io, "disk").with_path("b.txt")).status, 500);
}
