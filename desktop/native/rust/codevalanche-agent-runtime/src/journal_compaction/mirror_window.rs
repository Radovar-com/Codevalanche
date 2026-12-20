//! A first streamed backup can be interrupted before its prepared marker.
//! Once the entire input is verified, replace the worst-case debit with a
//! signed upper bound covering the walk and the early part of the mirror.
//! Before any syscall could cross that bound, restore the original full
//! reservation durably. A restart can spend only the remainder, once.
use super::super::cost_pacing;
use super::{current, Bytes, CResult, Counts, RecordVerifier};
use codevalanche_fs_journal::atomic;
use serde_json::Value;
use std::{
    io,
    path::{Path, PathBuf},
};

pub(super) const MODE: u64 = 3;

pub(super) struct Window {
    upper: Bytes,
    bounded: PathBuf,
    full: PathBuf,
}

// A larger window covers more of a rewrite but leaves less room for a
// complete retry. Reserve one verified walk plus 3/8 of the input in reads
// and twice that incremental amount for the mirror and its two outputs.
pub(super) fn upper(d: u64) -> Bytes {
    let extra = (d / 8) * 3;
    Bytes {
        read: d.saturating_add(extra),
        written: extra * 2,
    }
}

pub(in super::super) fn begin(
    root: &Path,
    signer: &RecordVerifier,
    head: &Value,
    full: &Path,
) -> CResult<()> {
    let meter = current()?;
    let (d, bound) = {
        let c = meter
            .counts
            .lock()
            .map_err(|_| "compaction_cost_poisoned")?;
        let d = c.confirmed_bytes;
        let bound = upper(d);
        if !c.live
            || c.live_hold
            || c.forgetting
            || d == 0
            || c.input.as_ref().and_then(|v| v["uniqueBytes"].as_u64()) != Some(d)
            || c.used().read.saturating_add(c.held_lock_bytes) >= bound.read
            || c.used().written >= bound.written
        {
            return Ok(());
        }
        (d, bound)
    };
    // Called by the sole live owner, before handing work to the writer.
    let bounded =
        cost_pacing::persist_debit(root, signer, head, d, bound.read, bound.written, MODE)?;
    let mut c = meter
        .counts
        .lock()
        .map_err(|_| "compaction_cost_poisoned")?;
    c.mirror = Some(Window {
        upper: bound,
        bounded,
        full: full.to_owned(),
    });
    Ok(())
}

pub(in super::super) fn finish() -> CResult<()> {
    let meter = current()?;
    let mut c = meter
        .counts
        .lock()
        .map_err(|_| "compaction_cost_poisoned")?;
    c.finish_mirror().map_err(|e| e.to_string())
}

impl Counts {
    pub(super) fn admit_mirror(&mut self, write: bool, bytes: u64) -> io::Result<()> {
        if let Some(window) = &self.mirror {
            let used = self.used();
            let left = if write {
                window.upper.written.saturating_sub(used.written)
            } else {
                window
                    .upper
                    .read
                    .saturating_sub(used.read)
                    .saturating_sub(self.held_lock_bytes)
            };
            if bytes > left {
                self.finish_mirror()?;
            }
        }
        Ok(())
    }

    fn finish_mirror(&mut self) -> io::Result<()> {
        if let Some(window) = &self.mirror {
            // Like restart_budget::Book, rename an empty signed marker.
            // Reentering the I/O observer under its own mutex would deadlock.
            atomic::move_entry(&window.bounded, &window.full)?;
            atomic::sync_dir(
                window
                    .full
                    .parent()
                    .ok_or_else(|| io::Error::other("missing debit root"))?,
            )
            .map_err(io::Error::other)?;
            self.mirror = None;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal_compaction::{cost, expiry_pacing_tests::paced_store};

    #[test]
    fn mirror_crossing_must_reinstate_the_full_debit_before_io() {
        let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        for write in [false, true] {
            let full = dir.path().join(format!("full-{write}"));
            let bounded = dir.path().join(format!("bounded-{write}"));
            let mut counts = Counts::default();
            counts.mirror = Some(Window {
                upper: Bytes {
                    read: 100,
                    written: 30,
                },
                bounded: bounded.clone(),
                full: full.clone(),
            });
            counts.total = Bytes {
                read: 85,
                written: 20,
            };
            counts.held_lock_bytes = 5;
            assert!(counts.admit_mirror(write, 11).is_err());
            assert!(counts.mirror.is_some());
            std::fs::write(&bounded, []).unwrap();
            counts.admit_mirror(write, 10).unwrap();
            assert!(bounded.exists() && !full.exists());
            counts.admit_mirror(write, 11).unwrap();
            assert!(full.exists() && !bounded.exists() && counts.mirror.is_none());
        }
    }

    #[test]
    fn mirror_debit_requires_exact_generation_ledger_source_and_bounds() {
        let (_dir, store) = paced_store();
        store.append("mirror", "run.started", &serde_json::json!({
            "actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]
        }), "2026-01-01T00:00:00Z").unwrap();
        let head = store.last_committed_head().unwrap().document().clone();
        for (changed, stable, ledger, short, expected) in [
            (false, true, true, false, true),
            (true, true, true, false, false),
            (false, false, true, false, false),
            (false, true, false, false, false),
            (false, true, true, true, false),
        ] {
            let meter = cost::Cost::begin(store.journal_root()).unwrap();
            meter.run(|| {
                cost::start_live(&head).unwrap();
                let d = cost::planned_live_bytes().unwrap() + u64::from(changed);
                let bound = upper(d);
                let accepted = cost::restore_live_debit(
                    d,
                    bound.read - u64::from(short),
                    bound.written,
                    MODE,
                    stable,
                    ledger,
                )
                .unwrap();
                assert_eq!(accepted, expected);
                assert_eq!(cost::replay_prepared().unwrap(), expected);
            });
        }
    }
}
