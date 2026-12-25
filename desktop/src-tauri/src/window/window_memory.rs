//! The Studio window's size and place on Linux and macOS, kept across launches.
//!
//! Windows measures and restores through Win32 (`studio_placement.rs`). Here the
//! toolkit says where the window is; the decision and the file are the same ones
//! (`placement.rs`). The rectangle is the window's position and the size of its
//! content, which is what the toolkit takes back. A Wayland compositor tells no
//! position and takes none: only the size and "maximized" come back there.
//!
//! All of it is in logical units, the one space every monitor shares. macOS gives
//! "physical" numbers in the scale of the monitor the window is on, and reads them
//! back in the scale of the one it opens on: with a Retina screen beside an ordinary
//! one the window came back twice its size, or half, and on no screen at all.

use super::placement::{plan_restore, Monitor, SavedMonitor, SavedPlacement, ScreenRect, WindowStateStore, PLACEMENT_VERSION};
use std::sync::Mutex;
use tauri::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow, Window, WindowEvent};

/// The last bounds the window had while it was neither maximized nor minimized.
static NORMAL: Mutex<Option<ScreenRect>> = Mutex::new(None);
/// The bounds it opened with: a window maximized before it was ever moved tells no others.
static OPENED: Mutex<Option<ScreenRect>> = Mutex::new(None);

fn rect(position: PhysicalPosition<i32>, size: PhysicalSize<u32>, scale: f64) -> ScreenRect {
    let (position, size) = (position.to_logical::<i32>(scale), size.to_logical::<u32>(scale));
    let edge = |start: i32, length: u32| start.saturating_add(i32::try_from(length).unwrap_or(i32::MAX));
    ScreenRect::new(position.x, position.y, edge(position.x, size.width), edge(position.y, size.height))
}

fn monitors<R: Runtime>(window: &Window<R>) -> Vec<Monitor> {
    let primary = window.primary_monitor().ok().flatten().map(|monitor| *monitor.position());
    window.available_monitors().unwrap_or_default().iter().map(|monitor| Monitor {
        bounds: rect(*monitor.position(), *monitor.size(), monitor.scale_factor()),
        work: rect(monitor.work_area().position, monitor.work_area().size, monitor.scale_factor()),
        primary: primary == Some(*monitor.position()),
    }).collect()
}

/// What the toolkit is asked for, so that it does not depend on the monitor the window opens on.
fn request(bounds: ScreenRect) -> (LogicalPosition<i32>, LogicalSize<u32>) {
    (LogicalPosition::new(bounds.left, bounds.top), LogicalSize::new(bounds.width().unsigned_abs(), bounds.height().unsigned_abs()))
}

/// A window that fills its monitor is maximized or full screen, also in the moment
/// before the toolkit says so: that is no size to go back to.
fn is_normal(bounds: ScreenRect, monitors: &[Monitor]) -> bool {
    !bounds.is_empty() && !monitors.iter().any(|monitor| !monitor.work.is_empty()
        && bounds.width() >= monitor.work.width() && bounds.height() >= monitor.work.height())
}

fn placement(normal: ScreenRect, maximized: bool, monitors: &[Monitor]) -> SavedPlacement {
    let monitor = monitors.iter()
        .filter(|monitor| monitor.bounds.overlap_area(&normal) > 0)
        .max_by_key(|monitor| monitor.bounds.overlap_area(&normal))
        .map(|monitor| SavedMonitor { bounds: monitor.bounds, work: monitor.work });
    SavedPlacement { version: PLACEMENT_VERSION, maximized, normal, monitor }
}

fn bounds_of<R: Runtime>(window: &Window<R>) -> Option<ScreenRect> {
    Some(rect(window.outer_position().ok()?, window.inner_size().ok()?, window.scale_factor().ok()?))
}

/// The bounds to save. A window that was neither moved nor maximized has nothing to remember.
fn to_keep(normal: Option<ScreenRect>, opened: Option<ScreenRect>, maximized: bool) -> Option<ScreenRect> {
    normal.or(opened.filter(|_| maximized))
}

/// The window was moved or resized.
fn observe<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    if !matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_))
        || !window.is_visible().unwrap_or(false)
        || window.is_maximized().unwrap_or(true)
        || window.is_minimized().unwrap_or(true)
    {
        return;
    }
    let Some(bounds) = bounds_of(window) else { return };
    if is_normal(bounds, &monitors(window)) {
        if let Ok(mut normal) = NORMAL.lock() {
            *normal = Some(bounds);
        }
    }
}

