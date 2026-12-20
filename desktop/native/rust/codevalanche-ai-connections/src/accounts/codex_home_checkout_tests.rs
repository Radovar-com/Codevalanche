use super::*;

#[cfg(windows)]
#[test]
fn sqlite_journal_deleted_after_enumeration_is_distinct_from_an_unsafe_entry() {
    let root = std::env::temp_dir().join(format!("cv-sqlite-start-{}", std::process::id()));
    let home = root.join("home");
    fs::create_dir_all(&home).unwrap();
    let journal = home.join("state_5.sqlite-journal");
    fs::write(&journal, b"hot").unwrap();
    let mut batch = vec![fs::read_dir(&home).unwrap().next().unwrap().unwrap().path()];
    fs::remove_file(&journal).unwrap();
    let gone = check_batch(&mut batch, &mut Vec::new(), Scan::Writer).unwrap_err();
    assert_eq!(gone.kind(), std::io::ErrorKind::NotFound);
    assert!(journal_gone(&gone));
    for ordinary in ["state_5.sqlite", "auth.json", "state_5.sqlite-journal.bak"] {
        let error = check_batch(&mut vec![home.join(ordinary)], &mut Vec::new(), Scan::Writer).unwrap_err();
        assert!(!journal_gone(&error));
    }
    // At the next walk a replacement hard link must still block the writer.
    fs::write(root.join("foreign"), b"foreign").unwrap();
    fs::hard_link(root.join("foreign"), &journal).unwrap();
    let bad = check_batch(&mut vec![journal.clone()], &mut Vec::new(), Scan::Writer).unwrap_err();
    assert_eq!(bad.kind(), std::io::ErrorKind::InvalidData);
    assert_eq!(validate_run_home(&root, &home), Err(WRITE_HOME_UNAVAILABLE));
    fs::remove_file(&journal).unwrap();
    fs::write(&journal, b"clean").unwrap();
    assert_eq!(validate_run_home(&root, &home), Ok(()));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn deleting_plugin_trees_in_two_waves_still_requires_a_clean_walk() {
    let root = std::env::temp_dir().join(format!("cv-waves-{}", std::process::id()));
    let home = root.join("home");
    let first = home.join(".tmp/plugins-clone-first");
    let second = home.join(".tmp/plugins-clone-second");
    fs::create_dir_all(&first).unwrap();
    let mut visits = 0;
    let mut cleanup = None;
    let result = scan_writer(&root, &home, |path| {
        if path == home { visits += 1; }
        if path == first {
            fs::remove_dir(&first).unwrap();
            for n in 0..6 { fs::create_dir_all(second.join(n.to_string())).unwrap(); }
        }
        if path.parent() == Some(second.as_path()) {
            let _ = fs::remove_dir(path);
            if cleanup.is_none() {
                let folder = second.clone();
                cleanup = Some(std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1100));
                    fs::remove_dir_all(folder).unwrap();
                }));
            }
        }
    });
    cleanup.unwrap().join().unwrap();
    fs::remove_dir_all(root).unwrap();
    assert_eq!(result, Ok(()));
    assert_eq!(visits, 3);
}

#[cfg(windows)]
#[test]
fn deleting_plugin_entry_needs_confirmed_absence_after_windows_denial() {
    use std::io::ErrorKind::{NotFound, PermissionDenied};
    let root = std::env::temp_dir().join(format!("cv-vanish-{}", std::process::id()));
    let dir = root.join(".tmp/plugins-clone-entry");
    fs::create_dir_all(&dir).unwrap();
    let entry = dir.join("data");
    fs::write(&entry, b"held").unwrap();
    assert_eq!(writer_entry_error(&entry, PermissionDenied.into()).kind(), PermissionDenied);
    let path = entry.clone();
    let remover = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::remove_file(path).unwrap();
    });
    let kind = writer_entry_error(&entry, PermissionDenied.into()).kind();
    remover.join().unwrap();
    fs::remove_dir_all(root).unwrap();
    assert_eq!(kind, NotFound);
}

