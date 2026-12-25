//! What an import says when the model does not fit on the disk.
use super::{refusal, RegistryRefusal};
use std::{fs, path::Path};

/// Copies the file into the store's staging place; a refused copy leaves nothing behind.
pub(super) fn copy_that_fits(source: &Path, blob_dir: &Path, temp: &Path) -> Result<(), RegistryRefusal> {
    let needed = fs::metadata(source).ok().map(|metadata| metadata.len());
    let free = || crate::transfer::free_space_bytes(blob_dir);
    import_fits(needed, free())
        .and_then(|()| {
            codevalanche_fs_atomic::atomic::copy_to_staging(source, temp).map_err(|error| import_copy_refusal(&error, needed, free()))?;
            Ok(())
        })
        .inspect_err(|_| {
            let _ = fs::remove_file(temp);
            let _ = fs::remove_dir(blob_dir);
        })
}

/// A copy into the store that failed, as the person can act on it: a full disk is `disk_full` with the measured
/// bytes, the sentence the downloads use, not a general storage failure after minutes of copying.
fn import_copy_refusal(error: &std::io::Error, needed: Option<u64>, free: Option<u64>) -> RegistryRefusal {
    if crate::transfer::is_disk_full(error) {
        return import_disk_full(needed, free);
    }
    refusal(500, "registry_storage_failed", format!("copying source into blob store: {error}"))
}
fn import_disk_full(needed: Option<u64>, free: Option<u64>) -> RegistryRefusal {
    let bytes = |value: Option<u64>| value.map_or("unknown".to_string(), |value| value.to_string());
    refusal(409, "disk_full", format!("not enough disk space to import this model; needed={} free={}", bytes(needed), bytes(free)))
}
/// Refused before the copy starts when the volume says that the file cannot fit; an unmeasured volume says nothing.
fn import_fits(needed: Option<u64>, free: Option<u64>) -> Result<(), RegistryRefusal> {
    match (needed, free) {
        (Some(size), Some(available)) if available < size => Err(import_disk_full(needed, free)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Importing a 20 GB file onto a full disk said only that the action failed.
    #[test]
    fn an_import_that_does_not_fit_names_the_disk() {
        let full = std::io::Error::from_raw_os_error(if cfg!(windows) { 112 } else { 28 });
        let copy = import_copy_refusal(&full, Some(20), Some(5));
        assert_eq!((copy.http_status, copy.code), (409, "disk_full"));
        assert!(copy.message.contains("needed=20 free=5"), "{}", copy.message);
        assert_eq!(import_copy_refusal(&std::io::Error::from_raw_os_error(5), Some(20), None).code, "registry_storage_failed");
        assert_eq!(import_fits(Some(20), Some(5)).unwrap_err().code, "disk_full");
        assert!(import_fits(Some(20), Some(20)).is_ok() && import_fits(Some(20), None).is_ok());
    }
}
