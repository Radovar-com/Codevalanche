//! Real linked worktrees, including the refusal paths before a fast-forward.
use super::{changed_in_checkout, checkout_at, deliver, git_log, prepare, worktree_base, GitMerge};
use crate::engine_tests::n10_s1_tests::{git, head, read, repo, write};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::time::Instant;

fn check_cost(w: &Path, commit: &str, expected: bool, label: &str) -> usize {
    let from = git_log().lock().unwrap().len();
    let start = Instant::now();
    assert_eq!(checkout_at(w.to_str().unwrap(), commit, &[]), expected);
    let elapsed = start.elapsed();
    let log = git_log().lock().unwrap();
    let calls: Vec<_> = log[from..].iter().filter(|(dir, _)| dir == w).map(|(_, args)| args).collect();
    let hashes = calls.iter().filter(|args| args.iter().any(|a| a == "hash-object")).count();
    eprintln!("checkout {label}: git={} hash_batches={hashes} elapsed={elapsed:?}", calls.len());
    for args in calls {
        assert!(!args.iter().any(|a| a == "status" || a == "diff-files"));
        if args.iter().any(|a| a == "hash-object") {
            assert!(args.ends_with(&["hash-object".into(), "--no-filters".into(), "--stdin-paths".into()]));
        }
    }
    hashes
}

#[test]
fn checkout_refuses_a_rename_and_still_lists_every_edit() {
    let dir = tempfile::tempdir().unwrap();
    let (_, wt) = repo(dir.path());
    let before = head(&wt);
    for i in 0..256 {
        write(&wt.join(format!("src/file-{i:03}.txt")), "line\n");
    }
    git(&wt, &["add", "src"]);
    git(&wt, &["commit", "-qm", "batch"]);
    let commit = head(&wt);
    let w = wt.to_str().unwrap();
    assert_eq!(check_cost(&wt, &commit, true, "clean"), 1);
    assert_eq!(check_cost(&wt, &before, false, "wrong-commit"), 0);
    fs::rename(wt.join("README.md"), wt.join("new name.md")).unwrap();
    write(&wt.join("dist/y.js"), "edit\n");
    write(&wt.join("config.local"), "ignored\n");
    assert_eq!(check_cost(&wt, &commit, false, "rename"), 0, "missing source already proves an edit");
    let held = ["README.md".to_owned()];
    assert!(!checkout_at(w, &commit, &held), "a held rename cannot hide a second edit");
    let changed = changed_in_checkout(w);
    assert!(changed.contains(&"README.md".to_owned()));
    assert!(changed.contains(&"new name.md".to_owned()));
    assert!(changed.contains(&"dist/y.js".to_owned()));
    assert!(!changed.contains(&"config.local".to_owned()));
    write(&wt.join("dist/y.js"), "y\n");
    assert!(checkout_at(w, &commit, &held));
    git(&wt, &["add", "-A"]);
    assert!(!checkout_at(w, &commit, &["README.md".into(), "new name.md".into()]), "staged rename");
}

#[test]
fn checkout_preserves_binary_and_lone_cr_and_only_folds_crlf() {
    let dir = tempfile::tempdir().unwrap();
    let (_, wt) = repo(dir.path());
    write(&wt.join("raw.bin"), "one\0two\n");
    write(&wt.join("lone.txt"), "one\rtwo\r\n");
    git(&wt, &["add", "raw.bin", "lone.txt"]);
    git(&wt, &["commit", "-qm", "raw bytes"]);
    let commit = head(&wt);
    let w = wt.to_str().unwrap();
    write(&wt.join("checkout.txt"), "card\r\n");
    write(&wt.join("src/a.rs"), "fn a() {}\r\nfn b() {}\n");
    assert_eq!(check_cost(&wt, &commit, true, "mixed-eol"), 2);
    write(&wt.join("raw.bin"), "one\0two\r\n");
    write(&wt.join("lone.txt"), "one\rtwo\r\r\n");
    assert!(!checkout_at(w, &commit, &[]));
    assert!(checkout_at(w, &commit, &["raw.bin".into()]), "only one CR before each LF folds");
    write(&wt.join("lone.txt"), "onetwo\r\r\n");
    assert!(!checkout_at(w, &commit, &["raw.bin".into()]));
}

#[test]
fn renamed_candidate_waits_for_ignored_destination_and_dirty_source_before_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let (main, wt) = repo(dir.path());
    let w = wt.to_str().unwrap();
    let before = head(&main);
    let base = worktree_base(w, None, None).unwrap();
    fs::rename(wt.join("checkout.txt"), wt.join("config.local")).unwrap();
    git(&wt, &["add", "-f", "--", "checkout.txt", "config.local"]);
    git(&wt, &["commit", "-qm", "rename"]);
    assert_eq!(changed_in_checkout(w), ["checkout.txt", "config.local"]);
    let ready = prepare(w, "Rename", Some(&base), &Value::Null);
    let GitMerge::Ready { branch, candidate, .. } = ready else { panic!("{ready:?}") };
    assert_eq!(candidate["files"], json!(["checkout.txt", "config.local"]));
    let attempt = || deliver(&candidate, &branch, Some(&base));
    write(&wt.join("src/a.rs"), "changed after review\n");
    let from = git_log().lock().unwrap().len();
    assert!(matches!(attempt(), GitMerge::Stale { .. }));
    let head_reads = git_log().lock().unwrap()[from..].iter().filter(|(dir, args)| {
        dir == &wt && args.last().is_some_and(|s| s == "HEAD") && args.iter().any(|a| a == "rev-parse")
    }).count();
    eprintln!("delivery stale: checkout_head_reads={head_reads}");
    assert_eq!(head_reads, 0, "the tracked edit already invalidated delivery");
    assert_eq!(head(&main), before);
    write(&wt.join("src/a.rs"), &read(&main.join("src/a.rs")));
    write(&main.join("checkout.txt"), "owner edit\n");
    write(&main.join("config.local"), "owner ignored\n");
    let result = attempt();
    assert!(matches!(&result, GitMerge::Waiting { reason: "ignored_collision", files, .. } if files == &["config.local"]), "{result:?}");
    assert_eq!(head(&main), before);
    assert_eq!(read(&main.join("config.local")), "owner ignored\n");
    fs::rename(main.join("config.local"), dir.path().join("saved.local")).unwrap();
    let result = attempt();
    assert!(matches!(&result, GitMerge::Waiting { reason: "dirty", files, .. } if files == &["checkout.txt"]), "{result:?}");
    assert_eq!(head(&main), before);
    assert_eq!(read(&main.join("checkout.txt")), "owner edit\n");
    fs::rename(main.join("checkout.txt"), dir.path().join("saved.txt")).unwrap();
    write(&main.join("checkout.txt"), "card\n");
    assert!(matches!(attempt(), GitMerge::Merged { .. }));
    assert_eq!(head(&main), candidate["commit"].as_str().unwrap());
    assert_eq!(read(&main.join("config.local")), "card\n");
    assert_eq!(read(&dir.path().join("saved.txt")), "owner edit\n");
    assert_eq!(read(&dir.path().join("saved.local")), "owner ignored\n");
}
