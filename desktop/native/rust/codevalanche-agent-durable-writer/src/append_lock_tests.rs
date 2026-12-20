use super::{Lock, Result};
use codevalanche_fs_journal::io_scope::{Observer, Scope};
use std::{
    fs,
    io::{self, BufRead, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

const CHILD_PATH: &str = "FN3_APPEND_LOCK_CRASH_CHILD_PATH";
const CHILD_BOUNDARY: &str = "FN3_APPEND_LOCK_CRASH_CHILD_BOUNDARY";
const CHILD_READY: &str = "FN3_APPEND_LOCK_BOUNDARY_REACHED";
const WAIT: Duration = Duration::from_secs(10);

struct BeforePublish<F> {
    target: PathBuf,
    pause: F,
}

impl<F: Fn(&Path) + Send + Sync> Observer for BeforePublish<F> {
    fn transfer(
        &self,
        _: &str,
        _: &Path,
        _: u64,
        _: bool,
        requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        operation(requested)
    }

    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}

    fn stage(&self, temporary: &Path, target: &Path) {
        if target == self.target {
            (self.pause)(temporary);
        }
    }
}

fn take_at_publication(
    path: PathBuf,
    pause: impl Fn(&Path) + Send + Sync + 'static,
) -> Result<Lock> {
    let observer = BeforePublish { target: path.clone(), pause };
    let scope = Scope::new(Arc::new(observer), "append-lock-publication");
    Scope::run(Some(scope), || Lock::take_for_append(path))
}

#[test]
fn owner_release_before_token_read_is_still_contention() {
    fn release(path: &Path, bytes: &[u8], publish: fn(&Path, &[u8]) -> Result<()>) -> Result<()> {
        let owner = Lock::take(path.to_owned()).unwrap();
        let token = fs::read(path).unwrap();
        let conflict = publish(path, bytes);
        assert!(conflict.is_err());
        assert_eq!(fs::read(path).unwrap(), token);
        drop(owner);
        assert!(!path.try_exists().unwrap());
        conflict
    }

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("initialize.lock");
    for staged in [false, true] {
        let result = if staged {
            Lock::take_with(path.clone(), |p, b| release(p, b, super::publish_append_lock))
        } else {
            Lock::take_with(path.clone(), |p, b| release(p, b, super::publish_lock))
        };
        assert!(matches!(result, Err(error) if error == "journal_lock_held"));
        assert!(!path.try_exists().unwrap());
        let next = Lock::take(path.clone()).unwrap();
        assert!(path.is_file());
        drop(next);
    }
}

#[test]
fn lock_contention_does_not_replace_other_refusals() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("initialize.lock");
    // A denial at a name that is gone (or still being deleted) is contention.
    for code in [80, 183, 5, 303] {
        assert_eq!(super::lock_publish_error(&path, io::Error::from_raw_os_error(code)), "journal_lock_held");
    }
    for code in [2, 32, 112] {
        let error = io::Error::from_raw_os_error(code);
        assert_eq!(super::lock_publish_error(&path, error), io::Error::from_raw_os_error(code).to_string());
    }
    fs::write(&path, b"existing").unwrap();
    // A denial while the name still answers a stat is not contention.
    for code in [5, 303] {
        let error = io::Error::from_raw_os_error(code);
        assert_eq!(super::lock_publish_error(&path, error), io::Error::from_raw_os_error(code).to_string());
    }
    assert_ne!(super::exclusive(&path, b"replacement").unwrap_err(), "journal_lock_held");
    fs::hard_link(&path, dir.path().join("alias")).unwrap();
    assert_eq!(Lock::take(path.clone()).err().unwrap(), "journal_hard_link_refused");
    assert_eq!(Lock::take_for_append(path.clone()).err().unwrap(), "journal_hard_link_refused");
    assert_eq!(fs::read(&path).unwrap(), b"existing");
}

#[test]
fn a_suspended_append_lock_publisher_cannot_replace_the_winner() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("events.append.lock");
    let (ready, staged) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    let worker_path = path.clone();
    let worker = thread::spawn(move || {
        let wait = Mutex::new(wait);
        take_at_publication(worker_path, move |temporary| {
            ready.send(temporary.to_owned()).unwrap();
            wait.lock().unwrap().recv_timeout(WAIT).unwrap();
        })
    });

    let temporary = staged.recv_timeout(WAIT).unwrap();
    assert!(fs::read_to_string(&temporary).unwrap().ends_with('\n'));
    assert!(!path.try_exists().unwrap());
    let winner = Lock::take(path.clone()).unwrap();
    let winner_token = fs::read(&path).unwrap();
    resume.send(()).unwrap();
    assert!(matches!(worker.join().unwrap(), Err(error) if error == "journal_lock_held"));
    assert_eq!(fs::read(&path).unwrap(), winner_token);
    assert!(!temporary.try_exists().unwrap());
    drop(winner);
    assert!(!path.try_exists().unwrap());
}

#[test]
fn append_lock_crash_child() {
    let Some(path) = std::env::var_os(CHILD_PATH).map(PathBuf::from) else { return };
    let park = || {
        let mut output = io::stdout().lock();
        writeln!(output, "{CHILD_READY}").unwrap();
        output.flush().unwrap();
        drop(output);
        loop { thread::park(); }
    };
    match std::env::var(CHILD_BOUNDARY).unwrap().as_str() {
        "before" => {
            let _guard = take_at_publication(path, move |_| park()).unwrap();
        }
        "after" => {
            let _guard = Lock::take_for_append(path).unwrap();
            park();
        }
        _ => panic!("unknown append lock publication boundary"),
    }
}

