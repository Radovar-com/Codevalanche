//! Owner-only permissions for the paths that hold credentials.
//!
//! Ports `applyCodevalancheDesktopPrivatePathPermissionsSync` and its two halves
//! from `secrets-ipc.cjs`. The `.cjs` drives PowerShell (`Get-Acl` / `Set-Acl`);
//! this calls the same Win32 APIs PowerShell calls, so there is no shell to
//! quote into, no `powershell.exe` to locate, and no script to parse back.
//!
//! ## The protocol, and why the read-back is the point
//!
//! Applying an ACL is not evidence that the ACL is applied. A protected DACL can
//! be silently altered by a policy, a redirected path can land somewhere else,
//! and `SetNamedSecurityInfoW` can succeed against an object that is not the one
//! that will be written. So every call APPLIES and then READS BACK, and the
//! caller only proceeds if the read-back is owner-only. A write whose permission
//! could not be confirmed is refused, never performed.
//!
//! The target state, matching the `.cjs` PowerShell exactly:
//!
//! * owner is the current user;
//! * the DACL is PROTECTED — no inherited entries survive;
//! * there is EXACTLY ONE entry: Allow, current user, `FILE_ALL_ACCESS`;
//! * its inheritance flags are `CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE` (3)
//!   for a directory and 0 for a file, propagation flags are 0, and it is not
//!   inherited.
//!
//! `FILE_ALL_ACCESS` is `0x1F01FF`, which is the numeric value of PowerShell's
//! `FileSystemRights::FullControl` — the same right, named in two vocabularies.
//!
//! ## What this deliberately does not do
//!
//! It never grants Administrators or SYSTEM. Those are the entries an inherited
//! ACL usually brings, and dropping them is the entire purpose: on a shared or
//! managed machine, "Administrators can read it" means the credential file is
//! readable by somebody who is not the owner.

use std::path::Path;

/// Why a path could not be made private. Each maps to the one wire code the
/// `.cjs` reports, but they are distinct here so a failure is diagnosable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AclError {
    /// The current user's SID could not be read from this process's token.
    SidUnavailable,
    /// `SetNamedSecurityInfoW` (or `chmod`) failed.
    ApplyFailed,
    /// The read-back did not describe an owner-only path.
    VerifyFailed,
    /// No implementation for this platform.
    Unsupported,
}

impl AclError {
    /// The wire code `secrets-ipc.cjs` reports for every one of these.
    pub fn code(self) -> &'static str {
        "secret_store_permission_failed"
    }
}

/// One entry read back from a DACL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AclRule {
    pub sid: String,
    pub allow: bool,
    pub mask: u32,
    pub ace_flags: u8,
    pub inherited: bool,
}

/// What a path's security descriptor actually says, after the change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AclInspection {
    pub owner_sid: String,
    pub dacl_protected: bool,
    pub rules: Vec<AclRule>,
}

/// `isCodevalancheDesktopOwnerOnlyWindowsAcl`, checked against the read-back.
///
/// Every clause is a way the path could still be readable by somebody else, so
/// none of them is optional.
pub fn is_owner_only(inspection: &AclInspection, sid: &str, directory: bool) -> bool {
    if inspection.owner_sid != sid || !inspection.dacl_protected {
        return false;
    }
    // More than one entry means somebody else is named; zero means the DACL is
    // empty, which is a different object than the one we asked for.
    let [rule] = inspection.rules.as_slice() else {
        return false;
    };
    let expected_flags = if directory {
        CONTAINER_AND_OBJECT_INHERIT
    } else {
        0
    };
    rule.sid == sid
        && rule.allow
        && rule.mask == FULL_CONTROL
        // Exact flags: an extra INHERIT_ONLY or NO_PROPAGATE bit changes who the
        // entry actually applies to.
        && rule.ace_flags == expected_flags
        && !rule.inherited
}

/// `FileSystemRights::FullControl`, which is `FILE_ALL_ACCESS`.
pub const FULL_CONTROL: u32 = 0x001F_01FF;
/// `InheritanceFlags::ContainerInherit | ObjectInherit`, PowerShell's `3`.
pub const CONTAINER_AND_OBJECT_INHERIT: u8 = 0x02 | 0x01;

