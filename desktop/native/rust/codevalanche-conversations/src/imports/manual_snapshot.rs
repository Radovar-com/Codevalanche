//! On-demand local archives. Inspect only a private database + WAL copy.
use super::{cursor, sources::source_kind, ImportService};
use rusqlite::Connection;
use std::{fs, path::Path};

const MAX_SNAPSHOT: u64 = 512 * 1024 * 1024;

impl ImportService {
    pub(super) fn manual_snapshot<T>(
        &self,
        path: &Path,
        mut read: impl FnMut(&Connection) -> rusqlite::Result<T>,
    ) -> Option<T> {
        let bytes = |file: &Path| {
            if !source_kind(file, false) {
                return None;
            }
            Some(fs::metadata(file).ok()?.len())
        };
        let mut wal = path.as_os_str().to_owned();
        wal.push("-wal");
        let wal = Path::new(&wal);
        let wal_size = match fs::symlink_metadata(wal) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
            _ => bytes(wal)?,
        };
        if bytes(path)?.saturating_add(wal_size) > MAX_SNAPSHOT {
            return None;
        }
        cursor::copied(&self.roots, path, |db| {
            db.execute_batch(
                "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;",
            )
            .map_err(|e| e.to_string())?;
            read(db).map_err(|e| e.to_string())
        })
        .ok()
    }
}
