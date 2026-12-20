//! Where Codevalanche's own windows go on screen.
//!
//! Two defects found in the installed 0.2.7820 on 25 Sep 2026 share this
//! module's geometry:
//!
//! * **Q69** — the composer's "Add photos & files" dialog opened in the
//!   top-left corner of the screen instead of centred on the Studio window
//!   that owns it (`window/dialog_centring.rs` uses [`centred_origin`]).
//! * **Q65** — the Studio window came back from "Restart to update" at a
//!   default size and position although it had been maximized.
//!
//! Everything here is in PHYSICAL screen pixels, which is what Win32 reports
//! to a per-monitor DPI-aware process such as this one (tao makes the process
//! per-monitor aware before the first window exists). Nothing here reads the
//! screen: the Win32 callers measure, these functions decide, and the tests
//! pin the decisions without a display.

use serde::{Deserialize, Serialize};

/// A rectangle in physical screen pixels: `right` and `bottom` are exclusive,
/// the way Win32's `RECT` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl ScreenRect {
    pub const fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
        Self {
            left,
            top,
            right,
            bottom,
        }
    }

    pub const fn width(&self) -> i32 {
        self.right - self.left
    }

    pub const fn height(&self) -> i32 {
        self.bottom - self.top
    }

    /// No usable area: the dimensions must be positive Win32 `i32` values.
    /// Profile coordinates are untrusted even when their JSON is valid.
    pub const fn is_empty(&self) -> bool {
        !matches!(self.right.checked_sub(self.left), Some(width) if width > 0)
            || !matches!(self.bottom.checked_sub(self.top), Some(height) if height > 0)
    }

    /// The area two rectangles share, in square pixels (0 when they do not
    /// touch). `i64` because two 8K rectangles overflow `i32`.
    pub fn overlap_area(&self, other: &ScreenRect) -> i64 {
        let width = i64::from(self.right.min(other.right)) - i64::from(self.left.max(other.left));
        let height =
            i64::from(self.bottom.min(other.bottom)) - i64::from(self.top.max(other.top));
        if width <= 0 || height <= 0 {
            0
        } else {
            width * height
        }
    }

    /// The same size, with its top-left corner at `(left, top)`.
    pub const fn moved_to(&self, left: i32, top: i32) -> ScreenRect {
        ScreenRect::new(left, top, left + self.width(), top + self.height())
    }
}

/// The top-left corner that centres a `width` x `height` window on `owner`,
/// kept inside `work_area` (the owner's monitor, without the taskbar).
///
/// Centring comes first; the work area only moves the window when centring
/// would push part of it off that monitor — an owner dragged half off the
/// screen still gets a dialog the person can see and reach. When the window is
/// larger than the work area, its top-left corner is what stays on screen,
/// because that is where a dialog's title and the first controls are.
pub fn centred_origin(
    owner: ScreenRect,
    width: i32,
    height: i32,
    work_area: ScreenRect,
) -> (i32, i32) {
    let centred_left = owner.left + (owner.width() - width) / 2;
    let centred_top = owner.top + (owner.height() - height) / 2;
    (
        keep_inside(centred_left, width, work_area.left, work_area.right),
        keep_inside(centred_top, height, work_area.top, work_area.bottom),
    )
}

/// One axis of [`centred_origin`]: slide `start` so `start..start + length`
/// stays inside `low..high`, favouring `low` when it cannot fit.
fn keep_inside(start: i32, length: i32, low: i32, high: i32) -> i32 {
    start.min(high - length).max(low)
}

/// `rect` moved — and, only if it is larger, shrunk — so it lies wholly inside
/// `work`. A window that fits keeps its size and moves as little as it can.
pub fn fit_inside(rect: ScreenRect, work: ScreenRect) -> ScreenRect {
    let width = rect.width().min(work.width());
    let height = rect.height().min(work.height());
    let left = keep_inside(rect.left, width, work.left, work.right);
    let top = keep_inside(rect.top, height, work.top, work.bottom);
    ScreenRect::new(left, top, left + width, top + height)
}

