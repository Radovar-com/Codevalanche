//! Audit generation rotation: the marker, its backups, and recovery of an interrupted rotation.

use super::*;

pub(super) fn rotation_marker_path(user_data_path: &Path) -> PathBuf {
    user_data_path
        .join(STAGING_DIR)
        .join(AUDIT_ROTATION_MARKER_NAME)
}

fn rotation_committed_path(user_data_path: &Path) -> PathBuf {
    user_data_path
        .join(STAGING_DIR)
        .join(AUDIT_ROTATION_COMMITTED_NAME)
}

pub(super) fn rotation_backup_path(user_data_path: &Path, generation: u32) -> PathBuf {
    user_data_path
        .join(STAGING_DIR)
        .join(format!("update-audit.rotation-backup.{generation}"))
}

fn rotation_anchor_backup_path(user_data_path: &Path) -> PathBuf {
    user_data_path
        .join(STAGING_DIR)
        .join("update-audit-anchor.rotation-backup")
}

fn remove_file_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn sync_staging_directory(user_data_path: &Path) -> Result<(), &'static str> {
    let staging = ensure_plain_staging_directory(user_data_path)?;
    #[cfg(windows)]
    let directory = {
        use std::os::windows::fs::OpenOptionsExt as _;
        OpenOptions::new()
            .read(true)
            .share_mode(7)
            .custom_flags(0x0200_0000) // FILE_FLAG_BACKUP_SEMANTICS
            .open(staging)
            .map_err(|_| "update_audit_unwritable")?
    };
    #[cfg(not(windows))]
    let directory = File::open(staging).map_err(|_| "update_audit_unwritable")?;
    #[cfg(windows)]
    {
        // NTFS journals directory-entry renames; FlushFileBuffers commonly
        // rejects directory handles even with BACKUP_SEMANTICS. File contents
        // and both transaction markers are individually sync_all'd above.
        let _ = directory.sync_all();
        Ok(())
    }
    #[cfg(not(windows))]
    {
        directory.sync_all().map_err(|_| "update_audit_unwritable")
    }
}

pub(super) fn read_rotation_marker(user_data_path: &Path) -> Result<Option<Value>, &'static str> {
    let path = if rotation_committed_path(user_data_path).exists() {
        rotation_committed_path(user_data_path)
    } else {
        rotation_marker_path(user_data_path)
    };
    let mut file = match open_single_link_file(&path, false, false) {
        Ok(file) if is_regular_single_link_handle(&file) => file,
        Ok(_) => return Err("update_audit_unwritable"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("update_audit_unwritable"),
    };
    let length = file
        .metadata()
        .map_err(|_| "update_audit_unwritable")?
        .len();
    if length == 0 || length > 4096 {
        return Err("update_audit_unwritable");
    }
    let mut bytes = Vec::with_capacity(length as usize);
    file.read_to_end(&mut bytes)
        .map_err(|_| "update_audit_unwritable")?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "update_audit_unwritable")
}

#[cfg(test)]
fn interrupt_marker_write(file: &mut File, bytes: &[u8]) -> Result<(), &'static str> {
    if INTERRUPT_MARKER_WRITE.with(std::cell::Cell::get)
        || CRASH_MARKER_WRITE.with(std::cell::Cell::get)
    {
        file.write_all(&bytes[..bytes.len() / 2])
            .and_then(|()| file.sync_all())
            .map_err(|_| "update_audit_unwritable")?;
        if CRASH_MARKER_WRITE.with(std::cell::Cell::get) {
            std::process::exit(77);
        }
        return Err("update_audit_unwritable");
    }
    Ok(())
}

