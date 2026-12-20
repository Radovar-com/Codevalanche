use super::{fs, plain};

thread_local! {
    pub(super) static FULL_STATS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[test]
fn ordinary_ancestors_need_no_full_stat_and_are_rechecked_after_replacement() {
    use std::{os::windows::process::CommandExt, process::Command};

    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let physical = root.join("physical");
    let leaf = physical.join("journal").join("events.head.json");
    fs::create_dir_all(leaf.parent().unwrap()).unwrap();
    fs::write(&leaf, b"{}").unwrap();
    FULL_STATS.with(|n| n.set(0));
    plain(&leaf).unwrap();
    let full = FULL_STATS.with(|n| n.get());

    fs::rename(&physical, root.join("elsewhere")).unwrap();
    let junction = Command::new("cmd.exe")
        .creation_flags(0x08000000)
        .current_dir(root)
        .args(["/D", "/C", "mklink", "/J", "physical", "elsewhere"])
        .output()
        .unwrap();
    assert!(junction.status.success() && leaf.exists(), "{junction:?}");
    let expected =
        super::require_plain_metadata(&physical, &fs::symlink_metadata(&physical).unwrap())
            .unwrap_err();
    assert!(matches!(
        expected.as_str(),
        "journal_link_refused" | "journal_reparse_refused"
    ));
    for path in [&leaf, &physical.join("new.json"), &physical] {
        assert_eq!(plain(path).unwrap_err(), expected);
    }
    assert!(
        full + 2 <= leaf.ancestors().count(),
        "full metadata calls: {full}"
    );
}

#[test]
fn missing_leaf_and_hard_link_still_use_the_full_path_check() {
    let temp = tempfile::tempdir().unwrap();
    let leaf = temp.path().join("events.audit.key");
    plain(&leaf).unwrap();
    fs::write(&leaf, b"synthetic").unwrap();
    plain(&leaf).unwrap();
    fs::hard_link(&leaf, temp.path().join("alias")).unwrap();
    assert_eq!(plain(&leaf).unwrap_err(), "journal_hard_link_refused");
}
