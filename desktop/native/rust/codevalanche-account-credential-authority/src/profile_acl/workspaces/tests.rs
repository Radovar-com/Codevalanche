use super::*;
use crate::profile_acl::coverage_tests::{grant, names_foreign, Root};
use crate::profile_acl::{current_user_sid, declared_directories, harden_directory, read_descriptor};
use std::os::windows::fs::symlink_dir;

fn far() -> Instant {
    Instant::now() + Duration::from_secs(600)
}

fn sddl(text: &str) -> Descriptor {
    Descriptor { dacl: text.to_owned() }
}

#[test]
fn rights_are_read_from_hex_and_from_aliases_and_nothing_else() {
    assert_eq!(rights_mask("FA"), Some(0x001F_01FF));
    assert_eq!(rights_mask("0x1200a9"), Some(0x0012_00A9));
    assert_eq!(rights_mask("FRFX"), Some(0x0012_00A9));
    assert_eq!(rights_mask("GA"), Some(0x1000_0000));
    for unknown in ["", "F", "KA", "0xZZ", "FAX"] {
        assert_eq!(rights_mask(unknown), None, "{unknown}");
    }
}

#[test]
fn the_read_copies_get_what_the_working_tree_admits_at_most_read() {
    let me = "S-1-5-21-1-2-3-1001";
    let root = sddl(concat!(
        "D:AI",
        "(A;OICI;0x1301bf;;;S-1-5-21-9-9-9-5000)", // what Codex grants a workspace-write run
        "(A;OICIID;0x1200a9;;;S-1-5-21-1-2-3-1007)", // the sandbox group's read
        "(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)",
        "(A;OICIID;FA;;;S-1-5-21-1-2-3-1001)", // the owner: written once, canonically
        "(A;OICIIOID;GA;;;CO)",                // a placeholder, not a principal
        "(A;CIID;0x1200a9;;;S-1-5-21-8-8-8-1)", // directories only: no file below gets it
        "(A;OICINPID;FA;;;S-1-5-21-7-7-7-1)",  // stops one level down
        "(D;OICIID;0x10000;;;S-1-5-21-6-6-6-1)", // a deny is kept whole
        "(A;OICIID;KA;;;S-1-5-21-5-5-5-1)",    // rights it cannot read are not copied
        "(A;OICI;0x1301bf;;;WD)(A;OICIID;0x120089;;;WD)", // one principal twice: one entry
    ));
    assert_eq!(
        read_copies_dacl(&root, me),
        concat!(
            "D:P(D;OICI;0x10000;;;S-1-5-21-6-6-6-1)(A;OICI;FA;;;S-1-5-21-1-2-3-1001)",
            "(A;OICI;0x1200a9;;;S-1-5-21-9-9-9-5000)(A;OICI;0x1200a9;;;S-1-5-21-1-2-3-1007)",
            "(A;OICI;0x1200a9;;;SY)(A;OICI;0x1200a9;;;BA)(A;OICI;0x1200a9;;;WD)",
        ),
    );
}

#[test]
fn inherited_generic_permissions_survive_native_read_back_without_write_access() {
    // A data volume can give the same group one effective entry and one
    // inherit-only generic entry. The latter is what reaches the attachments.
    let workspace = sddl(concat!(
        "D:AI(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)",
        "(A;ID;0x1200a9;;;BU)(A;OICIIOID;GXGR;;;BU)",
    ));
    let root = Root::new("generic");
    let copies = root.directory("copies");
    let sid = current_user_sid().expect("sid");
    let requested = sddl(&read_copies_dacl(&workspace, &sid));
    win32::write_dacl(&copies, requested.dacl()).expect("write synthetic copy ACL");
    let actual = win32::read_dacl(&copies).expect("read copy ACL");
    assert!(same_access(&requested, &actual), "{} vs {}",
        requested.dacl().replace(&sid, "OWNER"), actual.dacl().replace(&sid, "OWNER"));
    let expected = sddl(&format!(
        "D:P(A;OICI;FA;;;{sid})(A;OICI;0x1200a9;;;AU)(A;OICI;0x1200a9;;;BU)"
    ));
    assert!(same_access(&actual, &expected));
}

