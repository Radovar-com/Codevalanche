//! Replays tests/fixtures/fn1-projects/{registry-node, registry-edges-node, disk-node}.json: what
//! creating, renaming, saving, searching, restoring, copying and deleting a project answers, and
//! the files each step leaves on disk.
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
#[path = "support/frozen_disk.rs"]
mod frozen_disk;
use base64::Engine as _;
use codevalanche_projects::{files, folders, preferences, registry, search, snapshots, ProjectsContext, ProjectsResult};
use frozen::Frozen;
use frozen_disk::{profile, readable, walk, Disk, Names};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

macro_rules! fixture {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!("../../../../../tests/fixtures/fn1-projects/", $name))).unwrap()
    };
}
fn project(ctx: &ProjectsContext, method: &str, id: Option<&str>, body: Value) -> ProjectsResult<Value> {
    registry::handle(ctx, method, id, &BTreeMap::new(), &body)
}
fn id(workspace: &Value) -> String {
    workspace["id"].as_str().unwrap().to_owned()
}
fn compare_disk(out: &mut Frozen, step: &str, frozen: &Disk, native: &Disk) {
    out.row(&format!("{step}: files"), &json!(frozen.keys().collect::<Vec<_>>()), &json!(native.keys().collect::<Vec<_>>()));
    for (path, text) in frozen {
        if let Some(today) = native.get(path) {
            out.text(&format!("{step}: {path}"), text, today);
        }
    }
}

#[test]
fn every_frozen_project_step_answers_and_writes_the_same() {
    let fixture = fixture!("registry-node.json");
    let time = "2026-10-28T12:00:00.000Z";
    let (dir, mut ctx) = profile(time);
    for folder in ["Repo/.git", "external", "Zoo"] {
        fs::create_dir_all(ctx.home_dir.join(folder)).unwrap();
    }
    let external = ctx.home_dir.join("external");
    fs::write(external.join("keep.txt"), "code\r\n").unwrap();
    let mut native = serde_json::Map::new();
    let made = project(&ctx, "POST", None, json!({ "name": "Plain", "fidelityMode": "close", "brief": " brief " })).unwrap();
    let scratch = id(&made["workspace"]);
    let root = ctx.workspace_dir(&scratch).unwrap();
    let templates = fixture["result"]["templates"].as_array().unwrap().iter()
        .map(|file| json!({ "path": file["path"], "content": fs::read_to_string(root.join(file["path"].as_str().unwrap())).unwrap() }))
        .collect::<Vec<_>>();
    native.insert("templates".into(), json!(templates));
    native.insert("scratch".into(), made["workspace"].clone());
    let renamed = project(&ctx, "PATCH", Some(&scratch), json!({ "name": "Renamed" })).unwrap();
    native.insert("rename".into(), renamed["workspace"].clone());
    let model = json!({ "modelId": "model", "reasoningEffort": "high" });
    native.insert("preference".into(), preferences::write_model(&ctx, &renamed["workspace"], &model).unwrap());
    native.insert("preferenceRead".into(), preferences::read_model(&ctx, &renamed["workspace"]).unwrap());
    // Newest first in the list: the adoption comes after the first project.
    let later = "2026-10-28T12:00:01.000Z";
    ctx.now = later.into();
    let adopt = || project(&ctx, "POST", None, json!({ "name": "External", "fidelityMode": "close", "rootDir": external })).unwrap()["workspace"].clone();
    let adopted = adopt();
    native.insert("adopted".into(), adopted.clone());
    native.insert("list".into(), json!(registry::list(&ctx).unwrap().iter().map(registry::summary).collect::<Vec<_>>()));
    native.insert("reopened".into(), adopt());
    native.insert("folders".into(), folders::handle(&ctx, &BTreeMap::new()).unwrap());
    let outside = BTreeMap::from([("path".to_owned(), ctx.storage_root.to_string_lossy().into_owned())]);
    native.insert("foldersOutside".into(), folders::handle(&ctx, &outside).unwrap());

    let adopted = id(&adopted);
    let mut old = Names::new("C:\\fixtures\\registry", &[]);
    let mut new = Names::new(&dir.path().to_string_lossy(), &[(&scratch, "$SCRATCH"), (&adopted, "$ADOPTED"), (time, "$TIME"), (later, "$TIME")]);
    let mut out = Frozen::default();
    for (name, answer) in fixture["result"].as_object().unwrap() {
        let mut answer = old.value(answer);
        if name == "folders" {
            answer["groupKind"] = json!(folders::machine_kind(&ctx.home_dir.to_string_lossy()));
        }
        out.row(name, &answer, &new.value(&native[name]));
    }
    // Which machine the list is on is read from the path: "pc" for the recorded Windows one.
    assert_eq!(folders::machine_kind("C:\\fixtures\\registry\\home"), "pc");
    let recorded: Disk = fixture["files"].as_object().unwrap().iter().map(|(path, file)| (path.clone(), file["text"].as_str().unwrap().to_owned())).collect();
    compare_disk(&mut out, "disk", &old.disk(&recorded), &new.disk(&walk(dir.path())));
    out.same();
}

