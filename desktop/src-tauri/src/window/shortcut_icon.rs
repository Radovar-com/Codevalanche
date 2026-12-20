//! Putting the chosen app icon on the Windows SHORTCUTS, which is what the
//! taskbar actually draws once the app is pinned.
//!
//! ## What was broken
//!
//! `logs/main.log` at boot said, truthfully:
//!
//! ```text
//! app icon restored {applied: [window, taskbar], iconId: light, skipped: [shortcut]}
//! ```
//!
//! and the owner reported that choosing an icon in Settings -> Appearance did
//! not reach the Windows taskbar. Both are consistent, because
//! [`crate::window::app_icon`] only ever sent `WM_SETICON`, and `WM_SETICON` is
//! not the whole story on Windows:
//!
//! * An UNPINNED app's taskbar button draws the window's own `WM_SETICON`
//!   icon, so the setting worked there.
//! * A PINNED app's button is the pinned shortcut. Explorer merges the running
//!   window into the pinned `.lnk` (by AppUserModelID, falling back to the
//!   executable path) and keeps drawing the SHORTCUT's icon. `WM_SETICON`
//!   changes the alt-tab entry and the window's corner and leaves that button
//!   exactly as it was.
//!
//! So the old `skipped: ["shortcut"]` was not a cosmetic gap. It was the
//! surface the owner was looking at.
//!
//! ## What this module does
//!
//! Finds the `.lnk` files that point at THIS executable -- the pinned-taskbar
//! folder, the Start menu, the desktop -- rewrites their icon location to the
//! chosen `.ico`, and tells the shell its icon cache is stale.
//!
//! ## Why it rewrites only its own shortcuts
//!
//! Every candidate is loaded and its target compared against
//! `std::env::current_exe()` before anything is written. A folder full of other
//! people's shortcuts is exactly what the pinned-taskbar folder is, and
//! repointing a stranger's icon would be a defect far worse than a stale one.
//!
//! ## Why a path is allowed here and not across the bridge
//!
//! The renderer still sends an ID and nothing else. The `.ico` path this module
//! writes into a shortcut was resolved by [`crate::window::app_icon`] from that
//! ID inside the staged icon directory, so it is one of three constants, never
//! anything a webview chose.

use std::path::{Path, PathBuf};

/// A shortcut that may need its icon rewritten, and which contract surface it
/// stands for.
///
/// The surface names come from `ICON_SURFACES` in
/// [`crate::commands::platform`] -- `applied` and `skipped` may only carry
/// those four -- so the taskbar-pinned folder reports as `"taskbar"` and the
/// Start menu and desktop report as `"shortcut"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShortcutCandidate {
    pub path: PathBuf,
    pub surface: &'static str,
}

/// What one shortcut reconciliation actually did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ShortcutOutcome {
    /// Surfaces where at least one shortcut now carries the icon. Includes a
    /// shortcut that was ALREADY correct: the user's question is "does the
    /// taskbar show my icon", not "did you write a file just now".
    pub applied: Vec<&'static str>,
    /// Surfaces this platform, install or profile has no shortcut for.
    pub skipped: Vec<&'static str>,
}

/// Every directory Windows keeps a shortcut to an installed app in, for a
/// per-user install, paired with the surface it stands for.
///
/// Env-injected rather than reading `std::env` directly so the search order is
/// a testable fact instead of something only a real profile can show.
///
/// The Start menu appears twice on purpose: the NSIS `startMenuFolder` is
/// `Codevalanche`, but an install that predates that setting -- or a user who
/// dragged the shortcut out of the folder -- leaves it directly under
/// `Programs`. Scanning both costs one `read_dir` and covers both.
pub fn shortcut_directories(
    read_env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Vec<(PathBuf, &'static str)> {
    let mut directories = Vec::new();
    if let Some(appdata) = read_env("APPDATA") {
        directories.push((
            appdata.join(r"Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"),
            "taskbar",
        ));
        let programs = appdata.join(r"Microsoft\Windows\Start Menu\Programs");
        directories.push((programs.join("Codevalanche"), "shortcut"));
        directories.push((programs, "shortcut"));
    }
    if let Some(profile) = read_env("USERPROFILE") {
        directories.push((profile.join("Desktop"), "shortcut"));
    }
    if let Some(public) = read_env("PUBLIC") {
        directories.push((public.join("Desktop"), "shortcut"));
    }
    directories
}

/// True for a file the shell would treat as a shortcut.
///
/// Case-insensitive because `Codevalanche.LNK` is the same file to Windows and
/// a case-sensitive check here would silently skip it.
pub fn is_shortcut_file(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("lnk"))
}

