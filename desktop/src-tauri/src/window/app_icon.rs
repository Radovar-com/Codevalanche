//! Putting the chosen app icon on the actual window and taskbar.
//!
//! ## What was broken
//!
//! `HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 19: `appIcon.set` persisted the
//! preference, reported success, and never touched a native surface — the
//! window and the taskbar kept the shipped tile forever. The preference module
//! [`crate::commands::platform::AppIconStore`] even says so in its header
//! ("Applying the icon … stays with the shell authority"); nothing ever picked
//! that up.
//!
//! Two halves were missing, and the second is the one that makes the feature
//! honest:
//!
//! * **apply** — put the icon on the window, and
//! * **restore** — put the PERSISTED choice back at launch, so a selection
//!   survives a restart instead of reverting to the bundled icon while the
//!   Settings screen keeps claiming it is set.
//!
//! ## Where the icons come from
//!
//! `app-icons/`, staged into `resources/app-icons/` in a packaged install and
//! read from the crate directory in a source run. The renderer NEVER supplies a
//! path — it sends one of three ids and this module resolves the file — so a
//! compromised renderer cannot aim `LoadImageW` at a file of its choosing.
//!
//! ## Windows only, and said so
//!
//! `WM_SETICON` is the surface that changes both the window's own icon and its
//! taskbar button. macOS uses the bundle icon and has no per-window equivalent;
//! Linux depends on the desktop environment. Off Windows the applier reports
//! the surfaces it SKIPPED rather than claiming an apply that did not happen —
//! the contract has fields for exactly that
//! (`CodevalancheDesktopHostAppIconSetResult.applied` / `.skipped`).

use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What one apply attempt actually did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IconApplication {
    /// Surfaces that now carry the icon, e.g. `["window", "taskbar"]`.
    pub applied: Vec<&'static str>,
    /// Surfaces this platform or build cannot change, and why-by-name.
    pub skipped: Vec<&'static str>,
}

/// Applies one of the three app-icon ids to the running window.
///
/// An id, never a path: see the module header.
///
/// The error side is a unit deliberately: the only failure is "the OS would not
/// take this icon", it carries no data the caller could act on differently, and
/// the caller's single decision is whether to roll back. A typed error here
/// would be a name with nothing behind it.
#[allow(clippy::result_unit_err)]
pub type IconApplier = Arc<dyn Fn(&str) -> Result<IconApplication, ()> + Send + Sync>;

/// The applier for a build with no native icon surface. It SKIPS rather than
/// failing — an id that cannot be applied on this platform is not an error, and
/// the answer says which surfaces went untouched.
pub fn unsupported_platform_applier() -> IconApplier {
    Arc::new(|_icon_id: &str| Ok(nothing_applied()))
}

/// Every surface a Windows apply can reach, in the order the log reads best.
///
/// `dock` is deliberately absent: it is macOS's, the contract carries it for
/// that platform, and listing it in a Windows skip would be noise about a
/// surface this build has no opinion on.
pub const APPLICABLE_SURFACES: &[&str] = &["window", "taskbar", "shortcut"];

/// An apply that reached nothing, said honestly.
///
/// Used for every "cannot" branch -- no icon directory, no such file, no
/// window, no handle. Each of those leaves the app wearing what it already
/// wore, and naming all three surfaces is what stops `main.log` from reporting
/// a partial success that did not happen.
pub fn nothing_applied() -> IconApplication {
    IconApplication {
        applied: Vec::new(),
        skipped: APPLICABLE_SURFACES.to_vec(),
    }
}

/// Fold the window apply and the shortcut apply into one answer.
///
/// WHY A MERGE AND NOT A CONCATENATION. Both halves can speak about
/// `"taskbar"`: `WM_SETICON` changes the running window's button, and the
/// pinned shortcut is what that button draws once the app is pinned. Appending
/// the two skip lists would put `"taskbar"` in `applied` AND in `skipped` in
/// the ordinary case where the app is running but not pinned, and a reader --
/// the log line, or the Settings panel -- cannot act on an answer that says
/// both. A surface is applied if ANY half reached it, and skipped only if
/// neither did.
pub fn merge_applications(
    window: &IconApplication,
    shortcuts: &crate::window::shortcut_icon::ShortcutOutcome,
) -> IconApplication {
    let mut applied: Vec<&'static str> = Vec::new();
    for surface in APPLICABLE_SURFACES {
        if window.applied.contains(surface) || shortcuts.applied.contains(surface) {
            applied.push(surface);
        }
    }
    let skipped = APPLICABLE_SURFACES
        .iter()
        .copied()
        .filter(|surface| !applied.contains(surface))
        .collect();
    IconApplication { applied, skipped }
}

