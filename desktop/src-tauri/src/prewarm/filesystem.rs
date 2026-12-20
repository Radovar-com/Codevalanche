use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FileIdentity {
    pub(super) volume: u64,
    pub(super) index: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Candidate {
    pub(super) path: PathBuf,
    pub(super) final_path: PathBuf,
    pub(super) identity: FileIdentity,
    pub(super) length: u64,
    pub(super) candidate_bytes: u64,
    pub(super) path_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct HandleEvidence {
    pub(super) final_path: PathBuf,
    pub(super) identity: FileIdentity,
    pub(super) length: u64,
    pub(super) regular: bool,
    pub(super) reparse: bool,
    pub(super) links: u64,
}

pub(super) struct OpenedCandidate {
    pub(super) reader: Box<dyn Read + Send>,
    pub(super) evidence: HandleEvidence,
}

pub(super) trait CandidateOpener: Send + Sync {
    fn open(&self, path: &Path) -> std::io::Result<OpenedCandidate>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct DirectoryEvidence {
    pub(super) final_path: PathBuf,
    pub(super) identity: FileIdentity,
    pub(super) directory: bool,
    pub(super) reparse: bool,
    pub(super) links: u64,
}

/// One directory entry, described entirely by the enumeration that produced it.
///
/// ## Why the facts travel with the path
///
/// Discovery used to keep only the path and then ask the filesystem three more
/// questions about every entry: `symlink_metadata`, `dunce::canonicalize` and
/// `CandidateOpener::open`. On Windows the last two each open a handle, so the
/// bounded walk paid **three opens per candidate file** — on the boot thread,
/// against a payload the operating system has not read yet and an on-access
/// antivirus filter has not cleared. Measured on this machine on a freshly
/// copied payload, the 75 ms collection budget bought 14-20 files out of 4,843
/// (`boot.payload.prewarm`: `discoveredFiles` 14 and 20 on two cold launches),
/// which is a prewarm that warms nothing.
///
/// `FILE_ID_BOTH_DIR_INFO` already carries the file id, the size and the
/// attribute bits for every entry, in the same buffer the enumeration fills
/// from the ONE directory handle the snapshot already validates before and
/// after. Carrying them costs nothing and removes every per-file syscall from
/// the walk, so the same budget now reaches the whole payload.
///
/// Nothing is weakened. The identity and length a candidate is later re-checked
/// against still come from a handle the code opened and validated — the
/// directory's — and the reader still opens the file itself and re-proves that
/// it is a regular, unlinked, non-reparse file whose final path is the one
/// discovery recorded and lies inside the payload root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct DirectoryEntryFacts {
    pub(super) path: PathBuf,
    pub(super) identity: FileIdentity,
    pub(super) length: u64,
    pub(super) directory: bool,
    pub(super) reparse: bool,
}

#[derive(Debug, Clone)]
pub(super) struct DirectorySnapshot {
    pub(super) evidence: DirectoryEvidence,
    pub(super) entries: Vec<DirectoryEntryFacts>,
    pub(super) path_bytes: usize,
    pub(super) truncated: bool,
}

pub(super) trait DirectoryEnumerator: Send + Sync {
    fn enumerate(
        &self,
        path: &Path,
        max_entries: usize,
        max_path_bytes: usize,
    ) -> std::io::Result<DirectorySnapshot>;
}

pub(super) struct OsDirectoryEnumerator;

impl DirectoryEnumerator for OsDirectoryEnumerator {
    fn enumerate(
        &self,
        path: &Path,
        max_entries: usize,
        max_path_bytes: usize,
    ) -> std::io::Result<DirectorySnapshot> {
        os_directory_snapshot(path, max_entries, max_path_bytes)
    }
}

pub(super) struct OsCandidateOpener;

impl CandidateOpener for OsCandidateOpener {
    fn open(&self, path: &Path) -> std::io::Result<OpenedCandidate> {
        let file = File::open(path)?;
        let evidence = os_handle_evidence(&file, path)?;
        Ok(OpenedCandidate {
            reader: Box::new(file),
            evidence,
        })
    }
}

#[cfg(windows)]
pub(super) fn os_handle_evidence(file: &File, _path: &Path) -> std::io::Result<HandleEvidence> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_NAME_NORMALIZED,
        VOLUME_NAME_DOS,
    };

    let handle = file.as_raw_handle();
    // SAFETY: `handle` is borrowed from a live File and both output buffers are
    // valid for the duration of their calls.
    unsafe {
        let mut information = std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>();
        if GetFileInformationByHandle(handle, &mut information) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut final_path = vec![0_u16; 32_768];
        let length = GetFinalPathNameByHandleW(
            handle,
            final_path.as_mut_ptr(),
            final_path.len() as u32,
            FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
        );
        if length == 0 || length as usize >= final_path.len() {
            return Err(std::io::Error::last_os_error());
        }
        final_path.truncate(length as usize);
        let raw = std::ffi::OsString::from_wide(&final_path)
            .to_string_lossy()
            .into_owned();
        let final_path = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{unc}"))
        } else {
            PathBuf::from(raw.strip_prefix(r"\\?\").unwrap_or(&raw))
        };
        let index = ((information.nFileIndexHigh as u64) << 32) | information.nFileIndexLow as u64;
        let length = ((information.nFileSizeHigh as u64) << 32) | information.nFileSizeLow as u64;
        Ok(HandleEvidence {
            final_path,
            identity: FileIdentity {
                volume: information.dwVolumeSerialNumber as u64,
                index,
            },
            length,
            regular: information.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0,
            reparse: information.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0,
            links: information.nNumberOfLinks as u64,
        })
    }
}

#[cfg(unix)]
pub(super) fn os_handle_evidence(file: &File, _path: &Path) -> std::io::Result<HandleEvidence> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::MetadataExt;

    let metadata = file.metadata()?;
    #[cfg(target_os = "linux")]
    let final_path = std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))?;
    #[cfg(not(target_os = "linux"))]
    let final_path = dunce::canonicalize(_path)?;
    Ok(HandleEvidence {
        final_path,
        identity: FileIdentity {
            volume: metadata.dev(),
            index: metadata.ino(),
        },
        length: metadata.len(),
        regular: metadata.is_file(),
        reparse: false,
        links: metadata.nlink(),
    })
}

