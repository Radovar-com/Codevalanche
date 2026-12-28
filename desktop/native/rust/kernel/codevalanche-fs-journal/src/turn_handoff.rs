//! One durable boundary between two logical turns sharing an external writer.
use super::*;

const HANDOFF_FORMAT: &str = "codevalanche.agent-turn-handoff/v1";
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandoffIntent {
    format: String,
    previous: Snapshot,
    next: Snapshot,
}

impl TurnStore {
    /// Seals the old interval and opens the next from the same verified tree.
    /// No provider input may be sent between capture and this durable result.
    pub fn handoff(
        &self,
        previous_id: &str,
        next_id: &str,
        now_ms: i64,
        owner_pid: u32,
    ) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        self.require_no_pending()?;
        let mut previous = self.read(previous_id)?;
        if previous_id == next_id {
            if previous.record.status != TurnStatus::Active
                || previous.record.owner_pid != owner_pid
            {
                return Err(state_error("continuation must retain its active owner"));
            }
            previous.record.updated_at_ms = now_ms;
            self.save(&previous)?;
            self.cleanup_handoff_history(now_ms);
            return Ok(previous.record);
        }
        let next_path = self.manifest(next_id)?;
        if next_path.exists() {
            let next = self.read(next_id)?;
            if previous.record.status == TurnStatus::Complete
                && next.record.status == TurnStatus::Active
                && next.record.owner_pid == owner_pid
                && previous.after.as_ref() == Some(&next.before)
            {
                self.cleanup_handoff_history(now_ms);
                return Ok(next.record);
            }
            return Err(state_error("handoff destination is already a different turn"));
        }
        if previous.record.status != TurnStatus::Active {
            return Err(state_error("only an active interval can hand off its writer"));
        }
        if self.owners()?.iter().any(|owner| {
            owner.id != previous_id && scopes_overlap(&owner.scope, &previous.record.scope)
        }) {
            return Err(FsError::new(
                FsErrorCode::LockBusy,
                "another turn is active in this work folder",
            ));
        }
        // n10-G2b: a zone turn hands its zone over with its writer.
        let scope = previous.record.scope.clone();
        let (mut boundary, volatile, outside, ignored) = self.stable_capture_in(&self.blobs.remembering(), &scope, !previous.outside_unwatched)?;
        previous.volatile.extend(volatile);
        self.keep_baseline(&previous.before, &previous.ignored, &mut boundary, &ignored, &mut previous.volatile)?;
        self.check_quota()?;
        previous.record.changes = diff(&previous.before, &boundary, &previous.volatile);
        if !scope.is_empty() {
            previous.record.outside_changes = stamp_changes(&previous.outside_before, &outside);
        }
        previous.record.status = TurnStatus::Complete;
        previous.record.updated_at_ms = now_ms;
        previous.after = Some(boundary.clone());
        let next = Snapshot {
            record: TurnRecord {
                id: next_id.to_owned(),
                status: TurnStatus::Active,
                created_at_ms: now_ms,
                updated_at_ms: now_ms,
                owner_pid,
                changes: Vec::new(),
                scope,
                outside_changes: Vec::new(),
                undone_selection: BTreeSet::new(),
                kept: Vec::new(),
                changed_meanwhile: Vec::new(),
            },
            owner_start: crate::process_start::fingerprint(owner_pid),
            before: boundary,
            after: None,
            rekeyed_from: None,
            volatile: previous.volatile.clone(),
            ignored,
            shared: previous.shared,
            outside_before: outside,
            outside_unwatched: previous.outside_unwatched,
        };
        let record = next.record.clone();
        let intent = HandoffIntent { format: HANDOFF_FORMAT.to_owned(), previous, next };
        self.write_json(&self.state.join("handoff.json"), &intent)?;
        self.event("handoff:intent-durable");
        self.apply_handoff_metadata(&intent)?;
        self.cleanup_handoff_history(now_ms);
        Ok(record)
    }

    fn cleanup_handoff_history(&self, now_ms: i64) {
        // The new interval is already durable. A cleanup fault must not make
        // its caller retry the provider prompt or reopen the old interval.
        if let Err(error) = self.sweep_locked(now_ms) {
            self.event(format!("handoff:cleanup-deferred:{}", error.code.as_str()));
        }
    }

    /// Repairs metadata only; it never changes a workspace byte or asserts that
    /// an external process stopped. Called while opening the store after a kill.
    pub(crate) fn recover_handoff_metadata(&self, now_ms: i64) -> FsResult<()> {
        let _guard = self.guard(now_ms)?;
        self.recover_handoff_metadata_locked()?;
        self.recover_rekey_metadata_locked()
    }
    pub(super) fn recover_handoff_metadata_locked(&self) -> FsResult<()> {
        let path = self.state.join("handoff.json");
        if !path.exists() {
            return Ok(());
        }
        let intent: HandoffIntent = read_json(&path, &self.limits)?;
        self.apply_handoff_metadata(&intent)
    }
    fn apply_handoff_metadata(&self, intent: &HandoffIntent) -> FsResult<()> {
        if intent.format != HANDOFF_FORMAT
            || intent.previous.record.id == intent.next.record.id
            || intent.previous.record.status != TurnStatus::Complete
            || intent.next.record.status != TurnStatus::Active
            || intent.previous.after.as_ref() != Some(&intent.next.before)
        {
            return Err(corrupt("invalid durable turn handoff boundary"));
        }
        self.save(&intent.previous)?;
        self.event("handoff:previous-durable");
        self.save(&intent.next)?;
        self.event("handoff:next-durable");
        atomic::remove_file_idempotent(&self.state.join("handoff.json"))?;
        atomic::sync_dir(&self.state)?;
        self.event("handoff:complete");
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RekeyIntent {
    format: String,
    from: String,
    to: String,
    snapshot: Snapshot,
}
impl TurnStore {
    /// Assigns the surfaced run identity to an already captured native interval.
    /// This changes metadata only; it cannot expand the interval's file state.
    pub fn rekey(&self, from: &str, to: &str, now_ms: i64) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        self.require_no_pending()?;
        let source = self.manifest(from)?;
        let target = self.manifest(to)?;
        if from == to {
            return Ok(self.read(from)?.record);
        }
        if !source.exists() {
            let snapshot = self.read(to)?;
            if snapshot.rekeyed_from.as_deref() == Some(from) {
                return Ok(snapshot.record);
            }
            return Err(state_error("rekey source no longer names this interval"));
        }
        if target.exists() {
            return Err(state_error("cannot replace an existing turn with a native interval"));
        }
        let mut snapshot = self.read(from)?;
        snapshot.record.id = to.to_owned();
        snapshot.record.updated_at_ms = now_ms;
        snapshot.rekeyed_from = Some(from.to_owned());
        let result = snapshot.record.clone();
        let intent = RekeyIntent {
            format: "codevalanche.agent-turn-rekey/v1".into(),
            from: from.into(),
            to: to.into(),
            snapshot,
        };
        self.write_json(&self.state.join("rekey.json"), &intent)?;
        self.event("rekey:intent-durable");
        self.apply_rekey_metadata(&intent)?;
        Ok(result)
    }
    fn recover_rekey_metadata_locked(&self) -> FsResult<()> {
        let path = self.state.join("rekey.json");
        if !path.exists() {
            return Ok(());
        }
        let intent: RekeyIntent = read_json(&path, &self.limits)?;
        self.apply_rekey_metadata(&intent)
    }
    fn apply_rekey_metadata(&self, intent: &RekeyIntent) -> FsResult<()> {
        if intent.format != "codevalanche.agent-turn-rekey/v1"
            || intent.from == intent.to
            || intent.snapshot.record.id != intent.to
            || intent.snapshot.rekeyed_from.as_deref() != Some(intent.from.as_str())
        {
            return Err(corrupt("invalid durable native turn identity transition"));
        }
        self.manifest(&intent.to)?;
        let source = self.manifest(&intent.from)?;
        self.save(&intent.snapshot)?;
        self.event("rekey:target-durable");
        atomic::remove_file_idempotent(&source)?;
        atomic::sync_dir(&self.state.join("turns"))?;
        self.event("rekey:source-retired");
        atomic::remove_file_idempotent(&self.state.join("rekey.json"))?;
        atomic::sync_dir(&self.state)?;
        self.event("rekey:complete");
        Ok(())
    }
}