fn publish_rotation_marker(path: &Path, value: &Value) -> Result<(), &'static str> {
    let bytes = serde_json::to_vec(value).map_err(|_| "update_audit_unwritable")?;
    // Same directory: rename publishes only a complete, durable JSON record.
    // A crash before rename leaves an ignored temporary, never a final marker.
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(|_| "update_audit_unwritable")?;
    let publication = (|| {
        #[cfg(test)]
        interrupt_marker_write(&mut file, &bytes)?;
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|_| "update_audit_unwritable")?;
        if !is_regular_single_link_handle(&file) {
            return Err("update_audit_unwritable");
        }
        drop(file);
        // Keep create-new semantics for final names, including dangling links.
        match fs::symlink_metadata(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            _ => return Err("update_audit_unwritable"),
        }
        fs::rename(&temporary, path).map_err(|_| "update_audit_unwritable")
    })();
    if publication.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    publication
}

pub(super) fn write_rotation_marker(
    user_data_path: &Path,
    value: &Value,
) -> Result<(), &'static str> {
    publish_rotation_marker(&rotation_marker_path(user_data_path), value)
}

pub(super) fn replace_rotation_marker(
    user_data_path: &Path,
    value: &Value,
) -> Result<(), &'static str> {
    publish_rotation_marker(&rotation_committed_path(user_data_path), value)
}

fn cleanup_rotation_backups(user_data_path: &Path, max_files: u32) -> Result<(), &'static str> {
    for generation in 0..max_files {
        remove_file_if_present(&rotation_backup_path(user_data_path, generation))
            .map_err(|_| "update_audit_unwritable")?;
    }
    remove_file_if_present(&rotation_anchor_backup_path(user_data_path))
        .and_then(|()| remove_file_if_present(&rotation_marker_path(user_data_path)))
        .and_then(|()| remove_file_if_present(&rotation_committed_path(user_data_path)))
        .map_err(|_| "update_audit_unwritable")
}

fn rollback_rotation(
    user_data_path: &Path,
    max_files: u32,
    present: &[bool],
    anchor_present: bool,
) -> Result<(), &'static str> {
    for generation in 0..max_files {
        let target = audit_generation_path(user_data_path, generation);
        let backup = rotation_backup_path(user_data_path, generation);
        if backup.exists() {
            remove_file_if_present(&target).map_err(|_| "update_audit_unwritable")?;
            fs::rename(backup, target).map_err(|_| "update_audit_unwritable")?;
        } else if !present.get(generation as usize).copied().unwrap_or(false) {
            remove_file_if_present(&target).map_err(|_| "update_audit_unwritable")?;
        }
    }
    let anchor = audit_anchor_path(user_data_path);
    let anchor_backup = rotation_anchor_backup_path(user_data_path);
    if anchor_backup.exists() {
        remove_file_if_present(&anchor).map_err(|_| "update_audit_unwritable")?;
        fs::rename(anchor_backup, anchor).map_err(|_| "update_audit_unwritable")?;
    } else if !anchor_present {
        remove_file_if_present(&anchor).map_err(|_| "update_audit_unwritable")?;
    }
    cleanup_rotation_backups(user_data_path, max_files)
}

pub(super) fn recover_rotation_transaction(user_data_path: &Path) -> Result<(), &'static str> {
    let Some(marker) = read_rotation_marker(user_data_path)? else {
        return Ok(());
    };
    let object = marker.as_object().ok_or("update_audit_unwritable")?;
    let max_files = object
        .get("maxFiles")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0 && *value <= AUDIT_MAX_FILES)
        .ok_or("update_audit_unwritable")?;
    let state = object
        .get("state")
        .and_then(Value::as_str)
        .ok_or("update_audit_unwritable")?;
    if state == "committed" {
        return cleanup_rotation_backups(user_data_path, max_files);
    }
    if state != "prepared" {
        return Err("update_audit_unwritable");
    }
    let present = object
        .get("present")
        .and_then(Value::as_array)
        .filter(|values| values.len() == max_files as usize)
        .ok_or("update_audit_unwritable")?
        .iter()
        .map(Value::as_bool)
        .collect::<Option<Vec<_>>>()
        .ok_or("update_audit_unwritable")?;
    let anchor_present = object
        .get("anchorPresent")
        .and_then(Value::as_bool)
        .ok_or("update_audit_unwritable")?;
    rollback_rotation(user_data_path, max_files, &present, anchor_present)
}