/// Makes one path readable only by its owner, and proves it.
///
/// Returns the inspection the caller can assert on; `Err` means the path must
/// not be written.
#[cfg(windows)]
pub fn secure_private_path(path: &Path, directory: bool) -> Result<AclInspection, AclError> {
    let sid = windows_impl::CurrentUserSid::open()?;
    let (handle, can_change_owner) =
        windows_impl::open_private_target(path, directory, windows_impl::TargetAccess::Protect)?;
    let result = (|| {
        windows_impl::apply_owner_only(handle, &sid, directory, can_change_owner)?;
        windows_impl::verify_private_target(handle, directory)?;
        let inspection = windows_impl::inspect(handle)?;
        if is_owner_only(&inspection, &sid.text, directory) {
            Ok(inspection)
        } else {
            Err(AclError::VerifyFailed)
        }
    })();
    // SAFETY: `open_private_target` returned this live Win32 file handle.
    unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
    result
}

/// The POSIX half of the same guarantee: `0700` / `0600`, owned by this user,
/// verified by reading the mode back.
#[cfg(all(unix, not(windows)))]
pub fn secure_private_path(path: &Path, directory: bool) -> Result<AclInspection, AclError> {
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::fs::PermissionsExt;

    let mode = if directory { 0o700 } else { 0o600 };
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| AclError::VerifyFailed)?;
    let original = file.metadata().map_err(|_| AclError::VerifyFailed)?;
    if original.is_dir() != directory || (!directory && original.nlink() != 1) {
        return Err(AclError::VerifyFailed);
    }
    file.set_permissions(std::fs::Permissions::from_mode(mode))
        .map_err(|_| AclError::ApplyFailed)?;
    let observed = file.metadata().map_err(|_| AclError::VerifyFailed)?;
    // Read back, exactly as the `.cjs` does: the mode AND the owner.
    if observed.permissions().mode() & 0o777 != mode
        // SAFETY: getuid has no preconditions and cannot fail.
        || observed.uid() != unsafe { libc_getuid() }
        || (!directory && observed.nlink() != 1)
    {
        return Err(AclError::VerifyFailed);
    }
    let sid = observed.uid().to_string();
    Ok(AclInspection {
        owner_sid: sid.clone(),
        dacl_protected: true,
        rules: vec![AclRule {
            sid,
            allow: true,
            mask: FULL_CONTROL,
            ace_flags: if directory {
                CONTAINER_AND_OBJECT_INHERIT
            } else {
                0
            },
            inherited: false,
        }],
    })
}

#[cfg(all(unix, not(windows)))]
unsafe fn libc_getuid() -> u32 {
    extern "C" {
        fn getuid() -> u32;
    }
    getuid()
}

#[cfg(not(any(windows, unix)))]
pub fn secure_private_path(
    _path: &std::path::Path,
    _directory: bool,
) -> Result<AclInspection, AclError> {
    Err(AclError::Unsupported)
}

#[cfg(windows)]
mod windows_impl {
    use super::{AclError, AclInspection, AclRule, CONTAINER_AND_OBJECT_INHERIT, FULL_CONTROL};
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, GetSecurityInfo, SetSecurityInfo, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        AddAccessAllowedAceEx, CopySid, EqualSid, GetAce, GetAclInformation, GetLengthSid,
        GetSecurityDescriptorControl, GetTokenInformation, InitializeAcl, TokenUser,
        ACCESS_ALLOWED_ACE, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PSID, SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, READ_CONTROL,
        WRITE_DAC, WRITE_OWNER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const ACL_REVISION: u32 = 2;
    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const INHERITED_ACE: u8 = 0x10;
    /// `AclSizeInformation`.
    const ACL_SIZE_INFORMATION_CLASS: i32 = 2;

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub enum TargetAccess {
        Inspect,
        Protect,
    }

