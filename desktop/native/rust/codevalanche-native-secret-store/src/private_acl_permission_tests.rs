use super::*;
use std::path::Path;
use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSidToSidW, SetSecurityInfo, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    AddAccessAllowedAceEx, GetLengthSid, InitializeAcl, ACCESS_ALLOWED_ACE, ACL,
    DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSID,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, READ_CONTROL, WRITE_DAC, WRITE_OWNER,
};

fn open_fixture(path: &Path, directory: bool, access: u32) -> HANDLE {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // Every caller supplies a path in its own synthetic TempDir.
    // SAFETY: `wide` is a NUL-terminated path that outlives the call.
    unsafe {
        CreateFileW(
            wide.as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT
                | if directory {
                    FILE_FLAG_BACKUP_SEMANTICS
                } else {
                    0
                },
            std::ptr::null_mut(),
        )
    }
}

fn restrict_fixture(path: &Path, directory: bool, read_only: bool) {
    let user = CurrentUserSid::open().expect("fixture current user");
    // What an administrator creates belongs to the Administrators group.
    let handle = open_fixture(path, directory, READ_CONTROL | WRITE_OWNER);
    assert!(handle != INVALID_HANDLE_VALUE, "fixture owner access");
    // SAFETY: `handle` is live and closed once; the owner outlives the call.
    unsafe {
        let owned = SetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            user.as_psid(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
        CloseHandle(handle);
        assert!(owned == 0, "fixture owner");
    }
    let handle = open_fixture(
        path,
        directory,
        FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC,
    );
    assert!(handle != INVALID_HANDLE_VALUE, "fixture DACL access");
    let initial = windows_impl::inspect(handle).expect("fixture initial security metadata");
    assert!(
        initial.owner_sid == user.text,
        "fixture must already belong to current user"
    );
    // OWNER RIGHTS explicitly limits implicit owner permissions for the
    // read-only witness. Neither fixture grants WRITE_OWNER to anybody.
    let owner_rights_text: Vec<u16> = "S-1-3-4".encode_utf16().chain(Some(0)).collect();
    let mut owner_rights: PSID = std::ptr::null_mut();
    // SAFETY: every pointer passed below is a live local that outlives each call.
    unsafe {
        assert!(
            ConvertStringSidToSidW(owner_rights_text.as_ptr(), &mut owner_rights) != 0,
            "well-known OWNER RIGHTS SID"
        );
        let ace_size = |sid: PSID| {
            std::mem::size_of::<ACCESS_ALLOWED_ACE>() - std::mem::size_of::<u32>()
                + GetLengthSid(sid) as usize
        };
        let size = std::mem::size_of::<ACL>()
            + ace_size(user.as_psid())
            + if read_only { ace_size(owner_rights) } else { 0 };
        let mut storage = vec![0u32; size.div_ceil(4)];
        let acl = storage.as_mut_ptr().cast::<ACL>();
        assert!(
            InitializeAcl(acl, (storage.len() * 4) as u32, 2) != 0,
            "fixture ACL"
        );
        let access = FILE_GENERIC_READ
            | DELETE
            | if read_only {
                0
            } else {
                FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE
            };
        let flags = if directory {
            CONTAINER_AND_OBJECT_INHERIT as u32
        } else {
            0
        };
        assert!(
            AddAccessAllowedAceEx(acl, 2, flags, access, user.as_psid()) != 0,
            "fixture current-user rule"
        );
        if read_only {
            assert!(
                AddAccessAllowedAceEx(acl, 2, 0, READ_CONTROL, owner_rights) != 0,
                "fixture read-only owner rule"
            );
        }
        let result = SetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            acl,
            std::ptr::null_mut(),
        );
        LocalFree(owner_rights);
        CloseHandle(handle);
        assert!(result == 0, "fixture restrictive DACL installation");
    }
}

fn assert_write_denied(path: &Path, directory: bool, access: u32) {
    let handle = open_fixture(
        path,
        directory,
        FILE_READ_ATTRIBUTES | READ_CONTROL | access,
    );
    if handle != INVALID_HANDLE_VALUE {
        // SAFETY: `handle` is a live handle this test opened and closes once.
        unsafe {
            CloseHandle(handle);
        }
        panic!("fixture unexpectedly permits requested security write");
    }
    assert!(
        std::io::Error::last_os_error().raw_os_error() == Some(5),
        "fixture must refuse with access denied"
    );
}

