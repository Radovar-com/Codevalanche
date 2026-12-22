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
    assert!(entry_retired(&gone));
    for ordinary in ["state_5.sqlite", "auth.json", "state_5.sqlite-journal.bak"] {
        let error = check_batch(&mut vec![home.join(ordinary)], &mut Vec::new(), Scan::Writer).unwrap_err();
        assert!(!entry_retired(&error));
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

#[test]
fn codex_git_probe_removal_restarts_the_scan_without_trusting_replacements() {
    for unsafe_replacement in [false, true] {
        let root = std::env::temp_dir().join(format!("cv-git-probe-{}-{unsafe_replacement}", std::process::id()));
        let home = root.join("home");
        let probe = home.join(".tmp/git-BVwMU9");
        fs::create_dir_all(probe.join("objects")).unwrap();
        let mut visits = 0;
        let result = scan_writer(&root, &home, |path| {
            if path == home {
                visits += 1;
                if visits == 2 && unsafe_replacement {
                    fs::write(root.join("foreign"), b"foreign").unwrap();
                    fs::hard_link(root.join("foreign"), home.join("untrusted")).unwrap();
                }
            }
            if path == probe.join("objects") {
                fs::remove_dir_all(&probe).unwrap();
            }
        });
        assert_eq!(visits, 2);
        assert_eq!(result, if unsafe_replacement { Err(WRITE_HOME_UNAVAILABLE) } else { Ok(()) });
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn only_codex_git_temporary_checkout_names_match() {
    let home = Path::new("home");
    for name in [".tmp/git-BVwMU9", ".tmp/git-OoNHL1/objects"] {
        assert!(plugin_scratch(home, &home.join(name)));
    }
    for name in ["git-BVwMU9", ".tmp/other/git-BVwMU9", ".tmp/git-config.toml", ".tmp/git-a", ".tmp/git-1234567", ".tmp/git-ab.123"] {
        assert!(!plugin_scratch(home, &home.join(name)), "{name}");
    }
}

#[cfg(windows)]
#[test]
fn replacing_plugin_git_config_requires_a_new_walk_and_rejects_a_hard_link() {
    use std::io::ErrorKind;
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let git = home.join(".tmp/plugins-clone-Dt2rC1/.git");
    let config = git.join("config");
    fs::create_dir_all(&git).unwrap();
    let inspect = |path: &Path| check_batch(&mut vec![path.to_owned()], &mut Vec::new(), Scan::Writer);
    fs::write(&config, b"before").unwrap();
    let old = fs::File::open(&config).unwrap();
    fs::write(git.join("config.lock"), b"after").unwrap();
    fs::rename(git.join("config.lock"), &config).unwrap();
    assert_eq!(fsx::fstat(&old).unwrap().nlink, 0);
    assert_eq!(fsx::lstat(&config).unwrap().nlink, 1);
    inspect(&config).unwrap();
    let lock = git.join("config.lock");
    assert!(entry_retired(&inspect(&lock).unwrap_err()));
    fs::hard_link(&config, &lock).unwrap();
    assert_eq!(inspect(&lock).unwrap_err().kind(), ErrorKind::InvalidData);
    fs::remove_file(lock).unwrap();
    // Git uses the same atomic rename for HEAD and for index writes.
    for name in ["HEAD.lock", "index.lock"] {
        let path = git.join(name);
        assert!(entry_retired(&inspect(&path).unwrap_err()));
        fs::hard_link(&config, &path).unwrap();
        assert_eq!(inspect(&path).unwrap_err().kind(), ErrorKind::InvalidData);
        fs::remove_file(path).unwrap();
        assert!(!entry_retired(&inspect(&home.join(".git").join(name)).unwrap_err()));
    }
    fs::remove_file(&config).unwrap();
    assert!(entry_retired(&inspect(&config).unwrap_err()));
    for outside in [home.join(".git/config"), home.join(".tmp/other/.git/config"), git.join("HEAD")] {
        assert!(!entry_retired(&inspect(&outside).unwrap_err()));
    }
    fs::write(temp.path().join("outside"), b"foreign").unwrap();
    fs::hard_link(temp.path().join("outside"), &config).unwrap();
    assert_eq!(inspect(&config).unwrap_err().kind(), ErrorKind::InvalidData);
    assert_eq!(validate_run_home(temp.path(), &home), Err(WRITE_HOME_UNAVAILABLE));
}
