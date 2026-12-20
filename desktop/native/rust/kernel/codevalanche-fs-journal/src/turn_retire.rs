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

fn turn_states(state_base: &Path) -> FsResult<Vec<PathBuf>> {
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

impl TurnStore {
    /// A store over one folder's turn state alone, for retirement: it never
    /// reads or writes the work folder (its root is the state itself).
    fn state_only(state: &Path) -> FsResult<Self> {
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