/// Before the window is first shown; from then on its bounds are followed. True when it was left maximized.
pub fn restore<R: Runtime>(window: &WebviewWindow<R>, store: &WindowStateStore) -> bool {
    let window = window.as_ref().window();
    let observed = window.clone();
    window.on_window_event(move |event| observe(&observed, event));
    if let Ok(mut opened) = OPENED.lock() {
        *opened = bounds_of(&window);
    }
    let Some(plan) = store.load().and_then(|saved| plan_restore(&saved, &monitors(&window))) else { return false };
    let bounds = plan.normal;
    let (position, size) = request(bounds);
    let _ = window.set_size(size);
    let _ = window.set_position(position);
    if let Ok(mut normal) = NORMAL.lock() {
        *normal = Some(bounds);
    }
    plan.maximized
}

/// When the window closes and when the application exits.
pub fn save<R: Runtime>(window: &WebviewWindow<R>, store: &WindowStateStore) {
    let window = window.as_ref().window();
    let maximized = window.is_maximized().unwrap_or(false);
    let read = |bounds: &Mutex<Option<ScreenRect>>| bounds.lock().ok().and_then(|bounds| *bounds);
    let Some(normal) = to_keep(read(&NORMAL), read(&OPENED), maximized) else { return };
    let current = placement(normal, maximized, &monitors(&window));
    if store.load().as_ref() != Some(&current) {
        if let Err(error) = store.save(&current) {
            crate::logging::warn("window placement not saved", Some(serde_json::json!({ "error": error.to_string() })));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Monitor = Monitor { bounds: ScreenRect::new(0, 0, 1920, 1080), work: ScreenRect::new(0, 30, 1920, 1080), primary: true };

    #[test]
    fn the_size_a_window_goes_back_to_is_never_the_maximized_one() {
        assert!(is_normal(ScreenRect::new(200, 100, 1400, 900), &[SCREEN]));
        assert!(!is_normal(SCREEN.work, &[SCREEN]), "maximized");
        assert!(!is_normal(SCREEN.bounds, &[SCREEN]), "full screen");
        assert!(!is_normal(ScreenRect::new(10, 10, 10, 10), &[SCREEN]));
    }

    #[test]
    fn a_moved_and_resized_window_comes_back_the_same_and_still_maximized() {
        let profile = tempfile::tempdir().unwrap();
        let store = WindowStateStore::new(profile.path());
        let bounds = rect(PhysicalPosition::new(240, 120), PhysicalSize::new(1100, 720), 1.0);
        for maximized in [false, true] {
            store.save(&placement(bounds, maximized, &[SCREEN])).unwrap();
            let plan = plan_restore(&store.load().unwrap(), &[SCREEN]).unwrap();
            assert_eq!((plan.normal, plan.maximized), (bounds, maximized));
        }
    }

    /// A Mac whose main monitor is an ordinary one, with the laptop's Retina screen at its right.
    /// The toolkit reports in the scale of the monitor a window is on, and takes back in the
    /// scale of the one it opens on: the main one.
    #[test]
    fn a_window_left_on_a_screen_of_another_scale_comes_back_on_it_at_its_size() {
        const RETINA: f64 = 2.0;
        const MAIN: f64 = 1.0;
        let bounds = rect(PhysicalPosition::new(3840, 0), PhysicalSize::new(3024, 1964), RETINA);
        let laptop = Monitor { bounds, work: bounds, primary: false };
        let (position, size) = (LogicalPosition::new(2020, 100), LogicalSize::new(1200, 800));
        let left = rect(position.to_physical(RETINA), size.to_physical(RETINA), RETINA);
        let plan = plan_restore(&placement(left, false, &[SCREEN, laptop]), &[SCREEN, laptop]).unwrap();
        let asked = request(plan.normal);
        assert_eq!(tauri::Position::from(asked.0).to_logical::<i32>(MAIN), position);
        assert_eq!(tauri::Size::from(asked.1).to_logical::<u32>(MAIN), size);
    }

    #[test]
    fn a_window_maximized_before_it_was_ever_moved_is_remembered_maximized() {
        let (opened, moved) = (ScreenRect::new(200, 100, 1400, 900), ScreenRect::new(40, 50, 900, 700));
        assert_eq!(to_keep(None, Some(opened), true), Some(opened));
        assert_eq!(to_keep(None, Some(opened), false), None);
        assert_eq!(to_keep(Some(moved), Some(opened), true), Some(moved));
    }
}
