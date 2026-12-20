//! A directory junction, as Node's `fs.symlink(target, link, "junction")`
//! makes one on Windows (libuv's `fs__create_junction`): an empty folder at
//! `link` given an `IO_REPARSE_TAG_MOUNT_POINT` reparse point naming the
//! absolute `target`. Unlike a directory symlink it needs no privilege.
//! Self-contained (kernel32 only) so it type-checks without the shell. The
//! buffer is plain bytes and is built and tested on every platform.
use std::io;

const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
/// The reparse header (tag, length, reserved) and the four name fields.
const HEADER: usize = 8;
const NAMES: usize = 8;
const MAXIMUM_REPARSE_DATA_BUFFER_SIZE: usize = 16 * 1024;

#[cfg(windows)]
pub use windows::create;

#[cfg(windows)]
mod windows {
    use super::reparse_buffer;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    type Handle = isize;
    const INVALID_HANDLE_VALUE: Handle = -1;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            security: *const core::ffi::c_void,
            disposition: u32,
            flags: u32,
            template: Handle,
        ) -> Handle;
        fn DeviceIoControl(
            device: Handle,
            code: u32,
            input: *const core::ffi::c_void,
            input_len: u32,
            output: *mut core::ffi::c_void,
            output_len: u32,
            returned: *mut u32,
            overlapped: *mut core::ffi::c_void,
        ) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    /// Makes `link` a junction to `target`. A failure leaves no folder behind.
    pub fn create(target: &Path, link: &Path) -> io::Result<()> {
        let target = std::path::absolute(target)?;
        let units: Vec<u16> = target.as_os_str().encode_wide().collect();
        let buffer = reparse_buffer(&units)?;
        std::fs::create_dir(link)?;
        let name: Vec<u16> = link.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: `name` is NUL-terminated and outlives the call; the handle is
        // closed below on every path.
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                0,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            let error = io::Error::last_os_error();
            let _ = std::fs::remove_dir(link);
            return Err(error);
        }
        let mut returned = 0u32;
        // SAFETY: `buffer` is a complete mount-point reparse buffer of the given
        // length; no output buffer is requested.
        let set = unsafe {
            DeviceIoControl(
                handle,
                FSCTL_SET_REPARSE_POINT,
                buffer.as_ptr().cast(),
                buffer.len() as u32,
                std::ptr::null_mut(),
                0,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        let error = (set == 0).then(io::Error::last_os_error);
        // SAFETY: the handle came from CreateFileW above and is closed once.
        unsafe { CloseHandle(handle) };
        match error {
            Some(error) => {
                let _ = std::fs::remove_dir(link);
                Err(error)
            }
            None => Ok(()),
        }
    }
}

/// The `REPARSE_DATA_BUFFER` of a mount point: the substitute name
/// `\??\<target>` and the print name `<target>`, each NUL-terminated.
pub fn reparse_buffer(target: &[u16]) -> io::Result<Vec<u8>> {
    let verbatim: Vec<u16> = r"\\?\".encode_utf16().collect();
    let print: &[u16] = target.strip_prefix(verbatim.as_slice()).unwrap_or(target);
    let substitute: Vec<u16> = r"\??\".encode_utf16().chain(print.iter().copied()).collect();
    let (substitute_bytes, print_bytes) = (substitute.len() * 2, print.len() * 2);
    let data = NAMES + substitute_bytes + 2 + print_bytes + 2;
    if HEADER + data > MAXIMUM_REPARSE_DATA_BUFFER_SIZE {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "junction target too long"));
    }
    let mut buffer = Vec::with_capacity(HEADER + data);
    buffer.extend(IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
    buffer.extend((data as u16).to_le_bytes());
    buffer.extend(0u16.to_le_bytes());
    buffer.extend(0u16.to_le_bytes());
    buffer.extend((substitute_bytes as u16).to_le_bytes());
    buffer.extend(((substitute_bytes + 2) as u16).to_le_bytes());
    buffer.extend((print_bytes as u16).to_le_bytes());
    for unit in substitute.iter().chain([0u16].iter()).chain(print.iter()).chain([0u16].iter()) {
        buffer.extend(unit.to_le_bytes());
    }
    Ok(buffer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reparse_buffer_names_the_target_twice() {
        let target: Vec<u16> = r"C:\Users\p\.codex\.sandbox".encode_utf16().collect();
        let buffer = reparse_buffer(&target).unwrap();
        assert_eq!(&buffer[0..4], &IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
        let length = u16::from_le_bytes([buffer[4], buffer[5]]) as usize;
        assert_eq!(length, buffer.len() - HEADER);
        let field = |at: usize| u16::from_le_bytes([buffer[HEADER + at], buffer[HEADER + at + 1]]) as usize;
        let text = |offset: usize, bytes: usize| {
            let start = HEADER + NAMES + offset;
            String::from_utf16(
                &buffer[start..start + bytes]
                    .chunks(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .collect::<Vec<_>>(),
            )
            .unwrap()
        };
        assert_eq!(text(field(0), field(2)), r"\??\C:\Users\p\.codex\.sandbox");
        assert_eq!(text(field(4), field(6)), r"C:\Users\p\.codex\.sandbox");
        let verbatim: Vec<u16> = r"\\?\C:\x".encode_utf16().collect();
        let stripped = reparse_buffer(&verbatim).unwrap();
        assert_eq!(
            stripped.len(),
            reparse_buffer(&r"C:\x".encode_utf16().collect::<Vec<_>>()).unwrap().len()
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_reads_through_to_its_target_and_is_no_symlink() {
        let temp = std::env::temp_dir().join(format!("l7a-junction-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp);
        let target = temp.join("person").join(".sandbox");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("setup_marker.json"), "{}").unwrap();
        let link = temp.join("generated-sandbox");
        create(&target, &link).unwrap();
        assert_eq!(std::fs::read_to_string(link.join("setup_marker.json")).unwrap(), "{}");
        assert!(std::fs::symlink_metadata(&link).is_ok());
        // A second junction at the same place is refused and changes nothing.
        assert!(create(&target, &link).is_err());
        assert!(link.join("setup_marker.json").is_file());
        std::fs::remove_dir(&link).unwrap();
        assert!(target.join("setup_marker.json").is_file(), "removing the junction keeps the target");
        let _ = std::fs::remove_dir_all(&temp);
    }
}
