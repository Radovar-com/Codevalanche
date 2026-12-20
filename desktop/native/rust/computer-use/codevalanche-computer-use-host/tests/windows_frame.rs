#![cfg_attr(
    windows,
    expect(
        clippy::cast_possible_truncation,
        clippy::expect_used,
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
#![cfg(windows)]

//! The coordinate frame a click actually lands in.
//!
//! Each of these guards a way the host can put a click somewhere the user was
//! never shown: a process reading virtualized window rectangles while the
//! capture pipeline hands back physical pixels, a captured frame stretched
//! across a window rectangle it does not cover, a window that moved between the
//! observation and the action, and a foreground handoff probed before it
//! settled.

use codevalanche_computer_use_host::{
    acquire_foreground_with_retry, ensure_process_dpi_awareness, is_process_per_monitor_dpi_aware,
    model_screenshot_size, ComputerUseBackend, ForegroundIdentity, WindowCoordinateSpace,
    WindowsBackend, FOREGROUND_SETTLE_ATTEMPTS,
};
use codevalanche_computer_use_protocol::{ComputerUseErrorCode, ControlTier, Rect};

mod support;

#[test]
fn the_host_process_reads_physical_pixels() {
    if support::ran_in_own_process("the_host_process_reads_physical_pixels") {
        return;
    }
    // Nothing here declares awareness itself: building the backend is the
    // production path, and if WindowsBackend::new() stops calling
    // ensure_process_dpi_awareness() nothing else in this process does. An
    // earlier version of this test called ensure_process_dpi_awareness() on the
    // first line and therefore stayed green with the production call commented
    // out - it asserted its own side effect.
    let _backend = WindowsBackend::new().expect("Windows backend initializes");
    assert!(
        is_process_per_monitor_dpi_aware(),
        "a DPI-unaware host is handed virtualized window rectangles while the capture pipeline \
         returns physical pixels, so every coordinate it injects is scaled wrong"
    );

    // Awareness is process-wide and set once. Asking again must not clear it,
    // because every backend built after the first one asks again.
    ensure_process_dpi_awareness();
    assert!(
        is_process_per_monitor_dpi_aware(),
        "a second ensure_process_dpi_awareness() must leave the process aware"
    );
}

#[test]
fn the_captured_frame_covers_exactly_the_window_the_model_is_shown() {
    if support::ran_in_own_process(
        "the_captured_frame_covers_exactly_the_window_the_model_is_shown",
    ) {
        return;
    }
    let mut backend = WindowsBackend::new().expect("Windows backend initializes");
    let target = backend
        .list_apps()
        .unwrap()
        .into_iter()
        .flat_map(|app| app.windows)
        .find(|target| target.control_tier != ControlTier::Denied)
        .expect("at least one capturable non-denied window is open");

    let rules = tempfile::tempdir().unwrap();
    let (mut host, session) =
        support::admit(backend, &target, rules.path()).expect("the host admits the window");
    let observation = host.observe(&session.id).expect("observation succeeds");
    let screenshot = observation
        .screenshot
        .expect("observation has a screenshot");

    // GetWindowRect includes the invisible DWM resize border that the capture
    // does not contain. When the two disagree the host stretches the image
    // across a larger rectangle and every model coordinate is offset - measured
    // at thirteen physical pixels on a maximized window at 200 percent, enough
    // to miss a close button.
    //
    // A large window is now shrunk to the model's size before it is sent
    // (CU-6), so the screenshot is compared with the size the WINDOW BOUNDS
    // shrink to, not with the bounds themselves. The guard is unchanged: a
    // frame that is 26 px narrower than the bounds shrinks to a different size
    // than the bounds do, and fails here exactly as it failed before.
    let (expected_width, expected_height) = model_screenshot_size(
        target.bounds.width.round() as u32,
        target.bounds.height.round() as u32,
    );
    assert!(
        screenshot.width.abs_diff(expected_width) <= 1
            && screenshot.height.abs_diff(expected_height) <= 1,
        "screenshot {}x{} does not cover window bounds {}x{} (expected {}x{} after fitting the \
         model's image size)",
        screenshot.width,
        screenshot.height,
        target.bounds.width,
        target.bounds.height,
        expected_width,
        expected_height,
    );
    // There is deliberately no `screenshot.origin_x == target.bounds.x`
    // assertion here. Both numbers are read from the same current_bounds()
    // helper one line apart, so that comparison passes on the broken code as
    // well as the fixed code and proves nothing. The ratio above is the real
    // guard: forcing the GetWindowRect fallback fails it.
    assert!(
        screenshot.width > 0 && screenshot.height > 0,
        "an observation without pixels cannot be mapped to a coordinate at all"
    );
}

#[test]
fn a_window_that_moved_after_the_observation_refuses_the_click() {
    let observed = WindowCoordinateSpace {
        origin_x: 100.0,
        origin_y: 50.0,
        width: 800.0,
        height: 600.0,
        screenshot_width: 800,
        screenshot_height: 600,
    };

    observed
        .verify_still_current(&Rect {
            x: 100.0,
            y: 50.0,
            width: 800.0,
            height: 600.0,
        })
        .expect("an unmoved window keeps its coordinate frame");

    let moved = observed
        .verify_still_current(&Rect {
            x: 420.0,
            y: 50.0,
            width: 800.0,
            height: 600.0,
        })
        .expect_err("a window that moved must not be clicked at the stale point");
    assert_eq!(moved.code, ComputerUseErrorCode::ObservationStale);
    assert!(moved.retryable, "the agent should observe again and retry");

    let resized = observed
        .verify_still_current(&Rect {
            x: 100.0,
            y: 50.0,
            width: 640.0,
            height: 600.0,
        })
        .expect_err("a window that resized must not be clicked at the stale point");
    assert_eq!(resized.code, ComputerUseErrorCode::ObservationStale);
}

#[test]
fn foreground_handoff_is_given_time_to_settle_before_it_is_called_a_mismatch() {
    let approved = ForegroundIdentity {
        window_token: "window-a".to_owned(),
        process_id: 100,
    };
    let thief = ForegroundIdentity {
        window_token: "unapproved-window".to_owned(),
        process_id: 900,
    };

    // Windows hands the foreground over asynchronously: SetForegroundWindow
    // returns before the target thread has taken it, and helper surfaces such
    // as TextInputHost.exe hold it for a few frames. Probing once turned that
    // into a hard foreground_mismatch on a handoff that was about to succeed.
    let mut attempts = 0_usize;
    let settled = acquire_foreground_with_retry(&approved, |_| {
        attempts += 1;
        if attempts < 3 {
            thief.clone()
        } else {
            approved.clone()
        }
    });
    assert!(
        settled.is_ok(),
        "a handoff that lands on attempt 3 must pass"
    );
    assert_eq!(attempts, 3);

    let mut stubborn = 0_usize;
    let error = acquire_foreground_with_retry(&approved, |_| {
        stubborn += 1;
        thief.clone()
    })
    .expect_err("a foreground that never arrives is still a mismatch");
    assert_eq!(error.code, ComputerUseErrorCode::ForegroundMismatch);
    assert_eq!(stubborn, FOREGROUND_SETTLE_ATTEMPTS);
}
