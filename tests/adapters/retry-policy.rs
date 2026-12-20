//! Native text-model behavior regression tests.
use super::*;
use std::cell::RefCell;

#[test]
fn a_call_aborted_before_it_begins_never_runs() {
    let cancel = Cancellation::new();
    cancel.cancel();
    let ran = RefCell::new(0);
    let result = with_retry(&cancel, &|| true, &|_, _| false, || {
        *ran.borrow_mut() += 1;
        Ok(())
    });
    assert_eq!(*ran.borrow(), 0);
    assert!(matches!(result, Err(RouteError::Text(TextError::Aborted))));
}

#[test]
fn a_wait_ends_when_the_caller_cancels() {
    let cancel = Cancellation::new();
    let other = cancel.clone();
    let started = std::time::Instant::now();
    let thread = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(30));
        other.cancel();
    });
    assert!(wait(Duration::from_secs(5), &cancel));
    assert!(started.elapsed() < Duration::from_secs(2));
    thread.join().unwrap();
}
