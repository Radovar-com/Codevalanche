use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[derive(Default)]
struct Owner {
    quiet: AtomicBool,
    hold: AtomicBool,
    asked: AtomicUsize,
    /// After this many questions an agent begins to work.
    quiet_for: Option<usize>,
    settled: AtomicUsize,
    short: AtomicUsize,
}
impl TurnMutationOwner for Owner {
    fn quiet(&self) -> bool {
        let asked = self.asked.fetch_add(1, Ordering::SeqCst);
        if asked >= 6 && self.hold.load(Ordering::SeqCst) {
            until(|| !self.hold.load(Ordering::SeqCst));
        }
        self.quiet.load(Ordering::SeqCst) && self.quiet_for.is_none_or(|most| asked < most)
    }
    fn copies_settled(&self, _: &Path, _: &Path, room: bool) {
        if room { &self.settled } else { &self.short }.fetch_add(1, Ordering::SeqCst);
    }
    fn reserve_recovery<'a>(&'a self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Box<dyn crate::workspace::ports::TurnRecoveryGuard + 'a>> { unreachable!() }
    fn prepare_mutation(&self, _: &ProjectsContext, _: &Value, _: &TurnStore, _: &str) -> ProjectsResult<()> { unreachable!() }
}

struct Project { _temp: tempfile::TempDir, root: PathBuf, profile: PathBuf }
fn project(files: usize) -> Project {
    let temp = tempfile::tempdir().unwrap();
    let (root, profile) = (temp.path().join("project"), temp.path().join("profile"));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&profile).unwrap();
    for n in 0..files { std::fs::write(root.join(format!("f{n}.txt")), format!("content {n}")).unwrap(); }
    Project { _temp: temp, root, profile }
}
impl Project {
    fn start(&self, owner: &Arc<Owner>, within: Duration, room: fn(&Path) -> bool) -> Option<std::thread::JoinHandle<()>> {
        start(&self.root, &self.profile, owner.clone(), within, room)
    }
    fn ahead(&self) -> Option<bool> { TurnStore::open(&self.root, &self.profile).unwrap().copies_ahead() }
}
const LONG: Duration = Duration::from_secs(60);
fn until(done: impl Fn() -> bool) {
    let limit = Instant::now() + LONG;
    while !done() {
        assert!(Instant::now() < limit, "nothing happened in a minute");
        std::thread::park_timeout(Duration::from_millis(5));
    }
}

#[test]
fn the_copies_wait_for_quiet_stop_for_an_agent_and_go_on_after_it() {
    let p = project(40);
    let owner = Arc::new(Owner { quiet_for: Some(12), ..Default::default() });
    let making = p.start(&owner, LONG, |_| true).unwrap();
    until(|| owner.asked.load(Ordering::SeqCst) > 1);
    assert_eq!(p.ahead(), None, "nothing is copied beside a working agent");
    // Asked again by the next message: the same thread waits on.
    assert!(p.start(&owner, LONG, |_| true).is_none());
    assert!(forget_and(&p, making));
    // An agent begins in the middle: what was copied stays, and only the rest is left.
    owner.quiet.store(true, Ordering::SeqCst);
    owner.asked.store(0, Ordering::SeqCst);
    let making = p.start(&owner, Duration::from_millis(1_500), |_| true).unwrap();
    making.join().unwrap();
    assert_eq!((p.ahead(), owner.settled.load(Ordering::SeqCst)), (Some(false), 0));
    let free = Arc::new(Owner { quiet: true.into(), ..Default::default() });
    p.start(&free, LONG, |_| true).unwrap().join().unwrap();
    assert_eq!((p.ahead(), free.settled.load(Ordering::SeqCst)), (Some(true), 1));
}
fn forget_and(p: &Project, making: std::thread::JoinHandle<()>) -> bool {
    forget_copies(std::slice::from_ref(&p.root), &p.profile);
    making.join().is_ok()
}

#[test]
fn a_short_disk_stops_the_copies_and_deletes_those_begun() {
    let p = project(10);
    let owner = Arc::new(Owner { quiet: true.into(), ..Default::default() });
    p.start(&owner, LONG, |_| true).unwrap().join().unwrap();
    assert_eq!(p.ahead(), Some(true));
    p.start(&owner, LONG, |_| false).unwrap().join().unwrap();
    assert_eq!(p.ahead(), None);
    assert_eq!((owner.settled.load(Ordering::SeqCst), owner.short.load(Ordering::SeqCst)), (1, 1));
}

#[test]
fn a_removed_project_keeps_no_copies() {
    let p = project(10);
    let owner = Arc::new(Owner { quiet: true.into(), ..Default::default() });
    p.start(&owner, LONG, |_| true).unwrap().join().unwrap();
    assert_eq!(p.ahead(), Some(true));
    forget_copies(std::slice::from_ref(&p.root), &p.profile);
    until(|| p.ahead().is_none());
}

#[test]
fn removing_and_readding_the_same_project_cannot_cancel_its_new_preparation() {
    let p = project(10);
    // Pause while the old worker has copied some but not all files.
    // The new project will own the same path as that worker resumes.
    let old = Arc::new(Owner { quiet: true.into(), hold: true.into(), ..Default::default() });
    let making = p.start(&old, LONG, |_| true).unwrap();
    until(|| old.asked.load(Ordering::SeqCst) > 6);
    assert_eq!(p.ahead(), Some(false));
    forget_copies(std::slice::from_ref(&p.root), &p.profile);
    let new = Arc::new(Owner { quiet: true.into(), ..Default::default() });
    let replacement = p.start(&new, LONG, |_| true).unwrap();
    old.hold.store(false, Ordering::SeqCst);
    making.join().unwrap();
    replacement.join().unwrap();
    assert_eq!(old.settled.load(Ordering::SeqCst), 0);
    assert_eq!(new.settled.load(Ordering::SeqCst), 1);
    assert_eq!(p.ahead(), Some(true));
    assert_eq!(std::fs::read_to_string(p.root.join("f0.txt")).unwrap(), "content 0");
}
