use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode, StopReason};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineOwner {
    pub pid: u32,
    pub process_started_at_ms: u64,
    pub run_id: String,
    pub session_id: String,
    pub nonce: String,
}

#[derive(Debug)]
pub struct MachineLease {
    lock_path: PathBuf,
    owner: MachineOwner,
    #[cfg(windows)]
    _os_lease: crate::ownership_platform::DesktopLease,
    #[cfg(unix)]
    _os_lease: UnixLease,
}

impl MachineLease {
    pub fn acquire(root: &Path, owner: MachineOwner) -> Result<Self, ComputerUseError> {
        validate_owner(&owner)?;
        fs::create_dir_all(root).map_err(lock_io_error)?;
        let lock_path = root.join("computer-use.lock");
        #[cfg(windows)]
        let os_lease = crate::ownership_platform::DesktopLease::acquire()?;
        #[cfg(unix)]
        let os_lease = acquire_unix_lease(root)?;
        // The OS lease above is the owner. This file is diagnostic metadata for a person reading it.
        let serialized_owner = serde_json::to_vec(&owner);
        let bytes = serialized_owner.map_err(|_| {
            ComputerUseError::new(
                ComputerUseErrorCode::RequestInvalid,
                "Computer Use machine owner could not be serialized.",
                false,
            )
        })?;
        // With an OS lease the metadata is replaced whole; without one the file is the claim.
        #[cfg(any(windows, unix))]
        codevalanche_fs_journal::atomic::replace_file(&lock_path, &bytes)
            .map_err(|error| lock_io_error(std::io::Error::other(error)))?;
        #[cfg(not(any(windows, unix)))]
        match codevalanche_fs_journal::atomic::create_new_file(&lock_path, &bytes) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(ComputerUseError::new(
                    ComputerUseErrorCode::SessionBusy,
                    "Another Codevalanche run owns Computer Use on this machine.",
                    true,
                ));
            }
            Err(error) => return Err(lock_io_error(error)),
        }
        Ok(Self {
            lock_path,
            owner,
            #[cfg(any(windows, unix))]
            _os_lease: os_lease,
        })
    }
}

#[cfg(unix)]
#[derive(Debug)]
struct UnixLease(fs::File);

#[cfg(unix)]
impl Drop for UnixLease {
    fn drop(&mut self) {
        // Explicit unlock also releases the lease if another thread forked a
        // child which has not yet exec'd and still holds an inherited descriptor.
        let _ = self.0.unlock();
    }
}

// The lease inode stays on disk: unlinking it would let contenders lock two
// different inodes. Only diagnostic metadata is removed by MachineLease::drop.
#[cfg(unix)]
fn acquire_unix_lease(root: &Path) -> Result<UnixLease, ComputerUseError> {
    let lease = codevalanche_fs_journal::atomic::open_lock_file(&root.join("computer-use.lease"))
        .map_err(lock_io_error)?;
    match lease.try_lock() {
        Ok(()) => Ok(UnixLease(lease)),
        Err(std::fs::TryLockError::WouldBlock) => Err(ComputerUseError::new(
            ComputerUseErrorCode::SessionBusy,
            "Another Codevalanche run owns Computer Use on this machine.",
            true,
        )),
        Err(std::fs::TryLockError::Error(error)) => Err(lock_io_error(error)),
    }
}

impl Drop for MachineLease {
    fn drop(&mut self) {
        let Ok(bytes) = fs::read(&self.lock_path) else {
            return;
        };
        let Ok(observed) = serde_json::from_slice::<MachineOwner>(&bytes) else {
            return;
        };
        if observed.pid == self.owner.pid
            && observed.process_started_at_ms == self.owner.process_started_at_ms
            && observed.run_id == self.owner.run_id
            && observed.session_id == self.owner.session_id
            && observed.nonce == self.owner.nonce
        {
            let _ = fs::remove_file(&self.lock_path);
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct InterruptMarker {
    pub run_id: String,
    pub turn_id: String,
    pub reason: StopReason,
    pub interrupted_at_ms: u64,
}

#[derive(Default)]
pub struct InterruptionRegistry {
    markers: HashMap<(String, String), InterruptMarker>,
}

impl InterruptionRegistry {
    pub fn interrupt(
        &mut self,
        run_id: &str,
        turn_id: &str,
        reason: StopReason,
        interrupted_at_ms: u64,
    ) {
        self.markers.insert(
            (run_id.to_owned(), turn_id.to_owned()),
            InterruptMarker {
                run_id: run_id.to_owned(),
                turn_id: turn_id.to_owned(),
                reason,
                interrupted_at_ms,
            },
        );
    }

    pub fn assert_active(&self, run_id: &str, turn_id: &str) -> Result<(), ComputerUseError> {
        if self
            .markers
            .contains_key(&(run_id.to_owned(), turn_id.to_owned()))
        {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::Interrupted,
                "The user stopped Computer Use for this turn.",
                false,
            ));
        }
        Ok(())
    }
}

fn validate_owner(owner: &MachineOwner) -> Result<(), ComputerUseError> {
    if owner.pid == 0
        || owner.run_id.trim().is_empty()
        || owner.session_id.trim().is_empty()
        || owner.nonce.trim().is_empty()
    {
        return Err(ComputerUseError::new(
            ComputerUseErrorCode::RequestInvalid,
            "Computer Use machine owner identity is invalid.",
            false,
        ));
    }
    Ok(())
}

fn lock_io_error(error: std::io::Error) -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::Unavailable,
        format!("Computer Use machine ownership failed: {error}"),
        false,
    )
}

#[cfg(all(test, unix))]
mod unix_lease_tests {
    use super::*;

    #[test]
    fn releasing_a_lease_unlocks_inherited_descriptors() {
        let directory = tempfile::tempdir().unwrap();
        let first = acquire_unix_lease(directory.path()).unwrap();
        // A duplicate shares the OS lock just like a descriptor inherited
        // between fork and exec in a concurrently spawned child.
        let inherited = first.0.try_clone().unwrap();
        drop(first);
        let next = acquire_unix_lease(directory.path());
        assert!(
            next.is_ok(),
            "an inherited descriptor must not extend ownership"
        );
        drop(inherited);
    }

    #[test]
    fn failed_metadata_write_releases_the_unix_lease() {
        let directory = tempfile::tempdir().unwrap();
        let metadata = directory.path().join("computer-use.lock");
        fs::create_dir(&metadata).unwrap();
        let owner = MachineOwner {
            pid: std::process::id(),
            process_started_at_ms: 1,
            run_id: "run".into(),
            session_id: "session".into(),
            nonce: "nonce".into(),
        };
        assert!(MachineLease::acquire(directory.path(), owner.clone()).is_err());
        fs::remove_dir(metadata).unwrap();
        assert!(MachineLease::acquire(directory.path(), owner).is_ok());
    }
}
