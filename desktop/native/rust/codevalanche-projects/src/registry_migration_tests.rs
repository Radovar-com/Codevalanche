//! The copy of a project's older records into the app's folder: all of them can be
//! read and there is room for them, or not one is written.
use super::*;
use std::cell::{Cell, RefCell};

thread_local! {
    static SPACE: Cell<Option<Option<u128>>> = const { Cell::new(None) };
    static ASKED: RefCell<Vec<PathBuf>> = const { RefCell::new(vec![]) };
}
/// What this thread is told instead of the free space of the disk.
pub(super) fn told(path: &Path) -> Option<Option<u128>> {
    ASKED.with(|asked| asked.borrow_mut().push(path.to_owned()));
    SPACE.get()
}

const ID: &str = "cws_older";
/// A project whose records are still in the person's folder.
fn older() -> (tempfile::TempDir, ProjectsContext, PathBuf, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let base = plain(&temp.path().canonicalize().unwrap());
    let ctx = ProjectsContext {
        storage_root: base.join("storage"), profile_dir: base.join("profile"), home_dir: base.join("home"),
        tenant_id: "local-dev".into(), owner_id: "local-user".into(), now: "2026-10-28T12:00:00.000Z".into(), authorization: None,
    };
    let external = base.join("home").join("project");
    let old = external.join(".creator");
    fs::create_dir_all(old.join("sub")).unwrap();
    let manifest = json!({"id": ID, "name": "Older", "slug": "older", "templateId": "general_code_project", "brief": null,
        "intakeCreatedAt": null, "createdAt": ctx.now, "updatedAt": ctx.now, "rootDir": external, "gitInitialized": false, "latestCommitSha": null});
    fs::write(old.join("workspace.json"), manifest.to_string()).unwrap();
    fs::write(old.join("activity.json"), "[]\n").unwrap();
    fs::write(old.join("sub/nested.json"), "[\"nested\"]\n".repeat(900)).unwrap();
    let kept = ctx.workspace_dir(ID).unwrap().join(".creator");
    fs::create_dir_all(&kept).unwrap();
    fs::write(kept.join("workspace-root.json"), json!({"rootDir": external}).to_string()).unwrap();
    (temp, ctx, old, kept)
}
fn plain(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text))
}
fn names(folder: &Path) -> Vec<String> {
    let mut names = fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect::<Vec<_>>();
    names.sort();
    names
}
const RECORDS: u128 = 16 * 1024 * 1024;

#[test]
fn one_byte_short_of_room_copies_nothing_and_exactly_enough_copies_all() {
    let (_t, ctx, old, kept) = older();
    // The first read puts the old record right (it is an adopted folder); its size is final after that.
    SPACE.set(Some(None));
    assert!(get(&ctx, ID).is_err());
    let total: u64 = ["workspace.json", "activity.json", "sub/nested.json"].iter().map(|name| fs::metadata(old.join(name)).unwrap().len()).sum();
    let enough = u128::from(total) + RECORDS;
    for (space, says) in [(Some(enough - 1), "not enough free disk space"), (Some(0), "not enough free disk space"), (None, "free disk space could not be checked")] {
        SPACE.set(Some(space));
        let refusal = get(&ctx, ID).unwrap_err();
        assert_eq!(refusal.code, "metadata_migration_refused", "{space:?}");
        assert!(refusal.message.ends_with(says), "{space:?}: {}", refusal.message);
        assert_eq!(names(&kept), ["workspace-root.json"], "{space:?}");
        assert_eq!(names(&old), ["activity.json", "sub", "workspace.json"], "{space:?}");
    }
    SPACE.set(Some(Some(enough)));
    get(&ctx, ID).unwrap();
    SPACE.set(None);
    for name in ["activity.json", "sub/nested.json"] {
        assert_eq!(fs::read(kept.join(name)).unwrap(), fs::read(old.join(name)).unwrap(), "{name}");
    }
}

