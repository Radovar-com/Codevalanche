//! A process killed while it created its very first database leaves an empty
//! or schema-less file beside SQLite's own working files. Those working files
//! are proof of an interrupted start, not of lost data, as long as SQLite's
//! own records in them say that nothing was ever committed.
use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::Path;

use crate::error::{Result, StoreError};
use crate::fsutil::sibling;

const WAL_HEADER: u64 = 32;
const FRAME_HEADER: u64 = 24;
/// The last bit says which byte order the checksums use.
const WAL_MAGIC: u32 = 0x377f_0682;
const JOURNAL_MAGIC: [u8; 8] = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];

/// True when the files beside `path` hold no page and no commit. Anything
/// unknown, damaged or longer than an interrupted creation answers false.
/// `path` must exist, with no schema in it.
pub(crate) fn interrupted(path: &Path) -> Result<bool> {
    let empty = std::fs::metadata(path).map_err(|e| StoreError::io("inspect database", path, e))?.len() == 0;
    Ok(journal_of_an_empty_database(&sibling(path, "-journal"))? && wal_without_a_commit(&sibling(path, "-wal"), empty)?)
}

fn open(path: &Path) -> Result<Option<(File, u64)>> {
    let failed = |e| StoreError::io("inspect recovery file", path, e);
    let file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(failed(e)),
    };
    let len = file.metadata().map_err(failed)?.len();
    Ok(Some((file, len)))
}

fn number(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0, |n, b| n << 8 | u32::from(*b))
}

/// The rollback journal names how many pages the database had before the
/// change it protects: none, for a database that was being created.
fn journal_of_an_empty_database(path: &Path) -> Result<bool> {
    let Some((mut file, len)) = open(path)? else { return Ok(true) };
    if len == 0 {
        return Ok(true);
    }
    let mut header = [0u8; 28];
    if len < header.len() as u64 {
        return Ok(false);
    }
    file.read_exact(&mut header).map_err(|e| StoreError::io("inspect recovery file", path, e))?;
    // SQLite writes the magic only once the journal is safely on disk.
    let known = header[..8] == JOURNAL_MAGIC || header[..8] == [0; 8];
    let (pages_before, page_size) = (number(&header[16..20]), number(&header[24..28]));
    Ok(known && pages_before == 0 && (512..=65536).contains(&page_size) && page_size.is_power_of_two())
}

/// Every WAL frame that ends a transaction carries the database's size; the
/// others carry zero. The page follows its frame's header in a second write,
/// so a last page cut short belongs to a commit nobody was told about. SQLite drops the WAL of a 0-byte database unread, so
/// beside one even an uncommitted frame is more than a creation leaves.
fn wal_without_a_commit(path: &Path, empty_database: bool) -> Result<bool> {
    let Some((mut file, len)) = open(path)? else { return Ok(true) };
    if len == 0 {
        return Ok(true);
    }
    if len < WAL_HEADER || empty_database && len > WAL_HEADER {
        return Ok(false);
    }
    let failed = |e| StoreError::io("inspect recovery file", path, e);
    let mut header = [0u8; WAL_HEADER as usize];
    file.read_exact(&mut header).map_err(failed)?;
    let page_size = number(&header[8..12]);
    if number(&header[..4]) & !1 != WAL_MAGIC || !(512..=65536).contains(&page_size) || !page_size.is_power_of_two() {
        return Ok(false);
    }
    let frame_size = FRAME_HEADER + u64::from(page_size);
    let mut at = WAL_HEADER;
    while at + frame_size <= len {
        let mut frame = [0u8; FRAME_HEADER as usize];
        file.seek(SeekFrom::Start(at)).map_err(failed)?;
        file.read_exact(&mut frame).map_err(failed)?;
        if number(&frame[4..8]) != 0 {
            return Ok(false);
        }
        at += frame_size;
    }
    Ok(true)
}

#[cfg(test)]
#[path = "first_creation_tests.rs"]
mod tests;