#[test]
fn inherited_generic_denies_are_kept_whole_but_grants_are_capped_before_mapping() {
    let owner = "S-1-5-21-1-2-3-1001";
    let workspace = sddl(concat!(
        "D:AI(D;OICIIOID;SDGW;;;BU)(D;OICIIOID;GA;;;BG)",
        "(A;OICIIOID;GR;;;AU)(A;OICIIOID;GX;;;WD)",
        "(A;OICIIOID;GA;;;BA)(A;OICIIOID;GW;;;SY)",
    ));
    let result = read_copies_dacl(&workspace, owner);
    assert_eq!(result, format!(concat!(
        "D:P(D;OICI;0x130116;;;BU)(D;OICI;0x1f01ff;;;BG)(A;OICI;FA;;;{})",
        "(A;OICI;0x120089;;;AU)(A;OICI;0x1200a0;;;WD)"
    ), owner));
}

#[test]
fn the_same_access_is_recognised_however_it_is_spelled() {
    let reference = sddl("D:PAI(A;OICI;FA;;;S-1-5-21-1)(A;OICI;0x1200a9;;;WD)");
    assert!(same_access(&reference, &sddl("D:P(A;OICI;0x1200a9;;;WD)(A;OICIID;0x1f01ff;;;S-1-5-21-1)")));
    for different in [
        "D:AI(A;OICI;FA;;;S-1-5-21-1)(A;OICI;0x1200a9;;;WD)", // not protected
        "D:P(A;OICI;FA;;;S-1-5-21-1)",                          // a principal fewer
        "D:P(A;OICI;FA;;;S-1-5-21-1)(A;OICI;0x1301bf;;;WD)",    // write added
        "D:P(A;OICI;FA;;;S-1-5-21-1)(A;OICI;KA;;;WD)",          // unreadable rights never match
    ] {
        assert!(!same_access(&reference, &sddl(different)), "{different}");
    }
}

#[test]
fn the_in_process_reading_judges_exactly_as_the_icacls_reading() {
    let root = Root::new("reading");
    let directory = root.directory("probe");
    let sid = current_user_sid().expect("sid");
    let (fast, slow) = (win32::read_dacl(&directory).expect("fast"), read_descriptor(&directory).expect("slow"));
    assert!(same_access(&fast, &slow), "{fast:?} / {slow:?}");
    assert!(!is_owner_only(&fast, &sid) && !is_owner_only(&slow, &sid));
    harden_directory(&root.0, "probe").expect("harden");
    let (fast, slow) = (win32::read_dacl(&directory).expect("fast"), read_descriptor(&directory).expect("slow"));
    assert!(is_owner_only(&fast, &sid) && is_owner_only(&slow, &sid), "{fast:?} / {slow:?}");
    assert_eq!(win32::read_dacl(&root.file("file.txt")), Err(AclError::NotADirectory));
    assert!(win32::read_dacl(&root.0.join("absent")).is_err());
}

#[test]
fn only_real_metadata_folders_inside_the_store_are_found() {
    let profile = Root::new("enumerate");
    let elsewhere = Root::new("enumerate-elsewhere");
    profile.directory(".creator-workspaces/t1/ws1/.creator");
    profile.directory(".creator-workspaces/t1/ws2/src");
    profile.file(".creator-workspaces/t1/studio-ui-state.json");
    profile.directory(".creator-workspaces/t2/ws3/.creator");
    profile.directory(".creator-workspaces/t1/ws5");
    // Restored after 515141478 emptied this list (a bulk prune, not a decision):
    // an empty `[]` stopped compiling and no link was exercised any more.
    let links = [
        ("tenant", ".creator-workspaces/t3"),
        ("ws", ".creator-workspaces/t1/ws4"),
        ("meta", ".creator-workspaces/t1/ws5/.creator"),
    ];
    elsewhere.directory("tenant/ws/.creator");
    elsewhere.directory("ws/.creator");
    elsewhere.directory("meta");
    for (target, link) in links {
        symlink_dir(elsewhere.0.join(target), profile.0.join(link)).expect("link");
    }
    let found: Vec<String> = metadata_directories(&profile.0).iter().map(Metadata::label).collect();
    assert_eq!(found, [".creator-workspaces/t1/ws1/.creator", ".creator-workspaces/t2/ws3/.creator"]);

    // A store that is itself a link is not the app's data directory.
    let moved = Root::new("enumerate-moved");
    symlink_dir(profile.0.join(".creator-workspaces"), moved.0.join(".creator-workspaces")).expect("link");
    assert!(metadata_directories(&moved.0).is_empty());
}

