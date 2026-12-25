//! What a person chooses in Changes is exactly what Git is given: a part of a file, or a ticked file.
use super::super::private_tests::{git, plain, repository};
use super::super::*;

/// The open file as the panel reads it.
fn opened(root: &Path, group: &str, path: &str, ignore: &str) -> Value {
    let ctx = ProjectsContext {
        storage_root: root.join("projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-24T00:00:00.000Z".into(),
        authorization: None,
    };
    let q = [("view", "diff"), ("path", path), ("group", group), ("ignoreWhitespace", ignore)];
    let q = q.into_iter().map(|(k, v)| (k.to_owned(), v.to_owned())).collect();
    handle(&ctx, &json!({"rootDir":root,"id":"fixture"}), "GET", "git", &q, &Value::Null).unwrap()["diff"].clone()
}
/// Files with the given text, committed, in a repository that leaves line ends alone.
fn holding(files: &[(&str, &str)]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    repository(dir.path());
    git(dir.path(), &["config", "user.name", "test"]);
    git(dir.path(), &["config", "user.email", "test@example.invalid"]);
    git(dir.path(), &["config", "core.autocrlf", "false"]);
    git(dir.path(), &["rm", "-qr", "."]);
    write(dir.path(), files);
    git(dir.path(), &["add", "-A"]);
    git(dir.path(), &["commit", "-qm", "start"]);
    dir
}
fn write(root: &Path, files: &[(&str, &str)]) {
    for (name, text) in files {
        std::fs::write(root.join(name), text).unwrap();
    }
}
fn lines(changes: &[(usize, &str)]) -> String {
    (0..20).map(|i| changes.iter().find(|(at, _)| *at == i).map_or(format!("line {i}\n"), |(_, text)| format!("{text}\n"))).collect()
}

#[test]
fn a_diff_that_hides_spacing_says_its_parts_are_not_all_shown() {
    let dir = holding(&[("work.txt", &lines(&[])), ("spaces.txt", "a b\n"), ("plain.txt", "old\n")]);
    let root = dir.path();
    write(root, &[("work.txt", &lines(&[(3, "line  3"), (17, "new")])), ("spaces.txt", "a  b\n"), ("plain.txt", "new\n")]);
    for group in ["unstaged", "staged"] {
        for (name, all, parts) in [("work.txt", false, 2), ("spaces.txt", false, 1), ("plain.txt", true, 1)] {
            let (hiding, full) = (opened(root, group, name, "1"), opened(root, group, name, "0"));
            assert_eq!(hiding["hunksShown"], all, "{group} {name} {hiding}");
            assert_eq!(full["hunksShown"], true, "{group} {name}");
            assert_eq!(full["hunks"].as_array().unwrap().len(), parts, "{group} {name}");
        }
        git(root, &["add", "-A"]);
    }
}

fn act(root: &Path, mut body: Value) -> ProjectsResult<Value> {
    body["statusToken"] = status(root).unwrap()["statusToken"].clone();
    mutate_changes(root, &body)
}
fn said(root: &Path, args: &[&str]) -> String {
    String::from_utf8(plain(root, args).stdout).unwrap()
}
fn part(root: &Path, action: &str, group: &str, path: &str, index: usize) -> ProjectsResult<Value> {
    let hunk = opened(root, group, path, "0")["hunks"][index]["header"].clone();
    act(root, json!({"action":action,"path":path,"group":group,"hunkIndex":index,"hunkHeader":hunk,"confirm":true}))
}
/// The files of the last commit, as someone who clones the repository gets them.
fn cloned(root: &Path) -> BTreeMap<String, String> {
    let dir = tempfile::tempdir().unwrap();
    git(dir.path(), &["clone", "-q", root.to_str().unwrap(), "copy"]);
    let copy = dir.path().join("copy");
    said(&copy, &["ls-files"]).lines().map(|name| (name.to_owned(), std::fs::read_to_string(copy.join(name)).unwrap())).collect()
}
fn map(files: &[(&str, &str)]) -> BTreeMap<String, String> {
    files.iter().map(|(name, text)| (name.to_string(), text.to_string())).collect()
}

fn tick(root: &Path, paths: &[&str]) -> ProjectsResult<Value> {
    act(root, json!({"action":"commit","message":"ticked","paths":paths}))
}
#[cfg(target_os = "linux")]
fn legacy_repository(name: &[u8]) -> tempfile::TempDir {
    use std::os::unix::ffi::OsStrExt;
    let dir = holding(&[("a.txt", "a\n")]);
    let root = dir.path();
    let path = root.join(std::ffi::OsStr::from_bytes(name));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "legacy\n").unwrap();
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "legacy"]);
    assert_eq!(said(root, &["status", "--porcelain"]), "");
    dir
}