#[test]
fn the_room_is_read_from_the_disk_that_receives_the_copy() {
    let (_t, ctx, _, kept) = older();
    ASKED.with(|asked| asked.borrow_mut().clear());
    get(&ctx, ID).unwrap();
    assert_eq!(ASKED.with(|asked| asked.take()), [kept.parent().unwrap()]);
    assert!(kept.join("workspace.json").is_file());
    assert!(check_space(&kept.join("not-there"), 1).unwrap_err().message.ends_with("could not be checked"));
    // A real answer of the system with no room in it.
    #[cfg(target_os = "linux")]
    assert!(check_space(Path::new("/proc"), 1).unwrap_err().message.ends_with("not enough free disk space"));
}

/// Every record is read before the first one is written, wherever the bad one stands.
#[cfg(unix)]
#[test]
fn a_record_that_cannot_be_copied_stops_the_copy_before_the_first_byte() {
    let (_t, ctx, old, kept) = older();
    let nested = old.join("sub/nested.json");
    let bytes = fs::read(&nested).unwrap();
    fs::remove_file(&nested).unwrap();
    std::os::unix::fs::symlink(old.join("activity.json"), &nested).unwrap();
    assert_eq!(get(&ctx, ID).unwrap_err().code, "metadata_migration_refused");
    assert_eq!(names(&kept), ["workspace-root.json"]);
    fs::remove_file(&nested).unwrap();
    fs::write(&nested, &bytes).unwrap();
    get(&ctx, ID).unwrap();
    assert_eq!(fs::read(kept.join("sub/nested.json")).unwrap(), bytes);
}

#[test]
fn a_held_record_is_named_and_the_person_is_told_nothing_began() {
    let path = Path::new("older").join("nested.json");
    let refusal = unreadable(&path, &std::io::Error::other("the file is in use"));
    assert_eq!(refusal.code, "metadata_migration_refused");
    for says in ["preflight refused", &path.display().to_string(), "cannot be read", "the file is in use",
        "Nothing has been migrated and your project was not changed", "Close whatever is holding that file"] {
        assert!(refusal.message.contains(says), "{says}: {}", refusal.message);
    }
}

/// A folder of the app's own that leads elsewhere: a link here, a junction on Windows.
#[test]
fn a_link_where_the_copy_goes_stops_it_before_the_first_byte_and_nothing_lands_through_it() {
    let (temp, ctx, old, kept) = older();
    let elsewhere = plain(&temp.path().canonicalize().unwrap()).join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    let link = kept.join("sub");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(&elsewhere).output().unwrap().status.success());
    let refusal = get(&ctx, ID).unwrap_err();
    assert_eq!(refusal.code, "metadata_migration_refused");
    assert!(names(&elsewhere).is_empty());
    assert_eq!(names(&kept), ["sub", "workspace-root.json"]);
    // The link gone, the same read copies all of them.
    #[cfg(unix)]
    fs::remove_file(&link).unwrap();
    #[cfg(windows)]
    fs::remove_dir(&link).unwrap();
    get(&ctx, ID).unwrap();
    assert_eq!(fs::read(kept.join("sub/nested.json")).unwrap(), fs::read(old.join("sub/nested.json")).unwrap());
}

/// Another program holds one record for itself: an editor, a sync client, an antivirus.
#[cfg(windows)]
#[test]
fn a_record_another_program_holds_stops_the_copy_before_the_first_byte() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_t, ctx, old, kept) = older();
    let held = fs::OpenOptions::new().read(true).share_mode(0).open(old.join("sub/nested.json")).unwrap();
    let refusal = get(&ctx, ID).unwrap_err();
    assert_eq!(refusal.code, "metadata_migration_refused");
    assert!(refusal.message.contains(&old.join("sub").join("nested.json").display().to_string()), "{}", refusal.message);
    assert!(refusal.message.contains("os error 32"), "{}", refusal.message);
    assert_eq!(names(&kept), ["workspace-root.json"]);
    drop(held);
    get(&ctx, ID).unwrap();
    assert!(kept.join("sub/nested.json").is_file());
}
