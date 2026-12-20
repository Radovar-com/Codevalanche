use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::Path,
};

pub fn inspect(path: &Path, descendants: bool) -> Result<(), String> {
    for ancestor in path.ancestors() {
        if let Ok(metadata) = fs::symlink_metadata(ancestor) {
            reject_link(&metadata)?;
            if metadata.is_file() {
                reject_hardlink(ancestor)?;
            }
        }
    }
    if descendants && path.is_dir() {
        let mut pending = vec![path.to_owned()];
        while let Some(folder) = pending.pop() {
            inspect_folder(path, &folder, &mut pending)?;
        }
    }
    Ok(())
}

fn profile_path_class(profile: &Path, path: &Path) -> &'static str {
    if path == profile {
        "profile_root"
    } else if path
        .strip_prefix(profile)
        .is_ok_and(|relative| relative.starts_with("webview2/main-studio"))
    {
        "webview"
    } else {
        "profile_descendant"
    }
}

fn profile_unavailable(phase: &'static str, path_class: &'static str, error: io::Error) -> String {
    // Admission runs before the shell logger. Only fixed classes and the error
    // code are public. The OS message can contain the actual profile path.
    let _ = writeln!(
        io::stderr().lock(),
        "playlist_profile_io phase={phase} kind={:?} raw_os_error={} path_class={path_class}",
        error.kind(),
        error.raw_os_error().unwrap_or(0),
    );
    "playlist_profile_unavailable".into()
}

pub fn create_profile_dir(profile: &Path) -> Result<(), String> {
    fs::create_dir_all(profile)
        .map_err(|error| profile_unavailable("create_profile", "profile_root", error))
}

fn inspect_folder(
    profile: &Path,
    folder: &Path,
    pending: &mut Vec<std::path::PathBuf>,
) -> Result<(), String> {
    match fs::read_dir(folder) {
        Ok(entries) => inspect_entries(profile, folder, entries, pending),
        // WebView2 can retire cache directories after they were enumerated.
        // Nothing remains to inspect or traverse. Do not retry or ignore access errors.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(profile_unavailable(
            "read_dir",
            profile_path_class(profile, folder),
            error,
        )),
    }
}

fn inspect_entries(
    profile: &Path,
    folder: &Path,
    entries: impl Iterator<Item = std::io::Result<fs::DirEntry>>,
    pending: &mut Vec<std::path::PathBuf>,
) -> Result<(), String> {
    for entry in entries {
        let entry = entry.map_err(|error| {
            profile_unavailable("read_dir_entry", profile_path_class(profile, folder), error)
        })?;
        let path = entry.path();
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(profile_unavailable(
                    "entry_metadata",
                    profile_path_class(profile, &path),
                    error,
                ))
            }
        };
        reject_link(&metadata)?;
        if metadata.is_file() {
            reject_hardlink(&path)?;
        }
        if metadata.is_dir() {
            pending.push(path);
        }
    }
    Ok(())
}

fn reject_hardlink(path: &Path) -> Result<(), String> {
    match file_link_count(path) {
        Ok(1) => Ok(()),
        Ok(_) => Err("playlist_profile_hardlink_refused".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("playlist_profile_file_unavailable".into()),
    }
}

#[cfg(windows)]
fn file_link_count(path: &Path) -> std::io::Result<u64> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct StandardInfo {
        allocation: i64,
        end: i64,
        links: u32,
        delete_pending: u8,
        directory: u8,
        reserved: [u8; 2],
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandleEx(
            handle: *mut std::ffi::c_void,
            class: i32,
            info: *mut std::ffi::c_void,
            size: u32,
        ) -> i32;
    }
    use std::os::windows::fs::OpenOptionsExt;
    let file = OpenOptions::new()
        .access_mode(0x80)
        .share_mode(7)
        .custom_flags(0x00200000)
        .open(path)?;
    let mut info = StandardInfo {
        allocation: 0,
        end: 0,
        links: 0,
        delete_pending: 0,
        directory: 0,
        reserved: [0; 2],
    };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            1,
            (&mut info as *mut StandardInfo).cast(),
            std::mem::size_of::<StandardInfo>() as u32,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(u64::from(info.links))
}

#[cfg(not(windows))]
fn file_link_count(path: &Path) -> std::io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    Ok(fs::symlink_metadata(path)?.nlink())
}

fn reject_link(metadata: &fs::Metadata) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err("playlist_profile_reparse_refused".into());
        }
    }
    if metadata.file_type().is_symlink() {
        return Err("playlist_profile_reparse_refused".into());
    }
    Ok(())
}

