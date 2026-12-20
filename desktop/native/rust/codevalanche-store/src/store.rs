//! The store: open (check, recover, migrate), the single writer thread, and
//! the reader pool.

use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::backup::{backup_dir_for, list_backups, remove_stale_temporaries, take_backup};
use crate::error::{Result, StoreError};
use crate::fsutil::{now_ms, ProcessLock};
use crate::pre_migration::{self, MigrationHold, PreMigrationBackup};
use crate::schema::{migrate, migrate_through, pending_versions, user_version};

#[derive(Debug, Clone)]
pub struct StoreOptions {
    /// Take a backup when the newest one is older than this and something was
    /// written since. When only the startup copy exists, protect the first
    /// changes early. `None` disables automatic backups (explicit
    /// [`Store::backup_now`] still works).
    pub backup_interval: Option<Duration>,
    /// How many backups to keep. Older ones are rotated out.
    pub keep_backups: usize,
    /// When the main file is corrupt and no backup is usable: `false` (the
    /// default) refuses to open and moves nothing; `true` sets the corrupt file
    /// aside and starts an empty store.
    pub start_fresh_when_unrecoverable: bool,
    pub busy_timeout: Duration,
}

impl Default for StoreOptions {
    fn default() -> Self {
        StoreOptions {
            backup_interval: Some(Duration::from_secs(30 * 60)),
            keep_backups: 5,
            start_fresh_when_unrecoverable: false,
            busy_timeout: Duration::from_secs(5),
        }
    }
}

