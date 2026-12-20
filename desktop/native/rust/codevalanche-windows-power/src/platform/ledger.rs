//! Strict recovery writes for additive native notifications. Legacy request
//! persistence keeps its existing behavior; native notes require confirmation.
use crate::PowerLedger;
use std::fs;
use std::path::Path;

pub(crate) fn write(path: &Path, ledger: &PowerLedger) -> Result<(), String> {
    let parent = path.parent().ok_or("native_power_ledger_parent_invalid")?;
    fs::create_dir_all(parent).map_err(|_| "native_power_ledger_write_failed")?;
    let bytes =
        serde_json::to_vec_pretty(ledger).map_err(|_| "native_power_ledger_write_failed")?;
    // Staged, synced and renamed by the canonical writer, which removes its own stage on failure.
    codevalanche_fs_journal::atomic::replace_file(path, &bytes)
        .map_err(|_| "native_power_ledger_write_failed")?;
    sync_parent(parent).map_err(|_| "native_power_ledger_write_failed".to_owned())
}

#[cfg(unix)]
fn sync_parent(parent: &Path) -> std::io::Result<()> {
    fs::File::open(parent)?.sync_all()
}
#[cfg(not(unix))]
fn sync_parent(_parent: &Path) -> std::io::Result<()> {
    Ok(())
}
