//! Versions before 1.1.91 recorded no path with two dots in a name
//! (`app/[...slug]/page.tsx`). A file such a snapshot does not know is not new.
#![allow(dead_code)]
use codevalanche_projects::{
    compare, files::tree, http::*, recovery::RecoveryHost, snapshots, ProjectsContext,
    ProjectsError, ProjectsResult,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

include!("support/projects_host.rs");

const NOTES: &str = "app/[...slug]/notes.txt";

struct Fixture {
    ctx: ProjectsContext,
    manifest: Value,
    root: PathBuf,
    ticks: u32,
    _dir: tempfile::TempDir,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("Projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T10:00:00.000Z".into(),
        authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    let folder = ctx.home_dir.join("work/project");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("a.txt"), "inside\n").unwrap();
    let mut f = Fixture {
        ctx,
        manifest: Value::Null,
        root: folder.clone(),
        ticks: 0,
        _dir: dir,
    };
    let made = f.send(
        "POST",
        "/api/codevalanche/workspaces",
        &[],
        json!({"name":"Dotted names","rootDir":folder}),
    );
    assert_eq!(made.status, 201, "{}", made.body);
    f.manifest = made.body["workspace"].clone();
    f.root = f.ctx.root(&f.manifest).unwrap();
    f
}

impl Fixture {
    fn send(
        &mut self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body: Value,
    ) -> NativeResponse {
        self.tick();
        let request = ProjectsRequest {
            method: method.into(),
            path: path.into(),
            headers: Default::default(),
            query: query
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            body,
        };
        dispatch(&self.ctx, &request, &Host { deny: false }).expect("a Projects route")
    }

    /// A route of this project.
    fn call(
        &mut self,
        method: &str,
        tail: &str,
        query: &[(&str, &str)],
        body: Value,
    ) -> NativeResponse {
        let id = self.manifest["id"].as_str().unwrap().to_owned();
        let path = format!("/api/codevalanche/workspaces/{id}/{tail}");
        self.send(method, &path, query, body)
    }

    fn ok(&mut self, method: &str, tail: &str, query: &[(&str, &str)], body: Value) -> Value {
        let reply = self.call(method, tail, query, body);
        assert!(
            matches!(reply.status, 200 | 201),
            "{method} {tail}: {} {}",
            reply.status,
            reply.body
        );
        reply.body
    }

    fn tick(&mut self) {
        self.ticks += 1;
        let (minute, second) = (self.ticks / 60, self.ticks % 60);
        self.ctx.now = format!("2026-10-28T10:{minute:02}:{second:02}.000Z");
    }

    fn save(&mut self, path: &str, content: &str, previous: &str) {
        self.ok(
            "PUT",
            "files",
            &[],
            json!({"path":path,"content":content,"expectedPreviousContentSha256":previous}),
        );
    }
}

/// Older versions recorded no path with two dots, and a snapshot does not say
/// which version wrote it.
#[test]
fn a_dotted_file_the_snapshot_may_not_know_is_shown_but_never_removed() {
    let mut f = fixture();
    f.save("base.txt", "base\n", "absent");
    let index = f.ok("GET", "snapshots", &[], Value::Null);
    let base = index["snapshotIndex"]["snapshots"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    std::fs::write(f.root.join("a..b.txt"), "mine\n").unwrap();
    std::fs::write(f.root.join("edited..txt"), "old\n").unwrap();
    std::fs::write(f.root.join("plain.txt"), "plain\n").unwrap();
    // An edit does not prove that the file is new; creating it does.
    f.save("edited..txt", "new\n", &tree::hash(b"old\n"));
    f.save(NOTES, "notes\n", "absent");

    let query = [("snapshotId", base.as_str())];
    let compared = f.ok("GET", "compare", &query, Value::Null);
    assert_added(&compared, "a..b.txt", true);
    assert_added(&compared, "edited..txt", true);
    assert_added(&compared, "plain.txt", false);
    assert_added(&compared, NOTES, false);
    let changed = compared["compare"]["summary"]["changedFileCount"].clone();
    let first = compared["compare"]["files"][0]["path"].clone();
    let query = [query[0], ("view", "running-review")];
    let review = f.ok("GET", "compare", &query, Value::Null);
    assert_eq!(review["runningReview"]["fileCount"], changed, "{review}");
    assert_eq!(review["runningReview"]["firstChangedPath"], first);

    // Not even a request made by hand gets a removal of such a file.
    let reject = |path: &str, content: &str| {
        let diff = compare::file_diff(path, None, Some(content), false);
        let body = json!({
            "path":path, "snapshotId":base, "runId":"run-1",
            "diffSha256":diff["diffSha256"],
            "choices":[{"hunkId":diff["hunks"][0]["id"],"decision":"rejected"}],
        });
        compare::proposal(&f.ctx, &f.manifest, &body)
    };
    for (path, content) in [("a..b.txt", "mine\n"), ("edited..txt", "new\n")] {
        let error = reject(path, content).unwrap_err();
        assert_eq!(error.code, "selective_apply_refused", "{path}");
    }
    assert_eq!(reject(NOTES, "notes\n").unwrap()["action"], "delete");
    assert_eq!(reject("plain.txt", "plain\n").unwrap()["action"], "delete");

    // A later snapshot that cannot be read proves nothing about its files. It
    // does not fail the comparison.
    let index = snapshots::read_index(&f.ctx, &f.manifest).unwrap();
    let last = index["snapshots"].as_array().unwrap().last().unwrap()["id"].clone();
    let record = f
        .ctx
        .metadata_root(&f.manifest)
        .unwrap()
        .join(".creator/snapshots")
        .join(format!("{}.json", last.as_str().unwrap()));
    assert!(record.is_file());
    std::fs::write(&record, "damaged").unwrap();
    let error = reject(NOTES, "notes\n").unwrap_err();
    assert_eq!(error.code, "selective_apply_refused");
    let query = [("snapshotId", base.as_str())];
    let compared = f.ok("GET", "compare", &query, Value::Null);
    assert_added(&compared, NOTES, true);
    assert_added(&compared, "plain.txt", false);
}

/// The comparison lists the file as added, and says whether it may be older
/// than the snapshot.
fn assert_added(compared: &Value, path: &str, may_be_older: bool) {
    let rows = compared["compare"]["files"].as_array().unwrap();
    let row = rows
        .iter()
        .find(|row| row["path"] == path)
        .unwrap_or_else(|| panic!("{path}: {compared}"));
    assert_eq!(row["status"], "added", "{row}");
    assert_eq!(row["baselineUnknown"] == true, may_be_older, "{row}");
}