    /// Opens the named object itself, not a reparse target, and keeps its
    /// handle alive through the security mutation and read-back transaction.
    pub fn open_private_target(
        path: &Path,
        directory: bool,
        access: TargetAccess,
    ) -> Result<(HANDLE, bool), AclError> {
        let target = wide(path);
        // SAFETY: the nul-terminated path and null security attributes are
        // valid for the call; every successful handle is closed below or by the
        // caller after the mutation/read-back transaction.
        unsafe {
            let flags = FILE_FLAG_OPEN_REPARSE_POINT
                | if directory {
                    FILE_FLAG_BACKUP_SEMANTICS
                } else {
                    0
                };
            let read_access = FILE_READ_ATTRIBUTES | READ_CONTROL;
            let mut can_change_owner = matches!(access, TargetAccess::Protect);
            let desired_access = if can_change_owner {
                read_access | WRITE_DAC | WRITE_OWNER
            } else {
                read_access
            };
            let mut handle = CreateFileW(
                target.as_ptr(),
                desired_access,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                flags,
                std::ptr::null_mut(),
            );
            if handle == INVALID_HANDLE_VALUE
                && can_change_owner
                && std::io::Error::last_os_error().raw_os_error() == Some(5)
            {
                // An existing owner has implicit WRITE_DAC, not WRITE_OWNER.
                // The returned handle is validated below; apply_owner_only
                // verifies its exact owner before a DACL-only write.
                can_change_owner = false;
                handle = CreateFileW(
                    target.as_ptr(),
                    read_access | WRITE_DAC,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    flags,
                    std::ptr::null_mut(),
                );
            }
            if handle == INVALID_HANDLE_VALUE {
                return Err(AclError::VerifyFailed);
            }
            if verify_private_target(handle, directory).is_err() {
                CloseHandle(handle);
                return Err(AclError::VerifyFailed);
            }
            Ok((handle, can_change_owner))
        }
    }

    /// Verifies object identity properties against the handle, so a pathname
    /// replacement cannot turn a safe pre-check into a later unsafe mutation.
    pub fn verify_private_target(handle: HANDLE, directory: bool) -> Result<(), AclError> {
        // SAFETY: `handle` is a live file handle owned by the caller and the
        // output buffer is valid for the API to fill.
        unsafe {
            let mut information = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
            if GetFileInformationByHandle(handle, &mut information) == 0 {
                return Err(AclError::VerifyFailed);
            }
            let is_directory = information.dwFileAttributes
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY
                != 0;
            if is_directory != directory
                || information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                || (!directory && information.nNumberOfLinks != 1)
            {
                return Err(AclError::VerifyFailed);
            }
            Ok(())
        }
    }

    /// The current user's SID, owned so it outlives the token handle.
    pub struct CurrentUserSid {
        bytes: Vec<u8>,
        pub text: String,
    }

    impl CurrentUserSid {
        pub fn open() -> Result<Self, AclError> {
            // SAFETY: a pseudo-handle from `GetCurrentProcess` needs no close;
            // `token` is closed on every path below.
            unsafe {
                let mut token: HANDLE = std::ptr::null_mut();
                if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                    return Err(AclError::SidUnavailable);
                }
                let mut needed: u32 = 0;
                // First call sizes the buffer; it is expected to fail.
                GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
                if needed == 0 {
                    CloseHandle(token);
                    return Err(AclError::SidUnavailable);
                }
                let mut buffer = vec![0u8; needed as usize];
                let read = GetTokenInformation(
                    token,
                    TokenUser,
                    buffer.as_mut_ptr().cast::<c_void>(),
                    needed,
                    &mut needed,
                );
                CloseHandle(token);
                if read == 0 {
                    return Err(AclError::SidUnavailable);
                }
                let user = buffer.as_ptr().cast::<TOKEN_USER>();
                let source: PSID = (*user).User.Sid;
                let length = GetLengthSid(source);
                if length == 0 {
                    return Err(AclError::SidUnavailable);
                }
                // Copied out of the token buffer so the SID owns its storage.
                let mut bytes = vec![0u8; length as usize];
                if CopySid(length, bytes.as_mut_ptr().cast::<c_void>(), source) == 0 {
                    return Err(AclError::SidUnavailable);
                }
                let text = sid_to_string(bytes.as_ptr() as PSID)?;
                Ok(Self { bytes, text })
            }
        }

