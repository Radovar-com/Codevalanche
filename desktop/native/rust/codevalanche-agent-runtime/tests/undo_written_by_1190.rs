//! Undo of work recorded by Codevalanche 1.1.90. The two documents below are
//! what that version left on disk for one turn, and must stay readable.
use codevalanche_agent_runtime::workspace::undo;
use codevalanche_fs_journal::turn::TurnStore;
use codevalanche_projects::{ProjectsContext, registry};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

const HISTORY: &str = r#"{"version":1,"entries":[
{"id":"external_old:changed.txt","operationRunId":"external_old","workspaceId":"WORKSPACE","operationKind":"EditText","path":"changed.txt","status":"applied","reason":"A native harness turn wrote this file.","inverseOperations":[{"kind":"RestoreFile","path":"changed.txt","content":"before\r\n"}],"postOperationState":[{"path":"changed.txt","contentSha256":"1235f8f435b1d16f7aac442351f2e29ff1bd2b74652392c4accb5ec5565973da"}],"createdAt":"2026-10-29T00:00:00.000Z"},
{"id":"external_old:deleted.txt","operationRunId":"external_old","workspaceId":"WORKSPACE","operationKind":"EditText","path":"deleted.txt","status":"applied","reason":"A native harness turn wrote this file.","inverseOperations":[{"kind":"RestoreFile","path":"deleted.txt","content":"was here\n"}],"postOperationState":[{"path":"deleted.txt","contentSha256":"absent"}],"createdAt":"2026-10-29T00:00:00.000Z"},
{"id":"external_old:created.txt","operationRunId":"external_old","workspaceId":"WORKSPACE","operationKind":"ScaffoldFile","path":"created.txt","status":"applied","reason":"A native harness turn wrote this file.","inverseOperations":[{"kind":"RestoreFile","path":"created.txt","content":null}],"postOperationState":[{"path":"created.txt","contentSha256":"7aa7a5359173d05b63cfd682e3c38487f3cb4f7f1d60659fe59fab1505977d4c"}],"createdAt":"2026-10-29T00:00:00.000Z"}
]}"#;
const AFTER: [(&str, &[u8]); 4] =
    [("changed.txt", b"after\r\n"), ("created.txt", b"new\n"), ("mine.txt", b"mine\n"), ("raw.bin", &[0xff, 0, 1])];

struct Old { _dir: tempfile::TempDir, ctx: ProjectsContext, manifest: Value, root: PathBuf }
fn old() -> Old {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"), profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"), tenant_id: "local-dev".into(), owner_id: "local-user".into(),
        now: "2026-12-26T00:00:00.000Z".into(), authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    let manifest = registry::handle(&ctx, "POST", None, &Default::default(), &json!({"name":"Old project"})).unwrap()["workspace"].clone();
    let root = ctx.root(&manifest).unwrap();
    for (name, bytes) in AFTER { std::fs::write(root.join(name), bytes).unwrap() }
    Old { _dir: dir, ctx, manifest, root }
}
impl Old {
    fn holds(&self, name: &str, bytes: &[u8]) { assert_eq!(std::fs::read(self.root.join(name)).unwrap(), bytes, "{name}"); }
    fn untouched(&self) { self.holds("mine.txt", b"mine\n"); self.holds("raw.bin", &[0xff, 0, 1]); }
    fn undone(&self) {
        self.holds("changed.txt", b"before\r\n");
        self.holds("deleted.txt", b"was here\n");
        self.untouched();
    }
    fn history(&self) -> PathBuf { self.ctx.metadata_root(&self.manifest).unwrap().join(".creator/operation-history.json") }
    fn undo_from_the_card(&self) -> (u16, Value) {
        let plan = undo::plan(&self.ctx, &self.manifest, Some("old")).unwrap();
        assert_eq!(plan["mode"], "operation", "{plan}");
        let reply = undo::handle(&self.ctx, &self.manifest, &json!({"reviewedSelection":{
            "workspaceId":self.manifest["id"], "runId":"old", "operationRunId":plan["operationRunId"],
            "operationRevision":plan["operationRevision"], "affectedPaths":plan["affectedPaths"]}})).unwrap();
        (reply.status, reply.body)
    }
}

