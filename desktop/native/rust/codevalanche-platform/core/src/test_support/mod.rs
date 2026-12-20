//! Builds real hidden input files for persistence tests only.
use std::{fs, io, path::Path};

pub fn create_hidden(path: &Path) -> io::Result<fs::File> {
    let mut open = fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        open.attributes(2);
    }
    open.open(path)
}

pub fn hidden_attribute(metadata: &fs::Metadata) -> Option<bool> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        Some(metadata.file_attributes() & 2 != 0)
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        None
    }
}