#[cfg(target_os = "linux")]
fn new_file_beside_a_legacy_index_name(commit: bool) {
    let dir = legacy_repository(b"r\xe9sum\xe9.txt");
    let root = dir.path();
    let head = said(root, &["rev-parse", "HEAD"]);
    let others = || {
        let listing = plain(root, &["ls-files", "-s", "-z", "--", ".", ":(exclude)new.txt"]);
        assert!(listing.status.success());
        assert!(listing.stdout.ends_with(b"\tr\xe9sum\xe9.txt\0"));
        listing.stdout
    };
    let before = others();
    write(root, &[("new.txt", "new\n")]);
    if commit {
        let result = tick(root, &["new.txt"]).unwrap();
        assert_eq!(result["commit"]["committedPaths"], json!(["new.txt"]));
        assert_eq!(said(root, &["diff", "--name-only", head.trim(), "HEAD"]), "new.txt\n");
        assert_eq!(said(root, &["show", "HEAD:new.txt"]), "new\n");
        assert_eq!(said(root, &["status", "--porcelain"]), "");
    } else {
        act(root, json!({"action":"stage","paths":["new.txt"]})).unwrap();
        assert_eq!(said(root, &["rev-parse", "HEAD"]), head);
        assert_eq!(said(root, &["diff", "--cached", "--name-only"]), "new.txt\n");
    }
    assert_eq!(said(root, &["show", ":new.txt"]), "new\n");
    assert_eq!(others(), before);
}

#[cfg(target_os = "linux")]
#[test]
fn stage_new_file_beside_a_legacy_index_name() {
    new_file_beside_a_legacy_index_name(false);
}

#[cfg(target_os = "linux")]
#[test]
fn commit_new_file_beside_a_legacy_index_name() {
    new_file_beside_a_legacy_index_name(true);
}

#[test]
fn legacy_index_child_still_blocks_a_file_replacement() {
    let dir = holding(&[("a.txt", "a\n")]);
    let root = dir.path();
    // Feed the raw name to Git, without requiring the OS to create it.
    let blob = said(root, &["rev-parse", "HEAD:a.txt"]);
    let mut entry = format!("100644 {}\t", blob.trim()).into_bytes();
    entry.extend_from_slice(b"plan/archive/\xe9.txt\0");
    super::execute(root, &["update-index", "-z", "--index-info"], Some(&entry), false).unwrap();
    // Simulate an unchanged child omitted by porcelain. Only the index names it.
    let index = || plain(root, &["ls-files", "-s", "-z"]).stdout;
    let before = index();
    assert!(before.ends_with(b"\tplan/archive/\xe9.txt\0"));
    for commit in [false, true] {
        let visible = json!({"untracked":[{"path":"plan"}]});
        let err = super::check_scope(root, &visible, b"plan\0", commit).unwrap_err();
        assert_eq!(err.code, "selection_path_overlap");
        let adjacent = json!({"untracked":[{"path":"pla"}]});
        super::check_scope(root, &adjacent, b"pla\0", commit).unwrap();
    }
    assert_eq!(index(), before);
}

/// A refused commit leaves the history, the index and the files as they were.
fn refused(root: &Path, paths: &[&str], named: &str) {
    let all = || (said(root, &["rev-parse", "HEAD"]), said(root, &["ls-files", "-s"]), said(root, &["status", "--porcelain", "--ignored"]));
    let before = all();
    let refusal = tick(root, paths).expect_err("the commit was made");
    assert_eq!(refusal.code, "removed_file_on_disk");
    assert!(refusal.message.ends_with(named), "{}", refusal.message);
    assert_eq!(all(), before);
}

#[test]
fn a_ticked_rename_never_takes_the_old_file_back_from_the_disk() {
    for again in ["not chosen\n", "original\n"] {
        let dir = holding(&[("a.txt", "original\n")]);
        let root = dir.path();
        git(root, &["mv", "a.txt", "b.txt"]);
        write(root, &[("a.txt", again)]);
        refused(root, &["b.txt"], "a.txt");
        // With no ticks, what is staged is the whole commit.
        act(root, json!({"action":"commit","message":"staged"})).unwrap();
        assert_eq!(cloned(root), map(&[("b.txt", "original\n")]));
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), again);
    }
}