#[test]
fn a_reviewed_undo_of_a_1190_history_restores_its_files_and_no_other() {
    let old = old();
    std::fs::write(old.history(), HISTORY.replace("WORKSPACE", old.manifest["id"].as_str().unwrap())).unwrap();
    let (status, body) = old.undo_from_the_card();
    assert_eq!((status, &body["ok"]), (200, &json!(true)), "{body}");
    old.undone();
    // On Windows a name also answers in the other case, and this record cannot tell a new file
    // from one whose name only changed case: the only copy stays, and the report says so.
    assert_eq!(old.root.join("created.txt").exists(), cfg!(windows));
    assert_eq!(body["result"]["recoveryReport"]["result"], if cfg!(windows) { "partial" } else { "full" }, "{body}");
    assert!(body["redoSnapshotId"].is_string(), "{body}");
}

#[test]
fn a_1190_history_is_refused_whole_over_a_file_the_person_changed_since() {
    let old = old();
    let written = HISTORY.replace("WORKSPACE", old.manifest["id"].as_str().unwrap());
    std::fs::write(old.history(), &written).unwrap();
    std::fs::write(old.root.join("changed.txt"), b"human\r\n").unwrap();
    let (status, body) = old.undo_from_the_card();
    assert_eq!((status, &body["ok"]), (409, &json!(false)), "{body}");
    old.holds("changed.txt", b"human\r\n");
    old.holds("created.txt", b"new\n");
    assert!(!old.root.join("deleted.txt").exists());
    old.untouched();
    assert_eq!(std::fs::read_to_string(old.history()).unwrap(), written, "a refusal leaves the record as it was");
}

#[test]
fn a_turn_kept_by_1190_is_undone_and_redone() {
    let old = old();
    let sha = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let store = TurnStore::open(&old.root, &old.ctx.profile_dir).unwrap();
    // The person's own projects hold more files, so the whole tree is recorded as 1.1.90 did.
    let mode = cfg!(unix).then_some(0o644);
    let entry = |bytes: &[u8]| json!({"kind":"file","blob":sha(bytes),"target":null,"readOnly":false,"executable":false,"unixMode":mode,"symlinkDirectory":false});
    let mut before = serde_json::Map::new();
    let mut after = serde_json::Map::new();
    let kept = store_dir(&old.ctx.profile_dir);
    let keep = |bytes: &[u8]| {
        let name = sha(bytes);
        let file = kept.join("blobs").join(&name[..2]).join(&name[2..]);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, bytes).unwrap();
    };
    for (name, bytes) in [("changed.txt", &b"before\r\n"[..]), ("deleted.txt", b"was here\n"), ("mine.txt", b"mine\n"), ("raw.bin", &[0xff, 0, 1])] {
        keep(bytes);
        before.insert(name.into(), entry(bytes));
    }
    for (name, bytes) in AFTER {
        keep(bytes);
        after.insert(name.into(), entry(bytes));
    }
    for (name, side) in std::fs::read_dir(&old.root).unwrap().flatten().filter_map(|e| {
        let name = e.file_name().into_string().unwrap();
        (e.file_type().unwrap().is_file() && !after.contains_key(&name)).then(|| (name, std::fs::read(e.path()).unwrap()))
    }).collect::<Vec<_>>() {
        keep(&side);
        before.insert(name.clone(), entry(&side));
        after.insert(name, entry(&side));
    }
    std::fs::create_dir_all(kept.join("turns")).unwrap();
    std::fs::write(kept.join("turns/old-turn.json"), serde_json::to_vec(&json!({
        "record":{"id":"old-turn","status":"complete","createdAtMs":1,"updatedAtMs":2,"ownerPid":13444,"changes":[
            {"path":"changed.txt","kind":"modified"},{"path":"created.txt","kind":"created"},{"path":"deleted.txt","kind":"deleted"}]},
        "before":before, "after":after, "rekeyedFrom":null,
    })).unwrap()).unwrap();
    store.undo("old-turn", 3).unwrap();
    old.undone();
    assert!(!old.root.join("created.txt").exists());
    store.redo("old-turn", 4).unwrap();
    for (name, bytes) in AFTER { old.holds(name, bytes) }
    assert!(!old.root.join("deleted.txt").exists());
}
fn store_dir(profile: &std::path::Path) -> PathBuf {
    let mut kept = std::fs::read_dir(profile.join("agent-turns")).unwrap().flatten().map(|e| e.path()).filter(|p| p.is_dir());
    let only = kept.next().unwrap();
    assert!(kept.next().is_none());
    only
}
