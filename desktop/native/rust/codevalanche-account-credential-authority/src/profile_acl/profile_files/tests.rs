use super::*;
use crate::profile_acl::coverage_tests::{names_foreign, Root};
use crate::profile_acl::{harden_response, read_descriptor, restore_response};
use std::os::windows::fs::symlink_dir;

fn sid() -> String {
    current_user_sid().expect("sid")
}

fn file_dacl(path: &Path) -> Descriptor {
    win32::read_file_dacl(path).expect("file dacl")
}

const UUID: &str = "0f8b2c4e-9a1d-4e3f-8b7a-6c5d4e3f2a1b";

#[test]
fn only_the_name_the_writer_gives_a_staged_temp_counts_as_one() {
    for name in [format!("settings.json.tmp.4242.{UUID}"), format!("claude-threads.json.tmp.1.{}", UUID.to_uppercase())] {
        assert!(is_staging_temp_name(&name), "{name}");
    }
    for name in [
        "settings.json".to_owned(),
        format!(".tmp.4242.{UUID}"),
        format!("settings.json.tmp.42a.{UUID}"),
        format!("settings.json.tmp..{UUID}"),
        "settings.json.tmp.4242.not-a-uuid".to_owned(),
        format!("settings.json.4242.{UUID}"),
        format!("settings.json.tmp.4242.{UUID}.x"),
    ] {
        assert!(!is_staging_temp_name(&name), "{name}");
    }
}

/// The temp-dir experiment the design rests on, kept as a test.
#[test]
fn a_rename_brings_the_temps_entries_not_the_targets() {
    let profile = Root::new("rename");
    let sid = sid();
    assert_eq!(ensure_staging(&profile.0, &sid), Ok(Change::Created));
    let staging = profile.0.join(STAGING);
    assert!(is_owner_only(&win32::read_dacl(&staging).expect("staging"), &sid));

    // Made private on its own, then rewritten through a temp beside it: shared again.
    let beside = profile.file("settings.json");
    assert_eq!(harden_file(&profile.0, "settings.json", &sid), Ok(Change::Hardened));
    fs::write(profile.0.join("settings.json.tmp"), b"{\"v\":1}").expect("temp");
    fs::rename(profile.0.join("settings.json.tmp"), &beside).expect("rename");
    assert!(names_foreign(&file_dacl(&beside)), "the target's DACL survived a rename");

    // Rewritten through a temp born in the staging directory: private, and read.
    let staged = profile.file("claude-threads.json");
    assert!(names_foreign(&file_dacl(&staged)));
    let temp = staging.join(format!("claude-threads.json.tmp.{}.{UUID}", std::process::id()));
    fs::write(&temp, b"{\"v\":2}").expect("staged temp");
    fs::rename(&temp, &staged).expect("rename");
    let after = file_dacl(&staged);
    assert!(!names_foreign(&after) && file_is_private(&after, &sid), "{after:?}");
    assert_eq!(fs::read_to_string(&staged).expect("owner reads"), "{\"v\":2}");
    // And the sweep leaves such a file exactly as it is.
    assert_eq!(harden_file(&profile.0, "claude-threads.json", &sid), Ok(Change::AlreadyPrivate));
}

#[test]
fn an_existing_staging_name_is_never_replaced_here() {
    let profile = Root::new("staging-exists");
    let elsewhere = Root::new("staging-target");
    let sid = sid();
    symlink_dir(&elsewhere.0, profile.0.join(STAGING)).expect("link");
    assert_eq!(ensure_staging(&profile.0, &sid), Ok(Change::Absent));
    // The declared-directory pass is the one that refuses it, by name.
    let response = harden_response(&profile.0);
    assert_eq!(response.data["allPrivate"], json!(false));
    let entry = response.data["directories"].as_array().expect("directories").iter()
        .find(|entry| entry["name"] == STAGING).cloned().expect("staging listed");
    assert_eq!(entry["error"], "profile_directory_not_a_directory");
    assert!(names_foreign(&read_descriptor(&elsewhere.0).expect("target")), "the link's target was changed");
    assert_eq!(remove_stale_temps(&profile.0.join(STAGING), SystemTime::now() + STALE_AFTER * 2), 0);
}

