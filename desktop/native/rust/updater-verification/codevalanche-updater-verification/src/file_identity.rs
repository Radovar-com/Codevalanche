#![allow(unsafe_code)]

use std::fs::File;
use std::mem::MaybeUninit;
use std::os::windows::io::AsRawHandle as _;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
};

pub struct RawFileIdentity {
    pub attributes: u32,
    pub link_count: u32,
    pub volume_serial_number: u32,
    pub file_id: u64,
    pub size_bytes: u64,
}

pub fn read_file_identity(file: &File) -> Result<RawFileIdentity, String> {
    let mut information = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    // SAFETY: the handle comes from a live owned File; the output points to a
    // correctly sized, writable BY_HANDLE_FILE_INFORMATION allocation; and the
    // value is read only after Win32 reports success.
    let ok = unsafe {
        GetFileInformationByHandle(file.as_raw_handle() as HANDLE, information.as_mut_ptr())
    };
    if ok == 0 {
        return Err("package_identity_untrusted".to_string());
    }
    // SAFETY: GetFileInformationByHandle returned nonzero and initialized every
    // field in the documented output structure.
    let information = unsafe { information.assume_init() };
    Ok(RawFileIdentity {
        attributes: information.dwFileAttributes,
        link_count: information.nNumberOfLinks,
        volume_serial_number: information.dwVolumeSerialNumber,
        file_id: (u64::from(information.nFileIndexHigh) << 32)
            | u64::from(information.nFileIndexLow),
        size_bytes: (u64::from(information.nFileSizeHigh) << 32)
            | u64::from(information.nFileSizeLow),
    })
}
