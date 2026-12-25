//! A lock whose file is just being released: on Windows it answers "access denied" for a moment.
#![cfg(windows)]

use super::*;

/// The holder releases between the refused create and the look at its file.
#[test]
fn a_lock_denied_while_its_holder_releases_it_is_waited_for() {
    let scratch = Scratch::new("releasing");
    let path = scratch.lock_path();
    let mut held = Some(acquire(&path, "holder", 0, &limits_waiting(0)).expect("holder"));
    let mut looks = 0;
    let guard = acquire_looking(&path, "waiter", 0, &limits_waiting(10_000), |at| {
        looks += 1;
        if looks == 3 {
            held.take().expect("still held").release().expect("release");
        }
        Err(denied(at))
    })
    .expect("a release in flight is not a failure");
    assert_eq!(looks, 3);
    assert_eq!(read_owner(&path).expect("owner").expect("recorded").label, "waiter");
    guard.release().expect("release");
}

#[test]
fn a_lock_that_stays_denied_is_reported_when_the_wait_is_over() {
    let scratch = Scratch::new("denied");
    let path = scratch.lock_path();
    let _held = acquire(&path, "holder", 0, &limits_waiting(0)).expect("holder");
    for wait_ms in [0, 60] {
        let started = Instant::now();
        let mut looks = 0;
        let error = acquire_looking(&path, "waiter", 0, &limits_waiting(wait_ms), |at| {
            looks += 1;
            Err(denied(at))
        })
        .expect_err("nobody released it");
        assert_eq!(error.code, FsErrorCode::PermissionDenied);
        assert!(started.elapsed() >= Duration::from_millis(wait_ms));
        if wait_ms == 0 {
            assert_eq!(looks, 1, "no wait was allowed");
        }
    }
}

#[test]
fn a_holder_that_lets_go_while_its_name_is_looked_at_is_not_an_error() {
    let refused = || Err(io::Error::from(io::ErrorKind::PermissionDenied));
    // There at the first look, gone at any later one: contention, so the caller looks again.
    let mut looks = 0;
    let seen = claim(refused, || {
        looks += 1;
        looks == 1
    });
    assert!(matches!(seen, Err(None)), "{seen:?}");
    assert_eq!(looks, 1);
    // Never there: a folder that cannot be written is still an error, after a few tries.
    let mut tries = 0;
    let unwritable = claim(
        || {
            tries += 1;
            refused()
        },
        || false,
    );
    assert_eq!(unwritable.unwrap_err().unwrap().kind(), io::ErrorKind::PermissionDenied);
    assert_eq!(tries, 9);
}

fn denied(path: &Path) -> FsError {
    FsError::new(FsErrorCode::PermissionDenied, "could not read lock file").with_path(path)
}
