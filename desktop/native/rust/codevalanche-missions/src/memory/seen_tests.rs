use super::*;

const WS: &str = "cws_moved";

struct Moved {
    dir: tempfile::TempDir,
    root: PathBuf,
}

impl Moved {
    /// A project whose own folder keeps its memory, looked at once.
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("before");
        std::fs::create_dir_all(root.join(ROOT)).unwrap();
        let m = Moved { dir, root };
        for (name, text) in [("MEMORY.md", "# Project memory\n\n- the plan\n"), ("rules.md", "- Ask first\n"), ("decisions.md", "- SQLite\n"), ("design.md", "- quiet\n")] {
            m.write(name, text);
        }
        assert_eq!(m.look(), Value::Null, "the first look has nothing to compare");
        m
    }
    fn file(&self, name: &str) -> PathBuf {
        self.root.join(ROOT).join(name)
    }
    fn write(&self, name: &str, text: &str) {
        std::fs::write(self.file(name), text).unwrap();
    }
    fn data(&self) -> PathBuf {
        self.dir.path().join("data")
    }
    fn base(&self) -> PathBuf {
        super::super::base_for(&self.root, &self.data(), WS)
    }
    fn look(&self) -> Value {
        look_again(&self.data(), WS, &self.root, &self.base())
    }
    fn accept(&self, version: &Value) -> Value {
        accept(&self.data(), WS, &self.root, &self.base(), version.as_str().unwrap())
    }
    fn move_folder(&mut self) {
        let to = self.dir.path().join("after");
        std::fs::rename(&self.root, &to).unwrap();
        self.root = to;
    }
    fn record(&self) -> String {
        std::fs::read_to_string(record_path(&self.data(), WS)).unwrap()
    }
}

#[test]
fn a_moved_folder_says_all_was_found_until_the_owner_read_it() {
    let mut m = Moved::new();
    m.move_folder();
    let told = m.look();
    assert_eq!(told["moved"], "project");
    assert_eq!(told["found"], json!(["MEMORY.md", "rules.md", "decisions.md", "design.md"]));
    assert_eq!((&told["changed"], &told["unreadable"], &told["missing"]), (&json!([]), &json!([]), &json!([])));
    assert_eq!(m.look(), told, "looking again does not take it away");
    m.write("rules.md", "- Another rule, saved after the move\n");
    assert_eq!(m.look(), told, "what changes after the move is no difference of the move");
    assert_eq!(m.accept(&told["version"]), Value::Null);
    assert_eq!(m.look(), Value::Null);
}

#[test]
fn missing_and_different_files_stay_told_until_they_are_back_or_the_owner_goes_on() {
    let mut m = Moved::new();
    m.move_folder();
    std::fs::rename(m.file("decisions.md"), m.dir.path().join("kept.md")).unwrap();
    m.write("rules.md", "- Other words\n");
    m.write("design.md", "- quiet\r\n- a line added later\r\n");
    let told = m.look();
    assert_eq!(told["found"], json!(["MEMORY.md", "design.md"]), "added lines and Windows line endings lose nothing");
    assert_eq!((&told["changed"], &told["missing"]), (&json!(["rules.md"]), &json!(["decisions.md"])));
    assert_eq!(m.look(), told);
    // An older notice is not an answer to this one.
    assert_eq!(m.accept(&json!("another")), told);
    std::fs::rename(m.dir.path().join("kept.md"), m.file("decisions.md")).unwrap();
    let back = m.look();
    assert_eq!((&back["found"], &back["missing"]), (&json!(["MEMORY.md", "decisions.md", "design.md"]), &json!([])), "recognised when it comes back");
    m.accept(&back["version"]);
    assert_eq!(m.look(), Value::Null);
}