/// `rect`'s size (no larger than `work`), centred in `work`.
pub fn centre_inside(rect: ScreenRect, work: ScreenRect) -> ScreenRect {
    let width = rect.width().min(work.width());
    let height = rect.height().min(work.height());
    let (left, top) = centred_origin(work, width, height, work);
    ScreenRect::new(left, top, left + width, top + height)
}

// ---------------------------------------------------------------------------
// Q65: the Studio window's placement, kept across launches
// ---------------------------------------------------------------------------

/// The shape of `appearance/window-state.json`. Bumped only if the meaning of
/// a field changes; a file with another version is ignored, never guessed at.
pub const PLACEMENT_VERSION: u32 = 1;

/// A monitor as the placement remembers it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedMonitor {
    /// The whole monitor.
    pub bounds: ScreenRect,
    /// The monitor without the taskbar.
    pub work: ScreenRect,
}

/// Where the Studio window was, as it is written to the profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedPlacement {
    pub version: u32,
    /// Maximized — or minimized from maximized, which comes back maximized.
    pub maximized: bool,
    /// The window's bounds when it is neither maximized nor minimized: what
    /// "Restore down" goes back to, and where a maximized window maximizes.
    pub normal: ScreenRect,
    /// The monitor `normal` is on. Missing only in a file this build did not
    /// write, and then the monitor is inferred from `normal`.
    #[serde(default)]
    pub monitor: Option<SavedMonitor>,
}

/// A monitor connected now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Monitor {
    pub bounds: ScreenRect,
    pub work: ScreenRect,
    pub primary: bool,
}

/// What the Studio window is given at launch, before it is first shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RestorePlan {
    pub normal: ScreenRect,
    pub maximized: bool,
}

/// THE DECISION for Q65, pure so it is pinned without a display.
///
/// * Nothing usable saved (first launch, another version, a degenerate
///   rectangle, no monitor at all): `None`, and the window keeps today's
///   default size and position.
/// * The monitor it was on is still connected (same bounds): it comes back
///   there, moved and if need be shrunk to lie wholly inside that monitor's
///   work area — never under the taskbar, never off the edge.
/// * That monitor is gone (unplugged, or the layout changed): it comes back on
///   the PRIMARY monitor, at its size where that fits, centred.
/// * The maximized flag is carried as it was saved; a maximized window
///   maximizes on the monitor its restored bounds are on.
pub fn plan_restore(saved: &SavedPlacement, monitors: &[Monitor]) -> Option<RestorePlan> {
    if saved.version != PLACEMENT_VERSION || saved.normal.is_empty() {
        return None;
    }
    let primary = monitors
        .iter()
        .filter(|monitor| !monitor.work.is_empty())
        .find(|monitor| monitor.primary)
        .or_else(|| monitors.iter().find(|monitor| !monitor.work.is_empty()))?;
    let still_there = |remembered: &SavedMonitor| {
        monitors
            .iter()
            .find(|monitor| !monitor.work.is_empty() && monitor.bounds == remembered.bounds)
    };
    let target = match &saved.monitor {
        Some(remembered) => still_there(remembered),
        None => monitors
            .iter()
            .filter(|monitor| !monitor.work.is_empty())
            .filter(|monitor| monitor.work.overlap_area(&saved.normal) > 0)
            .max_by_key(|monitor| monitor.work.overlap_area(&saved.normal)),
    };
    let normal = match target {
        Some(monitor) => fit_inside(saved.normal, monitor.work),
        None => centre_inside(saved.normal, primary.work),
    };
    Some(RestorePlan {
        normal,
        maximized: saved.maximized,
    })
}

/// The Studio window's placement in the profile:
/// `<profile>/appearance/window-state.json`, next to the menu keymap and the
/// app icon choice, the other window chrome the shell remembers.
#[derive(Debug, Clone)]
pub struct WindowStateStore {
    path: std::path::PathBuf,
}