#[test]
fn the_cleanup_removes_only_the_writers_temps_that_are_an_hour_old() {
    let profile = Root::new("stale");
    let sid = sid();
    ensure_staging(&profile.0, &sid).expect("staging");
    let staging = profile.0.join(STAGING);
    let old = SystemTime::now() - STALE_AFTER - Duration::from_secs(60);
    let age = |path: &Path| {
        fs::File::options().write(true).open(path).expect("open").set_modified(old).expect("age");
    };
    let old_temp = staging.join(format!("settings.json.tmp.12.{UUID}"));
    let fresh_temp = staging.join(format!("codex-threads.json.tmp.12.{UUID}"));
    let old_other = staging.join("notes.txt");
    let old_lookalike = staging.join("settings.json.tmp.12.not-a-uuid");
    for path in [&old_temp, &fresh_temp, &old_other, &old_lookalike] {
        fs::write(path, b"x").expect("file");
    }
    for path in [&old_temp, &old_other, &old_lookalike] {
        age(path);
    }
    let old_directory = staging.join(format!("browser-history.json.tmp.12.{UUID}"));
    fs::create_dir(&old_directory).expect("directory");
    fs::write(old_directory.join("inside.json"), b"x").expect("inside");

    assert_eq!(remove_stale_temps(&staging, SystemTime::now()), 1);
    assert!(!old_temp.exists());
    for kept in [&fresh_temp, &old_other, &old_lookalike, &old_directory.join("inside.json")] {
        assert!(kept.exists(), "{} was removed", kept.display());
    }
}

#[test]
fn the_sweep_makes_the_root_files_private_once_and_the_restore_gives_them_back() {
    let profile = Root::new("root-files");
    let declared = ["settings.json", "claude-threads.json", "codex-threads.json", "browser-history.json"];
    for name in declared.iter().chain(&["settings.json.bak-local-ai-20260705", "unrelated.json"]) {
        profile.file(name);
    }
    let root_before = read_descriptor(&profile.0).expect("root");
    let sid = sid();

    let response = harden_response(&profile.0);
    assert_eq!(response.data["allPrivate"], json!(true), "{:?}", response.data);
    assert_eq!(response.data["profileFiles"]["stagingCreated"], json!(true));
    assert_eq!(response.data["profileFiles"]["filesHardened"], json!(5));
    for name in declared.iter().chain(&["settings.json.bak-local-ai-20260705"]) {
        let path = profile.0.join(name);
        assert!(file_is_private(&file_dacl(&path), &sid), "{name} is still shared");
        assert_eq!(fs::read_to_string(&path).expect("owner reads"), "synthetic");
    }
    assert!(profile.0.join("settings.json.bak-local-ai-20260705").exists(), "the backup must stay");
    assert!(names_foreign(&file_dacl(&profile.0.join("unrelated.json"))), "an undeclared file was changed");
    assert_eq!(read_descriptor(&profile.0).expect("root"), root_before);

    let again = harden_response(&profile.0);
    assert_eq!(again.data["profileFiles"]["filesHardened"], json!(0));
    assert_eq!(again.data["profileFiles"]["filesAlreadyPrivate"], json!(5));
    let steady = again.data["elapsedMs"].as_u64().expect("elapsed");
    eprintln!("steady sweep with the root files private: {steady} ms");
    assert!(steady < 1000, "{steady} ms");

    let restored = restore_response(&profile.0);
    assert_eq!(restored.data["profileFiles"]["failed"], json!(0), "{:?}", restored.data);
    for name in declared {
        assert!(names_foreign(&file_dacl(&profile.0.join(name))), "{name} was not given back");
    }
}