/// The `.lnk` files in the given directories, in the directories' own order.
///
/// A directory that is not there is not an error: a profile that never pinned
/// the app simply has no pinned-taskbar folder.
pub fn candidate_shortcuts(directories: &[(PathBuf, &'static str)]) -> Vec<ShortcutCandidate> {
    let mut candidates = Vec::new();
    for (directory, surface) in directories {
        let Ok(entries) = std::fs::read_dir(directory) else {
            continue;
        };
        let mut found: Vec<PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| is_shortcut_file(path) && path.is_file())
            .collect();
        // `read_dir` order is the filesystem's, which is not stable across
        // machines; sorting makes the log line reproducible.
        found.sort();
        for path in found {
            // The same shortcut can be reachable through two of the listed
            // directories (`Programs\Codevalanche` and `Programs`). Rewriting
            // it twice would be harmless but would double-count the surface.
            if candidates
                .iter()
                .any(|existing: &ShortcutCandidate| existing.path == path)
            {
                continue;
            }
            candidates.push(ShortcutCandidate {
                path,
                surface,
            });
        }
    }
    candidates
}

/// Do two executable paths name the same file?
///
/// Compared case-insensitively because Windows paths are, and after
/// canonicalisation so that a shortcut written through `%LOCALAPPDATA%` and an
/// `current_exe()` reported through the real directory still match.
pub fn is_same_executable(shortcut_target: &Path, running_exe: &Path) -> bool {
    fn normalise(path: &Path) -> String {
        dunce::canonicalize(path)
            .unwrap_or_else(|_| path.to_path_buf())
            .to_string_lossy()
            .to_lowercase()
    }
    !shortcut_target.as_os_str().is_empty() && normalise(shortcut_target) == normalise(running_exe)
}

/// Fold per-shortcut results into the two surface lists the contract carries.
///
/// A surface with no shortcut at all is SKIPPED, not failed: an app that was
/// never pinned has no pinned button to be wrong.
pub fn summarise(
    candidates: &[ShortcutCandidate],
    rewritten: &[bool],
    all_surfaces: &[&'static str],
) -> ShortcutOutcome {
    let mut applied: Vec<&'static str> = Vec::new();
    for (candidate, ok) in candidates.iter().zip(rewritten.iter()) {
        if *ok && !applied.contains(&candidate.surface) {
            applied.push(candidate.surface);
        }
    }
    let skipped = all_surfaces
        .iter()
        .copied()
        .filter(|surface| !applied.contains(surface))
        .collect();
    ShortcutOutcome { applied, skipped }
}

/// The surfaces a shortcut rewrite can ever reach.
pub const SHORTCUT_SURFACES: &[&str] = &["taskbar", "shortcut"];

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::core::{GUID, HRESULT};
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};

    const S_OK: HRESULT = 0;
    const S_FALSE: HRESULT = 1;
    const RPC_E_CHANGED_MODE: HRESULT = -2147417850; // 0x80010106
    /// `IShellLinkW::GetPath` documents MAX_PATH as the minimum buffer.
    const MAX_PATH: usize = 260;

    const CLSID_SHELL_LINK: GUID = GUID::from_u128(0x00021401_0000_0000_c000_000000000046);
    const IID_ISHELL_LINK_W: GUID = GUID::from_u128(0x000214f9_0000_0000_c000_000000000046);
    const IID_IPERSIST_FILE: GUID = GUID::from_u128(0x0000010b_0000_0000_c000_000000000046);

    /// The slots of `IShellLinkW` this module calls, with every slot before
    /// them held open so the offsets are the real ones.
    ///
    /// Written out rather than pulled from a crate because `windows-sys` 0.61
    /// ships constants and free functions only -- COM interfaces live in the
    /// heavier `windows` crate, and adding it to the shell for two vtables
    /// would be a large dependency for a small need. The unused slots are
    /// `usize` on purpose: naming them would invite calling them, and an
    /// interface described only as far as it is used cannot drift in the part
    /// nobody reads.
    #[repr(C)]
    struct IShellLinkWVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        get_path: unsafe extern "system" fn(*mut c_void, *mut u16, i32, *mut c_void, u32) -> HRESULT,
        get_id_list: usize,
        set_id_list: usize,
        get_description: usize,
        set_description: usize,
        get_working_directory: usize,
        set_working_directory: usize,
        get_arguments: usize,
        set_arguments: usize,
        get_hotkey: usize,
        set_hotkey: usize,
        get_show_cmd: usize,
        set_show_cmd: usize,
        get_icon_location: unsafe extern "system" fn(*mut c_void, *mut u16, i32, *mut i32) -> HRESULT,
        set_icon_location: unsafe extern "system" fn(*mut c_void, *const u16, i32) -> HRESULT,
        set_relative_path: usize,
        resolve: usize,
        set_path: usize,
    }

    /// `IPersistFile`, which is how a `.lnk` is read and written. The first
    /// slot after `IUnknown` is `IPersist::GetClassID`, which this interface
    /// inherits.
    #[repr(C)]
    struct IPersistFileVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        get_class_id: usize,
        is_dirty: usize,
        load: unsafe extern "system" fn(*mut c_void, *const u16, u32) -> HRESULT,
        save: unsafe extern "system" fn(*mut c_void, *const u16, i32) -> HRESULT,
        save_completed: usize,
        get_cur_file: usize,
    }

    /// A COM pointer that releases itself.
    ///
    /// The rewrite loop has several early returns and an `IShellLinkW` leaked
    /// on one of them would keep the shell's link object alive for the life of
    /// the process, once per selection.
    struct ComPtr(*mut c_void);

    impl Drop for ComPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: This owns one successful COM reference. Both stored
                // interface types share IUnknown's first three vtable slots;
                // release is called once on this thread.
                unsafe {
                    let vtable = *(self.0 as *mut *mut IShellLinkWVtbl);
                    ((*vtable).release)(self.0);
                }
            }
        }
    }

    fn wide(text: &Path) -> Vec<u16> {
        text.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn from_wide(buffer: &[u16]) -> PathBuf {
        let end = buffer.iter().position(|unit| *unit == 0).unwrap_or(buffer.len());
        PathBuf::from(String::from_utf16_lossy(&buffer[..end]))
    }

    /// COM on this thread, and whether WE are the one who must undo it.
    ///
    /// Tauri command threads may already be inside an apartment. Calling
    /// `CoUninitialize` on a thread we did not initialise would tear the
    /// apartment out from under whatever set it up.
    struct Apartment {
        owned: bool,
    }

    impl Apartment {
        fn enter() -> Option<Self> {
            // SAFETY: No reserved pointer is provided; initialize COM on this thread
            // before constructing any interface owners.
            let hr = unsafe {
                CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32)
            };
            match hr {
                S_OK => Some(Self { owned: true }),
                // Already initialised on this thread, in this mode or another:
                // usable either way, and not ours to undo.
                S_FALSE | RPC_E_CHANGED_MODE => Some(Self { owned: false }),
                _ => None,
            }
        }
    }

    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.owned {
                // SAFETY: owned records this thread's successful COM
                // initialization; all interface owners are dropped before this
                // apartment guard.
                unsafe { CoUninitialize() };
            }
        }
    }

    /// Rewrite one shortcut's icon, if and only if it points at `running_exe`.
    ///
    /// `Ok(true)` means the shortcut now shows `icon_path`; `Ok(false)` means
    /// it belongs to something else and was left alone. `Err(())` is a shortcut
    /// that is ours and would not take the icon.
    fn rewrite_one(link_path: &Path, icon_path: &Path, running_exe: &Path) -> Result<bool, ()> {
        let mut raw: *mut c_void = std::ptr::null_mut();
        // SAFETY: COM is initialized on this thread, both GUIDs are valid, and raw is a
        // writable local output pointer checked before adoption.
        let created = unsafe {
            CoCreateInstance(
                &CLSID_SHELL_LINK,
                std::ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_ISHELL_LINK_W,
                &mut raw,
            )
        };
        if created != S_OK || raw.is_null() {
            return Err(());
        }
        let link = ComPtr(raw);
        // SAFETY: Successful CoCreateInstance returned IShellLinkW; link owns the
        // reference and its vtable outlives every access below.
        let link_vtable = unsafe { *(link.0 as *mut *mut IShellLinkWVtbl) };

        let mut persist_raw: *mut c_void = std::ptr::null_mut();
        // SAFETY: link owns a live IShellLinkW reference; the IID is IPersistFile and
        // persist_raw is writable and checked before adoption.
        let queried = unsafe {
            ((*link_vtable).query_interface)(link.0, &IID_IPERSIST_FILE, &mut persist_raw)
        };
        if queried != S_OK || persist_raw.is_null() {
            return Err(());
        }
        let persist = ComPtr(persist_raw);
        // SAFETY: Successful QueryInterface returned IPersistFile, held alive by persist
        // until all calls finish.
        let persist_vtable = unsafe { *(persist.0 as *mut *mut IPersistFileVtbl) };

        let link_wide = wide(link_path);
        // STGM_READWRITE (0x00000002): the same object has to save afterwards.
        // SAFETY: persist owns the live IPersistFile interface on this COM thread;
        // link_wide is NUL-terminated and outlives Load.
        if unsafe { ((*persist_vtable).load)(persist.0, link_wide.as_ptr(), 0x0000_0002) } != S_OK {
            return Err(());
        }

        let mut target = [0u16; MAX_PATH];
        // `SLGP_RAWPATH` (0x4): the stored path, without letting the shell go
        // hunting for a moved target. Resolution here could pop UI or touch the
        // network on a broken shortcut, and we only want to know whose it is.
        // SAFETY: link owns IShellLinkW, target has exactly MAX_PATH writable UTF-16
        // units, and no find-data buffer is requested.
        let read = unsafe {
            ((*link_vtable).get_path)(
                link.0,
                target.as_mut_ptr(),
                MAX_PATH as i32,
                std::ptr::null_mut(),
                0x0000_0004,
            )
        };
        if read != S_OK && read != S_FALSE {
            return Err(());
        }
        if !is_same_executable(&from_wide(&target), running_exe) {
            return Ok(false);
        }

        // A shortcut that already points at this icon is left untouched.
        // Saving it anyway would restamp the file and make the shell repaint
        // every pinned button on every boot, for nothing.
        let mut current_icon = [0u16; MAX_PATH];
        let mut current_index: i32 = 0;
        // SAFETY: The live IShellLinkW writes at most MAX_PATH units to current_icon and
        // one i32 to current_index.
        let has_icon = unsafe {
            ((*link_vtable).get_icon_location)(
                link.0,
                current_icon.as_mut_ptr(),
                MAX_PATH as i32,
                &mut current_index,
            )
        };
        if has_icon == S_OK
            && current_index == 0
            && from_wide(&current_icon)
                .to_string_lossy()
                .eq_ignore_ascii_case(&icon_path.to_string_lossy())
        {
            return Ok(true);
        }

        let icon_wide = wide(icon_path);
        // SAFETY: link owns the live IShellLinkW interface; icon_wide is NUL-terminated
        // and remains allocated for this synchronous call.
        if unsafe { ((*link_vtable).set_icon_location)(link.0, icon_wide.as_ptr(), 0) } != S_OK {
            return Err(());
        }
        // `fRemember: 0` with the same path saves in place. A pinned shortcut
        // lives in a folder the user cannot be asked about, so a save that
        // moved it would be worse than no save at all.
        // SAFETY: persist owns the live IPersistFile interface; link_wide remains
        // NUL-terminated and alive during the synchronous save.
        if unsafe { ((*persist_vtable).save)(persist.0, link_wide.as_ptr(), 0) } != S_OK {
            return Err(());
        }
        Ok(true)
    }

    /// Rewrite every shortcut of ours, then tell the shell to drop the icons it
    /// cached for them.
    ///
    /// `SHChangeNotify(SHCNE_ASSOCCHANGED)` is the documented "icons you have
    /// are stale" broadcast. Without it Explorer keeps drawing the pinned
    /// button from its cache and the change appears not to have happened until
    /// the next sign-in -- which is precisely the shape of the bug being fixed,
    /// so leaving it out would swap one invisible change for another.
    pub fn apply_to_shortcuts(icon_path: &Path) -> ShortcutOutcome {
        let Ok(running_exe) = std::env::current_exe() else {
            return ShortcutOutcome {
                applied: Vec::new(),
                skipped: SHORTCUT_SURFACES.to_vec(),
            };
        };
        let Some(_apartment) = Apartment::enter() else {
            return ShortcutOutcome {
                applied: Vec::new(),
                skipped: SHORTCUT_SURFACES.to_vec(),
            };
        };
        let directories = shortcut_directories(&|key| std::env::var_os(key).map(PathBuf::from));
        let candidates = candidate_shortcuts(&directories);
        let rewritten: Vec<bool> = candidates
            .iter()
            .map(|candidate| {
                rewrite_one(&candidate.path, icon_path, &running_exe).unwrap_or(false)
            })
            .collect();
        let outcome = summarise(&candidates, &rewritten, SHORTCUT_SURFACES);
        if !outcome.applied.is_empty() {
            // SAFETY: SHCNE_ASSOCCHANGED with SHCNF_IDLIST permits null item
            // pointers and retains no Rust storage.
            unsafe {
                SHChangeNotify(
                    SHCNE_ASSOCCHANGED as i32,
                    SHCNF_IDLIST,
                    std::ptr::null(),
                    std::ptr::null(),
                );
            }
        }
        outcome
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    /// macOS uses the bundle icon and Linux the desktop entry; neither has a
    /// `.lnk`. Reported as a skip so the answer never claims a surface it did
    /// not touch.
    pub fn apply_to_shortcuts(_icon_path: &Path) -> ShortcutOutcome {
        ShortcutOutcome {
            applied: Vec::new(),
            skipped: SHORTCUT_SURFACES.to_vec(),
        }
    }
}