fn read_fixture(path: &Path, directory: bool) -> AclInspection {
    let handle = open_fixture(path, directory, FILE_READ_ATTRIBUTES | READ_CONTROL);
    assert!(handle != INVALID_HANDLE_VALUE, "fixture read access");
    let result = windows_impl::inspect(handle);
    // SAFETY: `handle` is a live handle this test opened and closes once.
    unsafe {
        CloseHandle(handle);
    }
    result.expect("fixture read security metadata")
}

#[test]
fn read_only_inspection_requires_no_dacl_or_owner_write_and_preserves_the_descriptor() {
    let root = tempfile::tempdir().expect("own synthetic directory");
    let path = root.path().join("synthetic.txt");
    std::fs::write(&path, b"synthetic marker").expect("fixture file");
    restrict_fixture(&path, false, true);
    assert_write_denied(&path, false, WRITE_DAC);
    assert_write_denied(&path, false, WRITE_OWNER);
    let before = read_fixture(&path, false);
    let inspected =
        inspect_path(&path).expect("read-only inspection must not require security write access");
    assert!(
        inspected == before,
        "inspection changed the security descriptor"
    );
    assert!(
        read_fixture(&path, false) == before,
        "inspection mutated the file ACL"
    );
    assert!(
        secure_private_path(&path, false).is_err(),
        "protection still requires DACL write access"
    );
    assert!(
        read_fixture(&path, false) == before,
        "refused protection changed the file ACL"
    );
}

#[test]
fn a_foreign_owner_decision_requires_owner_change_access_before_any_dacl_write() {
    // Factored native decision coverage, not a physical foreign-owner fixture:
    // no OS privilege or token changes are needed to assert the refusal.
    assert!(windows_impl::owner_change_required(false, false) == Err(AclError::VerifyFailed));
    assert!(windows_impl::owner_change_required(false, true) == Ok(true));
    assert!(windows_impl::owner_change_required(true, false) == Ok(false));
    assert!(windows_impl::owner_change_required(true, true) == Ok(false));
}

#[test]
fn an_already_owned_directory_and_file_are_secured_without_write_owner() {
    let root = tempfile::tempdir().expect("own synthetic directory");
    let user = CurrentUserSid::open().expect("current user");
    let file = root.path().join("synthetic.txt");
    std::fs::write(&file, b"synthetic marker").expect("fixture file");
    for (path, directory) in [(root.path(), true), (file.as_path(), false)] {
        restrict_fixture(path, directory, false);
        assert_write_denied(path, directory, WRITE_OWNER);
        let before = read_fixture(path, directory);
        assert!(
            before.owner_sid == user.text,
            "controlled target must already be owned"
        );
        let secured = secure_private_path(path, directory)
            .expect("existing owner must not need ownership reassignment");
        assert!(
            is_owner_only(&secured, &user.text, directory),
            "final owner-only descriptor"
        );
        assert!(
            secured.owner_sid == before.owner_sid,
            "ownership changed unnecessarily"
        );
    }
}

#[test]
fn a_folder_and_a_file_past_260_characters_are_made_private_and_stay_usable() {
    let dir = tempfile::tempdir().unwrap();
    let root = (0..6).fold(dir.path().to_path_buf(), |path, part| {
        path.join(format!("segment-{part}-{}", "x".repeat(35)))
    });
    assert!(root.as_os_str().len() > 260);
    std::fs::create_dir_all(&root).unwrap();
    let file = root.join("private.json");
    std::fs::write(&file, "synthetic").unwrap();
    let sid = CurrentUserSid::open().unwrap();
    for (path, directory) in [(&root, true), (&file, false)] {
        let secured = secure_private_path(path, directory).unwrap();
        assert!(is_owner_only(&secured, &sid.text, directory));
        let observed = inspect_path(path).unwrap();
        assert!(is_owner_only(&observed, &sid.text, directory));
    }
    assert_eq!(std::fs::read(&file).unwrap(), b"synthetic");
}