#[test]
fn a_tenant_gets_its_private_folder_where_it_has_projects_or_the_old_file() {
    let profile = Root::new("tenants");
    profile.file(".creator-workspaces/t-old/studio-ui-state.json");
    profile.directory(".creator-workspaces/t-projects/cws_a1/src");
    profile.file(".creator-workspaces/t-app/.creator-private/studio-ui-state.json");
    profile.file(".creator-workspaces/profile-migrations/guest-to-acct.json");
    let sid = sid();

    let response = harden_response(&profile.0);
    assert_eq!(response.data["allPrivate"], json!(true), "{:?}", response.data);
    assert_eq!(response.data["profileFiles"]["tenantFoldersCreated"], json!(2));
    assert_eq!(response.data["profileFiles"]["tenantFoldersHardened"], json!(1));
    for tenant in ["t-old", "t-projects", "t-app"] {
        let folder = profile.0.join(format!(".creator-workspaces/{tenant}/{TENANT_PRIVATE}"));
        assert!(is_owner_only(&win32::read_dacl(&folder).expect("folder"), &sid), "{tenant}");
    }
    let moved = profile.0.join(".creator-workspaces/t-app/.creator-private/studio-ui-state.json");
    assert!(!names_foreign(&file_dacl(&moved)), "the document inside is still shared");
    // The old document: owner-only where it is, kept, and still read (the
    // store's fallback until the next write lands in the private folder).
    let old = profile.0.join(".creator-workspaces/t-old/studio-ui-state.json");
    let old_dacl = file_dacl(&old);
    assert!(file_is_private(&old_dacl, &sid) && !names_foreign(&old_dacl), "the old document is still shared: {old_dacl:?}");
    assert_eq!(fs::read_to_string(&old).expect("owner reads the fallback"), "synthetic");
    assert_eq!(response.data["profileFiles"]["oldTenantFilesHardened"], json!(1));
    let again = harden_response(&profile.0);
    assert_eq!(again.data["profileFiles"]["oldTenantFilesHardened"], json!(0));
    // Left exactly as they were: a store folder with no projects, and the tenant.
    assert!(!profile.0.join(".creator-workspaces/profile-migrations").join(TENANT_PRIVATE).exists());
    assert!(names_foreign(&read_descriptor(&profile.0.join(".creator-workspaces/t-projects")).expect("tenant")));
    assert_eq!(super::super::workspaces::metadata_directories(&profile.0).len(), 0);

    let restored = restore_response(&profile.0);
    assert_eq!(restored.data["profileFiles"]["failed"], json!(0), "{:?}", restored.data);
    assert!(names_foreign(&file_dacl(&moved)));
    assert!(names_foreign(&file_dacl(&old)), "the old document was not given back");
}

/// Every name this half of the sweep depends on, read from its writer.
#[test]
fn every_name_is_the_one_its_writer_uses() {
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    for (file, needle) in [
        ("desktop/bridge/durable-file-io.mjs", "PRIVATE_STAGING_DIRECTORY_NAME = \".tmp-private\""),
        ("desktop/bridge/durable-file-io.mjs", "`${path.basename(filePath)}.tmp.${process.pid}.${randomUUID()}`"),
        ("desktop/domains/settings/src/store.rs", "parent.join(\".tmp-private\")"),
        ("desktop/native/rust/browser-data/src/data.rs", "parent.join(\".tmp-private\")"),
        ("desktop/native/rust/browser-data/src/data.rs", "\"browser-history.json\""),
        ("desktop/native/rust/browser-data/src/data.rs", "\"browser-downloads.json\""),
        ("desktop/native/rust/codevalanche-agent-runtime/src/runtime/plan_stores/codex_threads.rs", "STORE_FILE_NAME: &str = \"codex-threads.json\""),
        ("desktop/domains/settings/src/store.rs", "PROFILE_FILE: &'static str = \"settings.json\""),
        ("desktop/native/rust/codevalanche-desktop-route-domains/src/studio_app_ui_state.rs", "PRIVATE_DIRECTORY: &str = \".creator-private\""),
    ] {
        let source = fs::read_to_string(repository.join(file)).unwrap_or_else(|_| panic!("{file}"));
        assert!(source.contains(needle), "{file} no longer writes {needle}");
    }
}
