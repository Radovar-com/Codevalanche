//! What a Safe Reset in 1.1.90 and earlier left: it deleted the journal's
//! folder and kept its signed anchor beside it, so every later start refused
//! the journal and no agent ran again. That one leftover is recognised here and
//! set aside. A journal that disappeared any other way is still refused.
use super::disk::{err, Result};
use std::{fs, io, path::Path};

/// Beside the journal; every Safe Reset writes it just before it deletes.
pub const RESET_RECORD_FILE: &str = ".safe-reset-protection-v1.json";
/// All that starts refused since then leave in the folder: no history.
const WITHOUT_HISTORY: [&str; 5] = [
    "initialize.lock",
    "events.append.lock",
    "durable.writer.lock",
    "leases",
    "worker-leases",
];

/// A new journal starts only where nothing of another one is left, except the
/// anchor an older reset forgot.
pub(super) fn require_no_journal(root: &Path, anchor: &Path) -> Result<()> {
    for name in ["events.jsonl", "events.audit.jsonl", "events.head.json", "events.transaction.json", "events.audit.key"] {
        if root.join(name).try_exists().map_err(err)? {
            return Err("journal_incomplete_initialization".into());
        }
    }
    if anchor.try_exists().map_err(err)? && !set_anchor_aside(root, anchor)? {
        return Err("journal_incomplete_initialization".into());
    }
    Ok(())
}

/// Moves the anchor aside when an older reset left it alone; answers whether
/// it did. The caller holds the journal's locks and found no journal file.
fn set_anchor_aside(root: &Path, anchor: &Path) -> Result<bool> {
    let Some(state) = root.parent() else { return Ok(false) };
    let (Some(record), Some(left)) = (plain_file(&state.join(RESET_RECORD_FILE))?, plain_file(anchor)?) else {
        return Ok(false);
    };
    // The reset came after the journal's last write. Since 1.1.91 a reset takes
    // the anchor too, so an anchor newer than the last reset is a journal that
    // agents used afterwards and that something else removed.
    if left.modified().map_err(err)? > record.modified().map_err(err)? {
        return Ok(false);
    }
    for entry in fs::read_dir(root).map_err(err)? {
        let name = entry.map_err(err)?.file_name();
        if !WITHOUT_HISTORY.iter().any(|known| name == *known) {
            return Ok(false);
        }
    }
    let aside = anchor.with_extension("before-reset.json");
    codevalanche_fs_atomic::atomic::move_entry(anchor, &aside).map_err(err)?;
    Ok(true)
}

fn plain_file(path: &Path) -> Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(found) => Ok(found.is_file().then_some(found)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(err(error)),
    }
}
