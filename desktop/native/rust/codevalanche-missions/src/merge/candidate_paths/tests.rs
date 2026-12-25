use super::*;
use crate::merge::name_status;
use serde_json::json;
use std::time::Instant;

#[test]
fn committed_exclusion_allows_only_that_tracked_edit_through_delivery() {
    use crate::engine_tests::n10_s1_tests::{git, head, read, repo, write};
    use crate::merge::{deliver, prepare, worktree_base, GitMerge};

    let dir = tempfile::tempdir().unwrap();
    let (main, wt) = repo(dir.path());
    write(&main.join(".env"), "owner\n");
    git(&main, &["add", ".env"]);
    git(&main, &["commit", "-qm", "owner configuration"]);
    git(&wt, &["merge", "--ff-only", "main"]);
    let before = head(&main);
    let path = wt.to_str().unwrap();
    let base = worktree_base(path, None, None).unwrap();
    write(&wt.join(".env"), "agent\n");
    write(&wt.join("checkout.txt"), "verified\n");
    git(&wt, &["commit", "-qam", "work"]);
    let prepare_work = |choices: &Value| prepare(path, "work", Some(&base), choices);
    let held = prepare_work(&Value::Null);
    let GitMerge::Held { hash, .. } = held else { panic!("{held:?}") };
    let ready = prepare_work(&json!({(hash): "without"}));
    let GitMerge::Ready { branch, candidate, .. } = ready else { panic!("{ready:?}") };
    assert_eq!(candidate["heldExcluded"], json!([".env"]));
    assert_eq!(candidate["files"], json!(["checkout.txt"]));
    write(&wt.join("checkout.txt"), "later edit\n");
    assert!(matches!(deliver(&candidate, &branch, Some(&base)), GitMerge::Stale { .. }));
    assert_eq!(head(&main), before);
    write(&wt.join("checkout.txt"), "verified\n");
    assert!(matches!(deliver(&candidate, &branch, Some(&base)), GitMerge::Merged { .. }));
    assert_eq!(read(&main.join("checkout.txt")), "verified\n");
    assert_eq!(read(&main.join(".env")), "owner\n");
    assert_eq!(read(&wt.join(".env")), "agent\n");
}

#[test]
fn decisions_keep_git_flags_and_order_but_exclusions_follow_the_owners_set() {
    let diff = name_status(b"D\0z\0A\0A\0M\0a\0T\0\xff\0M\0\xfe\0");
    let first = diff[0].1.as_ptr();
    let changes = delivered(diff);
    assert_eq!(changes[0].path.as_ptr(), first);
    assert!(changes.iter().all(|c| !c.history && !c.leftover && c.blob.is_none()));
    assert_eq!(
        changes.iter().map(|c| (c.path.as_str(), c.added, c.deleted)).collect::<Vec<_>>(),
        [("z", false, true), ("A", true, false), ("a", false, false),
         ("\u{fffd}", false, false), ("\u{fffd}", false, false)]
    );
    let mut held = BTreeSet::from(["z".into(), "A".into(), "\u{fffd}".into(), "absent".into()]);
    assert_eq!(exclusions(Vec::new(), &held), None);
    assert_eq!(exclusions(Vec::new(), &BTreeSet::new()), None);
    assert_eq!(exclusions(changes.clone(), &BTreeSet::new()), Some(vec![]));
    let selected = exclusions(changes.clone(), &held).unwrap();
    assert_eq!(selected, ["A", "z", "\u{fffd}"]);
    held.insert("a".into());
    assert_eq!(exclusions(changes, &held), None);
}

#[test]
fn delivery_preserves_exact_paths_and_never_ignores_an_unlisted_change() {
    let raw = b"\0XY \0 M z\tone\n\0D  a\0 M a\0 M \xff\0";
    let held = json!(["z\tone\n", "a", "a", false, "\u{fffd}"]);
    assert!(!changed_outside(raw, &held));
    assert!(changed_outside(raw, &json!(["z\tone\n", "A", "\u{fffd}"])));
    assert!(changed_outside(raw, &Value::Null));
    assert!(!changed_outside(b"", &Value::Null));
    let local: BTreeSet<_> = tracked_paths(raw).collect();
    assert_eq!(local.iter().map(|p| p.as_ref()).collect::<Vec<_>>(), ["a", "z\tone\n", "\u{fffd}"]);
    assert!(matches!(local.last(), Some(Cow::Owned(_))));
    let diff = name_status(b"A\0a\0M\0z\tone\n\0M\0A\0D\0a\0M\0\xfe\0M\0a\0");
    let first = diff[1].1.as_ptr();
    let dirty = dirty_paths(diff, &local);
    assert_eq!(dirty, ["z\tone\n", "a", "\u{fffd}", "a"]);
    assert_eq!(dirty[0].as_ptr(), first);
}

#[test]
fn many_paths_match_the_previous_nested_search_without_copying_names() {
    let diff: Vec<_> = (0..2048).map(|i| ('M', format!("src/ședință/{i:04}.rs"))).collect();
    let held: BTreeSet<_> = diff.iter().take(1024).map(|(_, p)| p.clone()).collect();
    let pointers: Vec<_> = diff.iter().map(|(_, p)| p.as_ptr()).collect();
    let start = Instant::now();
    let expected: Vec<_> = held.iter()
        .filter(|p| diff.iter().any(|(_, q)| q == *p))
        .cloned()
        .collect();
    let already_in = diff.iter().all(|(_, p)| expected.contains(p));
    let previous = start.elapsed();
    let changes = delivered(diff);
    assert!(changes.iter().zip(&pointers).all(|(c, &ptr)| c.path.as_ptr() == ptr));
    let start = Instant::now();
    let selected = exclusions(changes, &held).unwrap();
    let current = start.elapsed();
    assert!(!already_in);
    assert_eq!(selected, expected);
    assert!(selected.iter().zip(&pointers).all(|(p, &ptr)| p.as_ptr() == ptr));
    let status: Vec<_> = selected.iter().flat_map(|p| format!(" M {p}\0").into_bytes()).collect();
    assert_eq!(tracked_paths(&status).filter(|p| matches!(p, Cow::Borrowed(_))).count(), 1024);
    assert!(!changed_outside(&status, &json!(selected)));
    eprintln!("2048 paths, 1024 excluded, selection only: previous={previous:?} current={current:?}");
}
