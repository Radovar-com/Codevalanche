use super::tests::{bare, paths, TempTree};
use super::*;

#[test]
fn interrupted_walk_or_search_cannot_publish_a_complete_prefix() {
    use crate::candidates::find_candidate_paths_while;
    use crate::grep::GrepNeedle;
    let tree = TempTree::new("interrupted");
    for i in 0..20 {
        tree.file(&format!("src/{i}.txt"), "one hit");
    }
    let remaining = std::cell::Cell::new(8usize);
    let active = || {
        remaining.set(remaining.get().saturating_sub(1));
        remaining.get() > 0
    };
    let limits = IndexLimits::DEFAULT;
    let stopped = walk_while(&tree.root, &bare(false), &limits, &active).unwrap();
    assert!(stopped.catalog.truncated);
    let complete = walk(&tree.root, &bare(false), &limits).unwrap();
    remaining.set(8);
    let report = find_candidate_paths_while(
        &tree.root, &complete.catalog,
        &GrepNeedle::Literal { text: "hit".into(), case_insensitive: false },
        &[], &[], false, &limits, &active,
    ).unwrap();
    assert!(report.truncated);
    assert!((1..20).contains(&report.paths.len()));
}

#[test]
fn candidate_file_that_grows_past_the_budget_is_not_fully_scanned() {
    use crate::candidates::find_candidate_paths;
    use crate::grep::GrepNeedle;
    let tree = TempTree::new("grew");
    tree.file("sample.txt", "small");
    let limits = IndexLimits::TINY;
    let catalog = walk(&tree.root, &bare(false), &limits).unwrap().catalog;
    tree.file("sample.txt", &format!("{}needle", "a".repeat(8192)));
    let report = find_candidate_paths(
        &tree.root, &catalog,
        &GrepNeedle::Literal { text: "needle".into(), case_insensitive: false },
        &[], &[], false, &limits,
    ).unwrap();
    assert!(report.paths.is_empty());
    assert_eq!(report.unscanned[0].reason, "catalog_stale");
}

#[test]
fn traversal_budget_stops_after_first_unvisited_name() {
    let tree = TempTree::new("budget");
    tree.dir("a");
    tree.dir("b");
    let limits = IndexLimits { max_entries: 2, ..IndexLimits::DEFAULT };
    let exact = walk(&tree.root, &bare(false), &limits).unwrap();
    assert_eq!(exact.visited, 2);
    assert!(!exact.catalog.truncated);

    for i in 0..1024 {
        tree.file(&format!("b/{i}.rs"), "x");
    }
    let checks = std::cell::Cell::new(0);
    let partial = walk_while(&tree.root, &bare(false), &limits, &|| {
        checks.set(checks.get() + 1);
        true
    }).unwrap();
    assert_eq!(partial.visited, 2);
    assert!(partial.catalog.truncated);
    assert!(partial.catalog.is_empty());
    println!("traversal_budget: 1024 pending names, {} activity checks", checks.get());
    assert!(checks.get() <= 9);
}

#[test]
fn refresh_keeps_nested_sibling_order_and_spends_only_the_changed_bytes() {
    let tree = TempTree::new("nested-refresh");
    for name in ["z/a.txt", "a/z.txt", "a/a/b.txt", "a/b/a.txt", "a/a/a.txt"] {
        tree.file(name, "same");
    }
    let options = bare(true);
    let limits = IndexLimits { max_entries: 7, ..IndexLimits::DEFAULT };
    let first = walk(&tree.root, &options, &limits).unwrap();
    assert!(first.catalog.truncated);
    assert_eq!(first.catalog.len(), 3);
    for name in ["a/z.txt", "a/a/a.txt", "a/a/b.txt"] {
        assert!(first.catalog.get(name).unwrap().identity.sha256.is_some());
    }

    tree.file("a/a/b.txt", "new");
    let tight = IndexLimits { max_pass_bytes: 3, ..limits };
    let (next, delta) = refresh(&tree.root, &first.catalog, &options, &tight).unwrap();
    assert_eq!(next, walk(&tree.root, &options, &limits).unwrap().catalog);
    assert_eq!(delta.unchanged, 2);
    assert_eq!(delta.touched_paths(), ["a/a/b.txt"]);
    let other = TempTree::new("other");
    let err = refresh(&other.root, &next, &options, &tight).unwrap_err();
    assert_eq!(err.code, IndexErrorCode::PathInvalid);
}

#[test]
fn the_entry_cap_keeps_the_same_prefix_every_time_and_flags_the_catalog() {
    let tree = TempTree::new("cap");
    tree.file("a.txt", "a");
    tree.file("m/b.txt", "b");
    tree.file("m/n/c.txt", "c");
    tree.file("z.txt", "z");

    // Visit order is a.txt, m, z.txt, m/b.txt, m/n, m/n/c.txt: a listing is
    // recorded whole before any of its subdirectories is opened.
    let limits = IndexLimits { max_entries: 4, ..IndexLimits::DEFAULT };
    let options = bare(false);
    let report = walk(&tree.root, &options, &limits).expect("walk");
    assert!(report.catalog.truncated, "the cap must say the catalog is a prefix");
    assert_eq!(report.visited, 4);
    assert_eq!(paths(&report.catalog), ["a.txt", "m/b.txt", "z.txt"]);

    let again = walk(&tree.root, &options, &limits).expect("walk");
    assert_eq!(report.catalog, again.catalog, "the surviving prefix is not up to the disk");

    let with_dirs = WalkOptions { include_dirs: true, ..bare(false) };
    let dirs = walk(&tree.root, &with_dirs, &limits).expect("walk");
    assert_eq!(paths(&dirs.catalog), ["a.txt", "m", "m/b.txt", "z.txt"]);
    assert!(dirs.catalog.get("m").expect("m").is_dir);
    assert_eq!(dirs.catalog.get("m").expect("m").identity.size, 0, "directory size is zeroed");
    assert_eq!(dirs.catalog.total_bytes, 3, "a directory contributes no bytes");

    // A cap the tree fits inside leaves the flag alone.
    let roomy = IndexLimits { max_entries: 6, ..IndexLimits::DEFAULT };
    let full = walk(&tree.root, &options, &roomy).expect("walk");
    assert!(!full.catalog.truncated);
    assert_eq!(full.catalog.len(), 4);

    // And a cap of zero is a legal, empty, honest answer.
    let none = IndexLimits { max_entries: 0, ..IndexLimits::DEFAULT };
    let empty = walk(&tree.root, &options, &none).expect("walk");
    assert!(empty.catalog.is_empty());
    assert!(empty.catalog.truncated);
}