impl WindowStateStore {
    pub fn new(user_data_path: &std::path::Path) -> Self {
        Self {
            path: user_data_path.join("appearance").join("window-state.json"),
        }
    }

    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// `None` for a missing or unreadable file: a launch never fails over
    /// where a window was.
    pub fn load(&self) -> Option<SavedPlacement> {
        let bytes = std::fs::read(&self.path).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    /// Written whole, through a temporary file and a rename, so a crash mid-
    /// write leaves the previous placement rather than half a file.
    pub fn save(&self, placement: &SavedPlacement) -> std::io::Result<()> {
        let mut bytes = serde_json::to_vec_pretty(placement)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
        bytes.push(b'\n');
        codevalanche_fs_journal::atomic::replace_file(&self.path, &bytes).map_err(std::io::Error::other)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL_HD_WORK: ScreenRect = ScreenRect::new(0, 0, 1920, 1040);

    /// Q69 AS MEASURED: the Studio maximized on a 1920x1080 display, the
    /// dialog 960x540. Centred means the dialog's middle is the window's
    /// middle, not the screen's top-left corner where 0.2.7820 put it.
    #[test]
    fn a_dialog_is_centred_on_a_maximized_owner() {
        let owner = ScreenRect::new(0, 0, 1920, 1040);
        assert_eq!(centred_origin(owner, 960, 540, FULL_HD_WORK), (480, 250));
    }

    #[test]
    fn a_dialog_is_centred_on_a_window_that_is_not_maximized() {
        // The rect the Studio came back at after the update restart.
        let owner = ScreenRect::new(147, 113, 1600, 1081);
        let (left, top) = centred_origin(owner, 960, 540, FULL_HD_WORK);
        assert_eq!((left, top), (393, 327));
        // Same middle, to the pixel.
        assert_eq!(left + 960 / 2, owner.left + owner.width() / 2);
        assert_eq!(top + 540 / 2, owner.top + owner.height() / 2);
    }

    /// An owner dragged mostly off the right edge: centring alone would put
    /// half the dialog off screen, so it slides back onto the monitor.
    #[test]
    fn a_dialog_never_leaves_the_owners_monitor() {
        let owner = ScreenRect::new(1500, 700, 2700, 1500);
        let (left, top) = centred_origin(owner, 960, 540, FULL_HD_WORK);
        assert_eq!((left, top), (1920 - 960, 1040 - 540));
        let owner_up_left = ScreenRect::new(-900, -600, 300, 200);
        assert_eq!(centred_origin(owner_up_left, 960, 540, FULL_HD_WORK), (0, 0));
    }

    /// Larger than the monitor's work area: the top-left corner (title and
    /// first controls) is what stays visible.
    #[test]
    fn a_dialog_larger_than_the_work_area_keeps_its_top_left_on_screen() {
        let owner = ScreenRect::new(0, 0, 1920, 1040);
        assert_eq!(centred_origin(owner, 2400, 1300, FULL_HD_WORK), (0, 0));
    }

    /// A second monitor to the LEFT of the primary has negative coordinates;
    /// nothing in the arithmetic may assume the origin is the corner.
    #[test]
    fn a_monitor_left_of_the_primary_is_handled_in_negative_coordinates() {
        let left_monitor_work = ScreenRect::new(-2560, 0, 0, 1400);
        let owner = ScreenRect::new(-2400, 100, -400, 1300);
        assert_eq!(
            centred_origin(owner, 1000, 600, left_monitor_work),
            (-1900, 400)
        );
    }

    #[test]
    fn overlap_is_zero_for_rectangles_that_only_touch() {
        let a = ScreenRect::new(0, 0, 100, 100);
        assert_eq!(a.overlap_area(&ScreenRect::new(100, 0, 200, 100)), 0);
        assert_eq!(a.overlap_area(&ScreenRect::new(50, 50, 150, 150)), 2_500);
        assert_eq!(a.overlap_area(&a), 10_000);
        assert!(ScreenRect::new(5, 5, 5, 50).is_empty());
        assert_eq!(a.moved_to(-10, 20), ScreenRect::new(-10, 20, 90, 120));
    }

    // -----------------------------------------------------------------
    // Q65: the restore decision
    // -----------------------------------------------------------------

    const PRIMARY: Monitor = Monitor {
        bounds: ScreenRect::new(0, 0, 1920, 1080),
        work: ScreenRect::new(0, 0, 1920, 1040),
        primary: true,
    };
    /// A second, larger monitor to the LEFT of the primary.
    const LEFT: Monitor = Monitor {
        bounds: ScreenRect::new(-2560, -200, 0, 1240),
        work: ScreenRect::new(-2560, -200, 0, 1200),
        primary: false,
    };

    fn saved(maximized: bool, normal: ScreenRect, monitor: Option<Monitor>) -> SavedPlacement {
        SavedPlacement {
            version: PLACEMENT_VERSION,
            maximized,
            normal,
            monitor: monitor.map(|monitor| SavedMonitor {
                bounds: monitor.bounds,
                work: monitor.work,
            }),
        }
    }

    /// Q65 AS REPORTED: maximized before "Restart to update", maximized after,
    /// and "Restore down" still goes back to the window it was.
    #[test]
    fn a_maximized_window_comes_back_maximized_over_its_own_restored_bounds() {
        let normal = ScreenRect::new(147, 113, 1600, 1081);
        let plan = plan_restore(&saved(true, normal, Some(PRIMARY)), &[PRIMARY]).expect("a plan");
        assert!(plan.maximized);
        // 1081 is below the 1040 work area: pulled up, same size.
        assert_eq!(plan.normal, ScreenRect::new(147, 72, 1600, 1040));
    }

    #[test]
    fn a_window_that_was_not_maximized_comes_back_where_it_was() {
        let normal = ScreenRect::new(200, 100, 1400, 900);
        let plan = plan_restore(&saved(false, normal, Some(PRIMARY)), &[PRIMARY, LEFT]).expect("a plan");
        assert_eq!(plan, RestorePlan { normal, maximized: false });
        let on_left = ScreenRect::new(-2400, -100, -800, 900);
        let plan = plan_restore(&saved(false, on_left, Some(LEFT)), &[PRIMARY, LEFT]).expect("a plan");
        assert_eq!(plan.normal, on_left, "a monitor left of and above the primary is a place too");
    }

    /// The monitor is gone (unplugged): the window never comes back off
    /// screen; it comes back on the primary monitor, centred, at its size.
    #[test]
    fn a_window_whose_monitor_is_gone_comes_back_centred_on_the_primary() {
        let on_left = ScreenRect::new(-2400, -100, -800, 900);
        let plan = plan_restore(&saved(true, on_left, Some(LEFT)), &[PRIMARY]).expect("a plan");
        assert_eq!(plan.normal, ScreenRect::new(160, 20, 1760, 1020));
        assert!(plan.maximized, "it still maximizes, now on the primary");
        for monitor in [PRIMARY] {
            assert_eq!(fit_inside(plan.normal, monitor.work), plan.normal, "wholly on screen");
        }
    }

    /// A monitor that is still there but changed resolution has other bounds,
    /// so it counts as gone: the saved rectangle may no longer fit it.
    #[test]
    fn a_monitor_with_other_bounds_is_not_the_monitor_the_window_was_on() {
        let smaller = Monitor {
            bounds: ScreenRect::new(0, 0, 1280, 720),
            work: ScreenRect::new(0, 0, 1280, 680),
            primary: true,
        };
        let plan = plan_restore(&saved(false, ScreenRect::new(300, 200, 1800, 1000), Some(PRIMARY)), &[smaller])
            .expect("a plan");
        // Wider and taller than the new work area: shrunk to it, centred.
        assert_eq!(plan.normal, ScreenRect::new(0, 0, 1280, 680));
    }

    #[test]
    fn a_window_partly_off_its_monitor_is_pulled_wholly_onto_it() {
        let hanging = ScreenRect::new(1500, 900, 2500, 1500);
        let plan = plan_restore(&saved(false, hanging, Some(PRIMARY)), &[PRIMARY, LEFT]).expect("a plan");
        assert_eq!(plan.normal, ScreenRect::new(920, 440, 1920, 1040));
    }

    /// An older file (no monitor recorded) is placed on the monitor it
    /// overlaps most, or on the primary when it overlaps none.
    #[test]
    fn without_a_recorded_monitor_the_window_goes_where_it_overlaps_most() {
        let mostly_left = ScreenRect::new(-900, 100, 300, 800);
        let plan = plan_restore(&saved(false, mostly_left, None), &[PRIMARY, LEFT]).expect("a plan");
        assert_eq!(plan.normal, ScreenRect::new(-1200, 100, 0, 800));
        let nowhere = ScreenRect::new(9000, 9000, 9800, 9600);
        let plan = plan_restore(&saved(false, nowhere, None), &[PRIMARY, LEFT]).expect("a plan");
        assert_eq!(plan.normal, ScreenRect::new(560, 220, 1360, 820));
    }

    /// First launch and anything unusable keep today's default.
    #[test]
    fn nothing_usable_saved_means_the_default_window() {
        let normal = ScreenRect::new(0, 0, 800, 600);
        let mut other_version = saved(false, normal, Some(PRIMARY));
        other_version.version = PLACEMENT_VERSION + 1;
        assert_eq!(plan_restore(&other_version, &[PRIMARY]), None);
        assert_eq!(plan_restore(&saved(false, ScreenRect::new(10, 10, 10, 400), None), &[PRIMARY]), None);
        assert_eq!(plan_restore(&saved(false, normal, None), &[]), None);
    }

    #[test]
    fn corrupt_profile_coordinates_are_rejected_before_geometry_arithmetic() {
        let profile = tempfile::tempdir().expect("tempdir");
        let store = WindowStateStore::new(profile.path());
        for normal in [
            ScreenRect::new(i32::MIN, 0, i32::MAX, 600),
            ScreenRect::new(0, i32::MIN, 800, i32::MAX),
            ScreenRect::new(i32::MAX, 0, i32::MIN, 600),
        ] {
            store.save(&saved(false, normal, None)).expect("save external profile bytes");
            let loaded = store.load().expect("valid JSON with invalid coordinates");
            assert_eq!(plan_restore(&loaded, &[PRIMARY]), None);
        }
    }

    #[test]
    fn restore_ignores_monitors_with_unusable_work_areas() {
        let placement = saved(false, ScreenRect::new(10, 20, 810, 620), None);
        for work in [
            ScreenRect::new(i32::MIN, 0, i32::MAX, 600),
            ScreenRect::new(0, 0, 0, 600),
            ScreenRect::new(100, 0, -100, 600),
        ] {
            let invalid = Monitor { work, ..PRIMARY };
            assert_eq!(plan_restore(&placement, &[invalid]), None);
            assert_eq!(plan_restore(&placement, &[invalid, PRIMARY]).expect("usable monitor").normal, placement.normal);
        }
    }

    #[test]
    fn the_placement_round_trips_through_the_profile_and_garbage_reads_as_nothing() {
        let profile = tempfile::tempdir().expect("tempdir");
        let store = WindowStateStore::new(profile.path());
        assert!(store.path().ends_with(std::path::Path::new("appearance").join("window-state.json")));
        assert_eq!(store.load(), None, "first launch: nothing saved");

        let placement = saved(true, ScreenRect::new(147, 113, 1600, 1081), Some(PRIMARY));
        store.save(&placement).expect("save");
        assert_eq!(store.load(), Some(placement.clone()));
        assert!(
            !store.path().with_extension("json.tmp").exists(),
            "the temporary file is renamed into place"
        );

        std::fs::write(store.path(), b"{ not json").expect("corrupt it");
        assert_eq!(store.load(), None, "a corrupt file is ignored, not a failed launch");
    }
}