        pub fn as_psid(&self) -> PSID {
            self.bytes.as_ptr() as PSID
        }
    }

    /// `ConvertSidToStringSidW`, into an owned `String`.
    fn sid_to_string(sid: PSID) -> Result<String, AclError> {
        // SAFETY: `sid` points at a valid SID for the call; the string the API
        // allocates is freed before returning.
        unsafe {
            let mut raw: *mut u16 = std::ptr::null_mut();
            if ConvertSidToStringSidW(sid, &mut raw) == 0 || raw.is_null() {
                return Err(AclError::SidUnavailable);
            }
            let mut length = 0usize;
            while *raw.add(length) != 0 {
                length += 1;
            }
            let text = String::from_utf16_lossy(std::slice::from_raw_parts(raw, length));
            LocalFree(raw.cast::<c_void>());
            Ok(text)
        }
    }

    /// A DACL-only handle may secure the current user's existing object,
    /// but cannot change another owner's identity.
    pub(super) fn owner_change_required(
        already_owned: bool,
        can_change_owner: bool,
    ) -> Result<bool, AclError> {
        if already_owned {
            Ok(false)
        } else if can_change_owner {
            Ok(true)
        } else {
            Err(AclError::VerifyFailed)
        }
    }

    /// Sets a protected, single-entry DACL and changes ownership only when
    /// necessary and granted by the same validated handle.
    pub fn apply_owner_only(
        handle: HANDLE,
        sid: &CurrentUserSid,
        directory: bool,
        can_change_owner: bool,
    ) -> Result<(), AclError> {
        let change_owner =
            owner_change_required(inspect(handle)?.owner_sid == sid.text, can_change_owner)?;
        // SAFETY: the ACL buffer is sized from `GetLengthSid` and is DWORD
        // aligned because it is allocated as `u32`; every pointer passed below
        // outlives the call.
        unsafe {
            let sid_length = GetLengthSid(sid.as_psid());
            if sid_length == 0 {
                return Err(AclError::SidUnavailable);
            }
            // ACL header + one ACE. `SidStart` is the first DWORD of the SID and
            // is already counted in the ACE, hence the subtraction.
            let size = std::mem::size_of::<ACL>() + std::mem::size_of::<ACCESS_ALLOWED_ACE>()
                - std::mem::size_of::<u32>()
                + sid_length as usize;
            let mut storage = vec![0u32; size.div_ceil(4)];
            let acl = storage.as_mut_ptr().cast::<ACL>();
            if InitializeAcl(acl, (storage.len() * 4) as u32, ACL_REVISION) == 0 {
                return Err(AclError::ApplyFailed);
            }
            let ace_flags = if directory {
                CONTAINER_AND_OBJECT_INHERIT
            } else {
                0
            };
            if AddAccessAllowedAceEx(
                acl,
                ACL_REVISION,
                ace_flags as u32,
                FULL_CONTROL,
                sid.as_psid(),
            ) == 0
            {
                return Err(AclError::ApplyFailed);
            }
            // PROTECTED_DACL drops every inherited entry — Administrators and
            // SYSTEM included, which is the whole point.
            let status = SetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION
                    | PROTECTED_DACL_SECURITY_INFORMATION
                    | if change_owner {
                        OWNER_SECURITY_INFORMATION
                    } else {
                        0
                    },
                if change_owner {
                    sid.as_psid()
                } else {
                    std::ptr::null_mut()
                },
                std::ptr::null_mut(),
                acl,
                std::ptr::null_mut(),
            );
            if status != 0 {
                return Err(AclError::ApplyFailed);
            }
            Ok(())
        }
    }

    /// Reads the owner and every DACL entry back off an already-validated handle.
    pub fn inspect(handle: HANDLE) -> Result<AclInspection, AclError> {
        // SAFETY: the descriptor the API allocates is freed on every path; the
        // owner and DACL pointers borrow from it and are not used afterwards.
        unsafe {
            let mut owner: PSID = std::ptr::null_mut();
            let mut dacl: *mut ACL = std::ptr::null_mut();
            let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            let status = GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                std::ptr::null_mut(),
                &mut dacl,
                std::ptr::null_mut(),
                &mut descriptor,
            );
            if status != 0 {
                return Err(AclError::VerifyFailed);
            }
            let outcome = read_descriptor(owner, dacl, descriptor);
            if !descriptor.is_null() {
                LocalFree(descriptor);
            }
            outcome
        }
    }

    /// SAFETY: all pointers must point into the same live security descriptor.
    unsafe fn read_descriptor(
        owner: PSID,
        dacl: *mut ACL,
        descriptor: PSECURITY_DESCRIPTOR,
    ) -> Result<AclInspection, AclError> {
        if owner.is_null() || descriptor.is_null() {
            return Err(AclError::VerifyFailed);
        }
        let owner_sid = sid_to_string(owner)?;
        let mut control = 0u16;
        let mut revision = 0u32;
        if GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) == 0 {
            return Err(AclError::VerifyFailed);
        }
        let dacl_protected = control & SE_DACL_PROTECTED != 0;
        // A NULL DACL grants everyone access; it is never owner-only, and it is
        // reported as zero rules rather than treated as absent.
        if dacl.is_null() {
            return Ok(AclInspection {
                owner_sid,
                dacl_protected,
                rules: Vec::new(),
            });
        }
        let mut information = ACL_SIZE_INFORMATION {
            AceCount: 0,
            AclBytesInUse: 0,
            AclBytesFree: 0,
        };
        if GetAclInformation(
            dacl,
            std::ptr::addr_of_mut!(information).cast::<c_void>(),
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            ACL_SIZE_INFORMATION_CLASS,
        ) == 0
        {
            return Err(AclError::VerifyFailed);
        }
        let mut rules = Vec::with_capacity(information.AceCount as usize);
        for index in 0..information.AceCount {
            let mut ace: *mut c_void = std::ptr::null_mut();
            if GetAce(dacl, index, &mut ace) == 0 || ace.is_null() {
                return Err(AclError::VerifyFailed);
            }
            let header = ace.cast::<ACCESS_ALLOWED_ACE>();
            let ace_type = (*header).Header.AceType;
            let ace_flags = (*header).Header.AceFlags;
            let mask = (*header).Mask;
            // The SID begins at `SidStart` and runs to the end of the ACE.
            let sid = std::ptr::addr_of!((*header).SidStart) as PSID;
            rules.push(AclRule {
                sid: sid_to_string(sid)?,
                allow: ace_type == ACCESS_ALLOWED_ACE_TYPE,
                mask,
                ace_flags,
                inherited: ace_flags & INHERITED_ACE != 0,
            });
        }
        Ok(AclInspection {
            owner_sid,
            dacl_protected,
            rules,
        })
    }

    /// Whether `sid` is this process's user, compared as a SID rather than as a
    /// string — a SID has one binary identity and several renderings.
    ///
    /// # Safety
    ///
    /// `candidate` must point at a valid SID that outlives the call.
    pub unsafe fn is_current_user(sid: &CurrentUserSid, candidate: PSID) -> bool {
        EqualSid(sid.as_psid(), candidate) != 0
    }
}

