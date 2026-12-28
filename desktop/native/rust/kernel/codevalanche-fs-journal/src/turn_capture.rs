//! A turn's snapshot captures: the opening one held to its time limit, the
//! stable two-pass capture every snapshot uses, and the completed history
//! retired when the blob budget is exhausted.
use super::*;

impl TurnStore {
    /// The opening snapshot, held to `turn_tree::TURN_BEGIN_CAPTURE_LIMIT`: it
    /// runs under the folder's turn lock before the agent starts.
    /// n10-G2b: the opening snapshot of a zone (empty: the whole folder),
    /// with the stamps of everything outside it.
    pub(super) fn begin_capture_in(&self, blobs: &BlobStore, scope: &[PathBuf], watch_outside: bool) -> FsResult<turn_tree::Capture> {
        let deadline = Some(std::time::Instant::now() + turn_tree::turn_begin_capture_limit());
        self.stable_capture_until(blobs, deadline, scope, watch_outside).inspect_err(|error| {
            // Blobs of an unfinished capture have no manifest: they are the next one's when
            // only time was short, else reclaimed now.
            let late = turn_tree::out_of_time(error);
            if error.code == FsErrorCode::LimitExceeded && !(late && self.keep_unfinished(prepare::MOST_BYTES)) {
                if let Ok(snapshots) = self.snapshots() {
                    let _ = self.blobs.prune(&blob_refs(&snapshots), &self.limits);
                }
            }
        })
    }
    /// `watch_outside`: a zone turn also stamps the rest of the folder
    /// (false for a turn begun with `begin_zone_alone`).
    /// `blobs` is this turn's own (`remembering`): the copies read at the first pass are not
    /// read again at the second, the person's files always are.
    pub(super) fn stable_capture_in(&self, blobs: &BlobStore, scope: &[PathBuf], watch_outside: bool) -> FsResult<turn_tree::Capture> {
        self.stable_capture_until(blobs, None, scope, watch_outside)
    }
    /// Two passes; a path that differs between them is busy (a dev server, an
    /// editor's log) and is left out of undo instead of failing the snapshot.
    fn stable_capture_until(&self, blobs: &BlobStore, deadline: Option<std::time::Instant>, scope: &[PathBuf], watch_outside: bool) -> FsResult<turn_tree::Capture> {
        let (first, mut volatile, _, mut ignored) = self.capture_with_history_budget(blobs, deadline, scope, watch_outside)?;
        self.event("capture:first-pass");
        let (mut second, again, stamps, skipped) = self.capture_with_history_budget(blobs, deadline, scope, watch_outside)?;
        ignored.extend(skipped);
        volatile.extend(again);
        volatile.extend(changed_paths(&first, &second, &Volatile::new()));
        second.retain(|path, _| !is_volatile(&volatile, path));
        self.event("capture:verified");
        Ok((second, volatile, stamps, ignored))
    }
    fn capture_with_history_budget(&self, blobs: &BlobStore, deadline: Option<std::time::Instant>, scope: &[PathBuf], watch_outside: bool) -> FsResult<turn_tree::Capture> {
        loop {
            let (result, disk_exhausted) = turn_tree::capture_scoped_with_budget_status(&self.filesystem, blobs, &self.limits, deadline, scope, watch_outside);
            match result {
                Err(error) if disk_exhausted => {
                    if !self.retire_oldest_completed_history()? { return Err(error); }
                }
                result => return result,
            }
        }
    }
    fn retire_oldest_completed_history(&self) -> FsResult<bool> {
        self.require_no_pending()?;
        let mut snapshots = self.snapshots()?;
        let Some(index) = snapshots.iter().position(|snapshot| snapshot.record.status == TurnStatus::Complete && snapshot.has_after) else { return Ok(false) };
        let old = snapshots.remove(index);
        atomic::remove_file_idempotent(&self.manifest(&old.record.id)?)?;
        atomic::sync_dir(&self.state.join("turns"))?;
        self.event(format!("sweep:retire:{}", old.record.id));
        // Incomplete capture blobs have no durable manifest and are also safe
        // to reclaim before retrying the same retained-handle capture engine.
        self.blobs.prune(&blob_refs(&snapshots), &self.limits)?;
        self.event("sweep:prune");
        Ok(true)
    }
}

#[cfg(test)]
#[path = "turn_begin_limit_tests.rs"]
mod begin_limit_tests;

#[cfg(test)]
#[path = "turn_zone_alone_tests.rs"]
mod zone_alone_tests;

/// The paths whose entry differs between two lists, made or removed included. Both are in path
/// order, so they are walked side by side and each shared entry is compared once.
pub(super) fn differing<'a, T: PartialEq>(before: &'a BTreeMap<PathBuf, T>, after: &'a BTreeMap<PathBuf, T>) -> impl Iterator<Item = &'a PathBuf> {
    use std::cmp::Ordering::{Equal, Greater, Less};
    let (mut left, mut right) = (before.iter().peekable(), after.iter().peekable());
    std::iter::from_fn(move || loop {
        let order = match (left.peek(), right.peek()) {
            (Some((a, _)), Some((b, _))) => a.cmp(b),
            (Some(_), None) => Less,
            (None, _) => Greater,
        };
        match order {
            Less => return left.next().map(|(path, _)| path),
            Greater => return right.next().map(|(path, _)| path),
            Equal => {
                let (one, other) = (left.next()?, right.next()?);
                if one.1 != other.1 {
                    return Some(one.0);
                }
            }
        }
    })
}
