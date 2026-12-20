//! Test seam (S40 0007): journals whose next append fails at a step after
//! the files began to move, to prove a partial write is never "nothing written".
use crate::Result;
use std::path::{Path, PathBuf};

pub(crate) static WRITE_FAULTS: std::sync::Mutex<Vec<(PathBuf, &'static str)>> = std::sync::Mutex::new(Vec::new());
pub(crate) fn write_fault(root: &Path, step: &str) -> Result<()> {
    let faults = WRITE_FAULTS.lock().unwrap_or_else(|e| e.into_inner());
    if faults.iter().any(|(r, s)| r == root && *s == step) {
        return Err(format!("test_write_fault_{step}"));
    }
    Ok(())
}