#[test]
fn a_new_folder_without_the_memory_misses_every_file_and_keeps_what_was_seen() {
    let mut m = Moved::new();
    let old = std::mem::replace(&mut m.root, m.dir.path().join("empty"));
    std::fs::create_dir_all(&m.root).unwrap();
    super::super::append_line(&m.base(), "agents-log.md", "- a turn").unwrap();
    let told = m.look();
    assert_eq!((&told["moved"], &told["found"]), (&json!("project"), &json!([])));
    assert_eq!((&told["changed"], &told["missing"]), (&json!(["MEMORY.md"]), &json!(["rules.md", "decisions.md", "design.md"])), "a new index is not the old one");
    // The right folder after all: everything remembered is found.
    m.root = old;
    assert_eq!(m.look()["missing"], json!(["agents-log.md"]), "only what was written meanwhile stayed behind");
}

#[test]
fn in_the_same_place_only_a_file_that_went_is_told() {
    let m = Moved::new();
    m.write("rules.md", "- Edited by hand\n");
    m.write("new.md", "x");
    assert_eq!(m.look(), Value::Null);
    std::fs::remove_file(m.file("decisions.md")).unwrap();
    let told = m.look();
    assert_eq!((&told["moved"], &told["found"], &told["missing"]), (&Value::Null, &json!([]), &json!(["decisions.md"])));
    m.write("decisions.md", "- written again\n");
    assert_eq!(m.look(), Value::Null, "there again: nothing to say");
    std::fs::remove_file(m.file("decisions.md")).unwrap();
    let told = m.look();
    m.accept(&told["version"]);
    assert_eq!(m.look(), Value::Null, "accepted: not told again");
    // Deleted in the app.
    std::fs::remove_file(m.file("new.md")).unwrap();
    assert_eq!(forget(&m.data(), WS, &m.root, &m.base(), "new.md"), Value::Null);
    assert_eq!(m.look(), Value::Null);
}

#[test]
fn what_cannot_be_read_is_never_called_missing() {
    let mut m = Moved::new();
    m.move_folder();
    std::fs::remove_file(m.file("rules.md")).unwrap();
    std::fs::create_dir(m.file("rules.md")).unwrap();
    let told = m.look();
    assert_eq!((&told["unreadable"], &told["missing"]), (&json!(["rules.md"]), &json!([])));
    let kept = m.record();
    m.root = m.dir.path().join("a disk that is not there");
    assert_eq!(m.look(), json!({"folderUnreadable": true}));
    assert_eq!(m.record(), kept, "what was seen stays as it was");
}

#[test]
fn a_memory_kept_by_the_app_is_told_when_its_project_moved_or_got_a_memory_of_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let (data, one, two) = (dir.path().join("data"), dir.path().join("one"), dir.path().join("two"));
    std::fs::create_dir_all(&one).unwrap();
    std::fs::create_dir_all(two.join(ROOT)).unwrap();
    let base = |root: &Path, owner| super::super::base_for_owner(root, &data, WS, owner);
    super::super::create_for_project(&base(&one, None)).unwrap();
    look_again(&data, WS, &one, &base(&one, None));
    // Another project's memory is in that folder: this one keeps its own, and none of the other's is named.
    std::fs::write(two.join(ROOT).join("other.md"), "x").unwrap();
    let told = look_again(&data, WS, &two, &base(&two, Some("the-older-project")));
    assert_eq!((&told["moved"], &told["found"], &told["missing"]), (&json!("project"), &json!(["MEMORY.md", "goal.md", "rules.md"]), &json!([])));
    accept(&data, WS, &two, &base(&two, Some("the-older-project")), told["version"].as_str().unwrap());
    // The older project is gone: the folder's memory is now this project's.
    let told = look_again(&data, WS, &two, &base(&two, None));
    assert_eq!((&told["moved"], &told["missing"]), (&json!("memory"), &json!(["MEMORY.md", "goal.md", "rules.md"])));
}

#[test]
fn the_record_holds_no_words_of_the_memory_and_one_not_understood_says_nothing() {
    let mut m = Moved::new();
    assert!(!m.record().contains("SQLite") && m.record().contains("decisions.md"), "{}", m.record());
    std::fs::write(record_path(&m.data(), WS), "{\"from\":\"later\"}").unwrap();
    m.move_folder();
    assert_eq!(m.look(), Value::Null);
}