#[test]
fn both_ticked_files_of_a_rename_are_committed_as_they_are() {
    for again in ["chosen\n", "original\n"] {
        let dir = holding(&[("a.txt", "original\n")]);
        let root = dir.path();
        git(root, &["mv", "a.txt", "b.txt"]);
        write(root, &[("a.txt", again)]);
        tick(root, &["a.txt", "b.txt"]).unwrap();
        assert_eq!(cloned(root), map(&[("a.txt", again), ("b.txt", "original\n")]));
        assert_eq!(said(root, &["status", "--porcelain"]), "");
    }
}

#[test]
fn a_ticked_removal_never_commits_the_ignored_file_still_on_disk() {
    let dir = holding(&[(".env", "KEY=old\n"), ("keep.txt", "keep\n")]);
    let root = dir.path();
    git(root, &["rm", "-q", "--cached", ".env"]);
    write(root, &[(".git/info/exclude", ".env\n"), (".env", "KEY=secret\n")]);
    refused(root, &[".env"], ".env");
    act(root, json!({"action":"commit","message":"staged"})).unwrap();
    assert_eq!(cloned(root), map(&[("keep.txt", "keep\n")]));
    assert_eq!(std::fs::read_to_string(root.join(".env")).unwrap(), "KEY=secret\n");
}

#[test]
fn a_ticked_copy_leaves_the_edits_of_its_source_out() {
    let text = lines(&[]);
    let dir = holding(&[("a.txt", &text)]);
    let root = dir.path();
    git(root, &["config", "status.renames", "copies"]);
    write(root, &[("b.txt", &text), ("a.txt", &lines(&[(3, "not ticked")]))]);
    git(root, &["add", "-A"]);
    assert_eq!(status(root).unwrap()["staged"][1]["indexStatus"], "C");
    tick(root, &["b.txt"]).unwrap();
    assert_eq!(cloned(root), map(&[("a.txt", &text), ("b.txt", &text)]));
    assert_eq!(said(root, &["status", "--porcelain"]), "M  a.txt\n");
}

#[test]
fn a_ticked_rename_is_committed_when_the_old_file_is_gone() {
    let dir = holding(&[("a.txt", "original\n"), ("c.txt", "one\n")]);
    let root = dir.path();
    git(root, &["mv", "a.txt", "b.txt"]);
    write(root, &[("c.txt", "two\n")]);
    tick(root, &["b.txt"]).unwrap();
    assert_eq!(cloned(root), map(&[("b.txt", "original\n"), ("c.txt", "one\n")]));
}

#[test]
fn a_rename_without_edits_has_no_text_part_to_unstage() {
    let dir = holding(&[("a.txt", &lines(&[]))]);
    let root = dir.path();
    git(root, &["mv", "a.txt", "b.txt"]);
    let before = said(root, &["ls-files", "-s"]);
    let shown = opened(root, "staged", "b.txt", "0");
    assert_eq!(shown["hunks"], json!([]));
    let error = act(root, json!({
        "action":"unstage-hunk", "path":"b.txt", "group":"staged", "confirm":true,
        "hunkIndex":0, "hunkHeader":"@@ -0,0 +1,20 @@"
    })).expect_err("a stale new-file part is not available on a rename");
    assert_eq!(error.code, "hunk_unavailable");
    assert_eq!(said(root, &["ls-files", "-s"]), before);
    assert_eq!(std::fs::read_to_string(root.join("b.txt")).unwrap(), lines(&[]));
    git(root, &["commit", "-qm", "rename"]);
    assert_eq!(cloned(root), map(&[("b.txt", &lines(&[]))]));
}

#[test]
fn unstaging_one_text_part_keeps_the_rename_and_the_other_part_in_the_commit() {
    let original = lines(&[]);
    let edited = lines(&[(2, "first edit"), (17, "second edit")]);
    let wanted = lines(&[(17, "second edit")]);
    for (from, to) in [("a.txt", "b.txt"), ("one two.txt", "încă unul.txt")] {
        let dir = holding(&[(from, &original)]);
        let root = dir.path();
        git(root, &["mv", "--", from, to]);
        write(root, &[(to, &edited)]);
        git(root, &["add", "--", to]);
        let shown = opened(root, "staged", to, "0");
        assert_eq!(shown["hunks"].as_array().unwrap().len(), 2, "{shown}");
        part(root, "unstage-hunk", "staged", to, 0).unwrap();
        assert_eq!(said(root, &["ls-files", "-z"]), format!("{to}\0"));
        assert_eq!(said(root, &["show", &format!(":{to}")]), wanted);
        assert_eq!(std::fs::read_to_string(root.join(to)).unwrap(), edited);
        git(root, &["commit", "-qm", "rename with the other edit"]);
        let fresh = tempfile::tempdir().unwrap();
        git(fresh.path(), &["clone", "-q", root.to_str().unwrap(), "copy"]);
        let copy = fresh.path().join("copy");
        assert_eq!(said(&copy, &["ls-files", "-z"]), format!("{to}\0"));
        assert_eq!(std::fs::read_to_string(copy.join(to)).unwrap(), wanted);
        assert!(!copy.join(from).exists());
    }
}

