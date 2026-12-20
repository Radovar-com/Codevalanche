#![cfg(unix)]

use codevalanche_automation_delivery::AuthorityStore;
use std::fs::{self, OpenOptions};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct LockedStore {
    root: PathBuf,
    child: Child,
}

impl LockedStore {
    fn start() -> Self {
        let root = std::env::temp_dir().join(format!(
            "automation-lock-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let store = AuthorityStore::open(&root).unwrap();
        store.transact(|_| Ok(())).unwrap();
        let child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "lock_holder", "--nocapture"])
            .env("AUTOMATION_LOCK_TEST_ROOT", &root)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut locked = Self { root, child };
        let deadline = Instant::now() + Duration::from_secs(10);
        while !locked.root.join("ready").exists() {
            assert!(
                locked.child.try_wait().unwrap().is_none(),
                "holder exited early"
            );
            assert!(Instant::now() < deadline, "holder did not acquire lock");
            std::thread::sleep(Duration::from_millis(10));
        }
        locked
    }
}

impl Drop for LockedStore {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn lock_holder() {
    let Some(root) = std::env::var_os("AUTOMATION_LOCK_TEST_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    AuthorityStore::open(&root)
        .unwrap()
        .transact::<()>(|_| {
            fs::write(root.join("ready"), b"locked").unwrap();
            loop {
                std::thread::park();
            }
        })
        .unwrap();
}

#[test]
fn a_killed_writer_does_not_strand_the_store_lock() {
    let mut locked = LockedStore::start();
    let original = fs::read(locked.root.join("authority-v1.json")).unwrap();
    locked.child.kill().unwrap();
    locked.child.wait().unwrap();
    let store = AuthorityStore::open(&locked.root).unwrap();
    assert!(
        store.read().is_ok(),
        "a dead writer must not require manual lock deletion"
    );
    store.transact(|_| Ok(())).unwrap();
    assert_eq!(
        fs::read(locked.root.join("authority-v1.json")).unwrap(),
        original
    );
}

#[test]
fn a_live_writer_remains_exclusive() {
    let locked = LockedStore::start();
    let store = AuthorityStore::open(&locked.root).unwrap();
    let legacy_attempt = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(locked.root.join("authority-v1.exclusive"));
    assert_eq!(
        legacy_attempt.unwrap_err().kind(),
        std::io::ErrorKind::AlreadyExists
    );
    let error = store
        .transact(|_| Ok(()))
        .expect_err("a live writer owns the lock");
    assert_eq!(error.code(), "lock_timeout");
}

#[test]
fn a_legacy_writer_remains_exclusive_until_it_releases_its_marker() {
    let root = std::env::temp_dir().join(format!(
        "automation-legacy-lock-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let store = AuthorityStore::open(&root).unwrap();
    store.transact(|_| Ok(())).unwrap();
    let marker = root.join("authority-v1.exclusive");
    let legacy = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&marker)
        .unwrap();
    let result = store.transact(|_| Ok(()));
    drop(legacy);
    fs::remove_file(&marker).unwrap();
    let resumed = store.transact(|_| Ok(()));
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(result.unwrap_err().code(), "lock_timeout");
    resumed.unwrap();
}