#[cfg(windows)]
pub(super) fn os_directory_snapshot(
    path: &Path,
    max_entries: usize,
    max_path_bytes: usize,
) -> std::io::Result<DirectorySnapshot> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Win32::Foundation::{GetLastError, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FileIdBothDirectoryInfo, FileIdBothDirectoryRestartInfo,
        GetFileInformationByHandleEx, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_BOTH_DIR_INFO,
        FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    const ERROR_NO_MORE_FILES: u32 = 18;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: the path is nul-terminated; the successful raw handle is
    // transferred immediately into File and closed by its Drop.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: ownership of this valid handle transfers to File exactly once.
    let file = unsafe { File::from_raw_handle(handle) };
    let opened = os_handle_evidence(&file, path)?;
    let evidence = DirectoryEvidence {
        final_path: opened.final_path,
        identity: opened.identity,
        directory: !opened.regular,
        reparse: opened.reparse,
        links: opened.links,
    };
    if !evidence.directory || evidence.reparse {
        return Ok(DirectorySnapshot {
            evidence,
            entries: Vec::new(),
            path_bytes: 0,
            truncated: false,
        });
    }

    let mut entries = Vec::new();
    let mut path_bytes = 0_usize;
    let mut truncated = false;
    let mut restart = true;
    loop {
        let mut buffer = vec![0_u8; 64 * 1024];
        // SAFETY: the live directory handle and writable buffer are valid.
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                if restart {
                    FileIdBothDirectoryRestartInfo
                } else {
                    FileIdBothDirectoryInfo
                },
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
            )
        };
        restart = false;
        if ok == 0 {
            // SAFETY: reads the calling thread's last-error value.
            let error = unsafe { GetLastError() };
            if error == ERROR_NO_MORE_FILES {
                break;
            }
            return Err(std::io::Error::from_raw_os_error(error as i32));
        }

        let mut offset = 0_usize;
        loop {
            if offset + std::mem::size_of::<FILE_ID_BOTH_DIR_INFO>() > buffer.len() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "directory entry outside query buffer",
                ));
            }
            // SAFETY: offset was bounds-checked; read_unaligned avoids assuming
            // a Vec<u8> allocation has FILE_ID_BOTH_DIR_INFO alignment.
            let info = unsafe {
                buffer
                    .as_ptr()
                    .add(offset)
                    .cast::<FILE_ID_BOTH_DIR_INFO>()
                    .read_unaligned()
            };
            let name_units = (info.FileNameLength as usize) / 2;
            let name_offset = std::mem::offset_of!(FILE_ID_BOTH_DIR_INFO, FileName);
            let name_start = offset.saturating_add(name_offset);
            let name_end = name_start.saturating_add(info.FileNameLength as usize);
            let record_end = if info.NextEntryOffset == 0 {
                buffer.len()
            } else {
                offset.saturating_add(info.NextEntryOffset as usize)
            };
            if name_end > record_end || name_end > buffer.len() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "directory entry name outside query buffer",
                ));
            }
            let name: Vec<u16> = buffer[name_start..name_end]
                .chunks_exact(2)
                .take(name_units)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            let name = std::ffi::OsString::from_wide(&name);
            if name != "." && name != ".." {
                let entry = path.join(name);
                let bytes = entry.as_os_str().as_encoded_bytes().len();
                if entries.len() >= max_entries || path_bytes.saturating_add(bytes) > max_path_bytes
                {
                    truncated = true;
                    break;
                }
                path_bytes = path_bytes.saturating_add(bytes);
                entries.push(DirectoryEntryFacts {
                    path: entry,
                    // The volume comes from the handle this enumeration ran on.
                    // An entry that lived on another volume would have to be a
                    // mount point, which is a reparse point, which is rejected
                    // by the attribute bit below.
                    identity: FileIdentity {
                        volume: evidence.identity.volume,
                        index: info.FileId as u64,
                    },
                    length: info.EndOfFile.max(0) as u64,
                    directory: info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0,
                    reparse: info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0,
                });
            }
            if info.NextEntryOffset == 0 {
                break;
            }
            let next = offset.saturating_add(info.NextEntryOffset as usize);
            if next <= offset || next >= buffer.len() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "invalid directory entry offset",
                ));
            }
            offset = next;
        }
        if truncated {
            break;
        }
    }
    let after = os_handle_evidence(&file, path)?;
    let after = DirectoryEvidence {
        final_path: after.final_path,
        identity: after.identity,
        directory: !after.regular,
        reparse: after.reparse,
        links: after.links,
    };
    if after != evidence {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "directory handle identity changed",
        ));
    }
    Ok(DirectorySnapshot {
        evidence,
        entries,
        path_bytes,
        truncated,
    })
}

