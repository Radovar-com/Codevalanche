//! Taking away one name during a restore: only what was just read there. And the end of a
//! restore that met a later save.
use super::*;

impl TurnStore {
    /// True when the name already holds what the restore wants there, so it stays.
    pub(super) fn remove_unless_saved(&self, path: &Path, absolute: &Path, intent: &RestoreIntent) -> FsResult<bool> {
        // Read again: the check of the whole list is as old as the files removed since.
        let Some(current) = self.current_node(path)? else { return Ok(false) };
        if Some(&current) == intent.target.get(path) {
            return Ok(true);
        }
        if !node_matches_replay(Some(&current), intent.source.get(path)) {
            return Err(FsError::stale_baseline(path, "file changed during restore"));
        }
        self.remove_verified(path, absolute, &current).map_err(|error| {
            // Someone saved a new file in this folder since its own were taken away: it stays.
            let holds = current.kind == NodeKind::Directory && self.filesystem.names(path).is_ok_and(|names| !names.is_empty());
            if holds { FsError::stale_baseline(path, "folder is in use again") } else { error }
        })?;
        self.event(format!("restore:remove:{}", path.display()));
        Ok(false)
    }

    #[cfg(not(windows))]
    fn remove_verified(&self, _: &Path, absolute: &Path, _: &Node) -> FsResult<()> {
        replay::delete_exact(&self.filesystem, absolute)
    }

    /// Windows can hold a file while it is read and delete that very file, so nothing saved in
    /// between is lost.
    #[cfg(windows)]
    fn remove_verified(&self, path: &Path, absolute: &Path, expected: &Node) -> FsResult<()> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        const DELETE: u32 = 0x0001_0000;
        const GENERIC_READ: u32 = 0x8000_0000;
        const FILE_READ_ATTRIBUTES: u32 = 0x80;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_ALL: u32 = 7;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const REPARSE: u32 = 0x400;
        const DIRECTORY: u32 = 0x10;

        let changed = || FsError::stale_baseline(path, "file changed during restore");
        let failed = |error| crate::capability::io_error(error, path);
        let _pins = self.filesystem.pin_replay_parent(absolute)?;
        self.event(format!("restore:claim:{}", path.display()));
        let is_file = expected.kind == NodeKind::File;
        let mut access = DELETE | if is_file { GENERIC_READ } else { FILE_READ_ATTRIBUTES };
        if is_file && expected.read_only {
            access |= FILE_WRITE_ATTRIBUTES;
        }
        // Nobody can write or rename a file from here on, and one open for writing refuses this.
        // Readers go on. A link is opened itself, never what it names.
        let mut file = crate::capability::wait_out_busy(|| {
            fs::File::options()
                .access_mode(access)
                .share_mode(if is_file { FILE_SHARE_READ } else { FILE_SHARE_ALL })
                .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
                .open(absolute)
        })
        .map_err(|error| if error.raw_os_error() == Some(32) { changed() } else { failed(error) })?;
        let meta = file.metadata().map_err(failed)?;
        let link = meta.file_attributes() & REPARSE != 0;
        let folder = meta.file_attributes() & DIRECTORY != 0;
        let same = match expected.kind {
            NodeKind::File => {
                !link && !folder && meta.permissions().readonly() == expected.read_only
                    && expected.blob == Some(turn_tree::files::inspect_file(&mut file, &self.limits, path)?)
            }
            NodeKind::Directory => folder && !link,
            NodeKind::Symlink => {
                link && folder == expected.symlink_directory
                    && expected.target.is_some()
                    && self.filesystem.read_link(path).ok() == expected.target
            }
        };
        if !same {
            return Err(changed());
        }
        let deleted = codevalanche_process_birth::delete_open_entry(&file).or_else(|error| {
            if !(is_file && expected.read_only) {
                return Err(error);
            }
            // A disk without the newer call refuses a read-only file.
            let locked = meta.permissions();
            let mut open = locked.clone();
            open.set_readonly(false);
            file.set_permissions(open)?;
            codevalanche_process_birth::delete_open_entry(&file).inspect_err(|_| {
                let _ = file.set_permissions(locked);
            })
        });
        deleted.map_err(failed)?;
        drop(file);
        // Another reader can hold the name a little longer on such a disk. In doubt the journal stays.
        match fs::symlink_metadata(absolute) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(failed(error)),
            Ok(_) => Err(changed()),
        }
    }

    /// The person saved one of the files meanwhile, and keeps it. The others were already taken
    /// away: they go to their end now, not at the next request. The answer names what stayed.
    pub(super) fn settle_beside_a_later_save(&self, intent: &RestoreIntent, error: FsError) -> FsResult<TurnRecord> {
        if !matches!(error.code, FsErrorCode::StaleBaseline | FsErrorCode::AlreadyExists) {
            return Err(error);
        }
        if let Err(later) = self.settle_restore() {
            self.event(format!("restore:left-pending:{}", later.code.as_str()));
            return Err(error);
        }
        let mut record = self.read(&intent.id)?.record;
        if record.status != intent.status {
            return Err(error);
        }
        for path in &intent.paths {
            let now = self.current_node(path)?;
            if now.as_ref() != intent.target.get(path) && now.is_none_or(|node| node.kind != NodeKind::Directory) {
                record.changed_meanwhile.push(path.clone());
            }
        }
        Ok(record)
    }
}