#[test]
fn a_hundred_workspaces_cost_little_once_private() {
    let profile = Root::new("hundred");
    for index in 0..100 {
        let workspace = format!(".creator-workspaces/acct-1/cws_{index:03}");
        profile.file(&format!("{workspace}/README.md"));
        profile.file(&format!("{workspace}/.creator/conversations.json"));
        if index % 2 == 0 {
            profile.file(&format!("{workspace}/.creator/chat-attachments/index.json"));
        }
    }
    let sid = current_user_sid();
    let started = Instant::now();
    let first = harden_all(&profile.0, &sid, far());
    let first_ms = started.elapsed().as_millis();
    assert_eq!(
        (first.workspaces, first.hardened, first.read_copies_written, first.deferred, first.failures.len()),
        (100, 100, 100, 0, 0),
        "{first:?}",
    );
    let started = Instant::now();
    let steady = harden_all(&profile.0, &sid, far());
    let steady_ms = started.elapsed().as_millis();
    assert_eq!((steady.already_private, steady.hardened, steady.read_copies_written), (100, 0, 0), "{steady:?}");
    println!("100 workspaces: first sweep {first_ms} ms, every later sweep {steady_ms} ms");
    assert!(steady_ms < 1_000, "a sweep with nothing to do took {steady_ms} ms");
    // Every previous DACL was wholly inherited, so nothing needed saving.
    assert!(!state_directory(&profile.0).join(STATE).exists());
}

#[test]
fn a_spent_budget_defers_without_changing_anything_and_the_next_sweep_finishes() {
    let profile = Root::new("budget");
    for workspace in ["a", "b"] {
        profile.file(&format!(".creator-workspaces/t/{workspace}/.creator/conversations.json"));
    }
    let sid = current_user_sid();
    let spent = harden_all(&profile.0, &sid, Instant::now());
    assert_eq!((spent.deferred, spent.hardened), (2, 0), "{spent:?}");
    assert!(!spent.all_private());
    for workspace in ["a", "b"] {
        let metadata = profile.0.join(format!(".creator-workspaces/t/{workspace}/.creator"));
        let descriptor = read_descriptor(&metadata).expect("descriptor");
        assert!(names_foreign(&descriptor) && !descriptor.protected(), "{descriptor:?}");
        assert!(!metadata.join("chat-attachments").exists(), "a deferred sweep created a directory");
    }
    let next = harden_all(&profile.0, &sid, far());
    assert_eq!(next.hardened, 2, "{next:?}");
    assert!(next.all_private());
}

#[test]
fn the_read_copies_follow_the_working_tree_when_its_entries_change() {
    let profile = Root::new("follow");
    let workspace = ".creator-workspaces/t/ws";
    let sid = current_user_sid();
    let owner = sid.as_ref().expect("sid");
    // Start the synthetic workspace with a known set of principals, regardless
    // of which groups the host volume grants to the temporary parent.
    profile.directory(".creator-workspaces/t");
    win32::create_directory_with_dacl(
        &profile.0.join(workspace),
        &format!("D:P(A;OICI;FA;;;{owner})(A;OICI;0x1200a9;;;WD)"),
    ).expect("create synthetic workspace");
    let copy = profile.file(&format!("{workspace}/.creator/chat-attachments/native/run/doc.txt"));
    assert_eq!(harden_all(&profile.0, &sid, far()).hardened, 1);
    // BUILTIN\Users must be new: the data volume may already give this
    // group inheritable read access to everything below the temp directory.
    let has_users = |descriptor: &Descriptor| {
        descriptor.aces().iter().any(|ace| ace.sid == "BU" || ace.sid == "S-1-5-32-545")
    };
    let before = read_descriptor(&copy).expect("before");
    assert!(!has_users(&before), "Users already inherited access to the copy");
    assert!(names_foreign(&before), "existing sandbox read access was lost");
    // What a sandbox set up after the first sweep does: a new principal on the
    // working tree. BUILTIN\Users stands in for it.
    grant(&profile.0.join(workspace), "*S-1-5-32-545:(OI)(CI)(RX)");
    let again = harden_all(&profile.0, &sid, far());
    assert_eq!((again.already_private, again.read_copies_written), (1, 1), "{again:?}");
    let copy = read_descriptor(&copy).expect("copy");
    assert!(has_users(&copy), "{copy:?}");
    assert!(names_foreign(&copy));
    let steady = harden_all(&profile.0, &sid, far());
    assert_eq!((steady.already_private, steady.read_copies_written), (1, 0), "{steady:?}");
    let metadata = read_descriptor(&profile.0.join(workspace).join(METADATA)).expect("metadata");
    assert!(is_owner_only(&metadata, sid.as_ref().expect("sid")), "{metadata:?}");
}

