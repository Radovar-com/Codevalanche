//! Linux custody when the keyring hangs, is missing, or is locked and waits
//! for the person: a clear refusal in time, and no key or secret written
//! anywhere else, not even by an unlock that lands too late.
use super::*;
use std::sync::atomic::AtomicBool;
use std::sync::Condvar;
use std::time::Instant;

/// Serializes the tests that share the process-wide round counts.
static SERIAL: Mutex<()> = Mutex::new(());

const QUICK: Timeouts = Timeouts { service: Duration::from_millis(300), unlock: Duration::from_secs(10) };

/// A gate a fake keyring call waits behind until the test opens it.
struct Gate(Mutex<bool>, Condvar);
impl Gate {
    const fn new() -> Self {
        Self(Mutex::new(false), Condvar::new())
    }
    fn close(&self) {
        *self.0.lock().unwrap() = false;
    }
    fn open(&self) {
        *self.0.lock().unwrap() = true;
        self.1.notify_all();
    }
    fn pass(&self) {
        let mut open = self.0.lock().unwrap();
        while !*open {
            open = self.1.wait(open).unwrap();
        }
    }
}

/// The key the fake keyring holds; `add` is the only way in.
static STORED: Mutex<Option<String>> = Mutex::new(None);
static CANCELLED: AtomicBool = AtomicBool::new(false);
static ANSWER: Gate = Gate::new();
static UNLOCK: Gate = Gate::new();
/// What the person does in the prompt once `UNLOCK` opens.
static UNLOCKS: AtomicBool = AtomicBool::new(true);
/// Whether the person has a keyring at all.
static EXISTS: AtomicBool = AtomicBool::new(true);

fn reset() {
    *STORED.lock().unwrap() = None;
    CANCELLED.store(false, Ordering::SeqCst);
    ANSWER.open();
    UNLOCK.open();
    UNLOCKS.store(true, Ordering::SeqCst);
    EXISTS.store(true, Ordering::SeqCst);
}

fn settle() {
    let deadline = Instant::now() + Duration::from_secs(5);
    while STUCK_ROUNDS.load(Ordering::Acquire) > 0 {
        assert!(Instant::now() < deadline, "the given-up round never ended");
        std::thread::yield_now();
    }
}

/// A Secret Service: answers once `ANSWER` opens, locked or not.
struct Fake {
    locked: bool,
}
impl Keyring for Fake {
    fn exists(&self) -> Result<bool, String> {
        Ok(EXISTS.load(Ordering::SeqCst))
    }
    fn locked(&self) -> Result<bool, String> {
        ANSWER.pass();
        Ok(self.locked)
    }
    fn unlock(&self) -> Result<bool, String> {
        UNLOCK.pass();
        Ok(UNLOCKS.load(Ordering::SeqCst))
    }
    fn canceller(&self) -> Canceller {
        // Records the cancel; the fake's prompt does not close by itself, as
        // when the person has already typed the password.
        Box::new(|| CANCELLED.store(true, Ordering::SeqCst))
    }
    fn find(&self, _: &CStr) -> Result<Option<String>, String> {
        Ok(STORED.lock().unwrap().clone())
    }
    fn add(&self, _: &CStr, password: &CStr) -> Result<(), String> {
        *STORED.lock().unwrap() = Some(password.to_str().unwrap().to_owned());
        Ok(())
    }
}
fn unlocked() -> Result<Fake, String> {
    Ok(Fake { locked: false })
}
fn locked() -> Result<Fake, String> {
    Ok(Fake { locked: true })
}
fn no_keyring() -> Result<Fake, String> {
    Err("secret_custody_service_unavailable".into())
}

/// A fresh directory of its own, removed when dropped.
struct Scratch(std::path::PathBuf);
impl Scratch {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("custody-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn profile(&self) -> std::path::PathBuf {
        self.0.join("profile")
    }
    /// Every file other than the creation lock (which holds no key).
    fn written(&self) -> Vec<std::path::PathBuf> {
        let mut found = Vec::new();
        let mut pending = vec![self.0.clone()];
        while let Some(dir) = pending.pop() {
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    pending.push(path);
                } else if path.file_name() != Some(".secret-custody.lock".as_ref()) {
                    found.push(path);
                }
            }
        }
        found
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 23 Dec 2026: a first start on a desktop without a keyring opened "Choose
/// password for new keyring" over the welcome screen, before any click.
#[test]
fn a_read_never_asks_the_person_to_create_a_keyring_but_a_save_does() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("no-collection");
    EXISTS.store(false, Ordering::SeqCst);
    // The prompt nobody answers: a read that asked would wait behind it.
    UNLOCK.close();
    let read = master_key_with(&root.profile(), false, locked, Timeouts { unlock: Duration::from_millis(300), ..QUICK });
    UNLOCK.open();
    settle();
    assert_eq!(read, Err("secret_custody_key_unavailable".into()));
    assert!(master_key_with(&root.profile(), true, locked, QUICK).is_ok());
}

