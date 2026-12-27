//! Many editors save by writing a new file over the old one. The file on disk then looks newly
//! created, but its path was taken all along: rejecting the change must never remove it.
use codevalanche_projects::{
    ProjectsContext, ProjectsResult, compare, files, files::tree::hash, fs as project_fs, snapshots,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::SystemTime,
};

const OLD: &str = "one\ntwo\n";

struct Project {
    _temp: tempfile::TempDir,
    ctx: ProjectsContext,
    m: Value,
    root: PathBuf,
    base: String,
}

/// A folder the person already had, opened as a project, with one file saved in the editor.
fn project() -> Project {
    let temp = tempfile::tempdir().unwrap();
    let mut ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: now(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let m = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    project_fs::write_json(&root.join(".creator/workspace.json"), &m).unwrap();
    std::fs::write(root.join("old.txt"), OLD).unwrap();
    ctx.now = later(temp.path());
    let mut p = Project {
        _temp: temp,
        ctx,
        m,
        root,
        base: String::new(),
    };
    p.save("notes.txt", "mine\n", "absent");
    let index = snapshots::read_index(&p.ctx, &p.m).unwrap();
    p.base = index["snapshots"].as_array().unwrap().last().unwrap()["id"]
        .as_str()
        .unwrap()
        .into();
    p.ctx.now = later(p._temp.path());
    p
}
fn now() -> String {
    stamp(SystemTime::now())
}
fn stamp(at: SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(at).to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
/// Now, once the clock of the disk has moved on: what was written before this call is older, and
/// what is written after it is newer than every time given out before.
fn later(outside: &Path) -> String {
    let (start, probe) = (now(), outside.join("clock"));
    loop {
        std::fs::write(&probe, "tick").unwrap();
        if stamp(std::fs::metadata(&probe).unwrap().modified().unwrap()) > start {
            return now();
        }
        std::thread::yield_now();
    }
}

impl Project {
    fn save(&self, path: &str, text: &str, previous: &str) {
        files::handle(
            &self.ctx,
            &self.m,
            "PUT",
            "files",
            &BTreeMap::new(),
            &json!({"path":path,"content":text,"expectedPreviousContentSha256":previous}),
        )
        .unwrap();
    }
    fn operation(&self, body: Value) {
        files::handle(
            &self.ctx,
            &self.m,
            "POST",
            "files/operation",
            &BTreeMap::new(),
            &body,
        )
        .unwrap();
    }
    /// The way many editors save: a new file takes the place of the old one.
    fn replace(&self, path: &str, text: &str) {
        let stage = self.root.join("stage.tmp");
        std::fs::write(&stage, text).unwrap();
        std::fs::rename(stage, self.root.join(path)).unwrap();
        assert_eq!(std::fs::read_to_string(self.root.join(path)).unwrap(), text);
    }
    fn listed(&self, path: &str) -> Option<Value> {
        let query = BTreeMap::from([
            ("snapshotId".into(), self.base.clone()),
            ("ignoreWhitespace".into(), "0".into()),
        ]);
        let report =
            compare::handle(&self.ctx, &self.m, "GET", "compare", &query, &Value::Null).unwrap();
        report["compare"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["path"] == path)
            .cloned()
    }
    /// What "Revert" asks for, built by hand so that no screen can stand in for the refusal.
    fn reject(&self, path: &str) -> ProjectsResult<Value> {
        let text = std::fs::read_to_string(self.root.join(path)).unwrap();
        let diff = compare::file_diff(path, None, Some(&text), false);
        compare::proposal(
            &self.ctx,
            &self.m,
            &json!({
                "conversationId":"default","runId":"run-1","snapshotId":self.base,"path":path,
                "diffSha256":diff["diffSha256"],
                "choices":[{"hunkId":diff["hunks"][0]["id"],"decision":"rejected"}],
            }),
        )
    }
    fn never_removed(&self, path: &str) {
        let row = self.listed(path).expect("the file is listed");
        assert_eq!(
            (&row["status"], &row["baselineUnknown"]),
            (&json!("added"), &json!(true)),
            "{row}"
        );
        assert_eq!(
            self.reject(path).unwrap_err().code,
            "selective_apply_refused",
            "{path}"
        );
    }
}

#[test]
fn a_file_an_editor_saved_by_replacing_it_is_never_removed() {
    let p = project();
    p.replace("old.txt", "one\n");
    p.never_removed("old.txt");
}

#[test]
fn a_file_the_app_itself_edited_is_never_removed() {
    let p = project();
    p.save("old.txt", "one\n", &hash(OLD.as_bytes()));
    p.never_removed("old.txt");
}

#[test]
fn a_file_changed_where_it_stands_is_never_removed() {
    let p = project();
    std::fs::write(p.root.join("old.txt"), "one\n").unwrap();
    assert_eq!(
        p.reject("old.txt").unwrap_err().code,
        "selective_apply_refused"
    );
}

/// Its only text is now under the new name.
#[test]
fn a_renamed_file_whose_text_was_never_kept_is_never_removed() {
    let p = project();
    p.operation(json!({"operation":"rename","path":"old.txt","targetPath":"moved.txt"}));
    p.never_removed("moved.txt");
}

/// "Captured ..." records keep a text aside. They list the file as created though it was there.
#[test]
fn a_text_only_kept_aside_does_not_prove_that_the_file_is_new() {
    for (source, summary) in [
        (
            "file_operation",
            "Captured file state before search and replace run cwsr_1.",
        ),
        (
            "file_operation",
            "Captured later edits before undoing search and replace run cwsr_1.",
        ),
        ("snapshot_restore", "Captured state before undo."),
    ] {
        let p = project();
        snapshots::record(
            &p.ctx,
            &p.m,
            source,
            "user",
            summary,
            vec![snapshots::snapshot_file("old.txt", None, Some(OLD))],
            None,
        )
        .unwrap();
        p.replace("old.txt", "one\n");
        p.never_removed("old.txt");
    }
}

#[test]
fn a_file_the_app_created_can_still_be_removed() {
    let p = project();
    p.save("new.txt", "fresh\n", "absent");
    let row = p.listed("new.txt").unwrap();
    assert_eq!(
        (&row["status"], &row["baselineUnknown"]),
        (&json!("added"), &Value::Null),
        "{row}"
    );
    assert_eq!(p.reject("new.txt").unwrap()["action"], "delete");
    // Its text is in the history, so moving it loses nothing.
    p.operation(json!({"operation":"rename","path":"notes.txt","targetPath":"moved.txt"}));
    assert_eq!(p.reject("moved.txt").unwrap()["action"], "delete");
}

#[test]
fn a_file_whose_older_text_is_known_goes_back_to_it() {
    let p = project();
    p.replace("notes.txt", "yours\n");
    let row = p.listed("notes.txt").unwrap();
    assert_eq!(row["status"], "modified");
    let answer = compare::proposal(
        &p.ctx,
        &p.m,
        &json!({
            "runId":"run-1","snapshotId":p.base,"path":"notes.txt","diffSha256":row["diffSha256"],
            "choices":[{"hunkId":row["hunks"][0]["id"],"decision":"rejected"}],
        }),
    )
    .unwrap();
    assert_eq!(
        (&answer["action"], &answer["content"]),
        (&json!("write"), &json!("mine\n"))
    );
}

#[test]
fn an_old_file_renamed_to_a_name_the_app_once_created_is_never_removed() {
    // The app creates a.txt and removes it; the old file then takes that name.
    let p = project();
    p.save("a.txt", "new\n", "absent");
    p.operation(json!({"operation":"delete","path":"a.txt"}));
    p.operation(json!({"operation":"rename","path":"old.txt","targetPath":"a.txt"}));
    p.never_removed("a.txt");
}

#[test]
fn an_old_file_moved_outside_onto_a_name_the_app_created_is_never_removed() {
    let p = project();
    p.save("a.txt", "new\n", "absent");
    std::fs::rename(p.root.join("old.txt"), p.root.join("a.txt")).unwrap();
    // It keeps the date it was made, so the list may leave it out as older than that version.
    if p.listed("a.txt").is_some() {
        p.never_removed("a.txt");
    }
    assert_eq!(
        p.reject("a.txt").unwrap_err().code,
        "selective_apply_refused"
    );
}

#[test]
fn a_created_file_the_person_rewrote_outside_is_never_removed() {
    // The new words are only on disk: no record keeps them.
    let p = project();
    p.save("a.txt", "new\n", "absent");
    p.replace("a.txt", "my own long work\n");
    p.never_removed("a.txt");
}

#[test]
fn words_from_outside_stay_unexplained_after_the_app_touches_the_file() {
    // Renamed in the app, then edited in the app: neither makes the older file new.
    let p = project();
    p.save("a.txt", "new\n", "absent");
    std::fs::rename(p.root.join("old.txt"), p.root.join("a.txt")).unwrap();
    p.operation(json!({"operation":"rename","path":"a.txt","targetPath":"b.txt"}));
    p.never_removed("b.txt");
    let p = project();
    p.save("a.txt", "new\n", "absent");
    std::fs::rename(p.root.join("old.txt"), p.root.join("a.txt")).unwrap();
    p.save("a.txt", "one\n", &hash(OLD.as_bytes()));
    p.never_removed("a.txt");
}

#[test]
fn a_file_the_app_made_and_changed_or_made_again_can_still_be_removed() {
    let p = project();
    p.save("a.txt", "new\n", "absent");
    p.save("a.txt", "new\nmore\n", &hash(b"new\n"));
    assert_eq!(p.reject("a.txt").unwrap()["action"], "delete");
    p.operation(json!({"operation":"rename","path":"a.txt","targetPath":"b.txt"}));
    assert_eq!(p.reject("b.txt").unwrap()["action"], "delete");
    p.operation(json!({"operation":"delete","path":"b.txt"}));
    p.save("b.txt", "again\n", "absent");
    assert_eq!(p.reject("b.txt").unwrap()["action"], "delete");
}