pub(super) fn rotate_audit_generations(
    user_data_path: &Path,
    max_files: u32,
) -> Result<(), &'static str> {
    if max_files == 0 {
        return Err("update_audit_unwritable");
    }
    recover_rotation_transaction(user_data_path)?;
    // Refuse links and non-files before the first rename. Both audit locks are
    // already held by the caller for this entire preflight-and-shift sequence.
    for generation in 0..max_files {
        let path = audit_generation_path(user_data_path, generation);
        match open_single_link_file(&path, false, false) {
            Ok(file) if is_regular_single_link_handle(&file) => {}
            Ok(_) => return Err("update_audit_unwritable"),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err("update_audit_unwritable"),
        }
    }

    let present = (0..max_files)
        .map(|generation| audit_generation_path(user_data_path, generation).exists())
        .collect::<Vec<_>>();
    let anchor_present = audit_anchor_path(user_data_path).exists();
    let prepared = json!({
        "state": "prepared",
        "maxFiles": max_files,
        "present": present,
        "anchorPresent": anchor_present,
    });
    rotation_mutation_boundary().map_err(|_| "update_audit_unwritable")?;
    write_rotation_marker(user_data_path, &prepared)?;
    sync_staging_directory(user_data_path)?;

    let publication = (|| -> Result<(), &'static str> {
        for generation in 0..max_files {
            if present[generation as usize] {
                rotation_mutation_boundary().map_err(|_| "update_audit_unwritable")?;
                let source = audit_generation_path(user_data_path, generation);
                let source_handle = open_single_link_file(&source, false, false)
                    .map_err(|_| "update_audit_unwritable")?;
                if !is_regular_single_link_handle(&source_handle) {
                    return Err("update_audit_unwritable");
                }
                drop(source_handle);
                fs::rename(source, rotation_backup_path(user_data_path, generation))
                    .map_err(|_| "update_audit_unwritable")?;
            }
        }
        if anchor_present {
            rotation_mutation_boundary().map_err(|_| "update_audit_unwritable")?;
            fs::rename(
                audit_anchor_path(user_data_path),
                rotation_anchor_backup_path(user_data_path),
            )
            .map_err(|_| "update_audit_unwritable")?;
        }
        for generation in 1..max_files {
            let source = rotation_backup_path(user_data_path, generation - 1);
            if source.exists() {
                rotation_mutation_boundary().map_err(|_| "update_audit_unwritable")?;
                let destination = audit_generation_path(user_data_path, generation);
                if fs::symlink_metadata(&destination).is_ok() {
                    return Err("update_audit_unwritable");
                }
                fs::copy(source, &destination).map_err(|_| "update_audit_unwritable")?;
                let published = open_single_link_file(&destination, false, false)
                    .map_err(|_| "update_audit_unwritable")?;
                if !is_regular_single_link_handle(&published) {
                    return Err("update_audit_unwritable");
                }
                published
                    .sync_all()
                    .map_err(|_| "update_audit_unwritable")?;
            }
        }
        let retained = verify_chain_locked_without_anchor(user_data_path, true)?;
        let first = retained.first().ok_or("update_audit_chain_invalid")?;
        rotation_mutation_boundary().map_err(|_| "update_audit_unwritable")?;
        write_audit_anchor(user_data_path, first)?;
        let verified = verify_chain_locked(user_data_path)?;
        if verified != retained {
            return Err("update_audit_chain_invalid");
        }
        sync_staging_directory(user_data_path)?;
        rotation_mutation_boundary().map_err(|_| "update_audit_unwritable")?;
        replace_rotation_marker(
            user_data_path,
            &json!({ "state": "committed", "maxFiles": max_files }),
        )?;
        sync_staging_directory(user_data_path)?;
        Ok(())
    })();
    if let Err(error) = publication {
        #[cfg(test)]
        if LEAVE_INTERRUPTED_ROTATION.with(std::cell::Cell::get) {
            return Err(error);
        }
        rollback_rotation(user_data_path, max_files, &present, anchor_present)?;
        return Err(error);
    }
    cleanup_rotation_backups(user_data_path, max_files)
}
