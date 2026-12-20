//! Audit 3 Dec 2026, Z6: the periodic backup runs beside the writer, never on it.
use super::*;

/// One periodic backup on its own read-only connection, inside one read
/// transaction: a consistent snapshot of committed data while the writer goes
/// on. `Err(())` asks the writer to try again at the next interval.
pub(super) fn spawn_periodic_backup(
    path: &Path,
    options: &StoreOptions,
    health: &Arc<Mutex<StoreHealth>>,
) -> JoinHandle<std::result::Result<(), ()>> {
    let path = path.to_path_buf();
    let keep = options.keep_backups;
    let busy = options.busy_timeout;
    let health = Arc::clone(health);
    std::thread::spawn(move || {
        let r = periodic_backup(&path, keep, busy);
        record_backup(&r, &health);
        r.map(|_| ()).map_err(|_| ())
    })
}

pub(crate) fn periodic_backup(path: &Path, keep: usize, busy: Duration) -> Result<PathBuf> {
    let mut reader = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    reader.busy_timeout(busy)?;
    let snapshot = reader.transaction_with_behavior(TransactionBehavior::Deferred)?;
    // A deferred transaction takes its snapshot at the first read.
    snapshot.query_row("SELECT count(*) FROM sqlite_master", [], |r| {
        r.get::<_, i64>(0)
    })?;
    let r = take_backup(&snapshot, path, keep);
    drop(snapshot);
    r
}

/// Coalesce the first burst of commits instead of protecting an empty schema
/// for an entire default interval. Ordinary writes never wait on this timer.
const FIRST_BATCH: Duration = Duration::from_secs(2);
const RETRY: Duration = Duration::from_secs(60);

pub(super) struct Schedule {
    interval: Option<Duration>,
    last: Instant,
    first: bool,
    dirty_since: Option<Instant>,
    failed: bool,
}

impl Schedule {
    pub(super) fn new(interval: Option<Duration>, last: Instant, first: bool) -> Self {
        Self {
            interval,
            last,
            first,
            dirty_since: None,
            failed: false,
        }
    }

    pub(super) fn changed(&mut self) {
        self.dirty_since.get_or_insert_with(Instant::now);
    }

    pub(super) fn pending_initial(&self) -> bool {
        self.first && self.interval.is_some() && self.dirty_since.is_some()
    }

    fn remaining(&self) -> Option<Duration> {
        let interval = self.interval?;
        let dirty = self.dirty_since?;
        let elapsed = self.last.elapsed();
        Some(if self.failed {
            interval.min(RETRY).saturating_sub(elapsed)
        } else if self.first {
            interval
                .saturating_sub(elapsed)
                .min(FIRST_BATCH.saturating_sub(dirty.elapsed()))
        } else {
            interval.saturating_sub(elapsed)
        })
    }

    pub(super) fn due(&self) -> bool {
        self.remaining() == Some(Duration::ZERO)
    }

    pub(super) fn wait(&self, running: bool) -> Duration {
        let delay = if running {
            self.interval.unwrap_or(RETRY).min(RETRY)
        } else {
            self.remaining().unwrap_or(Duration::from_secs(3600))
        };
        delay.max(Duration::from_millis(10))
    }

    pub(super) fn started(&mut self) {
        self.last = Instant::now();
        self.dirty_since = None;
    }

    pub(super) fn saved(&mut self) {
        self.started();
        self.first = false;
        self.failed = false;
    }

    pub(super) fn finish(&mut self, handle: Option<JoinHandle<std::result::Result<(), ()>>>) {
        let Some(handle) = handle else { return };
        // Any commits after started() must remain pending, even on success.
        if handle.join().unwrap_or(Err(())).is_err() {
            self.failed = true;
            self.last = Instant::now();
            self.changed();
        } else {
            self.first = false;
            self.failed = false;
        }
    }
}
