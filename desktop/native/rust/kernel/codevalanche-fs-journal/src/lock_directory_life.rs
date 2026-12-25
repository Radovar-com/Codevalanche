//! Whether the holder of a young directory lock still runs, on Linux.
//!
//! Windows answers it with the lease file: a live holder's folder cannot be renamed. Unix renames
//! any folder, so a crashed holder's lock was only told from a live one by its age, and every save
//! was refused until it aged. Here the holder keeps an advisory lock (`flock`) on the folder it
//! created, which the kernel drops with the process, and the folder is born with [`SAYS_HELD`],
//! which tells a contender that this lock can be asked for at all.
//!
//! A folder without that mark is an older version's, a TypeScript holder's, or one on a
//! disk where `flock` may not reach every machine: its holder may be alive and holds nothing, so
//! only the age counts. The folder stays empty and its time means what it did, so
//! older versions read it as before.
use std::fs::{File, Metadata};
use std::io;
use std::path::Path;

/// What the folder itself says of its holder.
pub(super) enum Life {
    /// The holder keeps it at this moment, whatever its age says: a computer that slept or a clock
    /// that was moved makes a live holder's folder look old.
    Runs,
    Gone(Abandoned),
    /// It says nothing: only its age counts.
    Untold,
}

/// A dead holder's folder, held by this contender until it is dropped.
pub(super) struct Abandoned {
    /// The folder as it is now that nobody else can change it.
    pub now: Metadata,
    _held: File,
}

#[cfg(target_os = "linux")]
pub(super) use linux::*;
#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use crate::lock::directory_identity::directory_identity;
    use std::fs::TryLockError;
    use std::os::unix::fs::{DirBuilderExt as _, MetadataExt as _};

    /// The sticky bit: it changes nothing for the owner of an empty folder.
    const SAYS_HELD: u32 = 0o1000;

    /// The mark comes with the folder, so a holder killed right after leaves no doubt behind.
    /// `true`: the folder was marked, and whoever does not hold it may only leave it as it is.
    pub(in crate::lock) fn create(path: &Path) -> io::Result<bool> {
        let marked = path.parent().is_some_and(|parent| rustix::fs::statfs(parent).is_ok_and(only_this_machine_s));
        let mode = if marked { 0o777 | SAYS_HELD } else { 0o777 };
        std::fs::DirBuilder::new().mode(mode).create(path).map(|()| marked)
    }

    /// Takes the folder just created. `false`: a contender came between its creation and this, or
    /// this handle opened someone else's.
    pub(in crate::lock) fn hold(handle: &File, path: &Path, marked: bool) -> io::Result<bool> {
        if !marked {
            return Ok(true);
        }
        match handle.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Ok(false),
            Err(TryLockError::Error(error)) => return Err(error),
        }
        // A contender that is done with it let go of a folder that is no longer at `path`, and one
        // without the mark is an older version's.
        let held = handle.metadata()?;
        Ok(held.mode() & SAYS_HELD != 0
            && std::fs::symlink_metadata(path)
                .is_ok_and(|named| directory_identity(&held) == directory_identity(&named)))
    }

    /// Only disks of this machine: on a shared one (NFS, SMB, FUSE) the lock of a folder may stay
    /// on the machine that took it, and another would take a live holder for a dead one. Asked by
    /// both sides: the mark is seen through every mount of the folder, a container's included, the
    /// lock may not be.
    pub(in crate::lock) fn only_this_machine_s(disk: rustix::fs::StatFs) -> bool {
        const LOCAL: [u32; 7] = [
            0xEF53,      // ext2, ext3, ext4
            0x5846_5342, // xfs
            0x9123_683E, // btrfs
            0xF2F5_2010, // f2fs
            0xCA45_1A4E, // bcachefs
            0x2FC1_2FC1, // zfs
            0x0102_1994, // tmpfs
        ];
        // The numbers are 32 bits wide; the field's own width and sign depend on the processor.
        LOCAL.contains(&(disk.f_type as u32))
    }

    /// Asks the folder. A dead holder's is held by this contender from here on: until the handle is
    /// dropped nobody else can take it over this way, and `path` still named it once it was held.
    pub(in crate::lock) fn ask(path: &Path, judged: &Metadata) -> Life {
        if judged.mode() & SAYS_HELD == 0 {
            return Life::Untold;
        }
        let Ok(handle) = crate::lock::open_directory_handle(path) else { return Life::Untold };
        if !rustix::fs::fstatfs(&handle).is_ok_and(only_this_machine_s) {
            return Life::Untold;
        }
        match handle.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Life::Runs,
            Err(TryLockError::Error(_)) => return Life::Untold,
        }
        // Asked again now that it is held: a folder removed since the look above gives its number
        // to the next one made, which may be an older version's, alive and holding nothing.
        let (Ok(now), Ok(named)) = (handle.metadata(), std::fs::symlink_metadata(path)) else { return Life::Runs };
        let held = directory_identity(&now);
        if now.mode() & SAYS_HELD != 0 && held == directory_identity(judged) && held == directory_identity(&named) {
            Life::Gone(Abandoned { now, _held: handle })
        } else {
            Life::Runs
        }
    }

    /// A release keeps the folder until it is off the public name: let go earlier, a contender
    /// could put its own there and this release would move that one away.
    pub(in crate::lock) fn keep_until_sidelined(handle: File) -> Option<File> {
        Some(handle)
    }
}

#[cfg(not(target_os = "linux"))]
pub(super) use elsewhere::*;
#[cfg(not(target_os = "linux"))]
mod elsewhere {
    use super::*;

    pub(in crate::lock) fn create(path: &Path) -> io::Result<bool> {
        std::fs::create_dir(path).map(|()| false)
    }
    pub(in crate::lock) fn hold(_handle: &File, _path: &Path, _marked: bool) -> io::Result<bool> {
        Ok(true)
    }
    pub(in crate::lock) fn ask(_path: &Path, _judged: &Metadata) -> Life {
        Life::Untold
    }
    /// Windows cannot rename a folder that is open here.
    pub(in crate::lock) fn keep_until_sidelined(_handle: File) -> Option<File> {
        None
    }
}
