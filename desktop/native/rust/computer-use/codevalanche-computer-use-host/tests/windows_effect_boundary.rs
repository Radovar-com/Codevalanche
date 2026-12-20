#![cfg_attr(
    windows,
    expect(
        clippy::expect_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
#![cfg(windows)]

//! CU-W06 (M-CU::MON04) / CU-W07 (M-CU::UX05): a pointer action checks the
//! window's coordinate frame before it brings anything to the front, and again
//! at the effect boundary. These drive the seam `WindowsBackend::act` uses for
//! click, scroll and drag; nothing here moves a real window.

use std::cell::Cell;

use codevalanche_computer_use_host::{resolve_before_foreground, WindowCoordinateSpace};
use codevalanche_computer_use_protocol::{ComputerUseErrorCode, Rect};

fn observed() -> WindowCoordinateSpace {
    WindowCoordinateSpace {
        origin_x: -1920.0,
        origin_y: 40.0,
        width: 800.0,
        height: 600.0,
        screenshot_width: 800,
        screenshot_height: 600,
    }
}

fn map_through(
    space: WindowCoordinateSpace,
    bounds: &Rect,
) -> Result<(i32, i32), codevalanche_computer_use_protocol::ComputerUseError> {
    space.verify_still_current(bounds)?;
    space.model_to_screen(400.0, 300.0)
}

#[test]
fn a_window_that_moved_since_the_screenshot_is_refused_before_the_foreground_changes() {
    let moved = Rect {
        x: 0.0,
        y: 40.0,
        width: 800.0,
        height: 600.0,
    };
    let foreground_calls = Cell::new(0);
    let error = resolve_before_foreground(
        || map_through(observed(), &moved),
        || {
            foreground_calls.set(foreground_calls.get() + 1);
            Ok(())
        },
    )
    .expect_err("a stale frame is refused");
    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert_eq!(
        foreground_calls.get(),
        0,
        "the person's foreground must not be taken for an action that is refused"
    );
}

#[test]
fn a_window_that_moves_while_it_is_raised_is_not_clicked_at_the_old_point() {
    // A frame that follows the window (no stored observation): the points
    // change when the window moves during the handoff.
    let origin_x = Cell::new(-1920.0_f64);
    let error = resolve_before_foreground(
        || {
            WindowCoordinateSpace {
                origin_x: origin_x.get(),
                origin_y: 40.0,
                width: 800.0,
                height: 600.0,
                screenshot_width: 800,
                screenshot_height: 600,
            }
            .model_to_screen(400.0, 300.0)
        },
        || {
            origin_x.set(1920.0);
            Ok(())
        },
    )
    .expect_err("the point moved during the handoff");
    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert!(error.retryable);
}

#[test]
fn an_unmoved_window_on_a_negative_origin_display_gets_its_point_after_one_handoff() {
    let unmoved = Rect {
        x: -1920.0,
        y: 40.0,
        width: 800.0,
        height: 600.0,
    };
    let foreground_calls = Cell::new(0);
    let point = resolve_before_foreground(
        || map_through(observed(), &unmoved),
        || {
            foreground_calls.set(foreground_calls.get() + 1);
            Ok(())
        },
    )
    .expect("healthy control");
    assert_eq!(point, (-1520, 340));
    assert_eq!(foreground_calls.get(), 1);
}

#[test]
fn a_foreground_refusal_is_reported_as_it_is() {
    let unmoved = Rect {
        x: -1920.0,
        y: 40.0,
        width: 800.0,
        height: 600.0,
    };
    let error = resolve_before_foreground(
        || map_through(observed(), &unmoved),
        || {
            Err(codevalanche_computer_use_protocol::ComputerUseError::new(
                ComputerUseErrorCode::ForegroundMismatch,
                "not raised",
                true,
            ))
        },
    )
    .expect_err("foreground failed");
    assert_eq!(error.code, ComputerUseErrorCode::ForegroundMismatch);
}
