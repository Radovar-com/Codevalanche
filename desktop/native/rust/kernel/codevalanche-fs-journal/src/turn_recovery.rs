//! Recovery for one explicit user action is narrower than host restart recovery.
use super::*;

impl TurnStore {
    /// The caller holds the project's recovery reservation. Recheck the exact
    /// interval under the writer lock so a resumed writer cannot be rolled back.
    pub fn recover_turn(
        &self,
        expected: &TurnRecord,
        now_ms: i64,
        owner_dead: bool,
    ) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        let snapshot = self.read(&expected.id)?;
        if snapshot.record != *expected || (expected.status == TurnStatus::Active && !owner_dead) {
            return Err(FsError::new(FsErrorCode::LockBusy, "turn owner or interval changed"));
        }
        if self.state.join("rekey.json").exists() || self.state.join("handoff.json").exists() {
            return Err(FsError::new(FsErrorCode::LockBusy, "turn ownership transfer pending"));
        }
        if self.resume_restore(Some(&expected.id))?.is_none()
            && expected.status == TurnStatus::Active
        {
            self.interrupt(snapshot, now_ms)?;
        }
        Ok(self.read(&expected.id)?.record)
    }

    fn resume_restore(&self, selected: Option<&str>) -> FsResult<Option<String>> {
        let pending = self.state.join("restore.json");
        if !pending.try_exists().map_err(io_error)? {
            return Ok(None);
        }
        let mut intent: RestoreIntent = read_json(&pending, &self.limits)?;
        if selected.is_some_and(|id| id != intent.id) {
            return Err(FsError::new(
                FsErrorCode::LockBusy,
                "a different turn has a pending restore",
            ));
        }
        // A durable intent may predate the internal-path exclusion.
        intent.paths.retain(|path| !is_internal_path(path));
        self.verify_tree_blobs(&intent.target, &intent.paths)?;
        // Only a previously interrupted replay can have unpublished stages.
        self.cleanup_restore_stages(&intent)?;
        self.apply_intent(&intent)?;
        Ok(Some(intent.id))
    }

    fn interrupt(&self, snapshot: Snapshot, now_ms: i64) -> FsResult<()> {
        let (mut current, mut volatile, _) =
            self.stable_capture_in(&snapshot.record.scope, !snapshot.outside_unwatched)?;
        volatile.extend(snapshot.volatile.iter().cloned());
        self.keep_baseline(&snapshot.before, &mut current, &mut volatile)?;
        let paths = restore_paths(&current, &snapshot.before, &volatile);
        self.verify_tree_blobs(&snapshot.before, &paths)?;
        let intent = RestoreIntent {
            existing_stages: BTreeSet::new(),
            id: snapshot.record.id.clone(),
            source: current,
            target: snapshot.before,
            paths,
            status: TurnStatus::Interrupted,
            selection: BTreeSet::new(),
            at_ms: now_ms,
            volatile,
        };
        let intent = self.persist_restore(intent)?;
        self.event("recovery:intent-durable");
        self.apply_intent(&intent)?;
        Ok(())
    }

    pub fn recover(&self, now_ms: i64) -> FsResult<TurnRecoveryReport> {
        self.recover_with_dead_owners(now_ms, &[])
    }
    pub fn recover_with_dead_owners(
        &self,
        now_ms: i64,
        dead_owners: &[u32],
    ) -> FsResult<TurnRecoveryReport> {
        let _guard = self.guard(now_ms)?;
        self.cleanup_state_stages()?;
        let mut report = TurnRecoveryReport::default();
        if let Some(id) = self.resume_restore(None)? {
            report.completed.push(id);
        }
        for owner in self.owners()? {
            if !dead_owners.contains(&owner.owner_pid) && process_alive(owner.owner_pid) {
                report.active.push(owner.id);
                continue;
            }
            self.interrupt(self.read(&owner.id)?, now_ms)?;
            report.interrupted.push(owner.id);
        }
        Ok(report)
    }
}