/// What happened while opening. Every field a person might be told about has a
/// stable code; nothing here is display text.
#[derive(Debug, Clone, Serialize)]
pub struct OpenReport {
    pub path: PathBuf,
    pub created: bool,
    pub schema_version_before: u32,
    pub schema_version: u32,
    pub migrations_applied: Vec<u32>,
    pub integrity: IntegrityStatus,
    pub recovery: Option<RecoveryReport>,
    pub backup_taken: Option<PathBuf>,
    pub stale_temporaries_removed: Vec<PathBuf>,
    /// The copy taken before a migration crossed a backup point (n10 A1a).
    pub pre_migration_backup: Option<PreMigrationBackup>,
    /// Set when that copy could not be made: the migrations past the point
    /// were not run and the store opened at its current version.
    pub migration_hold: Option<MigrationHold>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum IntegrityStatus {
    /// No file existed (or it was empty): nothing to check.
    New,
    Ok,
    Corrupt {
        detail: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryCode {
    RestoredFromBackup,
    StartedFresh,
}

impl RecoveryCode {
    pub fn message_key(self) -> &'static str {
        match self {
            RecoveryCode::RestoredFromBackup => "store.recovery.restored_from_backup",
            RecoveryCode::StartedFresh => "store.recovery.started_fresh",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RecoveryReport {
    pub code: RecoveryCode,
    /// Why the main file was rejected (technical detail, for diagnostics).
    pub reason: String,
    /// Where the corrupt files were moved. They are never deleted.
    pub quarantined: Vec<PathBuf>,
    pub restored_from: Option<PathBuf>,
    /// Newer backups that were checked and rejected, with the reason.
    pub rejected_backups: Vec<(PathBuf, String)>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Document {
    pub domain: String,
    pub key: String,
    pub kind: String,
    pub body: Value,
    pub revision: u64,
    pub updated_at_ms: i64,
}

impl Document {
    pub fn decode<T: serde::de::DeserializeOwned>(&self) -> Result<T> {
        Ok(T::deserialize(&self.body)?)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub seq: u64,
    pub stream: String,
    pub stream_seq: u64,
    pub kind: String,
    pub body: Value,
    pub recorded_at_ms: i64,
}

/// Health counters for diagnostics.
#[derive(Debug, Clone, Default, Serialize)]
pub struct StoreHealth {
    pub last_backup: Option<PathBuf>,
    pub last_backup_error: Option<String>,
}

// A job returns whether it committed changes, even when its caller has left.
type Job = Box<dyn FnOnce(&mut Connection) -> bool + Send>;

// Keep a finite queue for concurrent callers, which already wait for a reply.
const WRITER_QUEUE_CAPACITY: usize = 32;

enum Msg {
    Job(Job),
    Backup(SyncSender<Result<PathBuf>>),
    Shutdown,
}

struct Inner {
    path: PathBuf,
    options: StoreOptions,
    tx: SyncSender<Msg>,
    writer: Mutex<Option<JoinHandle<()>>>,
    readers: Mutex<Vec<Connection>>,
    health: Arc<Mutex<StoreHealth>>,
    _lock: ProcessLock,
}

impl Drop for Inner {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Shutdown);
        if let Some(h) = self.writer.lock().ok().and_then(|mut g| g.take()) {
            let _ = h.join();
        }
    }
}

/// The one database. Cheap to clone; all clones share one writer thread.
#[derive(Clone)]
pub struct Store {
    inner: Arc<Inner>,
}

impl Store {
    /// Opens (creating if needed) the store at `path`:
    /// 1. takes an OS lock so only one opener at a time owns the file;
    /// 2. runs `quick_check`; a corrupt file is moved aside (never deleted) and
    ///    the newest valid backup is restored;
    /// 3. switches to WAL + `synchronous=FULL` and applies pending migrations;
    /// 4. takes a backup if one is due, then starts the writer thread.
    pub fn open(path: impl AsRef<Path>, options: StoreOptions) -> Result<(Store, OpenReport)> {
        Self::open_observed(path.as_ref(), options, None, None)
    }

    /// Observes the checked, durable copy while the database still holds its
    /// pre-migration schema and this opener holds the database lock.
    pub fn open_with_pre_migration_observer(
        path: impl AsRef<Path>,
        options: StoreOptions,
        observe: impl Fn(&Path, &PreMigrationBackup),
    ) -> Result<(Store, OpenReport)> {
        Self::open_observed(path.as_ref(), options, None, Some(&observe))
    }

    /// Test seam (n10 A1-21): [`Store::open`] with an observer on the A1
    /// migration's steps (`schema::A1Observer`).
    #[cfg(test)]
    pub(crate) fn open_with_a1_observer(
        path: &Path,
        options: StoreOptions,
        observer: crate::schema::A1Observer<'_>,
    ) -> Result<(Store, OpenReport)> {
        Self::open_observed(path, options, Some(observer), None)
    }

    fn open_observed(
        path: &Path,
        options: StoreOptions,
        observer: Option<crate::schema::A1Observer<'_>>,
        pre_migration_observer: Option<&dyn Fn(&Path, &PreMigrationBackup)>,
    ) -> Result<(Store, OpenReport)> {
        let path = path.to_path_buf();
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(|e| StoreError::io("create dir", parent, e))?;
        }
        let lock = ProcessLock::acquire(&path)?;
        let stale_temporaries_removed = remove_stale_temporaries(&path);
        let crate::recovery::Prepared { existed, integrity, recovery } =
            crate::recovery::prepare(&path, &options)?;

        let mut conn = open_writer(&path, &options)?;
        let schema_version_before = user_version(&conn)?;
        // K12.2: no migration past a backup point without a checked copy.
        let mut pre_migration_backup = None;
        let mut migration_hold = None;
        let migrate_all = |conn: &mut Connection| match observer {
            None => migrate(conn),
            Some(observe) => crate::schema::migrate_through_with_a1_observer(conn, None, observe),
        };
        let migrations_applied = match pre_migration::due_point(&conn, existed)? {
            None => migrate_all(&mut conn)?,
            Some(point) => match pre_migration::take(&conn, &path, point) {
                Ok(copy) => {
                    if let Some(observe) = pre_migration_observer {
                        observe(&path, &copy);
                    }
                    pre_migration_backup = Some(copy);
                    migrate_all(&mut conn)?
                }
                Err(mut hold) => {
                    let applied = migrate_through(&mut conn, Some(point))?;
                    hold.held_versions = pending_versions(&conn)?;
                    hold.schema_version = user_version(&conn)?;
                    migration_hold = Some(hold);
                    applied
                }
            },
        };
        let schema_version = user_version(&conn)?;
        crate::recovery::record_generation(&path, &conn)?;

        let health = Arc::new(Mutex::new(StoreHealth::default()));
        let copies = list_backups(&path);
        let newest = copies.first();
        let mut backup_taken = None;
        let mut last_backup_at = Instant::now();
        if let Some(interval) = options.backup_interval {
            let age = newest
                .and_then(|p| fs::metadata(p).ok())
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.elapsed().ok());
            if age.is_none_or(|t| t >= interval) {
                match take_backup(&conn, &path, options.keep_backups) {
                    Ok(p) => {
                        health.lock().unwrap().last_backup = Some(p.clone());
                        backup_taken = Some(p);
                    }
                    Err(e) => health.lock().unwrap().last_backup_error = Some(e.to_string()),
                }
            } else if let Some(t) = age {
                last_backup_at = Instant::now().checked_sub(t).unwrap_or_else(Instant::now);
            }
        }

        let initial_copy = copies.len() + usize::from(backup_taken.is_some()) <= 1;
        let schedule = periodic::Schedule::new(options.backup_interval, last_backup_at, initial_copy);
        let (tx, rx) = mpsc::sync_channel(WRITER_QUEUE_CAPACITY);
        let writer_path = path.clone();
        let writer_options = options.clone();
        let writer_health = Arc::clone(&health);
        let handle = std::thread::Builder::new()
            .name("codevalanche-store-writer".into())
            .spawn(move || {
                writer_loop(
                    conn,
                    rx,
                    writer_path,
                    writer_options,
                    writer_health,
                    schedule,
                )
            })
            .map_err(|e| StoreError::io("spawn writer", &path, e))?;

        let report = OpenReport {
            path: path.clone(),
            created: !existed,
            schema_version_before,
            schema_version,
            migrations_applied,
            integrity,
            recovery,
            backup_taken,
            stale_temporaries_removed,
            pre_migration_backup,
            migration_hold,
        };
        let store = Store {
            inner: Arc::new(Inner {
                path,
                options,
                tx,
                writer: Mutex::new(Some(handle)),
                readers: Mutex::new(Vec::new()),
                health,
                _lock: lock,
            }),
        };
        Ok((store, report))
    }

    pub fn path(&self) -> &Path {
        &self.inner.path
    }

    pub fn backup_dir(&self) -> PathBuf {
        backup_dir_for(&self.inner.path)
    }

    pub fn health(&self) -> StoreHealth {
        self.inner.health.lock().unwrap().clone()
    }

    /// Runs `f` in one write transaction on the writer thread. `Ok` commits
    /// (durably: WAL + `synchronous=FULL`) before this returns; `Err` or a panic
    /// rolls everything back.
    pub fn write<R, F>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&WriteTxn<'_>) -> Result<R> + Send + 'static,
        R: Send + 'static,
    {
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<R>>(1);
        let job: Job = Box::new(move |conn: &mut Connection| {
            let changes = conn.total_changes();
            let outcome = catch_unwind(AssertUnwindSafe(|| -> Result<R> {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let r = f(&WriteTxn {
                    tx: &tx,
                    now: now_ms(),
                })?;
                tx.commit()?;
                Ok(r)
            }));
            let result = outcome.unwrap_or(Err(StoreError::WriterPanicked));
            let changed = result.is_ok() && conn.total_changes() != changes;
            let _ = reply_tx.send(result);
            changed
        });
        self.inner
            .tx
            .send(Msg::Job(job))
            .map_err(|_| StoreError::WriterGone)?;
        reply_rx.recv().map_err(|_| StoreError::WriterGone)?
    }

    /// Runs `f` against one consistent snapshot on a read-only connection.
    /// Readers never block the writer and never see uncommitted data.
    pub fn read<R>(&self, f: impl FnOnce(&ReadView<'_>) -> Result<R>) -> Result<R> {
        let pooled = self.inner.readers.lock().unwrap().pop();
        let mut conn = match pooled {
            Some(c) => c,
            None => {
                let c = Connection::open_with_flags(
                    &self.inner.path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?;
                c.busy_timeout(self.inner.options.busy_timeout)?;
                c
            }
        };
        let result = {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
            let r = f(&ReadView { conn: &tx });
            drop(tx);
            r
        };
        self.inner.readers.lock().unwrap().push(conn);
        result
    }

    /// Takes a backup now (on the writer thread, between transactions).
    pub fn backup_now(&self) -> Result<PathBuf> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.inner
            .tx
            .send(Msg::Backup(reply_tx))
            .map_err(|_| StoreError::WriterGone)?;
        reply_rx.recv().map_err(|_| StoreError::WriterGone)?
    }

    /// Full `PRAGMA integrity_check` (slower than the `quick_check` done at
    /// open). Returns the problems found; empty means healthy.
    pub fn integrity_check(&self) -> Result<Vec<String>> {
        self.read(|v| {
            let rows: Vec<String> = v
                .conn
                .prepare("PRAGMA integrity_check")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(if rows.len() == 1 && rows[0] == "ok" {
                Vec::new()
            } else {
                rows
            })
        })
    }

    // Convenience wrappers: one write transaction each.

    pub fn put_document<T: Serialize + ?Sized>(
        &self,
        domain: &str,
        key: &str,
        kind: &str,
        body: &T,
    ) -> Result<u64> {
        let (d, k, kd, b) = (
            domain.to_owned(),
            key.to_owned(),
            kind.to_owned(),
            serde_json::to_string(body)?,
        );
        self.write(move |w| w.put_document_json(&d, &k, &kd, &b, Expect::Any))
    }

    pub fn get_document(&self, domain: &str, key: &str) -> Result<Option<Document>> {
        self.read(|v| v.get_document(domain, key))
    }

    pub fn append_event<T: Serialize + ?Sized>(
        &self,
        stream: &str,
        kind: &str,
        body: &T,
    ) -> Result<Event> {
        let (s, k, b) = (
            stream.to_owned(),
            kind.to_owned(),
            serde_json::to_string(body)?,
        );
        self.write(move |w| w.append_event_json(&s, &k, &b))
    }
}

fn open_writer(path: &Path, options: &StoreOptions) -> Result<Connection> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(options.busy_timeout)?;
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(StoreError::InvalidInput(format!(
            "journal_mode is {mode}, expected wal"
        )));
    }
    // FULL: every commit fsyncs the WAL, so a committed write survives power
    // loss too, not only a process kill.
    conn.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")?;
    Ok(conn)
}

pub(crate) const RESTORE_TMP: &str = ".restore-tmp";

fn writer_loop(
    mut conn: Connection,
    rx: mpsc::Receiver<Msg>,
    path: PathBuf,
    options: StoreOptions,
    health: Arc<Mutex<StoreHealth>>,
    mut schedule: periodic::Schedule,
) {
    let mut periodic = None;
    loop {
        match rx.recv_timeout(schedule.wait(periodic.is_some())) {
            Ok(Msg::Job(job)) => {
                if job(&mut conn) {
                    schedule.changed();
                }
            }
            Ok(Msg::Backup(reply)) => {
                // Publication order must match snapshot order.
                schedule.finish(periodic.take());
                let r = take_backup(&conn, &path, options.keep_backups);
                if r.is_ok() {
                    schedule.saved();
                }
                record_backup(&r, &health);
                let _ = reply.send(r);
            }
            Ok(Msg::Shutdown) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }
        if periodic.as_ref().is_some_and(JoinHandle::is_finished) {
            schedule.finish(periodic.take());
        }
        if periodic.is_none() && schedule.due() {
            schedule.started();
            periodic = Some(spawn_periodic_backup(&path, &options, &health));
        }
    }
    schedule.finish(periodic);
    if schedule.pending_initial() {
        // A short first session can close before the background copy starts.
        // No more writes can race this final snapshot.
        let result = take_backup(&conn, &path, options.keep_backups);
        record_backup(&result, &health);
    }
    // Fold the WAL back into the main file on a clean close.
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
}

#[path = "store_periodic_backup.rs"]
mod periodic;
use periodic::spawn_periodic_backup;

fn record_backup(r: &Result<PathBuf>, health: &Mutex<StoreHealth>) {
    let mut h = health.lock().unwrap();
    match r {
        Ok(p) => {
            h.last_backup = Some(p.clone());
            h.last_backup_error = None;
        }
        Err(e) => h.last_backup_error = Some(e.to_string()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Expect {
    /// Write whatever is there.
    Any,
    /// The document must not exist yet.
    Absent,
    /// The document must be at exactly this revision.
    Revision(u64),
}

/// A write transaction. Everything done through one `WriteTxn` commits or
/// rolls back together.
pub struct WriteTxn<'a> {
    tx: &'a Transaction<'a>,
    now: i64,
}

impl WriteTxn<'_> {
    /// The raw connection, for later lots that add their own tables through a
    /// migration. Statements run inside this same transaction.
    pub fn connection(&self) -> &Connection {
        self.tx
    }

    pub fn now_ms(&self) -> i64 {
        self.now
    }

    pub fn put_document<T: Serialize + ?Sized>(
        &self,
        domain: &str,
        key: &str,
        kind: &str,
        body: &T,
        expect: Expect,
    ) -> Result<u64> {
        self.put_document_json(domain, key, kind, &serde_json::to_string(body)?, expect)
    }

    /// Upserts a document whose body is already JSON text. Returns the new revision.
    pub fn put_document_json(
        &self,
        domain: &str,
        key: &str,
        kind: &str,
        body_json: &str,
        expect: Expect,
    ) -> Result<u64> {
        let found = self.revision(domain, key)?;
        let ok = match expect {
            Expect::Any => true,
            Expect::Absent => found.is_none(),
            Expect::Revision(r) => found == Some(r),
        };
        if !ok {
            return Err(StoreError::Conflict {
                domain: domain.into(),
                key: key.into(),
                expected: match expect {
                    Expect::Revision(r) => Some(r),
                    _ => None,
                },
                found,
            });
        }
        let revision = found.unwrap_or(0) + 1;
        self.tx.execute(
            "INSERT INTO documents (domain, key, kind, body, revision, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (domain, key) DO UPDATE SET
               kind = excluded.kind, body = excluded.body,
               revision = excluded.revision, updated_at_ms = excluded.updated_at_ms",
            rusqlite::params![domain, key, kind, body_json, revision as i64, self.now],
        )?;
        Ok(revision)
    }

    pub fn delete_document(&self, domain: &str, key: &str) -> Result<bool> {
        Ok(self.tx.execute(
            "DELETE FROM documents WHERE domain = ?1 AND key = ?2",
            rusqlite::params![domain, key],
        )? > 0)
    }

    pub fn get_document(&self, domain: &str, key: &str) -> Result<Option<Document>> {
        get_document(self.tx, domain, key)
    }

    fn revision(&self, domain: &str, key: &str) -> Result<Option<u64>> {
        Ok(self
            .tx
            .query_row(
                "SELECT revision FROM documents WHERE domain = ?1 AND key = ?2",
                rusqlite::params![domain, key],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .map(|r| r as u64))
    }

    pub fn append_event<T: Serialize + ?Sized>(
        &self,
        stream: &str,
        kind: &str,
        body: &T,
    ) -> Result<Event> {
        self.append_event_json(stream, kind, &serde_json::to_string(body)?)
    }

    /// Appends one event whose body is already JSON text; it gets the next
    /// `stream_seq` of its stream and the next global `seq`.
    pub fn append_event_json(&self, stream: &str, kind: &str, body_json: &str) -> Result<Event> {
        let next: i64 = self.tx.query_row(
            "SELECT COALESCE(MAX(stream_seq), 0) + 1 FROM events WHERE stream = ?1",
            [stream],
            |r| r.get(0),
        )?;
        self.tx.execute(
            "INSERT INTO events (stream, stream_seq, kind, body, recorded_at_ms) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![stream, next, kind, body_json, self.now],
        )?;
        Ok(Event {
            seq: self.tx.last_insert_rowid() as u64,
            stream: stream.into(),
            stream_seq: next as u64,
            kind: kind.into(),
            body: serde_json::from_str(body_json)?,
            recorded_at_ms: self.now,
        })
    }
}

/// A consistent read-only snapshot.
pub struct ReadView<'a> {
    conn: &'a Connection,
}

impl ReadView<'_> {
    /// The raw read-only connection (same snapshot).
    pub fn connection(&self) -> &Connection {
        self.conn
    }

    pub fn get_document(&self, domain: &str, key: &str) -> Result<Option<Document>> {
        get_document(self.conn, domain, key)
    }

    pub fn list_documents(&self, domain: &str) -> Result<Vec<Document>> {
        let mut stmt = self.conn.prepare(
            "SELECT domain, key, kind, body, revision, updated_at_ms FROM documents WHERE domain = ?1 ORDER BY key",
        )?;
        let rows = stmt.query_map([domain], row_to_document)?;
        collect_json(rows)
    }

    /// Events of `stream` with `stream_seq > after`, oldest first.
    pub fn events(&self, stream: &str, after: u64, limit: usize) -> Result<Vec<Event>> {
        let mut stmt = self.conn.prepare(
            "SELECT seq, stream, stream_seq, kind, body, recorded_at_ms FROM events
             WHERE stream = ?1 AND stream_seq > ?2 ORDER BY stream_seq LIMIT ?3",
        )?;
        let rows = stmt.query_map(
            rusqlite::params![stream, after as i64, limit as i64],
            row_to_event,
        )?;
        collect_json(rows)
    }

    /// Events of every stream with global `seq > after`, oldest first.
    pub fn events_after(&self, after: u64, limit: usize) -> Result<Vec<Event>> {
        let mut stmt = self.conn.prepare(
            "SELECT seq, stream, stream_seq, kind, body, recorded_at_ms FROM events
             WHERE seq > ?1 ORDER BY seq LIMIT ?2",
        )?;
        let rows = stmt.query_map(rusqlite::params![after as i64, limit as i64], row_to_event)?;
        collect_json(rows)
    }

    pub fn last_stream_seq(&self, stream: &str) -> Result<u64> {
        let v: i64 = self.conn.query_row(
            "SELECT COALESCE(MAX(stream_seq), 0) FROM events WHERE stream = ?1",
            [stream],
            |r| r.get(0),
        )?;
        Ok(v as u64)
    }

    pub fn count_events(&self, stream: &str) -> Result<u64> {
        let v: i64 = self.conn.query_row(
            "SELECT count(*) FROM events WHERE stream = ?1",
            [stream],
            |r| r.get(0),
        )?;
        Ok(v as u64)
    }
}

fn get_document(conn: &Connection, domain: &str, key: &str) -> Result<Option<Document>> {
    let row = conn
        .query_row(
            "SELECT domain, key, kind, body, revision, updated_at_ms FROM documents WHERE domain = ?1 AND key = ?2",
            rusqlite::params![domain, key],
            row_to_document,
        )
        .optional()?;
    row.map(finish).transpose()
}

type Raw<T> = (T, String);

fn row_to_document(r: &rusqlite::Row<'_>) -> rusqlite::Result<Raw<Document>> {
    Ok((
        Document {
            domain: r.get(0)?,
            key: r.get(1)?,
            kind: r.get(2)?,
            body: Value::Null,
            revision: r.get::<_, i64>(4)? as u64,
            updated_at_ms: r.get(5)?,
        },
        r.get(3)?,
    ))
}

fn row_to_event(r: &rusqlite::Row<'_>) -> rusqlite::Result<Raw<Event>> {
    Ok((
        Event {
            seq: r.get::<_, i64>(0)? as u64,
            stream: r.get(1)?,
            stream_seq: r.get::<_, i64>(2)? as u64,
            kind: r.get(3)?,
            body: Value::Null,
            recorded_at_ms: r.get(5)?,
        },
        r.get(4)?,
    ))
}

trait WithBody {
    fn set_body(&mut self, v: Value);
}
impl WithBody for Document {
    fn set_body(&mut self, v: Value) {
        self.body = v;
    }
}
impl WithBody for Event {
    fn set_body(&mut self, v: Value) {
        self.body = v;
    }
}

fn finish<T: WithBody>((mut item, json): Raw<T>) -> Result<T> {
    item.set_body(serde_json::from_str(&json)?);
    Ok(item)
}

fn collect_json<T: WithBody>(
    rows: impl Iterator<Item = rusqlite::Result<Raw<T>>>,
) -> Result<Vec<T>> {
    rows.map(|r| finish(r?)).collect()
}

#[cfg(test)]
#[path = "store_recovery_tests.rs"]
mod recovery_tests;

#[cfg(test)]
#[path = "store_writer_queue_tests.rs"]
mod writer_queue_tests;