#[cfg(unix)]
pub(super) fn os_directory_snapshot(
    path: &Path,
    max_entries: usize,
    max_path_bytes: usize,
) -> std::io::Result<DirectorySnapshot> {
    use std::os::unix::fs::MetadataExt;

    let before_metadata = std::fs::symlink_metadata(path)?;
    if !before_metadata.is_dir() || before_metadata.file_type().is_symlink() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "directory is not a contained regular directory",
        ));
    }
    let before = DirectoryEvidence {
        final_path: dunce::canonicalize(path)?,
        identity: FileIdentity {
            volume: before_metadata.dev(),
            index: before_metadata.ino(),
        },
        directory: true,
        reparse: false,
        links: before_metadata.nlink(),
    };
    let mut entries = Vec::new();
    let mut path_bytes = 0_usize;
    let mut truncated = false;
    for entry in std::fs::read_dir(path)? {
        let entry = entry?.path();
        let bytes = entry.as_os_str().as_encoded_bytes().len();
        if entries.len() >= max_entries || path_bytes.saturating_add(bytes) > max_path_bytes {
            truncated = true;
            break;
        }
        // No `FILE_ID_BOTH_DIR_INFO` equivalent here, so the facts are read per
        // entry. This target is not the one the prewarm was written for and its
        // cost is not what any of the measurements are about; correctness is.
        let Ok(entry_metadata) = std::fs::symlink_metadata(&entry) else {
            continue;
        };
        path_bytes = path_bytes.saturating_add(bytes);
        entries.push(DirectoryEntryFacts {
            path: entry,
            identity: FileIdentity {
                volume: entry_metadata.dev(),
                index: entry_metadata.ino(),
            },
            length: entry_metadata.len(),
            directory: entry_metadata.is_dir(),
            reparse: entry_metadata.file_type().is_symlink(),
        });
    }
    let after_metadata = std::fs::symlink_metadata(path)?;
    let after = DirectoryEvidence {
        final_path: dunce::canonicalize(path)?,
        identity: FileIdentity {
            volume: after_metadata.dev(),
            index: after_metadata.ino(),
        },
        directory: after_metadata.is_dir(),
        reparse: after_metadata.file_type().is_symlink(),
        links: after_metadata.nlink(),
    };
    if before != after {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "directory identity changed during enumeration",
        ));
    }
    Ok(DirectorySnapshot {
        evidence: before,
        entries,
        path_bytes,
        truncated,
    })
}
