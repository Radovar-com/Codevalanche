//! Included as a unit module so internal file snapshots need no public test API.
use super::{capture_file_snapshot, validate_file_snapshot};
use std::fs;

#[test]
fn rejects_same_length_regular_file_replacement_after_original_snapshot() {
    let directory = tempfile::tempdir().unwrap();
    let requested = directory.path().join("conversations.json");
    let replacement = directory.path().join("replacement.json");
    let original = directory.path().join("original.json");
    fs::write(&requested, "[\"original\"]").unwrap();
    fs::write(&replacement, "[\"replaced\"]").unwrap();
    assert_eq!(
        fs::metadata(&requested).unwrap().len(),
        fs::metadata(&replacement).unwrap().len()
    );
    let snapshot = capture_file_snapshot(&requested).unwrap();
    fs::rename(&requested, &original).unwrap();
    fs::rename(&replacement, &requested).unwrap();
    let error = validate_file_snapshot(&snapshot, &fs::canonicalize(&requested).unwrap())
        .expect_err("the original file identity must survive path replacement");
    assert_eq!(
        error.to_string(),
        "The export file changed while it was being opened."
    );
    assert_eq!(fs::read_to_string(&original).unwrap(), "[\"original\"]");
    assert_eq!(fs::read_to_string(&requested).unwrap(), "[\"replaced\"]");
}

#[test]
fn accepts_unchanged_regular_file_identity_snapshot() {
    let directory = tempfile::tempdir().unwrap();
    let requested = directory.path().join("conversations.json");
    fs::write(&requested, "[]").unwrap();
    let snapshot = capture_file_snapshot(&requested).unwrap();
    validate_file_snapshot(&snapshot, &fs::canonicalize(&requested).unwrap()).unwrap();
}
