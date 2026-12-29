use std::io::{self, Write};
use std::path::Path;

pub const MIN_ZIP_BYTES: usize = 22;
pub const MAX_ZIP_BYTES: usize = 2 * 1024 * 1024 + 64 * 1024;

/// A new, private ZIP only. Never follows or overwrites an existing destination.
pub fn write_new_zip(target: &Path, bytes: &[u8]) -> io::Result<()> {
    if bytes.len() < MIN_ZIP_BYTES
        || bytes.len() > MAX_ZIP_BYTES
        || !bytes.starts_with(b"PK\x03\x04")
        || target
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case("zip"))
            != Some(true)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "diagnostic_zip_invalid",
        ));
    }
    let mut file = codevalanche_fs_journal::atomic::create_new_private_handle(target)?;
    if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(target);
        return Err(error);
    }
    Ok(())
}
