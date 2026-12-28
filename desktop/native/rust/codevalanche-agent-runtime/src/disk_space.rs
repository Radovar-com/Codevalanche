//! n10 H2.5 (MANDAT-FINAL, H2; owner's decision of 15 Nov 2026): Settings >
//! Disk space. Three rows: old Undo snapshots, journals (with their archive),
//! working copies. Each shows its size and what "Delete" would free; nothing
//! is deleted unless the owner presses "Delete" twice on that row, and a row
//! with nothing to free shows no button.
//!
//! What "Delete" removes (approved by the integrator, 15 Nov 2026):
//! - undo: in every work folder, the settled turns older than the latest one
//!   (`retire_old_turns`). An active turn is never touched.
//! - journals: only committed backups and temporary files. Never the live
//!   journal, its audit chain, ledger or archive: old history reads from them.
//! - worktrees: only the checkouts of closed agents whose run ended, and only
//!   when a checkout holds no work (Missions decides, on the caller's side).
use serde::Serialize;
use std::path::{Path, PathBuf};

pub const ROWS: [&str; 3] = ["undo", "journals", "worktrees"];
/// Undo stays possible for the latest turn of each work folder.
pub const KEEP_LATEST_TURNS: usize = 1;
const JOURNAL_PREFIXES: [&str; 3] = ["agent-events", "dev-agent-events", "mobile-live-agent-events"];

/// A Missions agent's checkout, and whether its agent is closed and its run
/// ended (only such a checkout may be given back).
#[derive(Clone, Debug)]
pub struct Checkout {
    pub path: PathBuf,
    pub settled: bool,
}

/// Bytes of a folder or file, never following a link.
pub fn size_of(path: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return 0 };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    std::fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| size_of(&entry.path()))
        .fold(0u64, u64::saturating_add)
}

/// The journal folders of the profile: each folder holding `events.jsonl`
/// under the journal entries, at most two levels down.
pub fn journal_roots(profile: &Path) -> Vec<PathBuf> {
    fn visit(dir: &Path, depth: u8, out: &mut Vec<PathBuf>) {
        if dir.join("events.jsonl").is_file() {
            out.push(dir.to_owned());
            return;
        }
        if depth == 0 {
            return;
        }
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                visit(&entry.path(), depth - 1, out);
            }
        }
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(profile).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if entry.file_type().is_ok_and(|t| t.is_dir()) && JOURNAL_PREFIXES.iter().any(|p| name.starts_with(p)) {
            visit(&entry.path(), 2, &mut out);
        }
    }
    out.sort();
    out
}

fn journal_entries(profile: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(profile)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            entry.file_type().is_ok_and(|t| t.is_dir()) && JOURNAL_PREFIXES.iter().any(|p| name.starts_with(p))
        })
        .map(|entry| entry.path())
        .collect();
    out.sort();
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskRow {
    pub id: String,
    pub bytes: u64,
    pub reclaimable_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reclaimable_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

#[derive(Serialize)]
pub struct DiskReport {
    pub ok: bool,
    pub rows: Vec<DiskRow>,
}

/// The three rows, read only.
pub fn measure(profile: &Path, checkouts: &[Checkout]) -> DiskReport {
    let undo_bytes = size_of(&profile.join("agent-turns"));
    let undo_free = codevalanche_fs_journal::turn::old_turns_reclaimable(profile, KEEP_LATEST_TURNS).unwrap_or(0);
    let journal_bytes: u64 = journal_entries(profile).iter().map(|p| size_of(p)).sum();
    let journal_free: u64 = journal_roots(profile).iter().map(|root| crate::journal_compaction::reclaimable_bytes(root)).sum();
    let mut checkout_bytes = 0u64;
    let mut checkout_free = 0u64;
    let mut settled = 0u64;
    for checkout in checkouts {
        let bytes = size_of(&checkout.path);
        checkout_bytes = checkout_bytes.saturating_add(bytes);
        if checkout.settled {
            settled += 1;
            checkout_free = checkout_free.saturating_add(bytes);
        }
    }
    DiskReport {
        ok: true,
        rows: vec![
            DiskRow {
                id: ROWS[0].into(), bytes: undo_bytes, reclaimable_bytes: undo_free.min(undo_bytes),
                count: None, reclaimable_count: None, revision: None,
            },
            DiskRow {
                id: ROWS[1].into(), bytes: journal_bytes, reclaimable_bytes: journal_free.min(journal_bytes),
                count: None, reclaimable_count: None, revision: None,
            },
            DiskRow {
                id: ROWS[2].into(), bytes: checkout_bytes, reclaimable_bytes: checkout_free,
                count: Some(checkouts.len()), reclaimable_count: Some(settled), revision: None,
            },
        ],
    }
}

/// The undo or journals row's "Delete" (the working copies go through
/// Missions). Returns the bytes freed.
pub fn clear(profile: &Path, row: &str) -> Option<u64> {
    match row {
        "undo" => {
            let before = size_of(&profile.join("agent-turns"));
            codevalanche_fs_journal::turn::retire_old_turns(profile, KEEP_LATEST_TURNS).ok()?;
            Some(before.saturating_sub(size_of(&profile.join("agent-turns"))))
        }
        "journals" => Some(journal_roots(profile).iter().map(|root| crate::journal_compaction::reclaim(root)).sum()),
        _ => None,
    }
}

#[cfg(test)]
#[path = "disk_space_tests.rs"]
mod tests;