/// Every file name an id may be found under, most specific first.
///
/// WHAT DEFECT THIS PREVENTS. The default icon ships under a DIFFERENT NAME
/// than it has in the source tree. `scripts/codevalanche-desktop-tauri-payload.mjs`
/// maps
///
/// ```text
/// "app-icons/icon.ico": "resources/app-icons/codevalanche-app-icon-default.ico"
/// ```
///
/// so a packaged install has `resources/app-icons/codevalanche-app-icon-default.ico`
/// and no `icon.ico` at all. The resolver used to answer `icon.ico` and only
/// `icon.ico`, so in the
/// SHIPPED app -- and only in the shipped app, since a source run reads the
/// crate directory where `icon.ico` does exist -- choosing "Default" resolved
/// to nothing, took the missing-file branch and reported an empty apply. The
/// selection was persisted and the window kept whatever it already wore, which
/// is the "the picker does not do anything" shape exactly.
///
/// Both names are tried rather than renaming either one: the source name is
/// what `tauri.conf.json` builds the executable and the installer from, and the
/// packaged name is what is on disk in an install that is already out there.
pub fn icon_file_names(icon_id: &str) -> &'static [&'static str] {
    match icon_id {
        "light" => &["codevalanche-app-icon-light.ico"],
        "blue" => &["codevalanche-app-icon-blue.ico"],
        "midnight" => &["codevalanche-app-icon-midnight.ico"],
        _ => &["codevalanche-app-icon-default.ico", "icon.ico"],
    }
}

/// The icons staged beside the executable, or the crate's own copies in a
/// source run.
pub fn app_icon_directory() -> Option<std::path::PathBuf> {
    icon_directory(
        crate::bootstrap::packaged_resources_dir().as_deref(),
        Some(std::path::Path::new(env!("CARGO_MANIFEST_DIR"))),
    )
}

/// Where the staged icons live: `<exe>/resources/app-icons` in a packaged
/// install, the crate's own `app-icons/` in a source run.
///
/// Returns `None` when neither exists, which is a skip and not a failure.
pub fn icon_directory(packaged_resources: Option<&Path>, source_root: Option<&Path>) -> Option<PathBuf> {
    packaged_resources
        .map(|resources| resources.join("app-icons"))
        .filter(|candidate| candidate.is_dir())
        .or_else(|| {
            source_root
                .map(|root| root.join("app-icons"))
                .filter(|candidate| candidate.is_dir())
        })
}

/// Resolve an id to a file that exists, INSIDE the icon directory.
///
/// The containment check is belt and braces: the id vocabulary is closed and
/// the file names are constants, so nothing a renderer sends reaches here — but
/// a future id built from user input would be caught rather than followed.
pub fn resolve_icon_path(directory: &Path, icon_id: &str) -> Option<PathBuf> {
    let root = dunce::canonicalize(directory).ok()?;
    icon_file_names(icon_id).iter().find_map(|name| {
        let resolved = dunce::canonicalize(directory.join(name)).ok()?;
        if !resolved.starts_with(&root) || !resolved.is_file() {
            return None;
        }
        Some(resolved)
    })
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, LoadImageW, SendMessageW, ICON_BIG, ICON_SMALL, IMAGE_ICON,
        LR_LOADFROMFILE, SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON, WM_SETICON,
    };

    /// `WM_SETICON` with ONE HANDLE PER METRIC.
    ///
    /// BIG is the alt-tab and taskbar icon, SMALL is the window's own corner.
    /// Setting one and not the other leaves the two disagreeing, which is what
    /// a half-applied icon looks like to a user.
    ///
    /// WHAT DEFECT THIS PREVENTS. The previous version loaded the file ONCE
    /// with `LR_DEFAULTSIZE` and sent the same handle to both metrics.
    /// `LR_DEFAULTSIZE` resolves to `SM_CXICON` -- the LARGE metric, 32px at
    /// 100% scaling -- so the small metric was handed a 32px icon and Windows
    /// squeezed it into a 16px corner. Asking `LoadImageW` for the exact metric
    /// makes it pick the frame that size out of the .ico instead, which is what
    /// the 16/20/24/32/40/48 family in those files is for.
    #[allow(clippy::result_unit_err)]
    pub fn apply_to_window(hwnd: isize, icon_path: &Path) -> Result<IconApplication, ()> {
        let wide: Vec<u16> = icon_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: wide is a NUL-terminated path that outlives the synchronous load. Null
        // results are checked before use.
        let load = |width: i32, height: i32| unsafe {
            LoadImageW(
                std::ptr::null_mut(),
                wide.as_ptr(),
                IMAGE_ICON,
                width,
                height,
                LR_LOADFROMFILE,
            )
        };
        let (large_width, large_height) =
            // SAFETY: GetSystemMetrics reads fixed system indices and takes no pointers.
            unsafe { (GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON)) };
        let (small_width, small_height) =
            // SAFETY: GetSystemMetrics reads fixed system indices and takes no pointers.
            unsafe { (GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON)) };
        let large = load(large_width, large_height);
        let small = load(small_width, small_height);
        if large.is_null() || small.is_null() {
            return Err(());
        }
        let window = hwnd as HWND;
        // SAFETY: The window handle is provided by Tauri, and both icon handles were
        // checked non-null. WM_SETICON consumes values only; the icons remain allocated
        // while displayed.
        unsafe {
            SendMessageW(
                window,
                WM_SETICON,
                ICON_BIG as WPARAM,
                large as isize as LPARAM,
            );
            SendMessageW(
                window,
                WM_SETICON,
                ICON_SMALL as WPARAM,
                small as isize as LPARAM,
            );
        }
        // The handles are deliberately NOT destroyed: the window owns them for
        // as long as it displays them, and freeing them here would leave the
        // window pointing at released memory. Windows reclaims them with the
        // process.
        Ok(IconApplication {
            applied: vec!["window", "taskbar"],
            skipped: Vec::new(),
        })
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    #[allow(clippy::result_unit_err)]
    pub fn apply_to_window(_hwnd: isize, _icon_path: &Path) -> Result<IconApplication, ()> {
        Ok(IconApplication {
            applied: Vec::new(),
            skipped: vec!["window", "taskbar"],
        })
    }
}

