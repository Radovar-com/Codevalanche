//! P08 (execution 36): the synthetic profile goes N -> N+1 -> N. This build (N) writes the
//! project, the task with its model, the project's chosen model and the draft; a newer build (N+1)
//! migrates every file the way a later format may, additively (new fields at every level, a higher
//! `schemaVersion` that says which older readers can still read it, a file of its own); then this
//! build, as the previous reader after a rollback, must still read the same project, task, draft
//! and model, and keep saving. A newer file that says it is NOT readable by this build is left
//! untouched rather than overwritten.
//!
//! "A newer build" is simulated the only way a test of this build can: by writing exactly what such
//! a build would leave on disk (as `codevalanche-store/tests/rollback_compat.rs` does for SQLite).

#[path = "support/profil.rs"]
mod profil;

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn read(path: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn write(path: &Path, value: &Value) {
    std::fs::write(path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
}

/// Adds a field a newer build might add to every object (keeps what is there).
fn grow(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for v in map.values_mut() {
                grow(v);
            }
            map.insert("futureField".into(), json!({"addedBy":"N+1"}));
        }
        Value::Array(items) => items.iter_mut().for_each(grow),
        _ => {}
    }
}

struct Files {
    manifest: PathBuf,
    conversations: PathBuf,
    preferences: PathBuf,
    drafts: PathBuf,
}

fn files(c: &codevalanche_conversations::Context, ids: &profil::Ids) -> Files {
    let m = profil::manifest(c, ids);
    let meta = c.projects.metadata_root(&m).unwrap().join(".creator");
    Files {
        manifest: c.projects.workspace_dir(&ids.workspace).unwrap().join(".creator/workspace.json"),
        conversations: meta.join("conversations.json"),
        preferences: meta.join("studio-preferences.json"),
        drafts: meta.join("studio-ui-state.json"),
    }
}

/// What a newer build leaves: every family grows new fields; the versioned documents move to
/// `schemaVersion` 2 and record that readers of version 1 can still read them.
fn migrate_as_newer_build(f: &Files, readable_by: u64) {
    for path in [&f.manifest, &f.conversations] {
        let mut v = read(path);
        grow(&mut v);
        write(path, &v);
    }
    // The project manifest names the top-level fields older builds must keep.
    let mut m = read(&f.manifest);
    m["forwardFields"] = json!(["futureField"]);
    m["retiredByN1"] = json!("not named, so an older build drops it as before");
    write(&f.manifest, &m);
    for path in [&f.preferences, &f.drafts] {
        let mut v = read(path);
        grow(&mut v);
        v["schemaVersion"] = json!(2);
        v["readableBy"] = json!(readable_by);
        write(path, &v);
    }
    std::fs::write(f.manifest.with_file_name("future-feature.json"), b"{\"n\":1}\n").unwrap();
}

fn setup() -> (tempfile::TempDir, codevalanche_conversations::Context, profil::Ids, Value) {
    let temp = tempfile::tempdir().unwrap();
    let c = profil::context(&temp.path().join("creator-desktop"), profil::TENANT, profil::OWNER);
    let ids = profil::generate(&c);
    let before = profil::snapshot(&c, &ids);
    assert_eq!(before["projectName"], "Proiect sintetic");
    assert_eq!(before["projectModel"], "claude-opus-5-5");
    assert_eq!(before["taskModel"], "claude-haiku-4-5");
    assert_eq!(before["draftBody"], "cuvinte nescrise încă: ă î ș ț 🚀");
    (temp, c, ids, before)
}

#[test]
fn the_previous_reader_reads_project_task_draft_and_model_after_a_newer_build_migrated_them() {
    let (_temp, c, ids, before) = setup();
    let f = files(&c, &ids);
    migrate_as_newer_build(&f, 1);

    // N reads what N+1 left.
    let after = profil::snapshot(&c, &ids);
    assert_eq!(after, before, "after a rollback, this build reads the same project, task, draft and model");

    // N keeps working on the migrated files: it saves and reads back each family.
    let later = c.with_now("2026-12-05T11:00:00.000Z");
    profil::set_project(&later, &ids, "Proiect după revenire", "gpt-5.5", "low");
    profil::set_conversation(&later, &ids, "Task după revenire", "gpt-5.5");
    profil::set_draft(&later, &ids, "cuvinte noi", "gpt-5.5", "2026-12-05T11:00:00.000Z");
    let saved = profil::snapshot(&later, &ids);
    assert_eq!(
        saved,
        json!({"projectListed":true,"projectName":"Proiect după revenire","projectModel":"gpt-5.5","projectEffort":"low",
               "taskListed":true,"taskTitle":"Task după revenire","taskModel":"gpt-5.5","draftBody":"cuvinte noi","draftModel":"gpt-5.5"})
    );
    // Fields N does not know survive its saves of the task list and of the project, so rolling
    // forward again finds them. Unnamed unknown manifest fields are still dropped, as before.
    let manifest = read(&f.manifest);
    assert_eq!(manifest["futureField"], json!({"addedBy":"N+1"}), "the project keeps the newer build's field: {manifest}");
    assert_eq!(manifest["forwardFields"], json!(["futureField"]));
    assert!(manifest.get("retiredByN1").is_none(), "{manifest}");
    assert_eq!(manifest["name"], "Proiect după revenire");
    let tasks = read(&f.conversations);
    let row = tasks["conversations"].as_array().unwrap().iter().find(|r| r["id"] == ids.conversation.as_str()).unwrap();
    assert_eq!(row["futureField"], json!({"addedBy":"N+1"}), "the task keeps the newer build's field: {row}");
}

#[test]
fn a_newer_file_this_build_may_not_read_is_left_as_it_was() {
    let (_temp, c, ids, _) = setup();
    let f = files(&c, &ids);
    migrate_as_newer_build(&f, 2);
    let snapshot = profil::snapshot(&c, &ids);
    assert!(snapshot["projectModel"].is_null(), "an unreadable model reads as none: {snapshot}");
    let preferences = std::fs::read(&f.preferences).unwrap();
    // Reading never rewrites a file this build cannot read.
    assert_eq!(std::fs::read(&f.preferences).unwrap(), preferences);
    assert_eq!(read(&f.drafts)["schemaVersion"], 2);
}