#[test]
fn a_ticked_case_only_rename_never_commits_an_unrelated_change() {
    let dir = holding(&[("note.txt", "original\n"), ("other.txt", "one\n")]);
    let root = dir.path();
    git(root, &["mv", "note.txt", "temporary.txt"]);
    git(root, &["mv", "temporary.txt", "Note.txt"]);
    write(root, &[("other.txt", "two\n")]);
    git(root, &["add", "--", "other.txt"]);
    tick(root, &["Note.txt"]).unwrap();
    assert_eq!(cloned(root), map(&[("Note.txt", "original\n"), ("other.txt", "one\n")]));
    assert_eq!(said(root, &["show", ":other.txt"]), "two\n");
    assert_eq!(std::fs::read_to_string(root.join("other.txt")).unwrap(), "two\n");
}

#[test]
fn a_ticked_case_only_rename_keeps_a_new_file_under_the_old_name_out() {
    let dir = holding(&[("note.txt", "original\n"), ("other.txt", "one\n")]);
    let root = dir.path();
    git(root, &["mv", "note.txt", "temp.txt"]);
    git(root, &["mv", "temp.txt", "Note.txt"]);
    // When the disk distinguishes the spellings, the old one may be a
    // different file. On a folding disk a write edits the renamed file.
    let separate = !root.join("note.txt").exists();
    write(root, &[("note.txt", "not selected\n")]);
    let old = said(root, &["rev-parse", "HEAD"]);
    let before = said(root, &["ls-files", "-s"]);
    let refusal = tick(root, &["Note.txt"]).expect_err("must keep the newer edit");
    assert_eq!(refusal.code, if separate { "removed_file_on_disk" } else { "selection_ambiguous" });
    assert_eq!(said(root, &["rev-parse", "HEAD"]), old);
    assert_eq!(said(root, &["ls-files", "-s"]), before);
    assert_eq!(std::fs::read_to_string(root.join("note.txt")).unwrap(), "not selected\n");
}

#[test]
fn a_case_only_rename_leaves_an_unfinished_merge_alone() {
    let dir = holding(&[("note.txt", "original\n")]);
    let root = dir.path();
    git(root, &["mv", "note.txt", "temp.txt"]);
    git(root, &["mv", "temp.txt", "Note.txt"]);
    let old = said(root, &["rev-parse", "HEAD"]);
    write(root, &[(".git/MERGE_HEAD", &old)]);
    let before = said(root, &["ls-files", "-s"]);
    assert!(tick(root, &["Note.txt"]).is_err());
    assert_eq!(said(root, &["rev-parse", "HEAD"]), old);
    assert_eq!(said(root, &["ls-files", "-s"]), before);
    assert_eq!(std::fs::read_to_string(root.join(".git/MERGE_HEAD")).unwrap(), old);
}

