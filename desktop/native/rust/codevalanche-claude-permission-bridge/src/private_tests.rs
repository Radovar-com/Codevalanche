use super::harden;

#[cfg(unix)]
#[test]
fn a_shared_folder_becomes_owner_only_and_stays_usable() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("harness-private");
    std::fs::create_dir(&root).unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(root.join("mcp.json"), "synthetic").unwrap();
    for _ in 0..2 {
        harden(&root).unwrap();
        assert_eq!(std::fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::read(root.join("mcp.json")).unwrap(), b"synthetic");
    }
}

#[test]
fn a_link_is_refused_and_the_folder_it_names_is_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let (target, link) = (dir.path().join("target"), dir.path().join("link"));
    std::fs::create_dir(&target).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
    }
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(&target, &link).unwrap();
    assert_eq!(harden(&link).unwrap_err().to_string(), "private_directory_indirection");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o755);
    }
}

#[test]
fn a_folder_past_260_characters_is_protected_and_stays_usable() {
    let dir = tempfile::tempdir().unwrap();
    let root = (0..6).fold(dir.path().to_path_buf(), |path, part| path.join(format!("segment-{part}-{}", "x".repeat(35))));
    assert!(root.as_os_str().len() > 260);
    std::fs::create_dir_all(&root).unwrap();
    for _ in 0..2 {
        harden(&root).unwrap();
    }
    std::fs::write(root.join("private.json"), "synthetic").unwrap();
    assert_eq!(std::fs::read(root.join("private.json")).unwrap(), b"synthetic");
}

#[cfg(windows)]
mod windows_rules {
    use super::harden;
    use std::{os::windows::ffi::OsStrExt, path::Path, ptr::null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::{
            Authorization::{
                ConvertSecurityDescriptorToStringSecurityDescriptorW,
                ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW,
                SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            SetFileSecurityW, DACL_SECURITY_INFORMATION,
        },
    };

    fn wide(text: &std::ffi::OsStr) -> Vec<u16> {
        text.encode_wide().chain(Some(0)).collect()
    }

    /// Writes the rules exactly as given, in the given order.
    fn stage(path: &Path, rules: &str) {
        let (path, rules) = (wide(path.as_os_str()), wide(rules.as_ref()));
        let mut descriptor = null_mut();
        // SAFETY: both strings are terminated and outlive the calls; the descriptor is freed once.
        unsafe {
            assert_ne!(
                ConvertStringSecurityDescriptorToSecurityDescriptorW(rules.as_ptr(), SDDL_REVISION_1, &mut descriptor, null_mut()),
                0
            );
            assert_ne!(SetFileSecurityW(path.as_ptr(), DACL_SECURITY_INFORMATION, descriptor), 0);
            LocalFree(descriptor);
        }
    }

    fn rules(path: &Path) -> String {
        let path = wide(path.as_os_str());
        let (mut descriptor, mut text, mut length) = (null_mut(), null_mut(), 0);
        // SAFETY: Windows allocates both results; each is read before it is freed once.
        unsafe {
            assert_eq!(
                GetNamedSecurityInfoW(path.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null_mut(), null_mut(), null_mut(), null_mut(), &mut descriptor),
                0
            );
            assert_ne!(
                ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1, DACL_SECURITY_INFORMATION, &mut text, &mut length),
                0
            );
            let read = String::from_utf16_lossy(std::slice::from_raw_parts(text, length as usize));
            LocalFree(text.cast());
            LocalFree(descriptor);
            read.trim_end_matches('\0').to_owned()
        }
    }

    #[test]
    fn rules_for_other_people_are_removed_however_they_got_there() {
        // SAFETY: reads this process's own token.
        let me = unsafe { super::super::current_user_sid() }.unwrap();
        for (name, before) in [
            ("inherited", format!("D:AI(A;OICIID;FA;;;{me})(A;OICIID;0x1200a9;;;WD)")),
            ("explicit", format!("D:(A;OICI;FA;;;{me})(A;OICI;0x1200a9;;;WD)")),
            ("out of order", format!("D:(A;OICIID;FA;;;{me})(A;OICI;FA;;;{me})(A;OICI;0x1200a9;;;WD)")),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("harness & 100% 'private'");
            std::fs::create_dir(&root).unwrap();
            let (old, new) = (root.join("existing.json"), root.join("mcp.json"));
            std::fs::write(&old, "synthetic").unwrap();
            stage(&old, &format!("D:AI(A;ID;FA;;;{me})(A;ID;0x1200a9;;;WD)"));
            stage(&root, &before);
            for path in [&root, &old] {
                assert!(rules(path).contains(";;;WD)"), "{name}: the fixture is not shared");
            }
            harden(&root).unwrap();
            std::fs::write(&new, "synthetic").unwrap();
            let after = rules(&root);
            assert!(after.starts_with("D:P") && after.matches('(').count() == 1, "{name}: {after}");
            assert!(after.contains("(A;OICI;FA;;;"), "{name}: {after}");
            for path in [&root, &old, &new] {
                assert!(!rules(path).contains(";;;WD)"), "{name}: {} is still shared", path.display());
            }
            assert_eq!(std::fs::read(&old).unwrap(), b"synthetic");
        }
    }
}
