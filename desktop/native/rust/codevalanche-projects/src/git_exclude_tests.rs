use super::excluded_state;
use std::io::{Error, ErrorKind};

#[test]
fn n10_f3_v2_an_exclude_file_that_cannot_be_read_is_never_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("exclude");
    std::fs::write(&file, "secrets/\n").unwrap();
    // As on Windows when another program holds the file open.
    let refused = excluded_state(Err(Error::from(ErrorKind::PermissionDenied)), &file);
    assert!(refused.is_err(), "an unreadable exclude file is not treated as empty: {refused:?}");
}

#[test]
fn n10_f3_v2_not_found_with_a_file_still_there_is_not_empty() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("exclude");
    std::fs::write(&file, "secrets/\n").unwrap();
    assert!(excluded_state(Err(Error::from(ErrorKind::NotFound)), &file).is_err());
}

#[test]
fn n10_f3_v2_a_missing_exclude_file_gets_both_lines() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("exclude");
    let bytes = excluded_state(Err(Error::from(ErrorKind::NotFound)), &file).unwrap().unwrap();
    assert_eq!(bytes, b"/.creator/\n/.creator-worktrees/\n");
}

#[test]
/// RV4 (G3b-poarta): on Windows the ceiling Git is given is the plain
/// form of the folder, never the verbatim `\\?\` one Git does not match.
fn n10_g3b_poarta_the_ceiling_is_given_in_the_form_git_reads() {
    assert_eq!(super::ceiling_text(std::path::Path::new(r"\\?\C:\Users\m\Proiect")), r"C:\Users\m\Proiect");
    assert_eq!(super::ceiling_text(std::path::Path::new(r"\\?\UNC\server\share\p")), r"\\server\share\p");
    assert_eq!(super::ceiling_text(std::path::Path::new("/home/m/p")), "/home/m/p");
}
#[test]
fn n10_f3_v2_a_read_exclude_file_keeps_its_lines() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("exclude");
    let bytes = excluded_state(Ok(b"secrets/".to_vec()), &file).unwrap().unwrap();
    assert_eq!(bytes, b"secrets/\n/.creator/\n/.creator-worktrees/\n");
    assert_eq!(excluded_state(Ok(bytes.clone()), &file).unwrap(), None);
}