pub use platform::apply_to_window;

/// The production applier: resolve the id inside the staged icon directory and
/// put it on the Studio window.
///
/// A missing directory or a missing file is a SKIP, not a failure: an install
/// that did not stage the optional icons should not make the Settings toggle
/// look broken. A file that is there and will not load IS a failure, because
/// that is a real defect the user can see.
pub fn window_icon_applier<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    icon_directory: Option<PathBuf>,
) -> IconApplier {
    Arc::new(move |icon_id: &str| {
        let Some(directory) = icon_directory.as_ref() else {
            return Ok(nothing_applied());
        };
        let Some(path) = resolve_icon_path(directory, icon_id) else {
            return Ok(nothing_applied());
        };
        // THE SHORTCUTS ARE DONE FIRST, and unconditionally. A pinned taskbar
        // button draws the SHORTCUT's icon, not the window's, so a run that
        // stopped at `WM_SETICON` -- which is what this applier used to be --
        // left the one surface the owner was looking at untouched while
        // reporting `applied: [window, taskbar]`. Doing it before the window
        // also means a failure to find the Studio window (a set that arrives
        // during teardown, say) still reaches the taskbar.
        let shortcuts = crate::window::shortcut_icon::apply_to_shortcuts(&path);

        use tauri::Manager as _;
        let window = app
            .get_webview_window(crate::MAIN_STUDIO_LABEL)
            .and_then(|window| window.hwnd_or_zero().ok())
            .filter(|handle| *handle != 0)
            .map(|handle| apply_to_window(handle, &path));
        match window {
            // The window refused the icon it was handed. That is a real defect
            // the user can see, and it stays a failure even though the
            // shortcuts may have taken it.
            Some(Err(())) => Err(()),
            Some(Ok(applied)) => Ok(merge_applications(&applied, &shortcuts)),
            // No window to put an icon on: not a failure, and the shortcut half
            // still counts.
            None => Ok(merge_applications(&IconApplication::default(), &shortcuts)),
        }
    })
}

/// A window handle, or zero on a platform/runtime that has none.
///
/// A trait rather than a direct `window.hwnd()` call so the non-Windows build
/// compiles without the Windows-only method.
trait WindowHandle {
    fn hwnd_or_zero(&self) -> Result<isize, ()>;
}

#[cfg(windows)]
impl<R: tauri::Runtime> WindowHandle for tauri::WebviewWindow<R> {
    fn hwnd_or_zero(&self) -> Result<isize, ()> {
        self.hwnd().map(|handle| handle.0 as isize).map_err(|_| ())
    }
}