#[test]
fn removing_a_large_checkout_does_not_consume_all_scans_during_one_cleanup() {
    let root = std::env::temp_dir().join(format!("cv-retiring-{}", std::process::id()));
    let home = root.join("home");
    let checkout = home.join(".tmp/plugins-clone-retiring");
    for n in 0..6 {
        fs::create_dir_all(checkout.join(n.to_string())).unwrap();
    }
    let mut cleanup = None;
    let mut visits = 0;
    let result = scan_writer(&root, &home, |path| {
        if path == home { visits += 1; }
        if path.parent() == Some(checkout.as_path()) {
            // Each walk sees a different child vanish while the same
            // directory is being torn down by the CLI.
            let _ = fs::remove_dir(path);
            if cleanup.is_none() {
                let folder = checkout.clone();
                cleanup = Some(std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                    fs::remove_dir_all(folder).unwrap();
                }));
            }
        }
    });
    cleanup.unwrap().join().unwrap();
    fs::remove_dir_all(root).unwrap();
    assert_eq!(result, Ok(()));
    assert_eq!(visits, 2);
}

#[cfg(windows)]
#[test]
fn writer_requires_a_fresh_missing_path_before_reclassifying_windows_handle_errors() {
    use std::io::ErrorKind::{InvalidData, NotFound, PermissionDenied};
    let exe = std::env::current_exe().unwrap();
    let missing = exe.with_extension("missing-cv-checkout-test");
    for kind in [InvalidData, PermissionDenied] {
        assert_eq!(writer_entry_error(&exe, kind.into()).kind(), kind);
        assert_eq!(writer_entry_error(&missing, kind.into()).kind(), NotFound);
    }
}

#[test]
fn the_home_cannot_disappear_during_a_retry() {
    let root = std::env::temp_dir().join(format!("cv-lost-home-{}", std::process::id()));
    let home = root.join("home");
    let dir = home.join(".tmp/plugins-clone-restart");
    fs::create_dir_all(&dir).unwrap();
    let result = scan_writer(&root, &home, |path| {
        if path == dir { fs::rename(&home, root.join("moved")).unwrap(); }
    });
    assert_eq!(result, Err(WRITE_HOME_UNAVAILABLE));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn plugin_rename_restarts_from_root_and_rechecks_the_destination() {
    for unsafe_destination in [false, true] {
        let root = std::env::temp_dir().join(format!("cv-plugin-{}-{unsafe_destination}", std::process::id()));
        let home = root.join("home");
        let checkout = home.join(".tmp/plugins-clone-123");
        fs::create_dir_all(&checkout).unwrap();
        fs::write(checkout.join("config"), "file").unwrap();
        let mut visits = 0;
        let result = scan_writer(&root, &home, |path| {
            if path == home { visits += 1; }
            if path == checkout {
                let target = home.join("installed");
                fs::rename(&checkout, &target).unwrap();
                if unsafe_destination {
                    fs::hard_link(target.join("config"), root.join("foreign")).unwrap();
                }
            }
        });
        assert_eq!(visits, 2);
        assert_eq!(result, if unsafe_destination { Err(WRITE_HOME_UNAVAILABLE) } else { Ok(()) });
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn unrelated_disappearance_and_unstable_checkout_both_fail_closed() {
    for (name, expected) in [(".tmp/plugins-clone-a", 3), (".tmp/other", 1), ("profiles", 1)] {
        let root = std::env::temp_dir().join(format!("cv-churn-{}", std::process::id()));
        let home = root.join("home");
        let dir = home.join(name);
        fs::create_dir_all(&dir).unwrap();
        let mut visits = 0;
        let result = scan_writer(&root, &home, |path| {
            if path == home {
                visits += 1;
                fs::create_dir_all(&dir).unwrap();
            }
            if path == dir { fs::remove_dir(&dir).unwrap(); }
        });
        assert_eq!(visits, expected);
        assert_eq!(result, Err(WRITE_HOME_UNAVAILABLE));
        fs::remove_dir_all(root).unwrap();
    }
}
