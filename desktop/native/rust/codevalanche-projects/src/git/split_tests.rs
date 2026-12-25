use super::private_tests::{git, plain, repository};
use super::{mutate_changes, status};
use serde_json::json;

#[test]
fn a_new_file_invalidates_the_review_before_any_index_write() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    repository(root);
    std::fs::write(root.join("note.txt"), "reviewed\n").unwrap();
    let seen = status(root).unwrap();
    let index = || plain(root, &["ls-files", "-s", "-z"]).stdout;
    let before = index();
    std::fs::create_dir(root.join("src")).unwrap();
    std::fs::write(root.join("src/new.txt"), "new\n").unwrap();
    let stale = json!({"action":"stage","paths":["note.txt"],"statusToken":seen["statusToken"]});
    assert_eq!(mutate_changes(root, &stale).unwrap_err().code, "status_stale");
    assert_eq!(index(), before);
    let current = status(root).unwrap();
    let stage = json!({"action":"stage","paths":["note.txt"],"statusToken":current["statusToken"]});
    mutate_changes(root, &stage).unwrap();
    assert_eq!(plain(root, &["diff", "--cached", "--name-only", "-z"]).stdout, b"note.txt\0");
    assert_eq!(std::fs::read(root.join("src/new.txt")).unwrap(), b"new\n");
    git(root, &["diff", "--quiet", "--", "note.txt"]);
}