#[cfg(not(windows))]
impl<R: tauri::Runtime> WindowHandle for tauri::WebviewWindow<R> {
    fn hwnd_or_zero(&self) -> Result<isize, ()> {
        Ok(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn every_icon_id_names_a_file_that_actually_ships() {
        // The crate's own `app-icons/` is the source of truth for what the
        // packaged `resources/app-icons/` will contain. A renamed or deleted
        // icon fails here rather than at runtime, where it would read as a
        // silent skip.
        //
        // Asked through `resolve_icon_path`, which is the function the running
        // app calls: a table that named a file nobody ships would pass a test
        // that only read the table, and fail here.
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("app-icons");
        let mut resolved = std::collections::BTreeSet::new();
        for icon_id in crate::commands::platform::APP_ICON_IDS {
            let file = resolve_icon_path(&source, icon_id).unwrap_or_else(|| {
                panic!(
                    "{icon_id} resolves to none of {:?} under {}",
                    icon_file_names(icon_id),
                    source.display()
                )
            });
            resolved.insert(file);
        }
        // The three ids resolve to three DIFFERENT files, or two of the
        // choices are the same icon wearing different names.
        assert_eq!(resolved.len(), crate::commands::platform::APP_ICON_IDS.len());
    }

    #[test]
    fn an_unknown_id_falls_back_to_the_shipped_default_rather_than_a_stray_path() {
        // Asserted about `icon_file_names`, the table `resolve_icon_path`
        // actually reads. The property is not "the default id is spelled
        // right" but "no id, however hostile, can put a path fragment into a
        // name that is about to be joined onto the icon directory".
        for hostile in ["", "../../windows/system32/shell32", "midnight/../../evil"] {
            assert_eq!(
                icon_file_names(hostile),
                icon_file_names("default"),
                "an unknown id must take the default arm"
            );
        }
        for icon_id in ["", "../../windows/system32/shell32", "light", "midnight", "default"] {
            for name in icon_file_names(icon_id) {
                assert!(
                    !name.contains('/') && !name.contains('\\') && !name.contains(".."),
                    "{icon_id} names {name}, which is a path and not a file name"
                );
            }
        }
    }

    #[test]
    fn the_packaged_directory_wins_and_a_missing_one_is_none() {
        let root = tempdir().expect("tempdir");
        let packaged = root.path().join("resources");
        let source = root.path().join("crate");
        std::fs::create_dir_all(packaged.join("app-icons")).expect("packaged icons");
        std::fs::create_dir_all(source.join("app-icons")).expect("source icons");

        assert_eq!(
            icon_directory(Some(&packaged), Some(&source)),
            Some(packaged.join("app-icons"))
        );
        assert_eq!(
            icon_directory(None, Some(&source)),
            Some(source.join("app-icons"))
        );
        assert_eq!(icon_directory(None, None), None);
        // A packaged root with no icons falls through to the source tree rather
        // than resolving to a directory that is not there.
        let empty = root.path().join("empty");
        std::fs::create_dir_all(&empty).expect("empty");
        assert_eq!(
            icon_directory(Some(&empty), Some(&source)),
            Some(source.join("app-icons"))
        );
    }

    #[test]
    fn resolution_stays_inside_the_icon_directory() {
        let root = tempdir().expect("tempdir");
        let icons = root.path().join("app-icons");
        std::fs::create_dir_all(&icons).expect("icons");
        std::fs::write(icons.join("icon.ico"), b"not a real ico").expect("icon");

        assert_eq!(
            resolve_icon_path(&icons, "default"),
            Some(dunce::canonicalize(icons.join("icon.ico")).expect("canonical"))
        );
        // A file the directory does not have is a skip, not a guess.
        assert_eq!(resolve_icon_path(&icons, "light"), None);
        // And an id that is not one of the three resolves to the default, which
        // is inside the directory — never to something outside it.
        assert!(resolve_icon_path(&icons, "../../evil")
            .is_some_and(|path| path.ends_with("icon.ico")));
    }

    #[test]
    fn a_build_with_no_native_surface_reports_the_skip_instead_of_a_false_apply() {
        let applier = unsupported_platform_applier();
        let outcome = applier("midnight").expect("skip is not a failure");
        assert!(outcome.applied.is_empty());
        // The shortcut is named too: a platform with no window surface has no
        // .lnk either, and a skip list that stops at two surfaces reads as
        // "the shortcut is fine", which it is not.
        assert_eq!(outcome.skipped, vec!["window", "taskbar", "shortcut"]);
    }

    #[test]
    fn the_default_id_resolves_in_a_packaged_layout_and_not_only_in_the_source_tree() {
        // THE DEFECT. `scripts/codevalanche-desktop-tauri-payload.mjs` stages
        // `app-icons/icon.ico` as `resources/app-icons/codevalanche-app-icon-default.ico`,
        // so a packaged install has the renamed file and NO `icon.ico`. The
        // resolver only ever looked for `icon.ico`, so choosing "Default" in
        // the shipped app resolved to nothing and applied nothing -- while a
        // source run, where `icon.ico` is right there in the crate, worked.
        let root = tempdir().expect("tempdir");
        let packaged = root.path().join("app-icons");
        std::fs::create_dir_all(&packaged).expect("packaged icons");
        std::fs::write(
            packaged.join("codevalanche-app-icon-default.ico"),
            b"staged default",
        )
        .expect("staged default");

        assert_eq!(
            resolve_icon_path(&packaged, "default"),
            Some(
                dunce::canonicalize(packaged.join("codevalanche-app-icon-default.ico"))
                    .expect("canonical")
            ),
            "the packaged default must resolve under the name packaging gives it"
        );

        // And the source layout, which has the other name, still resolves.
        let source = root.path().join("source-icons");
        std::fs::create_dir_all(&source).expect("source icons");
        std::fs::write(source.join("icon.ico"), b"source default").expect("source default");
        assert_eq!(
            resolve_icon_path(&source, "default"),
            Some(dunce::canonicalize(source.join("icon.ico")).expect("canonical"))
        );
    }

    #[test]
    fn the_packaged_name_wins_when_an_install_somehow_has_both() {
        let root = tempdir().expect("tempdir");
        let icons = root.path().join("app-icons");
        std::fs::create_dir_all(&icons).expect("icons");
        std::fs::write(icons.join("icon.ico"), b"source").expect("source");
        std::fs::write(icons.join("codevalanche-app-icon-default.ico"), b"staged").expect("staged");
        assert!(resolve_icon_path(&icons, "default")
            .is_some_and(|path| path.ends_with("codevalanche-app-icon-default.ico")));
    }

    #[test]
    fn a_taskbar_reached_through_the_pinned_shortcut_is_not_also_reported_as_skipped() {
        use crate::window::shortcut_icon::ShortcutOutcome;

        // The ordinary running-and-pinned case: WM_SETICON took the window and
        // its button, and the pinned .lnk took the icon too.
        let merged = merge_applications(
            &IconApplication {
                applied: vec!["window", "taskbar"],
                skipped: Vec::new(),
            },
            &ShortcutOutcome {
                applied: vec!["taskbar", "shortcut"],
                skipped: Vec::new(),
            },
        );
        assert_eq!(merged.applied, vec!["window", "taskbar", "shortcut"]);
        assert!(merged.skipped.is_empty());

        // Running but never pinned and with no Start menu entry: the window
        // and its button changed, the shortcut surface did not exist.
        let unpinned = merge_applications(
            &IconApplication {
                applied: vec!["window", "taskbar"],
                skipped: Vec::new(),
            },
            &ShortcutOutcome {
                applied: Vec::new(),
                skipped: vec!["taskbar", "shortcut"],
            },
        );
        assert_eq!(unpinned.applied, vec!["window", "taskbar"]);
        assert_eq!(
            unpinned.skipped,
            vec!["shortcut"],
            "taskbar was reached by WM_SETICON, so it must not also be skipped"
        );
    }

    #[test]
    fn a_shortcut_only_apply_still_reports_the_taskbar_it_reached() {
        use crate::window::shortcut_icon::ShortcutOutcome;

        // No Studio window (a set that lands during teardown), but the pinned
        // shortcut took the icon. The taskbar DID change, and an answer that
        // said otherwise would send the panel back to the previous selection.
        let merged = merge_applications(
            &IconApplication::default(),
            &ShortcutOutcome {
                applied: vec!["taskbar"],
                skipped: vec!["shortcut"],
            },
        );
        assert_eq!(merged.applied, vec!["taskbar"]);
        assert_eq!(merged.skipped, vec!["window", "shortcut"]);
    }

    #[test]
    fn every_surface_a_merge_can_name_is_one_the_contract_accepts() {
        // These lists cross the bridge; `validate_response` refuses any name
        // outside ICON_SURFACES, so an invented one would turn a working apply
        // into `platform_result_invalid`.
        for surface in APPLICABLE_SURFACES {
            assert!(crate::commands::platform::ICON_SURFACES.contains(surface));
        }
        assert!(
            !APPLICABLE_SURFACES.contains(&"dock"),
            "the dock is macOS's surface and this applier has no opinion on it"
        );
    }
}
