#![allow(dead_code)]

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

#[path = "../../../../desktop/src-tauri/src/prewarm/filesystem.rs"]
mod filesystem;

#[cfg(test)]
mod tests {
    use super::*;
    use filesystem::{CandidateOpener, OsCandidateOpener};

    #[test]
    fn prewarm_reads_the_open_file_and_records_its_identity() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("payload with spaces.js");
        std::fs::write(&file, b"payload bytes").unwrap();
        let mut opened = OsCandidateOpener.open(&file).unwrap();
        let mut contents = String::new();
        opened.reader.read_to_string(&mut contents).unwrap();
        assert_eq!(contents, "payload bytes");
        assert_eq!(opened.evidence.final_path, dunce::canonicalize(&file).unwrap());
        assert_eq!(opened.evidence.length, 13);
        assert!(opened.evidence.regular);
        assert!(!opened.evidence.reparse);
    }
}
