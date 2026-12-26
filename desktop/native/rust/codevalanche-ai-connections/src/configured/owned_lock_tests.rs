//! The lock file of a crashed holder whose process number belongs to another running program now:
//! it refused every new Claude agent for as long as that program ran.
use super::*;

const PENDING: &str = "managed_configuration_pending";

fn left(path: &Path, token: &str) {
    fs::write(path, format!("{token}\n")).unwrap();
}
/// This very process: it runs, and its number is known.
fn own(rest: &str) -> String {
    format!("{}:{rest}", std::process::id())
}

#[test]
fn a_stranger_with_the_dead_holder_s_number_does_not_keep_its_lock() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("source.lock");
    let strangers = [
        // The computer restarted: the number was given out again, later than the lock.
        own("1700000000000:3f0c"),
        own(&format!("{}:3f0c:{}", now_ms(), "0".repeat(64))),
    ];
    for token in strangers {
        left(&path, &token);
        let held = open_owned_lock(&path).unwrap_or_else(|code| panic!("{token}: {code}"));
        assert!(fs::read_to_string(&path).unwrap().starts_with(&own("")), "taken by this process");
        drop(held);
        fs::remove_file(&path).unwrap();
    }
}

#[test]
fn a_running_holder_keeps_its_lock() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("source.lock");
    let held = open_owned_lock(&path).unwrap();
    let token = fs::read_to_string(&path).unwrap();
    assert_eq!(token.trim().split(':').nth(3), process_start::own_fingerprint().as_deref(), "it says which process it is");
    assert_eq!(open_owned_lock(&path).unwrap_err(), PENDING);
    drop(held);

    let fingerprint = process_start::own_fingerprint().unwrap();
    let running = [
        // An older version's, taken after it had started.
        own(&format!("{}:3f0c", now_ms())),
        // This version's, whatever a moved clock says.
        own(&format!("1700000000000:3f0c:{fingerprint}")),
        // An older version's, a moment ago, by a clock that was moved back since this one started.
        own(&format!("{}:3f0c", now_ms() - 300_000)),
        // Nothing in it tells the holder from a stranger.
        own(""),
    ];
    for token in running {
        left(&path, &token);
        assert_eq!(open_owned_lock(&path).unwrap_err(), PENDING, "{token}");
        assert_eq!(fs::read_to_string(&path).unwrap().trim(), token, "untouched");
    }
}

/// Several windows find the same dead lock at once: one of them gets it, and nobody removes the lock
/// that another one has just taken.
#[test]
fn one_contender_takes_a_dead_lock_over() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("source.lock");
    let dead = own(&format!("{}:3f0c:{}", now_ms(), "0".repeat(64)));
    for round in 0..200 {
        left(&path, &dead);
        let start = std::sync::Barrier::new(6);
        let holders = std::thread::scope(|scope| {
            let contenders: Vec<_> = (0..6)
                .map(|_| scope.spawn(|| { start.wait(); open_owned_lock(&path).ok() }))
                .collect();
            contenders.into_iter().filter_map(|one| one.join().unwrap()).count()
        });
        assert!(holders <= 1, "round {round}: {holders} holders");
        // Whoever comes next finds the holder's lock, or a dead one that it can take.
        assert_eq!(open_owned_lock(&path).is_err(), holders == 1, "round {round}");
        fs::remove_file(&path).unwrap();
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 0, "round {round}: nothing left behind");
    }
}

/// The same for a lock whose holder died before it wrote its name: only an old one is taken over,
/// and a fresh one, not written yet, is somebody's.
#[test]
fn a_lock_not_written_yet_is_not_an_abandoned_one() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("source.lock");
    let old = SystemTime::now() - std::time::Duration::from_secs(60);
    for _ in 0..200 {
        File::create(&path).unwrap().set_modified(old).unwrap();
        let start = std::sync::Barrier::new(6);
        let holders = std::thread::scope(|scope| {
            let contenders: Vec<_> = (0..6)
                .map(|_| scope.spawn(|| { start.wait(); open_owned_lock(&path).ok() }))
                .collect();
            contenders.into_iter().filter_map(|one| one.join().unwrap()).count()
        });
        assert!(holders <= 1, "{holders} holders");
        fs::remove_file(&path).unwrap();
    }
    fs::write(&path, "").unwrap();
    assert_eq!(open_owned_lock(&path).unwrap_err(), PENDING);
}

/// Another container has its own process numbers: there the holder's is a stranger's, or nobody's.
#[cfg(target_os = "linux")]
#[test]
fn a_running_holder_whose_number_says_nothing_here_keeps_its_lock() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("source.lock");
    let held = open_owned_lock(&path).unwrap();
    for token in [own(&format!("{}:3f0c:{}", now_ms(), "0".repeat(64))), format!("4999999:{}:3f0c", now_ms())] {
        left(&path, &token);
        assert_eq!(open_owned_lock(&path).unwrap_err(), PENDING, "{token}");
    }
    drop(held);
    assert!(open_owned_lock(&path).is_ok(), "its holder is gone");
}
