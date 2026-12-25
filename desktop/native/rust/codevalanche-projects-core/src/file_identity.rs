//! Native file identity shared by project reads, recovery and Git.
#[cfg(windows)]
pub fn file_signature_parts(file: &std::fs::File) -> Option<(u64,u64,u64,u64,i128,i128,i128)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
    };
    let handle = file.as_raw_handle() as _;
    // SAFETY: Both records are integer-only Win32 output buffers. Zero is valid.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: FILE_BASIC_INFO has only integer fields.
    let mut basic: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    // SAFETY: file owns the live handle and info is writable until the call returns.
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        // SAFETY: The buffer is aligned and sized for FileBasicInfo and the handle is still live.
        || unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                std::mem::size_of::<FILE_BASIC_INFO>() as u32,
            )
        } == 0
    {
        return None;
    }
    let ino = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    let size = ((info.nFileSizeHigh as u64) << 32) | info.nFileSizeLow as u64;
    let mode = if info.dwFileAttributes & 1 != 0 {
        33060
    } else {
        33206
    };
    let nanos = |v: i64| (v as i128 - 116444736000000000i128) * 100;
    Some((info.dwVolumeSerialNumber as u64,ino,mode,size,nanos(basic.LastWriteTime),nanos(basic.ChangeTime),nanos(basic.CreationTime)))
}
#[cfg(not(windows))]
pub fn file_signature_parts(file: &std::fs::File) -> Option<(u64,u64,u64,u64,i128,i128,i128)> {
    use std::os::unix::fs::MetadataExt;
    let s = file.metadata().ok()?;
    // Node's identity includes `birthtimeNs` (statx btime, 0 where the file
    // system has none); a constant 0 here diverged on Linux and macOS.
    let birth = s
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i128)
        .unwrap_or(0);
    Some((
        s.dev(),
        s.ino(),
        s.mode() as u64,
        s.size(),
        s.mtime() as i128 * 1000000000 + s.mtime_nsec() as i128,
        s.ctime() as i128 * 1000000000 + s.ctime_nsec() as i128,
        birth
    ))
}