#[test]
fn a_link_where_the_read_copies_belong_leaves_the_metadata_and_the_target_alone() {
    let profile = Root::new("planted");
    let elsewhere = Root::new("planted-target");
    let workspace = ".creator-workspaces/t/ws";
    profile.file(&format!("{workspace}/.creator/conversations.json"));
    profile.directory(&format!("{workspace}/.creator/chat-attachments"));
    let target = elsewhere.directory("secrets");
    let target_before = read_descriptor(&target).expect("target");
    symlink_dir(&target, profile.0.join(format!("{workspace}/.creator/chat-attachments/native"))).expect("link");

    let report = harden_all(&profile.0, &current_user_sid(), far());
    assert_eq!(report.failures, vec![(format!("{workspace}/.creator"), "profile_directory_not_a_directory")]);
    assert_eq!(read_descriptor(&target).expect("target"), target_before, "the link's target changed");
    let metadata = read_descriptor(&profile.0.join(workspace).join(METADATA)).expect("metadata");
    assert!(names_foreign(&metadata) && !metadata.protected(), "{metadata:?}");
}

#[test]
fn restoring_puts_the_metadata_and_the_copies_back_to_inheriting() {
    let profile = Root::new("restore");
    let workspace = ".creator-workspaces/t/ws";
    profile.file(&format!("{workspace}/.creator/conversations.json"));
    assert_eq!(harden_all(&profile.0, &current_user_sid(), far()).hardened, 1);
    let restored = restore_all(&profile.0);
    assert_eq!((restored.restored, restored.untouched, restored.failures.len()), (1, 0, 0), "{restored:?}");
    for path in [".creator", ".creator/chat-attachments/native", ".creator/conversations.json"] {
        let descriptor = read_descriptor(&profile.0.join(workspace).join(path)).expect("descriptor");
        assert!(!descriptor.protected() && names_foreign(&descriptor), "{path}: {descriptor:?}");
    }
    assert_eq!(restore_all(&profile.0).untouched, 1);
}

#[test]
fn a_metadata_folder_with_entries_of_its_own_gets_exactly_those_back() {
    let profile = Root::new("explicit");
    let metadata = profile.directory(".creator-workspaces/t/ws/.creator");
    grant(&metadata, "*S-1-5-32-545:(OI)(CI)(RX)");
    let before = read_descriptor(&metadata).expect("before");
    assert_eq!(harden_all(&profile.0, &current_user_sid(), far()).hardened, 1);
    let saved = state_directory(&profile.0).join(STATE).join("t").join("ws.acl");
    assert!(saved.is_file(), "the explicit entries were not saved");
    assert_eq!(restore_all(&profile.0).restored, 1);
    let after = read_descriptor(&metadata).expect("after");
    assert!(same_access(&after, &before), "{before:?} -> {after:?}");
    assert!(!saved.exists(), "a stale save survived the restore");
}

#[test]
fn the_dry_run_names_what_it_would_change_and_what_it_leaves_and_changes_nothing() {
    let profile = Root::new("plan");
    profile.file(".creator-workspaces/t/managed/README.md");
    profile.file(".creator-workspaces/t/managed/.creator/conversations.json");
    profile.file(".creator-workspaces/t/sidecar/.creator/workspace-root.json");
    profile.directory(".creator-workspaces/t/bare");
    let sid = current_user_sid().expect("sid");
    let line = |lines: &[(String, String)], path: &str| {
        lines.iter().find(|(name, _)| name == path).map(|(_, state)| state.clone()).unwrap_or_default()
    };
    let before = plan(&profile.0, &sid);
    for (path, state) in &before {
        println!("{path}: {state}");
    }
    assert!(line(&before, ".creator-workspaces/t/managed").starts_with("left: the working tree"));
    assert_eq!(line(&before, ".creator-workspaces/t/managed/.creator"), "make owner-only");
    assert_eq!(line(&before, ".creator-workspaces/t/sidecar/.creator"), "make owner-only");
    assert!(line(&before, ".creator-workspaces/t/managed/.creator/chat-attachments/native").contains("create"));
    assert_eq!(line(&before, ".creator-workspaces/t/bare"), "left: no metadata here");
    let metadata = profile.0.join(".creator-workspaces/t/managed/.creator");
    assert!(names_foreign(&read_descriptor(&metadata).expect("metadata")));
    assert!(!metadata.join("chat-attachments").exists(), "the dry run created a directory");

    harden_all(&profile.0, &Ok(sid.clone()), far());
    let after = plan(&profile.0, &sid);
    assert_eq!(line(&after, ".creator-workspaces/t/managed/.creator"), "private already");
    assert!(line(&after, ".creator-workspaces/t/managed/.creator/chat-attachments/native").ends_with("already"));
}

