use std::{io, path::Path};
#[cfg(unix)]
pub fn harden(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let metadata = std::fs::symlink_metadata(path)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(io::Error::other("private_directory_indirection"));
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}
#[cfg(windows)]
pub fn harden(path: &Path) -> io::Result<()> {
    use std::{
        os::windows::ffi::OsStrExt,
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, LocalFree, INVALID_HANDLE_VALUE},
        Security::{
            Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
                SetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            GetSecurityDescriptorControl, GetSecurityDescriptorDacl, DACL_SECURITY_INFORMATION,
            PROTECTED_DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED,
        },
        Storage::FileSystem::{
            CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
            OPEN_EXISTING, READ_CONTROL, WRITE_DAC,
        },
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // Open the directory itself, rejecting junctions/symlinks before secrets exist.
    let metadata = std::fs::symlink_metadata(path)?;
    use std::os::windows::fs::MetadataExt;
    if !metadata.is_dir() || metadata.file_attributes() & 0x400 != 0 {
        return Err(io::Error::other("private_directory_indirection"));
    }
    // SAFETY: all handles and LocalAlloc outputs are owned and released here;
    // descriptor and token storage outlive every borrowed pointer into them.
    unsafe {
        let sid = current_user_sid()?;
        let descriptor: Vec<u16> = format!("D:P(A;OICI;FA;;;{sid})")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut sd = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut present = 0;
        let mut defaulted = 0;
        let mut acl = null_mut();
        GetSecurityDescriptorDacl(sd, &mut present, &mut acl, &mut defaulted);
        let dacl_matches = |handle: windows_sys::Win32::Foundation::HANDLE| -> bool {
            let mut read_acl = null_mut();
            let mut read_sd = null_mut();
            let read_result = GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                &mut read_acl,
                null_mut(),
                &mut read_sd,
            );
            let mut control = 0;
            let mut revision = 0;
            let protected = read_result == 0
                && GetSecurityDescriptorControl(read_sd, &mut control, &mut revision) != 0
                && control & SE_DACL_PROTECTED != 0;
            let verified = protected
                && !read_acl.is_null()
                && (*read_acl).AceCount == 1
                && (*read_acl).AclSize == (*acl).AclSize
                && std::slice::from_raw_parts(read_acl.cast::<u8>(), (*acl).AclSize as usize)
                    == std::slice::from_raw_parts(acl.cast::<u8>(), (*acl).AclSize as usize);
            if !read_sd.is_null() {
                LocalFree(read_sd);
            }
            verified
        };
        // Fast path: check live DACL before calling SetSecurityInfo, which on Windows
        // recursively propagates OICI ACEs to every child file/folder (~180-200ms on a
        // populated harness-private directory) even when the DACL is already identical.
        let read_handle = CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        );
        if read_handle != INVALID_HANDLE_VALUE {
            let mut information: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
            let valid_dir = GetFileInformationByHandle(read_handle, &mut information) != 0
                && information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
                && information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0;
            if !valid_dir {
                CloseHandle(read_handle);
                LocalFree(sd);
                return Err(io::Error::other("private_directory_indirection"));
            }
            let already_private = dacl_matches(read_handle);
            CloseHandle(read_handle);
            if already_private {
                LocalFree(sd);
                let after = std::fs::symlink_metadata(path)?;
                if after.file_attributes() & 0x400 != 0 {
                    return Err(io::Error::other("private_directory_identity_changed"));
                }
                return Ok(());
            }
        }
        let handle = CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC,
            // Deny rename/deletion until the DACL and its readback are complete.
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE {
            LocalFree(sd);
            return Err(io::Error::last_os_error());
        }
        let mut information: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        if GetFileInformationByHandle(handle, &mut information) == 0
            || information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
            || information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            CloseHandle(handle);
            LocalFree(sd);
            return Err(io::Error::other("private_directory_indirection"));
        }
        let result = SetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            acl,
            null(),
        );
        let verified = dacl_matches(handle);
        CloseHandle(handle);
        LocalFree(sd);
        if result != 0 {
            return Err(io::Error::from_raw_os_error(result as i32));
        }
        if !verified {
            return Err(io::Error::other(
                "private_directory_permissions_unavailable",
            ));
        }
    }
    let after = std::fs::symlink_metadata(path)?;
    if after.file_attributes() & 0x400 != 0 {
        return Err(io::Error::other("private_directory_identity_changed"));
    }
    Ok(())
}

#[cfg(windows)]
unsafe fn current_user_sid() -> io::Result<&'static str> {
    use std::ptr::null_mut;
    use std::sync::OnceLock;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, LocalFree},
        Security::{
            Authorization::ConvertSidToStringSidW, GetTokenInformation, TokenUser, TOKEN_QUERY,
            TOKEN_USER,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };
    static SID: OnceLock<String> = OnceLock::new();
    if let Some(sid) = SID.get() {
        return Ok(sid.as_str());
    }
    let mut token = null_mut();
    if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut length = 0;
    GetTokenInformation(token, TokenUser, null_mut(), 0, &mut length);
    let mut storage = vec![0usize; (length as usize).div_ceil(std::mem::size_of::<usize>())];
    if GetTokenInformation(
        token,
        TokenUser,
        storage.as_mut_ptr().cast(),
        length,
        &mut length,
    ) == 0
    {
        CloseHandle(token);
        return Err(io::Error::last_os_error());
    }
    CloseHandle(token);
    let user = &*storage.as_ptr().cast::<TOKEN_USER>();
    let mut sid_text = null_mut();
    if ConvertSidToStringSidW(user.User.Sid, &mut sid_text) == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut count = 0;
    while *sid_text.add(count) != 0 {
        count += 1;
    }
    let sid = String::from_utf16_lossy(std::slice::from_raw_parts(sid_text, count));
    LocalFree(sid_text.cast());
    let _ = SID.set(sid);
    Ok(SID.get().expect("initialized user SID").as_str())
}

#[cfg(all(test, windows))]
mod windows_harden_tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn already_hardened_populated_directory_skips_recursive_set_security_info() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("harness-private");
        std::fs::create_dir(&root).unwrap();
        for i in 0..120 {
            let sub = root.join(format!("run-{i}"));
            std::fs::create_dir(&sub).unwrap();
            std::fs::write(sub.join("mcp.json"), b"{}").unwrap();
        }
        // First harden sets the protected owner-only DACL across the tree.
        let t0 = Instant::now();
        harden(&root).unwrap();
        let first = t0.elapsed();

        // Subsequent hardens verify the live DACL via GetSecurityInfo and return immediately.
        let t1 = Instant::now();
        for _ in 0..5 {
            harden(&root).unwrap();
        }
        let repeat_avg = t1.elapsed() / 5;
        eprintln!("harden first={first:?} repeat_avg={repeat_avg:?}");
        assert!(
            repeat_avg.as_millis() < 15,
            "expected fast read-only DACL check, got {repeat_avg:?} (first={first:?})"
        );
    }
}
#[cfg(not(any(unix, windows)))]
pub fn harden(_: &Path) -> io::Result<()> {
    Err(io::Error::other(
        "private_directory_permissions_unavailable",
    ))
}
