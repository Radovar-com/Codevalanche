use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
use codevalanche_fs_atomic::io_scope::{Observer, Scope};
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc},
};

const START: &str = "2026-10-28T15:00:00.000Z";
const BEAT: &str = "2026-10-28T15:00:00.500Z";

#[derive(Clone, Copy)]
enum Fault {
    Contended,
    PublishLock,
    ReadLease,
    WriteLease,
    ReleaseLock,
}

struct FailOnce {
    fault: Fault,
    lease: PathBuf,
    fired: AtomicBool,
}

impl Observer for FailOnce {
    fn transfer(
        &self,
        _: &str,
        path: &Path,
        _: u64,
        write: bool,
        requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        let lock = self.lease.with_extension("json.lock");
        let matches = match self.fault {
            Fault::Contended => !write && path == lock,
            Fault::PublishLock => write && (path == lock || path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(".lock-publish-"))),
            Fault::ReadLease => !write && path == self.lease,
            // write_atomic uses AtomicWrite::begin, which tracks transfers but
            // does not announce a stage. Only this lease is written in scope.
            Fault::WriteLease => write && path.parent() == self.lease.parent()
                && path.file_name().is_some_and(|name| name.to_string_lossy()
                    .starts_with(codevalanche_fs_atomic::atomic::DEFAULT_TEMP_PREFIX)),
            Fault::ReleaseLock => !write && path == lock,
        };
        if matches && !self.fired.swap(true, Ordering::SeqCst) {
            if matches!(self.fault, Fault::Contended) {
                // The lock was opened for reading. Its owner leaves while
                // that handle is live, before the next exclusive create.
                fs::rename(path, path.with_extension("released"))?;
                return operation(requested);
            }
            return Err(io::ErrorKind::WouldBlock.into());
        }
        operation(requested)
    }

    fn stage(&self, _: &Path, _: &Path) {}

    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
}

fn check_heartbeat(fault: Fault) {
    let dir = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(dir.path()).unwrap();
    let original = leases.claim("run_test", "owner", "runtime", START).unwrap();
    let path = leases.path("run_test").unwrap();
    if matches!(fault, Fault::Contended) {
        fs::write(path.with_extension("json.lock"), "busy").unwrap();
    }
    let observer = Arc::new(FailOnce {
        fault,
        lease: path.clone(),
        fired: AtomicBool::new(false),
    });
    let scope = Scope::new(observer.clone(), "heartbeat");
    let result = Scope::run(Some(scope), || leases.refresh(&original, BEAT));
    assert!(observer.fired.load(Ordering::SeqCst));
    assert_eq!(result, Ok("refreshed"));
    let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["token"], original["token"]);
    assert_eq!(saved["heartbeatAt"], BEAT);
    assert_eq!(saved["expiresAt"], "2026-10-28T15:00:02.500Z");
    assert!(!path.with_extension("json.lock").try_exists().unwrap());
    assert_eq!(leases.refresh(&original, "2026-10-28T15:00:01.000Z"), Ok("refreshed"));
}

#[test]
fn a_transient_lock_does_not_end_the_turn() {
    check_heartbeat(Fault::Contended);
}

#[test]
fn a_failed_lock_write_is_retried() {
    check_heartbeat(Fault::PublishLock);
}

#[test]
fn a_transient_lease_read_preserves_the_owner() {
    check_heartbeat(Fault::ReadLease);
}

#[test]
fn a_failed_snapshot_write_is_retried() {
    check_heartbeat(Fault::WriteLease);
}

#[test]
fn a_transient_lock_read_on_release_is_retried() {
    check_heartbeat(Fault::ReleaseLock);
}

#[test]
fn a_replaced_lease_is_never_refreshed() {
    let dir = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(dir.path()).unwrap();
    let first = leases.claim("run_test", "first", "runtime", START).unwrap();
    leases.release(&first).unwrap();
    assert_eq!(leases.refresh(&first, BEAT), Ok("missing"));
    let next = leases.claim("run_test", "next", "runtime", BEAT).unwrap();
    assert_eq!(leases.refresh(&first, BEAT), Ok("superseded"));
    let saved: Value = serde_json::from_slice(&fs::read(leases.path("run_test").unwrap()).unwrap()).unwrap();
    assert_eq!(saved, next);
}

#[test]
fn a_busy_lock_is_never_taken_from_its_owner() {
    let dir = tempfile::tempdir().unwrap();
    let leases = WorkerLeases::current(dir.path()).unwrap();
    let first = leases.claim("run_test", "owner", "runtime", START).unwrap();
    let path = leases.path("run_test").unwrap();
    let lock = path.with_extension("json.lock");
    fs::write(&lock, "busy").unwrap();
    assert_eq!(leases.refresh(&first, BEAT), Err("run_worker_lease_lock_held".into()));
    assert_eq!(fs::read_to_string(lock).unwrap(), "busy");
    let saved: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved, first);
}
