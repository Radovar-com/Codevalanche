//! What older versions saved, answered by today's engine. Each case is a profile of its own, so a
//! project refused by the screen cannot hide behind a good one. The replies are printed for
//! `scripts/contracts/check-old-data.mjs`, which hands them to the real Studio readers.
use super::*;
use std::path::Path;

const SHAPES: &str = include_str!("../../../../../../tests/fixtures/old-data/profile.json");

fn read(path: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn edit(row: &mut Value, change: &Value) {
    for (key, value) in change["set"].as_object().into_iter().flatten() {
        row[key] = value.clone();
    }
    for key in change["remove"].as_array().into_iter().flatten() {
        row.as_object_mut().unwrap().remove(key.as_str().unwrap());
    }
}

struct Profile {
    _dir: tempfile::TempDir,
    ctx: Context,
    services: Services,
    id: String,
}

impl Profile {
    fn new() -> Self {
        let (_dir, ctx, services, id) = screen_workspace();
        Self { _dir, ctx, services, id }
    }
    fn file(&self, name: &str) -> PathBuf {
        self.ctx.projects.workspace_dir(&self.id).unwrap().join(".creator").join(name)
    }
    fn project(&self, method: &str, id: Option<&str>, query: &[(&str, &str)], body: Value) -> Value {
        let query = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        codevalanche_projects::registry::handle(&self.ctx.projects, method, id, &query, &body).unwrap()
    }
}

fn print(case: &str, read: &str, id: &str, body: Value) {
    println!("\nCV_OLD_DATA {}", json!({ "case": case, "read": read, "id": id, "body": body }));
}

fn print_project(case: &str, profile: &Profile) {
    let id = profile.id.as_str();
    let show = |read: &str, body: Value| print(case, read, id, body);
    show("projects", profile.project("GET", None, &[], Value::Null));
    // The first request of the window: the list and its selected project in one answer.
    show("start", profile.project("GET", None, &[("studioWorkspaceId", id)], Value::Null));
    show("open", profile.project("GET", Some(id), &[], Value::Null));
    show("rename", profile.project("PATCH", Some(id), &[], json!({ "name": "Renamed" })));
}

#[test]
fn old_data_replies_export() {
    let shapes: Value = serde_json::from_str(SHAPES).unwrap();
    for shape in shapes["projects"].as_array().unwrap() {
        let profile = Profile::new();
        let path = profile.file("workspace.json");
        let mut manifest = read(&path);
        edit(&mut manifest, shape);
        std::fs::write(&path, manifest.to_string()).unwrap();
        print_project(shape["case"].as_str().unwrap(), &profile);
    }
    for shape in shapes["projectModels"].as_array().unwrap() {
        let profile = Profile::new();
        let saved = json!({ "schemaVersion": 1, "workspaceId": profile.id, "updatedAt": "2026-06-01T10:00:00.000Z",
            "studioModelPreference": shape["value"] });
        std::fs::write(profile.file("studio-preferences.json"), saved.to_string()).unwrap();
        print_project(shape["case"].as_str().unwrap(), &profile);
    }
    let profile = Profile::new();
    let created = profile.project("POST", None, &[], json!({ "name": "Without a description" }));
    let id = created["workspace"]["id"].as_str().unwrap().to_owned();
    print("a new project without a description", "create", &id, created);

    let conversations = format!("/api/codevalanche/workspaces/{}/conversations", profile.id);
    for shape in shapes["conversations"].as_array().unwrap() {
        let (status, created) = call(&profile.ctx, &profile.services, "POST", &conversations, &[], json!({ "title": shape["case"] }));
        assert_eq!(status, 201, "{created}");
        let id = created["conversation"]["id"].as_str().unwrap();
        let path = profile.file("conversations.json");
        let mut ledger = read(&path);
        let row = ledger["conversations"].as_array_mut().unwrap().iter_mut().find(|row| row["id"] == id).unwrap();
        edit(row, shape);
        std::fs::write(&path, ledger.to_string()).unwrap();
        let (status, body) = call(&profile.ctx, &profile.services, "GET", &conversations, &[], Value::Null);
        assert_eq!(status, 200, "{body}");
        print(shape["case"].as_str().unwrap(), "conversations", id, json!({ "workspaceId": profile.id, "reply": body }));
    }
}