fn kill_at_publication_boundary(path: &Path, boundary: &str) -> u32 {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "disk::append_lock_tests::append_lock_crash_child", "--nocapture"])
        .env(CHILD_PATH, path)
        .env(CHILD_BOUNDARY, boundary)
        .stdout(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .unwrap();
    let pid = child.id();
    let stdout = child.stdout.take().unwrap();
    let (ready, observed) = mpsc::channel();
    let reader = thread::spawn(move || {
        for line in io::BufReader::new(stdout).lines().map_while(std::result::Result::ok) {
            if line.contains(CHILD_READY) {
                let _ = ready.send(());
            }
        }
    });
    let reached = observed.recv_timeout(WAIT);
    let killed = child.kill();
    let status = child.wait().unwrap();
    reader.join().unwrap();
    reached.unwrap();
    killed.unwrap();
    assert!(!status.success());
    pid
}

#[test]
fn a_crash_leaves_either_no_canonical_lock_or_a_complete_owner_token() {
    let before = tempfile::tempdir().unwrap();
    let path = before.path().join("events.append.lock");
    kill_at_publication_boundary(&path, "before");
    assert!(!path.try_exists().unwrap());
    assert_eq!(fs::read_dir(before.path()).unwrap().count(), 1);
    drop(Lock::take_for_append(path).unwrap());

    let after = tempfile::tempdir().unwrap();
    let path = after.path().join("run_fixture.lease.json.lock");
    let owner = kill_at_publication_boundary(&path, "after");
    let token = fs::read_to_string(&path).unwrap();
    assert!(token.starts_with(&format!("{owner}:")));
    assert!(token.ends_with('\n'));
    assert_eq!(token.trim_end().split(':').count(), 4);
    assert_eq!(fs::read_dir(after.path()).unwrap().count(), 1);
    let successor = Lock::take_for_append(path.clone()).unwrap();
    assert!(fs::read_to_string(&path).unwrap().starts_with(&format!("{}:", std::process::id())));
    drop(successor);
    assert!(!path.try_exists().unwrap());
}

#[test]
fn a_stale_empty_lock_left_by_power_loss_is_recovered_while_fresh_empty_stays_held() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.append.lock");
    fs::write(&path, b"").unwrap();
    // Fresh 0-byte lock stays held so an in-flight writer is never preempted.
    assert!(matches!(Lock::take_for_append(path.clone()), Err(e) if e == "journal_lock_held"));

    // Once aged past 5s (e.g. after a power cut), it is safely recovered.
    let stale = std::time::SystemTime::now() - Duration::from_secs(10);
    fs::OpenOptions::new().write(true).open(&path).unwrap().set_modified(stale).unwrap();
    let guard = Lock::take_for_append(path.clone()).unwrap();
    assert!(fs::read_to_string(&path).unwrap().starts_with(&format!("{}:", std::process::id())));
    drop(guard);
    assert!(!path.try_exists().unwrap());
}

struct Operations(Mutex<Vec<&'static str>>);
impl Observer for Operations {
    fn transfer(
        &self,
        _: &str,
        _: &Path,
        _: u64,
        _: bool,
        requested: usize,
        operation: &mut dyn FnMut(usize) -> io::Result<usize>,
    ) -> io::Result<usize> {
        operation(requested)
    }
    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, name: &'static str) {
        self.0.lock().unwrap().push(name);
    }
}

/// Audit 1.1.85.2 #1: the owner removes the lock while another handle (a
/// scanner, a peer's token read) still holds it. Windows then refuses stat,
/// the link-count open and CREATE_NEW with code 5 until that handle closes.
/// That window is contention, which `take_lock` retries within its deadline.
#[test]
fn a_lock_name_pending_deletion_is_contention_not_a_raw_denial() {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    const DELETE: u32 = 0x0001_0000;
    const GENERIC_READ: u32 = 0x8000_0000;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("initialize.lock");
    let takes: [fn(PathBuf) -> Result<Lock>; 2] = [Lock::take, Lock::take_for_append];
    for take in takes {
        fs::write(&path, format!("{}:0:owner:\n", std::process::id())).unwrap();
        let holder = fs::OpenOptions::new()
            .access_mode(DELETE | GENERIC_READ)
            .share_mode(7)
            .open(&path)
            .unwrap();
        let info = FILE_DISPOSITION_INFO { DeleteFile: true };
        // SAFETY: holder is a live handle opened with DELETE access; info outlives the call.
        let marked = unsafe {
            SetFileInformationByHandle(
                holder.as_raw_handle() as _,
                FileDispositionInfo,
                &info as *const FILE_DISPOSITION_INFO as *const _,
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };
        assert_ne!(marked, 0);
        // The name still answers a stat; every open of it is refused.
        assert!(fs::symlink_metadata(&path).unwrap().is_file());
        assert_eq!(fs::File::open(&path).unwrap_err().raw_os_error(), Some(5));

        let seen = Arc::new(Operations(Mutex::new(Vec::new())));
        let scope = Scope::new(seen.clone(), "pending-delete");
        let result = Scope::run(Some(scope), || take(path.clone()));
        assert_eq!(result.err().unwrap(), "journal_lock_held");
        assert!(seen.0.lock().unwrap().contains(&"lock_leaf_denied_5"));

        drop(holder);
        assert!(!path.try_exists().unwrap());
        let next = take(path.clone()).unwrap();
        assert!(path.is_file());
        drop(next);
        assert!(!path.try_exists().unwrap());
    }
}
