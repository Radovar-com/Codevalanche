//! A version witness for bounded, authenticated input. If a witness cannot
//! be established the caller uses the ordinary physical read and digest.
use std::path::Path;

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(super) struct Version {
    volume:u64,
    file:u128,
    change:i128,
    modified:i128,
    length:u64,
}

#[cfg(unix)]
pub(super) fn read(path:&Path)->Option<Version> {
    use std::os::unix::fs::MetadataExt;
    let m=codevalanche_fs_journal::io_scope::metadata(path).ok()?;
    // A coarse timestamp cannot distinguish two writes to a same-size file.
    if !m.is_file() || m.ctime_nsec()==0 || m.mtime_nsec()==0 {return None;}
    Some(Version{volume:m.dev(),file:m.ino().into(),length:m.len(),
        change:i128::from(m.ctime())*1_000_000_000+i128::from(m.ctime_nsec()),
        modified:i128::from(m.mtime())*1_000_000_000+i128::from(m.mtime_nsec())})
}

#[cfg(windows)]
pub(super) fn read(path:&Path)->Option<Version> {
    use std::{fs::OpenOptions,os::windows::{fs::OpenOptionsExt,io::AsRawHandle},ptr};
    use windows_sys::Win32::{Storage::FileSystem::{GetFileInformationByHandle,BY_HANDLE_FILE_INFORMATION,FILE_SHARE_READ},
        System::{IO::DeviceIoControl,Ioctl::{FSCTL_READ_FILE_USN_DATA,READ_FILE_USN_DATA,USN_RECORD_V2,USN_RECORD_V3}}};
    codevalanche_fs_journal::io_scope::operation("stat");
    // A dirtied handle can defer its final USN until close. Never accept a
    // cached version while another handle still has write or delete access.
    let file=OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(path).ok()?;
    let handle=file.as_raw_handle();
    let mut info=BY_HANDLE_FILE_INFORMATION::default();
    let query=READ_FILE_USN_DATA{MinMajorVersion:2,MaxMajorVersion:3};
    let mut bytes=[0u8;2048];
    let mut count=0;
    // All pointers reference initialized storage for the duration of these synchronous queries.
    if unsafe{GetFileInformationByHandle(handle,&mut info)}==0 || unsafe{DeviceIoControl(handle,FSCTL_READ_FILE_USN_DATA,
        (&query as *const READ_FILE_USN_DATA).cast(),size_of_val(&query) as u32,bytes.as_mut_ptr().cast(),
        bytes.len() as u32,&mut count,ptr::null_mut())}==0 || count<8 {return None;}
    let version=u16::from_le_bytes(bytes[4..6].try_into().ok()?);
    let (usn,id)=match version {
        2 if count as usize >= size_of::<USN_RECORD_V2>() => {
            let r=unsafe{ptr::read_unaligned(bytes.as_ptr().cast::<USN_RECORD_V2>())};
            (r.Usn,u128::from(r.FileReferenceNumber))
        }
        3 if count as usize >= size_of::<USN_RECORD_V3>() => {
            let r=unsafe{ptr::read_unaligned(bytes.as_ptr().cast::<USN_RECORD_V3>())};
            (r.Usn,u128::from_le_bytes(r.FileReferenceNumber.Identifier))
        }
        _=>return None,
    };
    if usn<=0 {return None;}
    let time=info.ftLastWriteTime;
    Some(Version{volume:info.dwVolumeSerialNumber.into(),file:id,change:usn.into(),
        modified:((u64::from(time.dwHighDateTime)<<32)|u64::from(time.dwLowDateTime)).into(),
        length:(u64::from(info.nFileSizeHigh)<<32)|u64::from(info.nFileSizeLow)})
}

#[cfg(not(any(unix,windows)))]
pub(super) fn read(_: &Path)->Option<Version> {None}

pub(super) fn unchanged(path:&Path,initial:Option<Version>)->bool {
    initial.is_some_and(|expected|read(path)==Some(expected))
}
