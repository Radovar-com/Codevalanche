//! n10 H2.5 (MANDAT-FINAL): Settings > Disk space, the old Undo snapshots
//! row. Only on the owner's second press of "Delete": in every work folder's
//! turn state under `<profile>/agent-turns/`, the settled turns older than the
//! latest `keep_latest` go, with the files only they used. The same retirement
//! as the turn sweep, under the same lock; an active turn is never touched,
//! and a folder with an interrupted restore or handoff is left as it is.
use super::*;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRetireReport {
    /// Work folders whose turn state was looked at.
    pub folders: usize,
    /// Folders left as they were (a recovery still pending, or unreadable).
    pub skipped_folders: usize,
    pub removed_turns: Vec<String>,
    pub freed_bytes: u64,
}

/// What [`retire_old_turns`] would free now, read only: the files only the
/// retired turns use, and their manifests.
pub fn old_turns_reclaimable(state_base: &Path, keep_latest: usize) -> FsResult<u64> {
    let mut total = 0u64;
    for state in turn_states(state_base)? {
        let Ok(store) = TurnStore::state_only(&state) else { continue };
        if let Ok(bytes) = store.reclaimable(keep_latest) {
            total = total.saturating_add(bytes);
        }
    }
    Ok(total)
}

pub(super) fn turn_states(state_base: &Path) -> FsResult<Vec<PathBuf>> {
    let entries = match fs::read_dir(state_base.join("agent-turns")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(io_error(error)),
    };
    let mut folders: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
        .filter(|state| state.join("turns").is_dir())
        .collect();
    folders.sort();
    Ok(folders)
}

pub fn retire_old_turns(state_base: &Path, keep_latest: usize) -> FsResult<TurnRetireReport> {
    let mut report = TurnRetireReport::default();
    for state in turn_states(state_base)? {
        report.folders += 1;
        match TurnStore::state_only(&state).and_then(|store| store.retire(keep_latest)) {
            Ok(swept) => {
                report.freed_bytes = report.freed_bytes.saturating_add(swept.freed_bytes);
                report.removed_turns.extend(swept.removed_turns);
            }
            Err(_) => report.skipped_folders += 1,
        }
    }
    Ok(report)
}

/// The name of the folder that keeps the turns of `root`, a resolved path.
pub(super) fn state_key(root: &Path) -> String {
    hash_bytes(root.to_string_lossy().as_bytes())
}

/// Another folder now stands at `root` for the same project (a copy, a backup put back). The turns
/// kept for this place were captured in the folder before it: a turn or an Undo cut off there would be
/// finished over files it never saw. They are moved beside, where only [`retire_old_turns`] sees them.
///
/// Older agent copies stand inside the project (`.creator-worktrees/<agent>`) and keep their turns
/// under their own path, so a backup that holds them brings back the same places too.
///
/// The turns that name another folder than the one there now stay: this one never opens them. One that
/// still runs refuses the folder all the same: its agent may write here by the full path.
pub fn set_aside(root: &Path, state_base: &Path, now_ms: i64) -> FsResult<()> {
    set_aside_where(root, state_base, now_ms, |place, state| {
        refuse_running(state, now_ms)?;
        let there = crate::capability::WorkspaceFs::open(place)?.folder_identity()?;
        Ok(folder::named(state)?.is_none_or(|owner| owner == there))
    })
}

/// A project's folder has come to `root` from another place. What an older version left unfinished here
/// names no folder, and was captured in the one that stood here before: it goes beside too.
pub fn set_unfinished_aside(root: &Path, state_base: &Path, now_ms: i64) -> FsResult<()> {
    set_aside_where(root, state_base, now_ms, |_, state| {
        Ok(folder::named(state)?.is_none() && folder::unfinished(state)?)
    })
}

fn set_aside_where(
    root: &Path, state_base: &Path, now_ms: i64, goes: impl Fn(&Path, &Path) -> FsResult<bool>,
) -> FsResult<()> {
    let root = fs::canonicalize(root).map_err(io_error)?;
    let mut places = vec![root.clone()];
    match fs::read_dir(root.join(".creator-worktrees")) {
        Ok(copies) => {
            for copy in copies {
                let copy = copy.map_err(io_error)?;
                if copy.file_type().map_err(io_error)?.is_dir() {
                    places.push(fs::canonicalize(copy.path()).map_err(io_error)?);
                }
            }
        }
        Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => {}
        Err(error) => return Err(io_error(error)),
    }
    let mut leaving = Vec::new();
    // All are looked at before the first is moved: a refusal changes nothing.
    for place in &places {
        let state = state_base.join("agent-turns").join(state_key(place));
        if state.join("turns").is_dir() && goes(place, &state)? {
            refuse_running(&state, now_ms)?;
            leaving.push(state);
        }
    }
    for state in leaving {
        let aside = state.with_extension(format!("replaced-{now_ms}"));
        fs::rename(&state, aside).map_err(io_error)?;
    }
    Ok(())
}

fn refuse_running(state: &Path, now_ms: i64) -> FsResult<()> {
    let store = TurnStore::state_only(state)?;
    let guard = store.guard(now_ms)?;
    // A turn that cannot be read belongs to nobody who could still finish it.
    let files = fs::read_dir(store.state.join("turns")).map_err(io_error)?;
    let running = files.flatten().filter_map(|file| store.read_snapshot(&file.path()).ok())
        .any(|turn| turn.record.status == TurnStatus::Active && turn.owner_alive());
    if running {
        return Err(FsError::new(FsErrorCode::LockBusy, "a turn is still running in this folder"));
    }
    // Windows does not move a folder with an open file in it: nothing stays open here.
    guard.release()
}

impl TurnStore {
    /// A store over one folder's turn state alone, for retirement: it never
    /// reads or writes the work folder (its root is the state itself).
    pub(super) fn state_only(state: &Path) -> FsResult<Self> {
        let state = fs::canonicalize(state).map_err(io_error)?;
        let filesystem = crate::capability::WorkspaceFs::open(&state)?;
        let blobs = BlobStore::open(&state.join("blobs"))?;
        let probe = Self::limits();
        Ok(Self { root: state.clone(), filesystem, state, blobs, limits: probe, policy: TurnPolicy::default(), observer: None })
    }
    /// The sweep's choice for `keep_latest`, without acting: the turns it
    /// would retire are the oldest settled ones beyond the latest.
    fn reclaimable(&self, keep_latest: usize) -> FsResult<u64> {
        let _guard = self.guard(clock_ms())?;
        self.require_no_pending()?;
        let snapshots = self.snapshots()?;
        let settled = snapshots.iter().filter(|s| s.record.status != TurnStatus::Active).count();
        let mut retire = settled.saturating_sub(keep_latest);
        let mut manifests = 0u64;
        let mut kept = Vec::new();
        for snapshot in snapshots {
            if retire > 0 && snapshot.record.status != TurnStatus::Active {
                retire -= 1;
                manifests += fs::metadata(self.manifest(&snapshot.record.id)?).map(|m| m.len()).unwrap_or(0);
            } else {
                kept.push(snapshot);
            }
        }
        Ok(manifests.saturating_add(self.blobs.size_outside(&blob_refs(&kept))?))
    }
    fn retire(mut self, keep_latest: usize) -> FsResult<TurnSweepReport> {
        self.policy = TurnPolicy { max_turns: keep_latest, max_age_ms: i64::MAX, max_bytes: u64::MAX };
        let now = clock_ms();
        let _guard = self.guard(now)?;
        self.sweep_locked(now)
    }
}