pub use platform::apply_to_shortcuts;

#[cfg(test)]
mod tests {
    use super::*;

    fn env_from<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<PathBuf> + 'a {
        move |key: &str| {
            pairs
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| PathBuf::from(value))
        }
    }

    #[test]
    fn the_pinned_taskbar_folder_is_searched_and_is_reported_as_the_taskbar() {
        // The whole point of the fix: the surface the owner is looking at is
        // the PINNED shortcut, so it must be in the search AND it must report
        // as "taskbar" rather than as some third name the contract refuses.
        let directories = shortcut_directories(&env_from(&[("APPDATA", r"C:\u\AppData\Roaming")]));
        let (pinned, surface) = &directories[0];
        assert!(
            pinned.to_string_lossy().replace('\\', "/").ends_with("/User Pinned/TaskBar"),
            "pinned taskbar folder must be searched first, saw {}",
            pinned.display()
        );
        assert_eq!(*surface, "taskbar");
        for (_, name) in &directories {
            assert!(
                crate::commands::platform::ICON_SURFACES.contains(name),
                "{name} is not a surface the contract allows"
            );
        }
    }

    #[test]
    fn a_profile_with_no_environment_yields_no_directories_rather_than_a_relative_path() {
        // A missing APPDATA must not turn into a scan of the process's working
        // directory, which is wherever the app happened to be launched from.
        assert!(shortcut_directories(&env_from(&[])).is_empty());
    }

    #[test]
    fn both_start_menu_shapes_are_searched_and_the_named_folder_comes_first() {
        let directories = shortcut_directories(&env_from(&[("APPDATA", r"C:\u\AppData\Roaming")]));
        let start_menu: Vec<&PathBuf> = directories
            .iter()
            .filter(|(path, _)| path.to_string_lossy().contains("Start Menu"))
            .map(|(path, _)| path)
            .collect();
        assert_eq!(start_menu.len(), 2);
        assert!(start_menu[0].to_string_lossy().replace('\\', "/").ends_with("/Programs/Codevalanche"));
        assert!(start_menu[1].to_string_lossy().replace('\\', "/").ends_with("/Programs"));
    }

    #[test]
    fn only_shortcut_files_are_candidates_and_case_does_not_decide() {
        assert!(is_shortcut_file(Path::new(r"C:\x\Codevalanche.lnk")));
        assert!(is_shortcut_file(Path::new(r"C:\x\Codevalanche.LNK")));
        assert!(!is_shortcut_file(Path::new(r"C:\x\Codevalanche.exe")));
        assert!(!is_shortcut_file(Path::new(r"C:\x\lnk")));
        assert!(!is_shortcut_file(Path::new(r"C:\x\desktop.ini")));
    }

    #[test]
    fn the_same_shortcut_reachable_through_two_directories_is_only_listed_once() {
        let root = tempfile::tempdir().expect("tempdir");
        let folder = root.path().join("Programs");
        std::fs::create_dir_all(&folder).expect("folder");
        std::fs::write(folder.join("Codevalanche.lnk"), b"stub").expect("link");
        std::fs::write(folder.join("notes.txt"), b"stub").expect("other");

        let candidates = candidate_shortcuts(&[
            (folder.clone(), "taskbar"),
            (folder.clone(), "shortcut"),
        ]);
        assert_eq!(candidates.len(), 1, "one file, one candidate");
        // First listing wins, so the search order decides the surface.
        assert_eq!(candidates[0].surface, "taskbar");
    }

    #[test]
    fn a_directory_that_does_not_exist_is_skipped_and_not_an_error() {
        let root = tempfile::tempdir().expect("tempdir");
        assert!(candidate_shortcuts(&[(root.path().join("nope"), "taskbar")]).is_empty());
    }

    #[test]
    fn a_shortcut_belonging_to_another_application_is_never_matched() {
        let root = tempfile::tempdir().expect("tempdir");
        let ours = root.path().join("codevalanche.exe");
        let theirs = root.path().join("someone-else.exe");
        std::fs::write(&ours, b"exe").expect("ours");
        std::fs::write(&theirs, b"exe").expect("theirs");

        assert!(is_same_executable(&ours, &ours));
        assert!(!is_same_executable(&theirs, &ours));
        // An empty target -- a shortcut to a folder or a control panel item --
        // must not read as "the running executable" just because both
        // normalise to something.
        assert!(!is_same_executable(Path::new(""), &ours));
    }

    #[test]
    fn a_case_differing_target_is_still_the_same_executable() {
        let root = tempfile::tempdir().expect("tempdir");
        let ours = root.path().join("Codevalanche.exe");
        std::fs::write(&ours, b"exe").expect("ours");
        let shouted = PathBuf::from(ours.to_string_lossy().to_uppercase());
        assert!(
            is_same_executable(&shouted, &ours),
            "Windows paths are case-insensitive and a pinned shortcut may store any casing"
        );
    }

    #[test]
    fn a_surface_with_no_shortcut_of_ours_is_skipped_rather_than_claimed() {
        let candidates = vec![
            ShortcutCandidate {
                path: PathBuf::from(r"C:\x\pinned.lnk"),
                surface: "taskbar",
            },
            ShortcutCandidate {
                path: PathBuf::from(r"C:\x\start.lnk"),
                surface: "shortcut",
            },
        ];
        // The pinned one is ours, the Start menu one is not.
        let outcome = summarise(&candidates, &[true, false], SHORTCUT_SURFACES);
        assert_eq!(outcome.applied, vec!["taskbar"]);
        assert_eq!(outcome.skipped, vec!["shortcut"]);

        // Nothing ours at all: both surfaces skipped, neither claimed.
        let none = summarise(&candidates, &[false, false], SHORTCUT_SURFACES);
        assert!(none.applied.is_empty());
        assert_eq!(none.skipped, vec!["taskbar", "shortcut"]);
    }

    #[test]
    fn two_shortcuts_on_one_surface_report_that_surface_once() {
        let candidates = vec![
            ShortcutCandidate {
                path: PathBuf::from(r"C:\x\a.lnk"),
                surface: "shortcut",
            },
            ShortcutCandidate {
                path: PathBuf::from(r"C:\x\b.lnk"),
                surface: "shortcut",
            },
        ];
        let outcome = summarise(&candidates, &[true, true], SHORTCUT_SURFACES);
        assert_eq!(outcome.applied, vec!["shortcut"]);
        assert_eq!(outcome.skipped, vec!["taskbar"]);
    }

    #[test]
    fn every_surface_this_module_can_report_is_one_the_contract_accepts() {
        // `applied` and `skipped` cross the bridge and the response validator
        // rejects any name outside ICON_SURFACES. A name invented here would
        // turn a working apply into `platform_result_invalid`.
        for surface in SHORTCUT_SURFACES {
            assert!(
                crate::commands::platform::ICON_SURFACES.contains(surface),
                "{surface} would be refused by validate_response"
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn a_platform_without_shortcuts_skips_instead_of_claiming_an_apply() {
        let outcome = apply_to_shortcuts(Path::new("/tmp/icon.ico"));
        assert!(outcome.applied.is_empty());
        assert_eq!(outcome.skipped, SHORTCUT_SURFACES.to_vec());
    }
}