/// A file replacing a directory must not take its unticked children into
/// the index or into HEAD, even when one has a third, index-only version.
fn file_in_place_of_folder(action: &str, staged: bool, collision: bool, first: bool) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("work");
    std::fs::create_dir_all(root.join("plan")).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["config", "user.name", "test"]);
    git(&root, &["config", "user.email", "test@example.invalid"]);
    write(&root, &[("plan/notes.txt", "original"), ("plan/other.txt", "second")]);
    git(&root, &["add", "plan"]);
    if !first {
        git(&root, &["commit", "-qm", "start"]);
    }
    if staged {
        write(&root, &[("plan/notes.txt", "index only")]);
        git(&root, &["add", "plan/notes.txt"]);
        write(&root, &[("plan/notes.txt", "work only")]);
    }
    let saved = dir.path().join("saved");
    std::fs::rename(root.join("plan"), &saved).unwrap();
    let pick = if collision { "plan" } else { "plans" };
    write(&root, &[(pick, "replacement")]);
    let snapshot = || (said(&root, &["rev-parse", "--verify", "HEAD"]), said(&root, &["ls-files", "-s"]));
    let before = snapshot();
    let result = if action == "commit" {
        tick(&root, &[pick])
    } else {
        act(&root, json!({"action":action,"paths":[pick]}))
    };
    let after = snapshot();
    assert_eq!(std::fs::read(root.join(pick)).unwrap(), b"replacement");
    assert_eq!(std::fs::read(saved.join("other.txt")).unwrap(), b"second");
    assert_eq!(std::fs::read_to_string(saved.join("notes.txt")).unwrap(), if staged { "work only" } else { "original" });
    if collision {
        assert_eq!(before, after, "{action}, unexpected result {result:?}");
        assert_eq!(result.unwrap_err().code, "selection_path_overlap");
    } else {
        result.unwrap();
        assert_eq!(said(&root, &["show", ":plan/notes.txt"]), "index only");
        assert_eq!(said(&root, &["show", ":plan/other.txt"]), "second");
        if action == "commit" {
            assert_ne!(before.0, after.0);
            assert_eq!(said(&root, &["diff", "--name-only", "HEAD^", "HEAD"]).trim(), pick);
        } else {
            assert_eq!(before.0, after.0);
            assert_eq!(said(&root, &["show", ":plans"]), "replacement");
        }
    }
}

#[test]
fn a_new_file_cannot_commit_unticked_deletions() {
    file_in_place_of_folder("commit", false, true, false);
}
#[test]
fn a_new_file_cannot_commit_over_a_staged_child() {
    file_in_place_of_folder("commit", true, true, false);
}
#[test]
fn staging_a_new_file_preserves_the_index_of_a_folder_it_replaces() {
    file_in_place_of_folder("stage", false, true, false);
    file_in_place_of_folder("stage", true, true, false);
}
#[test]
fn an_unborn_branch_preserves_the_first_staged_folder() {
    file_in_place_of_folder("stage", true, true, true);
    file_in_place_of_folder("commit", true, true, true);
}
#[test]
fn a_similar_name_is_not_a_directory_boundary() {
    file_in_place_of_folder("commit", true, false, false);
    file_in_place_of_folder("stage", true, false, false);
}

fn folder_in_place_of_file(action: &str, chosen: &str) {
    let dir = holding(&[("old plan", "start")]);
    let root = dir.path();
    std::fs::rename(root.join("old plan"), root.join("saved")).unwrap();
    std::fs::create_dir(root.join("old plan")).unwrap();
    write(root, &[("old plan/unselected.txt", "new")]);
    if action == "unstage" {
        git(root, &["add", "-A", "--", "old plan"]);
    }
    let snapshot = || (said(root, &["rev-parse", "HEAD"]), said(root, &["ls-files", "-s"]));
    let before = snapshot();
    let result = act(root, json!({"action":action, "message":"partial", "paths":[chosen]}));
    assert_eq!(snapshot(), before, "{action}, unexpected result {result:?}");
    assert_eq!(std::fs::read(root.join("saved")).unwrap(), b"start");
    assert_eq!(std::fs::read(root.join("old plan/unselected.txt")).unwrap(), b"new");
    assert_eq!(result.unwrap_err().code, "selection_path_overlap");
}
#[test]
fn staging_a_missing_file_never_stages_a_new_directory() {
    folder_in_place_of_file("stage", "old plan");
}
#[test]
fn unstaging_a_missing_file_keeps_its_new_children() {
    folder_in_place_of_file("unstage", "old plan");
}
#[test]
fn a_child_cannot_replace_its_unticked_parent() {
    folder_in_place_of_file("stage", "old plan/unselected.txt");
    folder_in_place_of_file("unstage", "old plan/unselected.txt");
    folder_in_place_of_file("commit", "old plan/unselected.txt");
}
#[test]
fn the_whole_file_to_folder_change_can_be_staged_and_unstaged() {
    let dir = holding(&[("old plan", "start")]);
    let root = dir.path();
    std::fs::rename(root.join("old plan"), root.join("saved")).unwrap();
    std::fs::create_dir(root.join("old plan")).unwrap();
    write(root, &[("old plan/item", "chosen")]);
    let before = said(root, &["ls-files", "-s"]);
    let paths = ["old plan", "old plan/item"];
    act(root, json!({"action":"stage","paths":paths})).unwrap();
    assert_eq!(said(root, &["ls-files"]).trim(), "old plan/item");
    act(root, json!({"action":"unstage","paths":paths})).unwrap();
    assert_eq!(said(root, &["ls-files", "-s"]), before);
    assert_eq!(std::fs::read(root.join("old plan/item")).unwrap(), b"chosen");
}
