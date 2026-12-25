//! A replacement in the project: what the preview said is what is written, and its undo
//! brings back the exact files, never over an edit the person was not shown.
use codevalanche_projects::{fs as project_fs, search, snapshots, ProjectsContext, ProjectsError};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

const FILES: [&str; 2] = ["a.txt", "b.txt"];

struct Project {
    _dir: tempfile::TempDir,
    ctx: ProjectsContext,
    manifest: Value,
    root: PathBuf,
}

struct Replaced {
    project: Project,
    undo: Value,
}

/// Two files that start with "red".
fn project(texts: [&str; 2]) -> Project {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-23T12:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    project_fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    for (name, text) in FILES.iter().zip(texts) {
        std::fs::write(root.join(name), text).unwrap();
    }
    Project { _dir: dir, ctx, manifest, root }
}

impl Project {
    fn read(&self) -> [String; 2] {
        FILES.map(|name| std::fs::read_to_string(self.root.join(name)).unwrap())
    }
    fn write(&self, name: &str, text: &str) {
        std::fs::write(self.root.join(name), text).unwrap();
    }
    fn post(&self, body: &Value) -> Result<Value, ProjectsError> {
        search::handle(&self.ctx, &self.manifest, "POST", "", &BTreeMap::new(), body)
    }
    /// Previews "red" to `new` in both files, then applies the preview.
    fn replace(&self, new: &str) -> Result<Value, ProjectsError> {
        let selections = FILES.iter().zip(self.read()).map(|(name, text)| {
            let at = text.find("red").unwrap();
            json!({"path":name,"preimageSha256":snapshots::sha256(text),"byteStart":at,"byteEnd":at+3,"startOffset":0,"endOffset":3,"matchText":"red"})
        }).collect::<Vec<_>>();
        let mut body = json!({"action":"plan","query":"red","replacement":new,"selections":selections,"dirtyPaths":[]});
        let plan = self.post(&body).unwrap();
        assert_eq!(plan["plan"]["refusals"], json!([]));
        body["action"] = json!("apply");
        body["expectedPlanSha256"] = plan["plan"]["planSha256"].clone();
        self.post(&body)
    }
}

/// "red" became "blue" in both files.
fn replaced() -> Replaced {
    let project = project(["red\none\n"; 2]);
    let applied = project.replace("blue").unwrap();
    let undo = undo_of(&applied["result"]);
    Replaced { project, undo }
}

fn undo_of(result: &Value) -> Value {
    json!({"action":"undo","undoSnapshotId":result["undoSnapshotId"],"acknowledgeExternalChanges":false})
}

impl Replaced {
    /// Refused, with nothing written; the answer becomes what the person confirms next.
    fn refused(&mut self, paths: &[&str]) {
        let before = self.project.read();
        let error: ProjectsError = search::undo(&self.project.ctx, &self.project.manifest, &self.undo).unwrap_err();
        assert_eq!((error.status, error.code.as_str()), (409, "undo_stale"));
        let details = error.details.unwrap();
        assert_eq!(details["divergedPaths"], json!(paths));
        assert_eq!(self.project.read(), before);
        self.undo["acknowledgeExternalChanges"] = json!(true);
        self.undo["reviewedStateSha256"] = details["reviewedStateSha256"].clone();
    }
    fn undone(&self) {
        let done = self.project.post(&self.undo).unwrap();
        assert_eq!(done["result"]["restoredPaths"], json!(FILES));
        assert_eq!(self.project.read(), ["red\none\n", "red\none\n"]);
    }
}

#[test]
fn a_confirmed_undo_does_not_overwrite_a_file_edited_after_the_warning() {
    let mut run = replaced();
    run.project.write("a.txt", "first edit\n");
    run.refused(&["a.txt"]);
    run.project.write("b.txt", "an edit the warning did not name\n");
    run.refused(&["a.txt", "b.txt"]);
    run.undone();
}

#[test]
fn a_confirmed_undo_does_not_overwrite_a_second_edit_of_the_same_file() {
    let mut run = replaced();
    run.project.write("a.txt", "first edit\n");
    run.refused(&["a.txt"]);
    run.project.write("a.txt", "second edit\n");
    run.refused(&["a.txt"]);
    run.undone();
}

#[test]
fn a_yes_without_the_state_it_was_given_for_is_asked_again() {
    let mut run = replaced();
    run.project.write("a.txt", "edit\n");
    run.undo["acknowledgeExternalChanges"] = json!(true);
    run.refused(&["a.txt"]);
    run.undone();
    // The same confirmation, sent twice: the files are no longer the ones it covers.
    run.refused(&FILES);
}

#[test]
fn an_undo_without_later_edits_needs_no_yes() {
    replaced().undone();
}

#[test]
fn the_edits_a_confirmed_undo_discards_can_be_restored() {
    let mut run = replaced();
    run.project.write("a.txt", "edit worth keeping\n");
    run.refused(&["a.txt"]);
    run.undone();
    let index = snapshots::read_index(&run.project.ctx, &run.project.manifest).unwrap();
    let kept = index["snapshots"].as_array().unwrap().iter().find(|point| {
        let detail = snapshots::read_detail(&run.project.ctx, &run.project.manifest, point["id"].as_str().unwrap(), true).unwrap();
        detail["files"][0]["content"] == "edit worth keeping\n"
    });
    assert_eq!(kept.expect("the discarded edit is in the history")["changedPaths"], json!(["a.txt"]));
}

#[test]
fn a_replacement_changes_only_the_found_text_and_its_undo_returns_the_exact_files() {
    for [a, b] in [
        ["red\none\n", "red\r\none\ntwo\r\n"],
        ["red\none\r\ntwo\n", "\u{feff}red\r\none\ntwo"],
        ["one\rred\r\n", "one\r\nred\r\n"],
    ] {
        // "\n" in the new text goes in as it was previewed, also between Windows line ends.
        for new in ["blue", "blue\nmore"] {
            let project = project([a, b]);
            let applied = project.replace(new).unwrap();
            assert_eq!(project.read(), [a, b].map(|text| text.replace("red", new)));
            project.post(&undo_of(&applied["result"])).unwrap();
            assert_eq!(project.read(), [a, b]);
        }
    }
}

#[test]
fn a_confirmed_undo_returns_the_line_ends_the_file_had() {
    let mut run = replaced();
    run.project.write("a.txt", "first edit\r\n");
    run.refused(&["a.txt"]);
    run.undone();
}

/// The files are replaced, then the project's own records fail.
#[test]
fn a_failure_after_the_files_changed_still_gives_the_undo() {
    let project = project(["red\none\n", "red\r\none\n"]);
    let activity = project.root.join(".creator/activity.json");
    std::fs::write(&activity, "{ torn").unwrap();
    let error = project.replace("blue").unwrap_err();
    assert_eq!(project.read(), ["blue\none\n", "blue\r\none\n"], "the files are changed");
    let result = &error.details.expect("the answer says what was written")["result"];
    assert_eq!(result["changedPaths"], json!(FILES));
    std::fs::remove_file(&activity).unwrap();
    project.post(&undo_of(result)).unwrap();
    assert_eq!(project.read(), ["red\none\n", "red\r\none\n"]);
}

#[test]
fn a_replacement_refused_before_writing_offers_no_undo() {
    let project = project(["red\none\n"; 2]);
    let same = project.replace("red").unwrap_err();
    assert_eq!((same.code.as_str(), same.details), ("empty_replacement_set", None));
    assert_eq!(project.read(), ["red\none\n"; 2]);
}
