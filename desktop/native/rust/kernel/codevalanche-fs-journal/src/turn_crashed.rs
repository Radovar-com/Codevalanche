//! The end of a turn whose app was killed. Whoever closes it comes later, and the person may have
//! worked in the folder since: what cannot be told to be from before the crash stays as it is now.
use super::*;

/// A turn its own process could not finish.
pub(super) struct Crashed<'a> {
    pub(super) expected: &'a TurnRecord,
    /// When its agent was last heard; without it nothing is counted as the agent's.
    pub(super) last_sign_ms: Option<i64>,
    /// A new turn waits: a folder that cannot be read costs this one its Undo, never the new one.
    pub(super) or_lost: bool,
}

impl TurnStore {
    /// Stops recovery from treating a completed provider run with an unavailable
    /// snapshot as an interrupted writer. This never changes workspace files.
    pub fn abandon(&self, id: &str, now_ms: i64) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        self.require_no_pending()?;
        let mut snapshot = self.read(id)?;
        if snapshot.record.status == TurnStatus::Active {
            self.abandon_snapshot(&mut snapshot, now_ms)?;
        }
        Ok(snapshot.record)
    }
    pub(super) fn abandon_snapshot(&self, snapshot: &mut Snapshot, now_ms: i64) -> FsResult<()> {
        snapshot.record.status = TurnStatus::Unavailable;
        snapshot.record.updated_at_ms = now_ms;
        snapshot.after = None;
        self.save(snapshot)?;
        self.blobs.prune(&blob_refs(&self.snapshots()?), &self.limits)?;
        self.event("finish:unavailable-durable");
        Ok(())
    }
    /// Closes exactly `expected`, still open, before a new turn begins. No file changes.
    pub fn close_crashed(&self, expected: &TurnRecord, now_ms: i64, last_sign_ms: Option<i64>) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        self.finish_locked(&expected.id, now_ms, Some(Crashed { expected, last_sign_ms, or_lost: true }))
    }

    /// The same before an Undo of another turn: a folder that cannot be read refuses that Undo.
    pub fn settle_crashed(&self, expected: &TurnRecord, now_ms: i64, last_sign_ms: Option<i64>) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        self.finish_locked(&expected.id, now_ms, Some(Crashed { expected, last_sign_ms, or_lost: false }))
    }

    /// Leaves out of the turn what may be the person's, and says which files those are.
    pub(super) fn set_later_aside(&self, snapshot: &mut Snapshot, after: &Tree, last_sign_ms: Option<i64>) -> FsResult<()> {
        // A clock that went back since says nothing about what came later.
        let last_sign = last_sign_ms.filter(|sign| *sign <= clock_ms());
        let since = snapshot.record.created_at_ms;
        let mut aside = Volatile::new();
        for path in changed_paths(&snapshot.before, after, &snapshot.volatile) {
            let agents = match last_sign {
                Some(sign) => self.from_the_turn(&path, snapshot.before.contains_key(&path), after, since..=sign)?,
                None => false,
            };
            if !agents {
                aside.insert(path);
            }
        }
        if aside.is_empty() {
            return Ok(());
        }
        // A renamed file is one file: its two names stay together.
        for change in diff(&snapshot.before, after, &snapshot.volatile) {
            if let Some(from) = change.from_path {
                if is_volatile(&aside, &from) || is_volatile(&aside, &change.path) {
                    aside.extend([from, change.path]);
                }
            }
        }
        // A folder the turn made cannot go while something in it stays.
        let made = |path: &Path| after.get(path) != snapshot.before.get(path);
        for path in aside.clone() {
            aside.extend(path.ancestors().skip(1).filter(|p| !p.as_os_str().is_empty() && made(p)).map(Path::to_path_buf));
        }
        let folder = |path: &Path| after.get(path).or_else(|| snapshot.before.get(path)).is_some_and(|n| n.kind == NodeKind::Directory);
        snapshot.record.kept = changed_paths(&snapshot.before, after, &snapshot.volatile)
            .into_iter()
            .filter(|path| is_volatile(&aside, path) && !folder(path))
            .collect();
        snapshot.volatile.extend(aside);
        Ok(())
    }

    /// Whether the last change of `path` falls between the turn's start and its last sign.
    fn from_the_turn(&self, path: &Path, existed: bool, after: &Tree, turn: std::ops::RangeInclusive<i64>) -> FsResult<bool> {
        if after.contains_key(path) {
            let Some(changed) = self.changed_at(path)? else { return Ok(false) };
            // Without a time for the move itself, a file that is new here may have been moved in.
            if !turn.contains(&changed) || cfg!(unix) || existed {
                return Ok(turn.contains(&changed));
            }
        }
        // A name that is gone, or came, changed the folder that held it.
        let folder = path.ancestors().skip(1).find(|p| after.contains_key(*p)).unwrap_or(Path::new(""));
        Ok(self.changed_at(folder)?.is_some_and(|changed| changed <= *turn.end()))
    }

    /// The latest time the system keeps for a name, including a move where available.
    fn changed_at(&self, path: &Path) -> FsResult<Option<i64>> {
        let metadata = if path.as_os_str().is_empty() {
            Some(self.filesystem.root_metadata()?)
        } else {
            self.filesystem.metadata(path)?
        };
        let Some(metadata) = metadata else { return Ok(None) };
        #[cfg(unix)]
        {
            use cap_std::fs::MetadataExt;
            Ok(Some(metadata.ctime().saturating_mul(1_000).saturating_add(metadata.ctime_nsec() / 1_000_000)))
        }
        #[cfg(not(unix))]
        {
            let ms = |time: std::io::Result<cap_std::time::SystemTime>| {
                time.ok().and_then(|time| crate::meta::system_time_to_millis(time.into_std()))
            };
            let (Some(written), Some(made)) = (ms(metadata.modified()), ms(metadata.created())) else { return Ok(None) };
            // An editor can publish a draft by renaming it over an existing document.
            // The draft's creation and write dates may both predate the crash.
            #[cfg(windows)]
            if metadata.is_file() {
                let Ok(file) = self.filesystem.open_file(path) else { return Ok(None) };
                return Ok(codevalanche_process_birth::file_change_ms(&file).map(|changed| changed.max(written).max(made)));
            }
            Ok(Some(written.max(made)))
        }
    }
}
