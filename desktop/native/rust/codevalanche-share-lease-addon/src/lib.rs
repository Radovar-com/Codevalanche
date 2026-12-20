use napi::{Error, Result, Status};
use napi_derive::napi;

#[cfg(windows)]
mod durable;
#[cfg(windows)]
mod windows;

fn failure(reason: impl ToString) -> Error {
    Error::new(Status::GenericFailure, reason.to_string())
}

#[napi]
pub struct ShareLeaseGuard {
    #[cfg(windows)]
    inner: Option<windows::NativeShareLeaseGuard>,
}

#[napi]
impl ShareLeaseGuard {
    #[napi]
    pub fn offer(
        &mut self,
        receiver_pid: u32,
        operation_id: String,
        operation: String,
    ) -> Result<String> {
        #[cfg(windows)]
        {
            return self
                .inner
                .as_mut()
                .ok_or_else(|| failure("guard_released"))?
                .offer(receiver_pid, operation_id, operation)
                .map_err(failure);
        }
        #[cfg(not(windows))]
        {
            let _ = (receiver_pid, operation_id, operation);
            Err(failure("share_lease_unsupported"))
        }
    }

    #[napi]
    pub fn release(&mut self) {
        #[cfg(windows)]
        {
            self.inner = None;
        }
    }
}

#[napi]
pub fn acquire_existing_share_lease(
    anchor_path: String,
    protocol_path: String,
    target_path: String,
) -> Result<ShareLeaseGuard> {
    #[cfg(windows)]
    {
        windows::NativeShareLeaseGuard::acquire(&anchor_path, &protocol_path, &target_path)
            .map(|inner| ShareLeaseGuard { inner: Some(inner) })
            .map_err(failure)
    }
    #[cfg(not(windows))]
    {
        let _ = (anchor_path, protocol_path, target_path);
        Err(failure("share_lease_unsupported"))
    }
}

#[napi]
pub fn process_birth(pid: u32) -> Result<String> {
    #[cfg(windows)]
    {
        windows::process_birth(pid).map_err(failure)
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        Err(failure("share_lease_unsupported"))
    }
}

#[napi]
pub fn sync_existing_directory(path: String, expected_identity_sha256: String) -> Result<()> {
    #[cfg(windows)]
    {
        windows::sync_existing_directory(&path, &expected_identity_sha256).map_err(failure)
    }
    #[cfg(not(windows))]
    {
        let _ = (path, expected_identity_sha256);
        Err(failure("directory_sync_unsupported"))
    }
}
