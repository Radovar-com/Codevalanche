//! Behaviour of the plain operations that the mutation run showed were never pinned:
//! replacing `read_to_string`, `exists`, `list_dir`, `sweep_partials` or `abandon`
//! with a constant, or treating every `stat` error as "not found", left the whole
//! suite green.

mod support;

use codevalanche_contained_fs::{ContainedFs, FsGrant, GrantMode, PARTIAL_PREFIX};
use support::Sandbox;

fn read_write_fs(sandbox: &Sandbox) -> ContainedFs {
    ContainedFs::open(FsGrant::new(&sandbox.root, GrantMode::ReadWrite).expect("grant"))
}

#[test]
fn read_to_string_returns_the_written_text_and_refuses_invalid_utf8() {
    let sandbox = Sandbox::new("ops-read-to-string");
    let fs = read_write_fs(&sandbox);
    fs
        .stage_write("notes/a.txt", "ăîșț ✓".as_bytes())
        .and_then(|staged| staged.commit())
        .expect("write");
    assert_eq!(fs.read_to_string("notes/a.txt").expect("read"), "ăîșț ✓");
    fs
        .stage_write("notes/b.bin", &[0xff, 0xfe, 0x00])
        .and_then(|staged| staged.commit())
        .expect("write");
    let refusal = fs.read_to_string("notes/b.bin").expect_err("invalid utf-8");
    assert_eq!(refusal.code(), "io.error");
}

#[test]
fn exists_tells_present_from_absent() {
    let sandbox = Sandbox::new("ops-exists");
    let fs = read_write_fs(&sandbox);
    assert!(!fs.exists("missing.txt").expect("absent"));
    fs.stage_write("present.txt", b"x").and_then(|staged| staged.commit()).expect("write");
    assert!(fs.exists("present.txt").expect("present"));
}

#[test]
fn list_dir_lists_exactly_the_entries() {
    let sandbox = Sandbox::new("ops-list-dir");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("dir/one.txt", b"1").and_then(|staged| staged.commit()).expect("write");
    fs.stage_write("dir/two.txt", b"2").and_then(|staged| staged.commit()).expect("write");
    fs.create_dir_all("dir/sub").expect("mkdir");
    let mut names = fs.list_dir("dir").expect("list");
    names.sort();
    assert_eq!(names, vec!["one.txt", "sub", "two.txt"]);
}

#[test]
fn sweep_partials_removes_only_staging_residue_and_counts_it() {
    let sandbox = Sandbox::new("ops-sweep");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("dir/keep.txt", b"keep").and_then(|staged| staged.commit()).expect("write");
    let dir = sandbox.root.join("dir");
    std::fs::write(dir.join(format!("{PARTIAL_PREFIX}orphan-1")), b"x").expect("residue");
    std::fs::write(dir.join(format!("{PARTIAL_PREFIX}orphan-2")), b"y").expect("residue");
    assert_eq!(fs.sweep_partials("dir").expect("sweep"), 2);
    let mut left = fs.list_dir("dir").expect("list");
    left.sort();
    assert_eq!(left, vec!["keep.txt"]);
    assert_eq!(fs.sweep_partials("dir").expect("second sweep"), 0);
}

#[test]
fn abandon_removes_the_staging_file_and_keeps_the_target() {
    let sandbox = Sandbox::new("ops-abandon");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("doc.txt", b"ORIGINAL").and_then(|staged| staged.commit()).expect("seed");
    let staged = fs.stage_write("doc.txt", b"REPLACEMENT").expect("stage");
    staged.abandon().expect("abandon");
    assert_eq!(fs.list_root().expect("list"), vec!["doc.txt"]);
    assert_eq!(fs.read("doc.txt").expect("read"), b"ORIGINAL");
}

#[test]
fn grant_mode_names_are_the_contract_strings() {
    assert_eq!(GrantMode::ReadOnly.as_str(), "read-only");
    assert_eq!(GrantMode::ReadWrite.as_str(), "read-write");
}

/// A `stat` failure other than "not found" (here: a file used as a directory) must
/// deny. Treating it as "does not exist yet" would let the walk skip verification.
#[cfg(unix)]
#[test]
fn a_stat_error_other_than_not_found_denies() {
    let sandbox = Sandbox::new("ops-stat-error");
    let fs = read_write_fs(&sandbox);
    fs.stage_write("file.txt", b"x").and_then(|staged| staged.commit()).expect("write");
    let refusal = fs
        .resolve("file.txt/child.txt", codevalanche_contained_fs::Access::Write)
        .expect_err("file used as a directory");
    assert_eq!(refusal.code(), "io.error");
}