/// Every name the sweep depends on, read from the code that writes it: a
/// rename there must fail here, not leave a directory silently shared.
#[test]
fn every_name_is_the_one_its_writer_uses() {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    for (file, needle) in [
        ("desktop/native/rust/codevalanche-ai-connections/src/accounts/profiles.rs", "Self::Claude => \"claude-account-profiles\""),
        ("desktop/native/rust/codevalanche-projects/src/recovery_snapshot.rs", "profile_dir.join(\"session-recovery/session\")"),
        ("desktop/src-tauri/src/window/mod.rs", "join(\"webview2\")"),
        ("desktop/src-tauri/src/logging.rs", "codevalanche_platform::paths::logs(user_data_path)"),
        ("desktop/native/rust/codevalanche-platform/src/paths.rs", "profile.join(\"logs\")"),
        ("desktop/native/rust/codevalanche-conversations/src/canonical_turns.rs", "profile_dir.join(\"context-os\")"),
        ("desktop/src-tauri/src/sidecar.rs", "join(\"audit-chain\")"),
        ("desktop/src-tauri/src/bootstrap.rs", "join(\".creator-workspaces\")"),
        ("desktop/native/rust/codevalanche-projects/src/files.rs", "metadata_root(m)?.join(\".creator\")"),
        ("desktop/native/rust/codevalanche-agent-runtime/src/runtime/accepted_material.rs", "\".creator/chat-attachments/native\""),
    ] {
        let source = fs::read_to_string(repository.join(file)).unwrap_or_else(|_| panic!("{file}"));
        assert!(source.contains(needle), "{file} no longer writes {needle}");
    }
    assert_eq!(format!("{METADATA}/{}", READ_COPIES.join("/")), ".creator/chat-attachments/native");
    assert_eq!(WORKSPACE_STORE, ".creator-workspaces");
}

/// The dry run on a real profile, for the operator: reads DACLs and names,
/// writes nothing. `CODEVALANCHE_ACL_DRY_RUN_PROFILE=<profile>`, `--ignored`.
#[test]
#[ignore = "reads the profile named by CODEVALANCHE_ACL_DRY_RUN_PROFILE and writes nothing"]
fn dry_run_on_the_profile_named_by_the_environment() {
    let Some(profile) = std::env::var_os("CODEVALANCHE_ACL_DRY_RUN_PROFILE") else {
        return;
    };
    let profile = PathBuf::from(profile);
    let sid = current_user_sid().expect("sid");
    let started = Instant::now();
    for name in declared_directories(&profile) {
        let path = profile.join(&name);
        let state = if !real_directory(&path) {
            "absent"
        } else if win32::read_dacl(&path).is_ok_and(|current| is_owner_only(&current, &sid)) {
            "private already"
        } else {
            "make owner-only"
        };
        println!("{name}: {state}");
    }
    let lines = plan(&profile, &sid);
    let elapsed = started.elapsed().as_millis();
    let mut tally: Vec<(String, usize)> = Vec::new();
    for (_, state) in &lines {
        match tally.iter_mut().find(|(known, _)| known == state) {
            Some((_, count)) => *count += 1,
            None => tally.push((state.clone(), 1)),
        }
    }
    for (path, state) in lines.iter().take(12) {
        println!("{path}: {state}");
    }
    for (state, count) in tally {
        println!("{count:>5}  {state}");
    }
    println!("read-only pass over {} metadata folders: {elapsed} ms", metadata_directories(&profile).len());
    for (path, state) in super::super::profile_files::plan(&profile, &sid) {
        println!("{path}: {state}");
    }
}