pub fn lock_instance(root: &Path) -> Result<File, String> {
    // The runner legitimately holds execution.lock while launching this app.
    // Validate the directory and our own lease, not another owner's open file.
    inspect(&root.join("control"), false)?;
    inspect(&root.join("control/app.lock"), false)?;
    fs::create_dir_all(root.join("control"))
        .map_err(|error| profile_unavailable("create_control", "control", error))?;
    codevalanche_fs_journal::atomic::open_with_options(&root.join("control/app.lock"), |options| {
        options.create(true).truncate(false).read(true).write(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(0);
        }
    })
        .map_err(|_| "playlist_instance_running".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io, path::PathBuf};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "playlist-paths-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn a_cache_file_removed_after_enumeration_does_not_refuse_the_profile() {
        let dir = TestDir::new();
        let file = dir.0.join("volatile-cache-entry");
        fs::write(&file, b"cache").unwrap();
        let entries: Vec<_> = fs::read_dir(&dir.0).unwrap().collect();
        fs::remove_file(file).unwrap();
        assert_eq!(
            inspect_entries(&dir.0, &dir.0, entries.into_iter(), &mut Vec::new()),
            Ok(())
        );
    }

    #[test]
    fn a_removed_cache_directory_queued_for_traversal_is_not_an_access_failure() {
        let dir = TestDir::new();
        let child = dir.0.join("cache-directory");
        fs::create_dir(&child).unwrap();
        let mut pending = Vec::new();
        inspect_entries(&dir.0, &dir.0, fs::read_dir(&dir.0).unwrap(), &mut pending).unwrap();
        assert_eq!(pending, vec![child.clone()]);
        fs::remove_dir(&child).unwrap();
        // The real scanner's queued-directory branch, after enumeration.
        assert_eq!(inspect_folder(&dir.0, &pending[0], &mut Vec::new()), Ok(()));
    }

    #[test]
    fn disappearance_does_not_hide_an_existing_hardlink() {
        let dir = TestDir::new();
        let vanished = dir.0.join("vanished");
        let original = dir.0.join("original");
        fs::write(&vanished, b"cache").unwrap();
        fs::write(&original, b"protected").unwrap();
        fs::hard_link(&original, dir.0.join("linked")).unwrap();
        let entries: Vec<_> = fs::read_dir(&dir.0).unwrap().collect();
        fs::remove_file(vanished).unwrap();
        assert_eq!(
            inspect_entries(&dir.0, &dir.0, entries.into_iter(), &mut Vec::new()),
            Err("playlist_profile_hardlink_refused".into())
        );
    }

    #[test]
    fn directory_access_errors_still_refuse_the_profile() {
        let dir = TestDir::new();
        let error = io::Error::new(
            io::ErrorKind::PermissionDenied,
            "PRIVATE_DIAGNOSTIC_SENTINEL",
        );
        assert_eq!(
            inspect_entries(&dir.0, &dir.0, std::iter::once(Err(error)), &mut Vec::new()),
            Err("playlist_profile_unavailable".into())
        );
    }

    #[cfg(windows)]
    #[test]
    fn incomplete_directory_iteration_refuses_windows_io_errors() {
        let dir = TestDir::new();
        let browser_data = dir.0.join("webview2/main-studio");
        // File/path missing, access denied, sharing violation, invalid directory.
        // A failed iterator has no proof that every entry was examined.
        for code in [2, 3, 5, 32, 267] {
            let mut pending = Vec::new();
            let entries = std::iter::once(Err(io::Error::from_raw_os_error(code)));
            assert_eq!(
                inspect_entries(&dir.0, &browser_data, entries, &mut pending),
                Err("playlist_profile_unavailable".into())
            );
            assert!(pending.is_empty());
        }
    }

    #[test]
    fn an_existing_file_still_refuses_profile_and_control_directory_creation() {
        let dir = TestDir::new();
        let profile = dir.0.join("blocked-profile");
        fs::write(&profile, b"not a directory").unwrap();
        assert_eq!(
            create_profile_dir(&profile),
            Err("playlist_profile_unavailable".into())
        );
        fs::write(dir.0.join("control"), b"not a directory").unwrap();
        assert_eq!(
            lock_instance(&dir.0).unwrap_err(),
            "playlist_profile_unavailable"
        );
    }

    #[test]
    fn cache_disappearing_between_metadata_and_handle_open_is_not_a_hardlink() {
        let dir = TestDir::new();
        let file = dir.0.join("cache-file");
        fs::write(&file, b"cache").unwrap();
        assert!(fs::symlink_metadata(&file).unwrap().is_file());
        fs::remove_file(&file).unwrap();
        assert_eq!(reject_hardlink(&file), Ok(()));
    }

    #[test]
    fn an_existing_file_cannot_be_accepted_as_a_disappeared_directory() {
        let dir = TestDir::new();
        let file = dir.0.join("not-a-directory");
        fs::write(&file, b"cache").unwrap();
        assert_eq!(
            inspect_folder(&dir.0, &file, &mut Vec::new()),
            Err("playlist_profile_unavailable".into())
        );
    }

    #[test]
    fn a_disappearing_entry_does_not_allow_a_directory_redirection() {
        let dir = TestDir::new();
        let target = dir.0.join("target");
        let link = dir.0.join("redirect");
        fs::create_dir(&target).unwrap();
        #[cfg(windows)]
        {
            use codevalanche_process_supervisor::windows_process::{output_hidden, windows_command_prompt};

            let mut command = windows_command_prompt().unwrap();
            command.args(["/c", "mklink", "/J"]).arg(&link).arg(&target);
            let result = output_hidden(&mut command).unwrap();
            assert!(result.status.success(), "test junction creation failed");
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let vanished = dir.0.join("vanished");
        fs::write(&vanished, b"cache").unwrap();
        let entries: Vec<_> = fs::read_dir(&dir.0).unwrap().collect();
        fs::remove_file(vanished).unwrap();
        assert_eq!(
            inspect_entries(&dir.0, &dir.0, entries.into_iter(), &mut Vec::new()),
            Err("playlist_profile_reparse_refused".into())
        );
        assert_eq!(
            inspect(&link.join("future-file"), false),
            Err("playlist_profile_reparse_refused".into())
        );
        #[cfg(windows)]
        fs::remove_dir(link).unwrap();
        #[cfg(not(windows))]
        fs::remove_file(link).unwrap();
        assert!(target.is_dir());
    }
}
