//! A directory's DACL, read and written in-process, through the one handle the
//! identity check was made on.
//!
//! Why not `icacls` here. The sweep re-reads every declared directory and every
//! workspace's metadata on every boot. Through `icacls /save` that is one
//! process per directory, ~11 ms each, so a profile with a hundred projects
//! paid seconds a boot to learn that nothing had changed. `GetSecurityInfo` is
//! microseconds. The decision is still taken on the SDDL `icacls /save` writes
//! (`ConvertSecurityDescriptorToStringSecurityDescriptorW`, DACL only), so
//! [`super::is_owner_only`] judges both readings by the same text.
//!
//! The object is opened itself (`FILE_FLAG_OPEN_REPARSE_POINT`), refused unless
//! it is a real directory (or, for a declared profile file, a plain file with
//! one name), and read or changed through that same handle: a junction swapped
//! in between the check and the change cannot carry the change onto whatever
//! it points at, and a hard link cannot carry it onto another file.

use super::{AclError, Descriptor};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW, GetSecurityInfo,
    SetSecurityInfo,
    SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    GetSecurityDescriptorDacl, ACL, DACL_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
    UNPROTECTED_DACL_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, OPEN_EXISTING, READ_CONTROL, WRITE_DAC,
};

/// What the opened object must be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Directory,
    /// A plain file with exactly one name.
    File,
}

/// An open handle on a verified object of the asked kind. Closed on drop.
struct Directory(HANDLE);

impl Drop for Directory {
    fn drop(&mut self) {
        // SAFETY: `open` only builds this from a live handle it owns.
        unsafe { CloseHandle(self.0) };
    }
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

impl Directory {
    fn open(path: &Path, write: bool, kind: Kind) -> Result<Self, AclError> {
        let wide = wide(path);
        let access = FILE_READ_ATTRIBUTES | READ_CONTROL | if write { WRITE_DAC } else { 0 };
        // SAFETY: a nul-terminated path, null security attributes and no
        // template; the handle is owned by the returned value.
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(if write { AclError::ApplyFailed } else { AclError::ReadFailed });
        }
        let directory = Self(handle);
        // SAFETY: a live handle and a zeroed plain-data output buffer.
        let information = unsafe {
            let mut information = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
            if GetFileInformationByHandle(handle, &mut information) == 0 {
                return Err(AclError::ReadFailed);
            }
            information
        };
        let attributes = information.dwFileAttributes;
        let is_directory = attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
        let reparse = attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0;
        match kind {
            Kind::Directory if !is_directory || reparse => Err(AclError::NotADirectory),
            Kind::File if is_directory || reparse || information.nNumberOfLinks != 1 => {
                Err(AclError::NotAPlainFile)
            }
            _ => Ok(directory),
        }
    }
}

/// A new directory whose DACL is `sddl` from the moment it exists: nothing
/// written into it can inherit anything else first. Fails if it exists.
pub fn create_directory_with_dacl(path: &Path, sddl: &str) -> Result<(), AclError> {
    let path = wide(path);
    let text: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: nul-terminated strings; the descriptor the API allocates outlives
    // the `CreateDirectoryW` call that borrows it and is freed right after.
    unsafe {
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(text.as_ptr(), SDDL_REVISION_1, &mut descriptor, null_mut()) == 0
            || descriptor.is_null()
        {
            return Err(AclError::ApplyFailed);
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let created = CreateDirectoryW(path.as_ptr(), &attributes);
        LocalFree(descriptor);
        if created == 0 {
            return Err(AclError::ApplyFailed);
        }
    }
    Ok(())
}

/// The directory's DACL as SDDL (`D:...`), read without changing anything.
pub fn read_dacl(path: &Path) -> Result<Descriptor, AclError> {
    read_dacl_of(path, Kind::Directory)
}

/// [`read_dacl`] for a plain file.
pub fn read_file_dacl(path: &Path) -> Result<Descriptor, AclError> {
    read_dacl_of(path, Kind::File)
}

/// [`write_dacl`] for a plain file. Without `P` the file inherits again.
pub fn write_file_dacl(path: &Path, sddl: &str) -> Result<(), AclError> {
    write_dacl_of(path, sddl, Kind::File)
}

fn read_dacl_of(path: &Path, kind: Kind) -> Result<Descriptor, AclError> {
    let directory = Directory::open(path, false, kind)?;
    // SAFETY: every out-pointer is a local; both buffers the API allocates are
    // released with `LocalFree` before returning, and the DACL pointer borrows
    // from the descriptor and is not used after it is freed.
    unsafe {
        let mut dacl: *mut ACL = null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        let status = GetSecurityInfo(
            directory.0,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        );
        if status != 0 || descriptor.is_null() {
            return Err(AclError::ReadFailed);
        }
        let mut text: *mut u16 = null_mut();
        let converted = ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor,
            SDDL_REVISION_1,
            DACL_SECURITY_INFORMATION,
            &mut text,
            null_mut(),
        );
        LocalFree(descriptor);
        if converted == 0 || text.is_null() {
            return Err(AclError::ReadFailed);
        }
        let mut length = 0usize;
        while *text.add(length) != 0 {
            length += 1;
        }
        let sddl = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        if !sddl.starts_with("D:") {
            return Err(AclError::ReadFailed);
        }
        Ok(Descriptor { dacl: expand_domain_aliases(&sddl) })
    }
}

