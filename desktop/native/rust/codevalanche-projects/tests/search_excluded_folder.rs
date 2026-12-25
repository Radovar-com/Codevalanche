//! A folder left out of a search is not changed by the replacement built from it,
//! whatever the case or accent spelling its name was typed in.
use codevalanche_projects::{registry, search, ProjectsContext};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const FILES: [&str; 4] = ["Alpha/note.txt", "outside.txt", "Scoala/note.txt", "Școală/note.txt"];

#[test]
fn replace_all_leaves_an_excluded_folder_untouched_and_its_undo_returns_the_rest() {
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
    let root = dir.path().join("work");
    for file in FILES {
        let path = root.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "caiet\n").unwrap();
    }
    let body = json!({"name":"Școală","rootDir":root});
    let manifest = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &body).unwrap()["workspace"].clone();
    let read = || FILES.map(|file| std::fs::read_to_string(root.join(file)).unwrap());

    for (exclude, kept) in [
        ("Școală", "Școală/note.txt"),
        ("școală", "Școală/note.txt"),
        ("ȘCOALĂ/**", "Școală/note.txt"),
        ("s\u{326}coala\u{306}", "Școală/note.txt"),
        ("ALPHA", "Alpha/note.txt"),
        ("scoala", "Scoala/note.txt"),
    ] {
        // Its own text for every round: the clock stands still, and a run is named after both.
        let new = format!("carte pentru {exclude}\n");
        let q = BTreeMap::from([("query".into(), "caiet".into()), ("exclude".into(), exclude.into())]);
        let report = search::search(&ctx, &manifest, &q).unwrap();
        // Everything found, as Replace All sends it.
        let selections = report["files"].as_array().unwrap().iter().map(|file| {
            let hit = &file["matches"][0];
            json!({"path":file["path"],"preimageSha256":file["contentSha256"],"startOffset":hit["startOffset"],"endOffset":hit["endOffset"],"byteStart":hit["byteStart"],"byteEnd":hit["byteEnd"],"matchText":hit["matchText"]})
        }).collect::<Vec<_>>();
        let mut request = json!({"query":"caiet","replacement":new.trim_end(),"selections":selections,"dirtyPaths":[]});
        let plan: Value = search::plan(&ctx, &manifest, &request).unwrap();
        request["expectedPlanSha256"] = plan["planSha256"].clone();
        let applied = search::apply(&ctx, &manifest, &request).unwrap();
        let expected = FILES.map(|file| if file == kept { "caiet\n" } else { &new });
        assert_eq!(read(), expected, "{exclude}");
        assert_eq!(plan["fileCount"], 3, "{exclude}");
        search::undo(&ctx, &manifest, &json!({"undoSnapshotId":applied["undoSnapshotId"]})).unwrap();
        assert_eq!(read(), ["caiet\n"; 4], "{exclude}");
    }
}