#[test]
fn every_frozen_screenshot_copy_and_deletion_answers_and_writes_the_same() {
    let fixture = fixture!("registry-edges-node.json");
    let time = "2026-10-28T12:00:00.000Z";
    let (dir, ctx) = profile(time);
    // Bytes are kept with a start request; the recording attached them to a project made without one.
    let start = |name: &str| json!({ "name": "Screenshot", "fidelityMode": "close", "startRequestId": format!("csr_frozen_{}", name.replace('.', "_")),
        "startScreenshot": { "fileName": name, "mimeType": "image/png", "contentBase64": "iVBORw0KGgoA" } });
    let made = project(&ctx, "POST", None, start("screen.png")).unwrap();
    let scratch = id(&made["workspace"]);
    let mut bad = start("bad.png");
    bad["startScreenshot"]["contentBase64"] = json!("AAAA");
    let errors: Vec<Value> = [start("bad.jpg"), bad].into_iter()
        .map(|body| project(&ctx, "POST", None, body).unwrap_err())
        .map(|error| json!({ "code": error.code, "message": error.message }))
        .collect();
    let copy = registry::duplicate(&ctx, &scratch, &json!({ "name": "Copy" })).unwrap();
    let copied = id(&copy);
    let deleted = project(&ctx, "DELETE", Some(&copied), Value::Null).unwrap()["result"].clone();
    let index = ctx.workspace_dir(&scratch).unwrap().join(".creator/chat-attachments/index.json");
    let index: Value = serde_json::from_slice(&fs::read(index).unwrap()).unwrap();
    let mut attachment = index["attachments"][0].clone();
    attachment.as_object_mut().unwrap().retain(|key, _| fixture["attachment"].get(key).is_some());

    let mut old = Names::new("$ROOT", &[]);
    let mut new = Names::new(&dir.path().to_string_lossy(), &[
        (&scratch, "$SCRATCH"), (&copied, "$COPY"), (time, "$TIME"), (r#""csr_frozen_screen_png""#, "null"),
        (r#""imageReference":"screen.png""#, r#""imageReference":null"#), (r#""imageReference": "screen.png""#, r#""imageReference": null"#),
    ]);
    let mut out = Frozen::default();
    for (name, native) in [("attachment", attachment), ("errors", json!(errors)), ("duplicate", copy), ("deleted", deleted)] {
        out.row(name, &old.value(&fixture[name]), &new.value(&native));
    }
    let recorded: Disk = serde_json::from_value(fixture["disk"].clone()).unwrap();
    // This recording holds the project folders only; the profile's own files are in disk-node.json.
    let storage: Disk = walk(dir.path()).into_iter().filter(|(path, _)| path.starts_with("storage/")).collect();
    compare_disk(&mut out, "disk", &old.disk(&recorded), &new.disk(&storage));
    out.same();
}

#[test]
fn a_whole_frozen_project_life_answers_and_writes_the_same() {
    let fixture = fixture!("disk-node.json");
    let (dir, mut ctx) = profile(fixture["fixedTime"].as_str().unwrap());
    let mut old = Names::new(fixture["base"].as_str().unwrap(), &[]);
    let mut new = Names::new(&dir.path().to_string_lossy(), &[]);
    let mut out = Frozen::default();
    let (mut main, mut second, mut copy) = (String::new(), String::new(), String::new());
    let mut before = (Disk::new(), Disk::new());
    let none = BTreeMap::new();
    for step in fixture["steps"].as_array().unwrap() {
        let (name, request) = (step["name"].as_str().unwrap(), &step["request"]);
        ctx.now = step["at"].as_str().unwrap().to_owned();
        let workspace = || registry::get(&ctx, &main).unwrap();
        let native = match name {
            "seed" => {
                // The same project id as recorded: the digest of a reviewed replacement covers it.
                let recorded = fixture["workspace"]["id"].as_str().unwrap()[4..].parse::<uuid::Uuid>().unwrap();
                let first = AtomicBool::new(true);
                let source = Arc::new(move || Ok(if first.swap(false, Ordering::SeqCst) { recorded } else { uuid::Uuid::new_v4() }));
                let made = registry::create_with_identity_source(&ctx, &json!({ "name": "Disk parity", "fidelityMode": "exact" }), source).unwrap()["workspace"].clone();
                main = id(&made);
                assert_eq!(made["id"], fixture["workspace"]["id"]);
                let root = ctx.workspace_dir(&main).unwrap();
                for file in ["hello.txt", "keep.bin"] {
                    let recorded = &step["disk"][format!("storage/local-dev/{}/{file}", fixture["workspace"]["id"].as_str().unwrap())];
                    fs::write(root.join(file), decode(&recorded["base64"])).unwrap();
                }
                made
            }
            "read" => {
                let query = BTreeMap::from([("path".to_owned(), request["path"].as_str().unwrap().to_owned())]);
                files::handle(&ctx, &workspace(), "GET", "files", &query, &Value::Null).unwrap()["content"].clone()
            }
            "write" => {
                let saved = files::handle(&ctx, &workspace(), "PUT", "files", &none, request).unwrap();
                assert_eq!((&saved["ok"], &saved["path"]), (&json!(true), &request["path"]));
                saved["workspace"].clone()
            }
            "create" => files::handle(&ctx, &workspace(), "POST", "files", &none, request).unwrap(),
            "duplicate" | "rename" | "delete" => files::handle(&ctx, &workspace(), "POST", "files/operation", &none, request).unwrap(),
            "search" => search::search(&ctx, &workspace(), &BTreeMap::from([("query".to_owned(), request["query"].as_str().unwrap().to_owned())])).unwrap(),
            "replace-plan" => search::plan(&ctx, &workspace(), request).unwrap(),
            "replace-apply" => search::apply(&ctx, &workspace(), request).unwrap(),
            "snapshot-restore" => {
                let index = snapshots::read_index(&ctx, &workspace()).unwrap();
                let saved = index["snapshots"].as_array().unwrap().iter().find(|row| row["summary"] == request["summary"]).unwrap();
                let restore = |review: Option<&Value>| snapshots::restore(&ctx, &workspace(), saved["id"].as_str().unwrap(), review);
                // hello.txt changed since: the person reviews it first, then the same restore runs.
                let review = restore(None).unwrap_err().details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
                restore(Some(&review)).unwrap()
            }
            "project-create" => {
                let made = project(&ctx, "POST", None, request.clone()).unwrap();
                second = id(&made["workspace"]);
                made
            }
            "project-rename" => project(&ctx, "PATCH", Some(&second), request.clone()).unwrap(),
            "project-duplicate" | "project-duplicate-browser" => {
                let made = registry::duplicate(&ctx, &second, request).unwrap();
                copy = id(&made);
                made
            }
            "project-delete" | "project-delete-browser" => project(&ctx, "DELETE", Some(&copy), Value::Null).unwrap(),
            "browser-fixture-input" => {
                fs::create_dir_all(&ctx.profile_dir).unwrap();
                for (key, file) in [("history", "browser-history.json"), ("downloads", "browser-downloads.json")] {
                    let text = request[key].as_str().unwrap().replace(request["targetWorkspaceId"].as_str().unwrap(), &copy);
                    fs::write(ctx.profile_dir.join(file), text).unwrap();
                }
                Value::Null
            }
            other => panic!("{other}"),
        };
        let mut value = &step["response"]["value"];
        if name == "write" {
            // Recorded below the route: its receipts are not in the answer a save gives, only in the journal.
            value = &value["workspace"];
        }
        out.row(name, &old.value(value), &new.value(&native));
        let recorded: Disk = step["disk"].as_object().unwrap().iter()
            .map(|(path, file)| (path.clone(), readable(path, decode(&file["base64"]))))
            .collect();
        let now = (old.disk(&recorded), new.disk(&walk(dir.path())));
        compare_disk(&mut out, name, &changed(&before.0, &now.0), &changed(&before.1, &now.1));
        before = now;
    }
    let undo_first = "the way back is kept before the first file changes (search::apply), so it is the older of the two rows";
    let chats = "a deleted project leaves the list of its chats for the owners that still hold them (registry_deletion)";
    let order = "a copy lists its files in the order the disk gives them (registry_creation::collect): Windows ignores case, Linux does not";
    let mut known = vec![
        ("replace-apply: storage/local-dev/cws_#0/.creator/snapshots/index.json", undo_first),
        ("snapshot-restore: storage/local-dev/cws_#0/.creator/snapshots/index.json", undo_first),
        ("project-delete: files", chats),
        ("project-delete-browser: files", chats),
    ];
    if cfg!(not(windows)) {
        known.extend([
            ("project-duplicate: storage/local-dev/cws_#21/.creator/activity.json", order),
            ("project-duplicate: storage/local-dev/cws_#21/.creator/snapshots/cwsn_#23.json", order),
            ("project-duplicate: storage/local-dev/cws_#21/.creator/snapshots/index.json", order),
            ("project-duplicate-browser: storage/local-dev/cws_#24/.creator/activity.json", order),
            ("project-duplicate-browser: storage/local-dev/cws_#24/.creator/snapshots/cwsn_#26.json", order),
            ("project-duplicate-browser: storage/local-dev/cws_#24/.creator/snapshots/index.json", order),
        ]);
    }
    out.same_except(&known);
}
/// The files a step wrote, and `gone` for those it took away.
fn changed(before: &Disk, now: &Disk) -> Disk {
    let written = now.iter().filter(|(path, text)| before.get(*path) != Some(text)).map(|(path, text)| (path.clone(), text.clone()));
    let gone = before.keys().filter(|path| !now.contains_key(*path)).map(|path| (path.clone(), "gone".to_owned()));
    written.chain(gone).collect()
}
fn decode(value: &Value) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(value.as_str().unwrap()).unwrap()
}
