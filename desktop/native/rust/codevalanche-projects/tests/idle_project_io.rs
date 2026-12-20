//! Windows logical I/O is process-wide. Keep this in its own test binary.
#![cfg(windows)]

#[path = "../../codevalanche-contained-fs/tests/support/mod.rs"]
mod support;

use codevalanche_projects::{fs::assert_physical_directory, registry::capture_folder_identity};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessIoCounters, IO_COUNTERS};

static MEASUREMENT: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn other_ops() -> u64 {
    let mut counts = IO_COUNTERS::default();
    // SAFETY: the pseudo-handle is valid for this process and counts is writable.
    assert_ne!(unsafe { GetProcessIoCounters(GetCurrentProcess(), &mut counts) }, 0);
    counts.OtherOperationCount
}

// A single Windows attribute query can add one or two OtherOperations on
// the same machine. Measure the primitive here, independently of the grant.
fn attribute_overhead(path: &std::path::Path) -> u64 {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{GetFileAttributesW, INVALID_FILE_ATTRIBUTES};
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let start = other_ops();
    for _ in 0..50 {
        // SAFETY: path contains a terminating NUL for the full call.
        assert_ne!(unsafe { GetFileAttributesW(path.as_ptr()) }, INVALID_FILE_ATTRIBUTES);
    }
    let raw = other_ops() - start;
    eprintln!("50 raw directory attribute queries: {raw} Windows OtherOps");
    raw.saturating_sub(50).min(50)
}

#[test]
fn nested_grants_preserve_link_checks_with_fewer_directory_queries() {
    let _exclusive = MEASUREMENT.lock().unwrap();
    use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode, Refusal};
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let relative = ["deep"; 15].join("/");
    let target = relative.split('/').fold(root.to_path_buf(), |path, component| path.join(component));
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("one.json"), b"{}").unwrap();
    let fs = ContainedFs::open(FsGrant::new(root, GrantMode::ReadOnly).unwrap());
    let path = format!("{relative}/one.json");
    let resolved = fs.resolve(&path, Access::Read).unwrap();
    assert_eq!(resolved, target.join("one.json").canonicalize().unwrap());
    let before = other_ops();
    for _ in 0..50 {
        assert_eq!(fs.resolve(&path, Access::Read).unwrap(), resolved);
    }
    let cost = other_ops() - before;
    eprintln!("50 nested file resolutions: {cost} Windows OtherOps");
    assert!(cost < 2000 + 15 * attribute_overhead(&target));
    assert!(support::make_junction(&root.join("alias"), &target));
    assert!(matches!(fs.resolve("alias/one.json", Access::Read), Err(Refusal::PathReparsePoint { .. })));
    std::fs::hard_link(target.join("one.json"), root.join("linked.json")).unwrap();
    assert!(matches!(fs.resolve(&path, Access::Read), Err(Refusal::PathHardLink { .. })));
    assert!(fs.resolve(&format!("{relative}/missing/child.json"), Access::Read).is_ok());
}

#[test]
fn checking_project_components_is_cheap_and_still_refuses_redirects() {
    let _exclusive = MEASUREMENT.lock().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let mut root = temp.path().to_owned();
    for _ in 0..10 {
        root.push("sub");
    }
    std::fs::create_dir_all(&root).unwrap();
    let alias = temp.path().join("redirect");
    assert!(support::make_junction(&alias, &temp.path().join("sub")));
    for redirected in [alias.clone(), alias.join("sub")] {
        assert!(assert_physical_directory(&redirected).is_err());
        assert!(capture_folder_identity(&redirected).is_none());
    }
    assert!(assert_physical_directory(&root.join("missing")).is_err());
    let identity = capture_folder_identity(&root).unwrap();
    let start = other_ops();
    for _ in 0..50 {
        assert_physical_directory(&root).unwrap();
        assert_eq!(capture_folder_identity(&root).unwrap(), identity);
    }
    let ops = other_ops() - start;
    let levels = root.components().count() as u64;
    eprintln!("50 directory and identity checks, {levels} levels: {ops} OtherOps");
    assert!(ops < 50 * (4 * levels + 24));
}