/// `dacl` with each entry's domain-relative alias (`LA`, `LG`, …) written as
/// the `S-1-5-21-…` SID it stands for; universal aliases are kept.
pub fn expand_domain_aliases(dacl: &str) -> String {
    let mut expanded = String::with_capacity(dacl.len());
    let mut rest = dacl;
    while let Some(start) = rest.find('(') {
        let Some(length) = rest[start..].find(')') else {
            break;
        };
        let body = &rest[start + 1..start + length];
        let (head, alias) = body.rsplit_once(';').unwrap_or(("", body));
        let literal = (alias.len() == 2 && alias.bytes().all(|b| b.is_ascii_uppercase()))
            .then(|| literal_sid(alias))
            .flatten()
            .filter(|sid| sid.starts_with("S-1-5-21-"));
        expanded.push_str(&rest[..start + 1]);
        match literal {
            Some(sid) => {
                expanded.push_str(head);
                expanded.push(';');
                expanded.push_str(&sid);
            }
            None => expanded.push_str(body),
        }
        expanded.push(')');
        rest = &rest[start + length + 1..];
    }
    expanded.push_str(rest);
    expanded
}

/// The literal `S-1-…` spelling of a SID written as text, alias or not.
pub fn literal_sid(text: &str) -> Option<String> {
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `wide` is NUL-terminated and outlives both calls; the SID and the
    // string the API allocates are released with `LocalFree` before returning.
    unsafe {
        let mut sid = null_mut();
        if ConvertStringSidToSidW(wide.as_ptr(), &mut sid) == 0 || sid.is_null() {
            return None;
        }
        let mut out: *mut u16 = null_mut();
        let converted = ConvertSidToStringSidW(sid, &mut out);
        LocalFree(sid);
        if converted == 0 || out.is_null() {
            return None;
        }
        let mut length = 0usize;
        while *out.add(length) != 0 {
            length += 1;
        }
        let literal = String::from_utf16_lossy(std::slice::from_raw_parts(out, length));
        LocalFree(out.cast());
        Some(literal)
    }
}

/// Writes `sddl` (a `D:` string) as the directory's DACL. `P` in its control
/// flags protects it; without `P` the DACL inherits from the parent again and
/// only the explicit entries given here are kept. The system propagates the
/// result to everything inside that inherits, as `SetSecurityInfo` always does.
pub fn write_dacl(path: &Path, sddl: &str) -> Result<(), AclError> {
    write_dacl_of(path, sddl, Kind::Directory)
}

fn write_dacl_of(path: &Path, sddl: &str, kind: Kind) -> Result<(), AclError> {
    let directory = Directory::open(path, true, kind)?;
    let protection = if (Descriptor { dacl: sddl.to_owned() }).protected() {
        PROTECTED_DACL_SECURITY_INFORMATION
    } else {
        UNPROTECTED_DACL_SECURITY_INFORMATION
    };
    let wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: a nul-terminated SDDL string; the descriptor the API allocates is
    // freed on every path, and the DACL pointer borrows from it only until then.
    unsafe {
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
            || descriptor.is_null()
        {
            return Err(AclError::ApplyFailed);
        }
        let mut present = 0;
        let mut defaulted = 0;
        let mut dacl: *mut ACL = null_mut();
        let found = GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted)
            != 0
            && present != 0
            && !dacl.is_null();
        let status = if found {
            SetSecurityInfo(
                directory.0,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | protection,
                null_mut(),
                null_mut(),
                dacl,
                null(),
            )
        } else {
            1
        };
        LocalFree(descriptor);
        if status != 0 {
            return Err(AclError::ApplyFailed);
        }
    }
    Ok(())
}