/// A keyring left locked by an automatic login: a guest has nothing in it.
#[test]
fn a_read_asks_to_unlock_the_keyring_only_for_a_profile_that_made_a_key() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("guest");
    std::fs::create_dir_all(root.profile()).unwrap();
    UNLOCK.close();
    let guest = master_key_with(&root.profile(), false, locked, Timeouts { unlock: Duration::from_millis(300), ..QUICK });
    UNLOCK.open();
    settle();
    assert_eq!(guest, Err("secret_custody_key_unavailable".into()));
    let key = master_key_with(&root.profile(), true, locked, QUICK).unwrap();
    UNLOCKS.store(false, Ordering::SeqCst);
    assert_eq!(
        master_key_with(&root.profile(), false, locked, QUICK),
        Err("secret_custody_unlock_dismissed".into()),
        "the person is still asked where the key may be"
    );
    UNLOCKS.store(true, Ordering::SeqCst);
    assert_eq!(master_key_with(&root.profile(), false, locked, QUICK), Ok(key));
}

#[test]
fn a_keyring_that_does_not_answer_is_refused_within_the_timeout_and_writes_nothing() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("hanging");
    ANSWER.close();
    let started = Instant::now();
    let refused = master_key_with(&root.profile(), true, unlocked, QUICK);
    assert_eq!(refused, Err("secret_custody_service_timeout".into()));
    assert!(started.elapsed() < Duration::from_secs(3), "waited {:?}", started.elapsed());
    // While that round is still stuck, the next save is refused at once.
    let started = Instant::now();
    assert_eq!(
        master_key_with(&root.profile(), true, unlocked, QUICK),
        Err("secret_custody_service_timeout".into())
    );
    assert!(started.elapsed() < Duration::from_secs(1), "a second round piled up on the stuck one");
    ANSWER.open();
    settle();
    assert_eq!(*STORED.lock().unwrap(), None, "a given-up round stored a key");
    assert!(root.written().is_empty(), "nothing may stand in for the keyring");
}

#[test]
fn no_keyring_is_refused_with_its_own_code_and_writes_nothing() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("missing");
    for create in [true, false] {
        let started = Instant::now();
        assert_eq!(
            master_key_with(&root.profile(), create, no_keyring, QUICK),
            Err("secret_custody_service_unavailable".into())
        );
        assert!(started.elapsed() < Duration::from_secs(1));
    }
    assert!(root.written().is_empty());
}

#[test]
fn a_working_keyring_still_creates_one_key_and_reopens_it() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("working");
    assert_eq!(
        master_key_with(&root.profile(), false, unlocked, QUICK),
        Err("secret_custody_key_unavailable".into())
    );
    let created = master_key_with(&root.profile(), true, unlocked, QUICK).unwrap();
    assert_eq!(master_key_with(&root.profile(), false, unlocked, QUICK).unwrap(), created);
    assert!(root.written().is_empty());
}

#[test]
fn a_locked_keyring_waits_for_the_person_past_the_service_timeout() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("unlocked-in-time");
    UNLOCK.close();
    let profile = root.profile();
    let save = std::thread::spawn(move || master_key_with(&profile, true, locked, QUICK));
    // The page learns the save is waiting for the person.
    assert!(wait_for_unlock_prompt(Duration::from_secs(5)), "the page was not told");
    // The person takes longer than the keyring had to answer.
    let typing = Instant::now() + QUICK.service * 3;
    while Instant::now() < typing && !save.is_finished() {
        let left = typing.saturating_duration_since(Instant::now());
        drop(UNLOCK.1.wait_timeout(UNLOCK.0.lock().unwrap(), left).unwrap());
    }
    UNLOCK.open();
    let key = save.join().unwrap();
    assert!(key.is_ok(), "{key:?}");
    assert!(STORED.lock().unwrap().is_some(), "the key is in the keyring");
    assert!(!CANCELLED.load(Ordering::SeqCst));
    assert!(root.written().is_empty());
}

#[test]
fn a_dismissed_unlock_prompt_saves_nothing_and_says_so() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("dismissed");
    UNLOCKS.store(false, Ordering::SeqCst);
    assert_eq!(
        master_key_with(&root.profile(), true, locked, QUICK),
        Err("secret_custody_unlock_dismissed".into())
    );
    assert_eq!(*STORED.lock().unwrap(), None);
    assert!(root.written().is_empty());
    // The page is not left believing a prompt is still up.
    assert!(!wait_for_unlock_prompt(Duration::ZERO));
}

#[test]
fn an_unlock_after_the_time_ran_out_cancels_and_stores_nothing() {
    let _serial = SERIAL.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    reset();
    let root = Scratch::new("unlocked-late");
    UNLOCK.close();
    let short = Timeouts { service: QUICK.service, unlock: Duration::from_millis(300) };
    let started = Instant::now();
    assert_eq!(
        master_key_with(&root.profile(), true, locked, short),
        Err("secret_custody_unlock_timeout".into())
    );
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(CANCELLED.load(Ordering::SeqCst), "the prompt was not cancelled");
    // The person unlocks anyway, after the save was refused.
    UNLOCK.open();
    settle();
    assert_eq!(*STORED.lock().unwrap(), None, "a late unlock stored a key no secret uses");
    assert!(root.written().is_empty());
}