#[cfg(windows)]
pub use windows_impl::{is_current_user, CurrentUserSid};

/// Reads a path's owner and DACL WITHOUT changing them.
///
/// Separate from [`secure_private_path`] on purpose: a caller verifying that a
/// file was written privately must not be the thing that makes it private, or
/// the check passes for a writer that never secured anything.
#[cfg(windows)]
pub fn inspect_path(path: &Path) -> Result<AclInspection, AclError> {
    let (handle, _) = windows_impl::open_private_target(
        path,
        path.is_dir(),
        windows_impl::TargetAccess::Inspect,
    )?;
    let result = windows_impl::inspect(handle);
    // SAFETY: `open_private_target` returned this live Win32 file handle.
    unsafe { windows_sys::Win32::Foundation::CloseHandle(handle) };
    result
}

#[cfg(all(test, windows))]
#[path = "private_acl_permission_tests.rs"]
mod permission_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn every_failure_reports_the_one_wire_code_the_product_already_uses() {
        for error in [
            AclError::SidUnavailable,
            AclError::ApplyFailed,
            AclError::VerifyFailed,
            AclError::Unsupported,
        ] {
            assert_eq!(error.code(), "secret_store_permission_failed");
        }
    }

    fn owner_only(sid: &str, directory: bool) -> AclInspection {
        AclInspection {
            owner_sid: sid.to_owned(),
            dacl_protected: true,
            rules: vec![AclRule {
                sid: sid.to_owned(),
                allow: true,
                mask: FULL_CONTROL,
                ace_flags: if directory {
                    CONTAINER_AND_OBJECT_INHERIT
                } else {
                    0
                },
                inherited: false,
            }],
        }
    }

    #[test]
    fn the_owner_only_check_rejects_every_way_somebody_else_keeps_access() {
        let me = "S-1-5-21-1-2-3-1001";
        let other = "S-1-5-32-544"; // Administrators
        assert!(is_owner_only(&owner_only(me, false), me, false));
        assert!(is_owner_only(&owner_only(me, true), me, true));

        // A second entry is somebody else named on the file. This is the exact
        // shape an INHERITED acl has, and the reason the DACL is protected.
        let mut two = owner_only(me, false);
        two.rules.push(AclRule {
            sid: other.to_owned(),
            allow: true,
            mask: FULL_CONTROL,
            ace_flags: 0,
            inherited: true,
        });
        assert!(!is_owner_only(&two, me, false));

        // Owned by somebody else, however the entries read.
        let mut foreign_owner = owner_only(me, false);
        foreign_owner.owner_sid = other.to_owned();
        assert!(!is_owner_only(&foreign_owner, me, false));

        // The single entry naming somebody else.
        let mut foreign_rule = owner_only(me, false);
        foreign_rule.rules[0].sid = other.to_owned();
        assert!(!is_owner_only(&foreign_rule, me, false));

        // An inherited entry, even one that names the right user: it can be
        // changed by whoever controls the parent.
        let mut inherited = owner_only(me, false);
        inherited.rules[0].inherited = true;
        assert!(!is_owner_only(&inherited, me, false));

        // A deny entry is not access, but it is also not the rule we asked for.
        let mut denied = owner_only(me, false);
        denied.rules[0].allow = false;
        assert!(!is_owner_only(&denied, me, false));

        // Less than full control means a later write can fail after the file is
        // already committed to.
        let mut partial = owner_only(me, false);
        partial.rules[0].mask = 0x0012_0089; // read + execute
        assert!(!is_owner_only(&partial, me, false));

        // Wrong inheritance for the object kind: a file carrying container
        // inheritance, and a directory carrying none.
        let mut file_with_inherit = owner_only(me, false);
        file_with_inherit.rules[0].ace_flags = CONTAINER_AND_OBJECT_INHERIT;
        assert!(!is_owner_only(&file_with_inherit, me, false));
        let mut directory_without = owner_only(me, true);
        directory_without.rules[0].ace_flags = 0;
        assert!(!is_owner_only(&directory_without, me, true));

        // An extra propagation bit changes who the entry applies to.
        let mut inherit_only = owner_only(me, true);
        inherit_only.rules[0].ace_flags = CONTAINER_AND_OBJECT_INHERIT | 0x08;
        assert!(!is_owner_only(&inherit_only, me, true));

        // An empty DACL is not owner-only either.
        let empty = AclInspection {
            owner_sid: me.to_owned(),
            dacl_protected: true,
            rules: Vec::new(),
        };
        assert!(!is_owner_only(&empty, me, false));

        // A DACL that is not protected can inherit an Administrator entry on a
        // later parent change, even when the current entries look perfect.
        let mut unprotected = owner_only(me, false);
        unprotected.dacl_protected = false;
        assert!(!is_owner_only(&unprotected, me, false));
    }

    #[cfg(windows)]
    #[test]
    fn owner_only_refuses_a_reparse_point_without_changing_its_target() {
        use std::os::windows::fs::symlink_file;

        let directory = tempdir().expect("tempdir");
        let target = directory.path().join("target.json");
        let link = directory.path().join("link.json");
        std::fs::write(&target, b"target").expect("target");
        symlink_file(&target, &link).expect("symlink");

        assert_eq!(
            secure_private_path(&link, false),
            Err(AclError::VerifyFailed)
        );
    }

    #[cfg(windows)]
    #[test]
    fn owner_only_refuses_a_file_with_multiple_hard_links() {
        let directory = tempdir().expect("tempdir");
        let target = directory.path().join("target.json");
        let link = directory.path().join("link.json");
        std::fs::write(&target, b"target").expect("target");
        std::fs::hard_link(&target, &link).expect("hard link");

        assert_eq!(
            secure_private_path(&link, false),
            Err(AclError::VerifyFailed)
        );
    }

    #[cfg(windows)]
    #[test]
    fn owner_only_refuses_an_object_that_does_not_match_the_requested_kind() {
        let directory = tempdir().expect("tempdir");
        let file = directory.path().join("secret.json");
        std::fs::write(&file, b"secret").expect("file");

        assert_eq!(
            secure_private_path(&file, true),
            Err(AclError::VerifyFailed)
        );
        assert_eq!(
            secure_private_path(directory.path(), false),
            Err(AclError::VerifyFailed)
        );
    }

    #[cfg(unix)]
    #[test]
    fn owner_only_refuses_a_symlink_without_chmodding_its_target() {
        use std::os::unix::fs::{symlink, PermissionsExt as _};

        let directory = tempdir().expect("tempdir");
        let target = directory.path().join("target.json");
        let link = directory.path().join("link.json");
        std::fs::write(&target, b"target").expect("target");
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o644))
            .expect("target mode");
        symlink(&target, &link).expect("symlink");

        assert_eq!(
            secure_private_path(&link, false),
            Err(AclError::VerifyFailed)
        );
        assert_eq!(
            std::fs::metadata(&target)
                .expect("target metadata")
                .permissions()
                .mode()
                & 0o777,
            0o644,
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_real_directory_and_file_become_owner_only_and_say_so() {
        let directory = tempdir().expect("tempdir");
        let sid = CurrentUserSid::open().expect("current user sid");
        assert!(sid.text.starts_with("S-1-"), "unexpected sid {}", sid.text);

        // The directory: inheritable full control, protected, owner is us.
        let secured = secure_private_path(directory.path(), true).expect("secure directory");
        assert_eq!(secured.owner_sid, sid.text);
        assert_eq!(secured.rules.len(), 1, "{secured:?}");
        let rule = &secured.rules[0];
        assert_eq!(rule.sid, sid.text);
        assert!(rule.allow);
        assert_eq!(rule.mask, FULL_CONTROL);
        assert_eq!(rule.ace_flags, CONTAINER_AND_OBJECT_INHERIT);
        assert!(!rule.inherited);
        assert!(is_owner_only(&secured, &sid.text, true));

        // The file: the same, without inheritance.
        let file = directory.path().join("creator-desktop-secrets.json");
        std::fs::write(&file, b"{}").expect("write");
        let secured_file = secure_private_path(&file, false).expect("secure file");
        assert_eq!(secured_file.rules.len(), 1);
        assert_eq!(secured_file.rules[0].ace_flags, 0);
        assert_eq!(secured_file.rules[0].mask, FULL_CONTROL);
        assert!(is_owner_only(&secured_file, &sid.text, false));

        // Administrators and SYSTEM are NOT on the file. On a managed machine
        // they are exactly who an inherited ACL would have let read it.
        for foreign in ["S-1-5-32-544", "S-1-5-18"] {
            assert!(
                !secured_file.rules.iter().any(|rule| rule.sid == foreign),
                "{foreign} still has access"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_path_that_does_not_exist_refuses_rather_than_reporting_success() {
        let directory = tempdir().expect("tempdir");
        assert!(secure_private_path(&directory.path().join("absent.json"), false).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn the_current_user_sid_is_stable_and_compares_as_a_sid() {
        let first = CurrentUserSid::open().expect("sid");
        let second = CurrentUserSid::open().expect("sid");
        assert_eq!(first.text, second.text);
        // Compared as a SID, not as a string: the string form is a rendering.
        // SAFETY: `second` owns its SID bytes and outlives the call.
        assert!(unsafe { is_current_user(&first, second.as_psid()) });
    }
}
