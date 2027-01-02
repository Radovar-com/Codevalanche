//! What ties a project to its folder: a damaged, missing, downgraded or foreign
//! record is refused, and neither the record nor the person's folder changes.
use codevalanche_projects::{registry, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

fn fixture() -> (tempfile::TempDir, ProjectsContext) {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let base = PathBuf::from(base.to_string_lossy().strip_prefix(r"\\?\").map_or(base.to_string_lossy().to_string(), str::to_owned));
    let ctx = ProjectsContext {
        storage_root: base.join("storage"), profile_dir: base.join("profile"), home_dir: base.join("home"),
        tenant_id: "local-dev".into(), owner_id: "local-user".into(), now: "2026-10-28T12:00:00.000Z".into(), authorization: None,
    };
    fs::create_dir_all(&ctx.home_dir).unwrap();
    (temp, ctx)
}
fn create(ctx: &ProjectsContext, body: Value) -> ProjectsResult<Value> {
    Ok(registry::handle(ctx, "POST", None, &BTreeMap::new(), &body)?["workspace"].clone())
}
/// A project the person already had, its id and the folder the app keeps for it.
fn adopted(ctx: &ProjectsContext) -> (PathBuf, String, PathBuf) {
    let external = ctx.home_dir.join("project");
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("README.md"), "user project\n").unwrap();
    let id = create(ctx, json!({"name": "External", "rootDir": external})).unwrap()["id"].as_str().unwrap().to_owned();
    let kept = ctx.workspace_dir(&id).unwrap().join(".creator");
    (external, id, kept)
}
/// A folder that is a link: a junction on Windows, as people make them there.
fn link_folder(to: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(to, at).unwrap();
    #[cfg(windows)]
    {
        // `mklink` reads a `/` inside a path as the start of an option.
        let name = |path: &Path| path.to_string_lossy().replace('/', "\\");
        assert!(std::process::Command::new("cmd").args(["/d", "/c", "mklink", "/J", &name(at), &name(to)]).output().unwrap().status.success());
    }
}
fn files(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    let mut folders = vec![root.to_owned()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path()) {
            if entry.is_dir() { folders.push(entry) } else { found.insert(entry.clone(), fs::read(entry).unwrap()); }
        }
    }
    found
}

#[test]
fn a_damaged_missing_or_older_link_to_the_folder_is_refused_and_nothing_is_rewritten() {
    for (case, pointer) in [("damaged", Some("{broken json")), ("missing", None), ("without identity", Some("older"))] {
        let (_t, ctx) = fixture();
        let (external, id, kept) = adopted(&ctx);
        let link = kept.join("workspace-root.json");
        match pointer {
            Some("older") => fs::write(&link, json!({"rootDir": external}).to_string()).unwrap(),
            Some(text) => fs::write(&link, text).unwrap(),
            None => fs::remove_file(&link).unwrap(),
        }
        let before = (files(&kept), files(&external));
        let answer = registry::get(&ctx, &id);
        assert!(answer.is_err(), "{case}: {answer:?}");
        assert!((files(&kept), files(&external)) == before, "{case}");
    }
}

/// The link to the folder is gone and the record says the project is the app's own:
/// the app's folder is not opened in place of the person's, and the place is kept.
#[test]
fn a_project_whose_link_is_gone_never_becomes_the_apps_own() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    let record = kept.join("workspace.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
    manifest["gitManagement"] = json!("codevalanche");
    fs::write(&record, manifest.to_string()).unwrap();
    let link = fs::read(kept.join("workspace-root.json")).unwrap();
    fs::remove_file(kept.join("workspace-root.json")).unwrap();
    let before = (files(&kept), files(&external));
    for answer in [registry::get(&ctx, &id), registry::read_manifest(&ctx, &id), registry::read_manifest_for_run(&ctx, &id)] {
        assert_eq!(answer.unwrap_err().code, "missing_workspace_pointer");
    }
    assert!((files(&kept), files(&external)) == before);
    assert!(registry::list(&ctx).unwrap().is_empty());
    assert!(fs::read(&record).unwrap() == manifest.to_string().as_bytes(), "listing changed the record");
    // The list shows it as a project whose folder has to be shown again.
    let row = registry::handle(&ctx, "GET", None, &BTreeMap::new(), &json!({})).unwrap()["unavailableWorkspaces"][0].clone();
    assert_eq!((&row["id"], &row["folderProblem"], &row["rootDir"]), (&json!(id), &json!("folder_unavailable"), &json!(external)));
    // With the link back it is the person's project again.
    fs::write(kept.join("workspace-root.json"), link).unwrap();
    let back = registry::get(&ctx, &id).unwrap();
    assert_eq!((&back["gitManagement"], &back["rootDir"]), (&json!("external_read_only"), &json!(external)));
}

/// Files beside the records are the project itself: it opens, whatever place its record names.
#[test]
fn the_apps_own_project_with_files_opens_when_its_record_names_a_strange_place() {
    let (_t, ctx) = fixture();
    let id = create(&ctx, json!({"name": "Own"})).unwrap()["id"].as_str().unwrap().to_owned();
    let root = ctx.workspace_dir(&id).unwrap();
    fs::write(root.join("notes.txt"), "written by the person\n").unwrap();
    let record = root.join(".creator/workspace.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
    manifest["rootDir"] = json!("C:\\Proiecte\\demo");
    fs::write(&record, manifest.to_string()).unwrap();
    assert_eq!(registry::get(&ctx, &id).unwrap()["rootDir"], json!(root));
    assert_eq!(registry::list(&ctx).unwrap().len(), 1);
    assert_eq!(fs::read(root.join("notes.txt")).unwrap(), b"written by the person\n");
}

/// Without the link nothing proves which folder it was, so the person says so.
#[test]
fn a_project_whose_link_is_gone_is_linked_again_only_with_the_persons_yes() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    fs::remove_file(kept.join("workspace-root.json")).unwrap();
    let other = ctx.home_dir.join("other");
    fs::create_dir(&other).unwrap();
    let choose = |folder: &Path, yes: Option<&Value>| {
        let mut body = json!({"name":"External","rootDir":folder,"restoreWorkspaceId":id});
        if let Some(yes) = yes { body["confirmFolder"] = yes.clone() }
        create(&ctx, body)
    };
    assert_eq!(choose(&other, None).unwrap_err().code, "folder_in_place", "its own folder is still there");
    let asked = choose(&external, None).unwrap_err();
    assert_eq!(asked.code, "folder_replaced");
    assert!(!kept.join("workspace-root.json").exists());
    let yes = asked.details.as_ref().unwrap()["confirmFolder"].clone();
    assert_eq!(choose(&external, Some(&yes)).unwrap()["id"], json!(id));
    assert_eq!(registry::get(&ctx, &id).unwrap()["rootDir"], json!(external));
    assert_eq!(fs::read(external.join("README.md")).unwrap(), b"user project\n");
}

/// A link that cannot be read is a lost one: the project stays in the list, keeps
/// nobody else's folder out, and gets its folder back after the person's yes.
/// The unread file is kept beside the new one.
#[test]
fn a_project_whose_link_is_damaged_is_listed_and_linked_again_after_a_yes() {
    for damaged in ["{broken json", "", "\0\0\0\0", "{\"schemaVersion\":2,\"rootDir\":\"project\"}", "older"] {
        let (_t, ctx) = fixture();
        let (external, id, kept) = adopted(&ctx);
        let link = kept.join("workspace-root.json");
        let damaged = if damaged == "older" { json!({"rootDir": external}).to_string() } else { damaged.to_owned() };
        fs::write(&link, &damaged).unwrap();
        let before = files(&kept);
        assert!(registry::get(&ctx, &id).is_err());
        assert!(registry::list(&ctx).unwrap().is_empty());
        let listed = registry::handle(&ctx, "GET", None, &BTreeMap::new(), &json!({})).unwrap();
        let row = &listed["unavailableWorkspaces"][0];
        assert_eq!((&row["id"], &row["folderProblem"], &row["rootDir"]), (&json!(id), &json!("folder_unavailable"), &json!(external)), "{damaged:?}");
        let other = ctx.home_dir.join("other");
        fs::create_dir(&other).unwrap();
        assert_ne!(create(&ctx, json!({"name": "Other", "rootDir": other})).unwrap()["id"], json!(id), "{damaged:?}");
        let body = json!({"name": "External", "rootDir": external, "restoreWorkspaceId": id});
        let asked = create(&ctx, body.clone()).unwrap_err();
        assert_eq!(asked.code, "folder_replaced", "{damaged:?}");
        let after = files(&kept);
        assert!(before.iter().all(|(file, bytes)| after.get(file) == Some(bytes)), "{damaged:?}: something changed before the yes");
        let mut yes = body;
        yes["confirmFolder"] = asked.details.as_ref().unwrap()["confirmFolder"].clone();
        assert_eq!(create(&ctx, yes).unwrap()["id"], json!(id), "{damaged:?}");
        assert_eq!(registry::get(&ctx, &id).unwrap()["rootDir"], json!(external));
        let aside = files(&kept).into_iter().filter(|(file, _)| file.file_name().unwrap().to_string_lossy().starts_with("workspace-root.json.corrupt-")).map(|(_, bytes)| bytes).collect::<Vec<_>>();
        assert_eq!(aside, [damaged.into_bytes()]);
        assert_eq!(fs::read(external.join("README.md")).unwrap(), b"user project\n");
    }
}

/// Listed again, it can also be taken away: only what the app keeps goes.
#[test]
fn removing_a_project_whose_link_is_damaged_leaves_the_persons_folder_alone() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    fs::write(kept.join("workspace-root.json"), "{broken json").unwrap();
    let before = files(&external);
    let removed = registry::handle(&ctx, "DELETE", Some(&id), &BTreeMap::new(), &json!({}));
    assert!(removed.is_ok(), "{removed:?}");
    assert!(files(&external) == before);
    assert!(!kept.exists());
    let listed = registry::handle(&ctx, "GET", None, &BTreeMap::new(), &json!({})).unwrap();
    assert!(listed["unavailableWorkspaces"].is_null(), "{listed}");
}

/// Adding the folder again would leave the project's conversations behind in a
/// project that could never have its folder back.
#[test]
fn the_folder_of_a_project_whose_link_is_lost_does_not_become_a_second_project() {
    for damaged in [None, Some("{broken json")] {
        let (_t, ctx) = fixture();
        let (external, id, kept) = adopted(&ctx);
        let link = kept.join("workspace-root.json");
        match damaged {
            Some(text) => fs::write(&link, text).unwrap(),
            None => fs::remove_file(&link).unwrap(),
        }
        let before = files(&kept);
        assert_eq!(create(&ctx, json!({"name": "Again", "rootDir": external})).unwrap_err().code, "folder_replaced", "{damaged:?}");
        assert!(files(&kept) == before, "{damaged:?}");
        assert!(registry::list(&ctx).unwrap().is_empty());
        // Taken off the list, it is not there to be opened from: the folder is free.
        let marker = kept.parent().unwrap().join("registry-removed.json");
        fs::write(&marker, json!({"workspaceId": id, "tenantId": ctx.tenant_id, "removedAt": ctx.now, "removedBy": ctx.owner_id, "note": ""}).to_string()).unwrap();
        let fresh = create(&ctx, json!({"name": "Again", "rootDir": external})).unwrap();
        assert_ne!(fresh["id"], json!(id));
        // With that one bound to the folder, the first one back in the list changes nothing for it.
        fs::remove_file(&marker).unwrap();
        assert_eq!(create(&ctx, json!({"name": "Again", "rootDir": external})).unwrap()["id"], fresh["id"]);
    }
}

/// The place a lost project had belongs to another project now, so it is not
/// this one's folder "still there": the person may show where it is.
#[test]
fn a_lost_project_whose_old_place_is_another_projects_can_be_linked_elsewhere() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    let link = kept.join("workspace-root.json");
    let moved = ctx.home_dir.join("moved");
    fs::rename(&external, &moved).unwrap();
    fs::remove_file(&link).unwrap();
    let marker = kept.parent().unwrap().join("registry-removed.json");
    fs::write(&marker, json!({"workspaceId": id, "tenantId": ctx.tenant_id, "removedAt": ctx.now, "removedBy": ctx.owner_id, "note": ""}).to_string()).unwrap();
    fs::create_dir(&external).unwrap();
    let other = create(&ctx, json!({"name": "Other", "rootDir": external})).unwrap()["id"].clone();
    fs::remove_file(&marker).unwrap();
    let body = json!({"name": "External", "rootDir": moved, "restoreWorkspaceId": id});
    let asked = create(&ctx, body.clone()).unwrap_err();
    assert_eq!(asked.code, "folder_replaced");
    assert!(!link.exists());
    let mut yes = body;
    yes["confirmFolder"] = asked.details.as_ref().unwrap()["confirmFolder"].clone();
    assert_eq!(create(&ctx, yes).unwrap()["id"], json!(id));
    assert_eq!(registry::get(&ctx, &id).unwrap()["rootDir"], json!(moved));
    assert_eq!(registry::get(&ctx, other.as_str().unwrap()).unwrap()["rootDir"], json!(external));
}

/// The link is lost and an unknown folder stands in the old place. The refusal stays, and it asks the
/// person: only the yes for exactly that folder links it, with everything the project had.
#[test]
fn a_lost_project_with_an_unknown_folder_in_its_old_place_is_linked_where_the_person_says() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    let link = kept.join("workspace-root.json");
    let moved = ctx.home_dir.join("moved");
    fs::rename(&external, &moved).unwrap();
    fs::remove_file(&link).unwrap();
    fs::write(kept.join("conversations.json"), "{\"kept\":true}").unwrap();
    let ask = |folder: &Path, yes: Option<&Value>| {
        let mut body = json!({"name":"External","rootDir":folder,"restoreWorkspaceId":id});
        if let Some(yes) = yes { body["confirmFolder"] = yes.clone() }
        create(&ctx, body)
    };
    // A yes given while nothing stood there does not count once a folder does.
    let early = ask(&moved, None).unwrap_err().details.unwrap()["confirmFolder"].clone();
    fs::create_dir(&external).unwrap();
    fs::write(external.join("stranger.txt"), "not ours").unwrap();
    let (before, strangers) = (files(&kept), files(&external));
    let asked = ask(&moved, Some(&early)).unwrap_err();
    assert_eq!(asked.code, "folder_in_place");
    let details = asked.details.unwrap();
    assert_eq!(details["folder"], json!(moved));
    assert!(files(&kept) == before, "nothing changes before the yes");
    // The yes is for that folder alone.
    let elsewhere = ctx.home_dir.join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    assert_eq!(ask(&elsewhere, Some(&details["confirmFolder"])).unwrap_err().code, "folder_in_place");
    // Adding the folder in the old place on its own links nothing.
    assert_eq!(create(&ctx, json!({"name": "Again", "rootDir": external})).unwrap_err().code, "folder_replaced");
    assert!(!link.exists());

    assert_eq!(ask(&moved, Some(&details["confirmFolder"])).unwrap()["id"], json!(id));
    assert_eq!(registry::get(&ctx, &id).unwrap()["rootDir"], json!(moved));
    assert_eq!(fs::read(kept.join("conversations.json")).unwrap(), b"{\"kept\":true}");
    assert_eq!(fs::read(moved.join("README.md")).unwrap(), b"user project\n");
    assert!(files(&external) == strangers, "the folder in the old place is left alone");
    // Its link is whole again, so its folder is known and no other one can take its place.
    let known = ask(&elsewhere, None).unwrap_err();
    assert_eq!((known.code.as_str(), known.details), ("folder_in_place", None));
}

/// Another project of the list is waiting for its folder too: its old place is not offered to this one.
#[test]
fn a_lost_project_never_takes_the_place_of_another_lost_one() {
    let (_t, ctx) = fixture();
    let (_external, id, kept) = adopted(&ctx);
    let theirs = ctx.home_dir.join("theirs");
    fs::create_dir(&theirs).unwrap();
    let other = create(&ctx, json!({"name": "Theirs", "rootDir": theirs})).unwrap()["id"].as_str().unwrap().to_owned();
    for kept in [kept, ctx.workspace_dir(&other).unwrap().join(".creator")] {
        fs::remove_file(kept.join("workspace-root.json")).unwrap();
    }
    let ask = |id: &str| create(&ctx, json!({"name":"Any","rootDir":theirs,"restoreWorkspaceId":id})).unwrap_err();
    let refused = ask(&id);
    assert_eq!((refused.code.as_str(), refused.details), ("folder_of_other_project", None));
    let own = ask(&other);
    assert_eq!(own.code, "folder_replaced");
    assert!(own.details.unwrap()["confirmFolder"].is_string());
}

/// The app's own projects open wherever its storage is now: put back from a
/// copy, on another computer, or under another user's name.
#[test]
fn the_apps_own_project_opens_after_its_storage_moved() {
    let (_t, ctx) = fixture();
    let id = create(&ctx, json!({"name": "Own"})).unwrap()["id"].as_str().unwrap().to_owned();
    let root = ctx.workspace_dir(&id).unwrap();
    let record = root.join(".creator/workspace.json");
    for old in [format!("/old/storage/local-dev/{id}"), format!("C:\\Users\\ana\\storage\\{id}\\")] {
        let mut manifest: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
        manifest["rootDir"] = json!(old);
        fs::write(&record, manifest.to_string()).unwrap();
        assert_eq!(registry::get(&ctx, &id).unwrap()["rootDir"], json!(root), "{old}");
        let kept: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
        assert_eq!((&kept["rootDir"], &kept["gitManagement"]), (&json!(root), &json!("codevalanche")));
    }
}

#[test]
fn a_record_kept_under_another_id_is_refused() {
    let (_t, ctx) = fixture();
    let id = create(&ctx, json!({"name": "One"})).unwrap()["id"].as_str().unwrap().to_owned();
    let file = ctx.workspace_dir(&id).unwrap().join(".creator/workspace.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    manifest["id"] = json!("cws_someone_else");
    fs::write(&file, manifest.to_string()).unwrap();
    assert!(registry::get(&ctx, &id).is_err());
}

#[test]
fn records_an_older_version_kept_in_the_folder_are_copied_whole_or_the_project_does_not_open() {
    for case in ["copied", "half copied", "another id", "a folder in the way", "a file in the way"] {
        let (_t, ctx) = fixture();
        let (external, id, kept) = adopted(&ctx);
        let mut manifest: Value = serde_json::from_slice(&fs::read(kept.join("workspace.json")).unwrap()).unwrap();
        // A file in the person's folder cannot make the project the app's own.
        manifest["gitManagement"] = json!("codevalanche");
        if case == "another id" { manifest["id"] = json!("cws_someone_else") }
        let old = external.join(".creator");
        fs::create_dir_all(old.join("notes/deep")).unwrap();
        fs::write(old.join("workspace.json"), manifest.to_string()).unwrap();
        fs::write(old.join("notes/deep/one.json"), "{\"kept\":true}\n").unwrap();
        fs::write(old.join("two.json"), [0, 255, 13, 10]).unwrap();
        fs::remove_dir_all(&kept).unwrap();
        fs::create_dir(&kept).unwrap();
        fs::write(kept.join("workspace-root.json"), json!({"rootDir": external}).to_string()).unwrap();
        match case {
            "half copied" => fs::write(kept.join("two.json"), [0, 255, 13, 10]).unwrap(),
            "a folder in the way" => fs::create_dir(kept.join("two.json")).unwrap(),
            "a file in the way" => fs::write(kept.join("notes"), "mine").unwrap(),
            _ => {}
        }
        let before = (files(&kept), files(&external));
        let answer = registry::get(&ctx, &id);
        // The one thing put right in the old record is that false claim.
        let mut after = files(&external);
        let record = old.join("workspace.json");
        let mut corrected: Value = serde_json::from_slice(&after[&record]).unwrap();
        if case.ends_with("copied") { assert_eq!(corrected["gitManagement"], "external_read_only") }
        corrected["gitManagement"] = json!("codevalanche");
        assert_eq!(corrected, manifest, "{case}");
        after.insert(record.clone(), before.1[&record].clone());
        assert!(after == before.1, "{case}");
        if case.ends_with("copied") {
            assert_eq!(answer.unwrap_or_else(|e| panic!("{case}: {} {}", e.code, e.message))["gitManagement"], "external_read_only");
            assert_eq!(fs::read(kept.join("notes/deep/one.json")).unwrap(), b"{\"kept\":true}\n");
            assert_eq!(fs::read(kept.join("two.json")).unwrap(), [0, 255, 13, 10]);
            let link: Value = serde_json::from_slice(&fs::read(kept.join("workspace-root.json")).unwrap()).unwrap();
            assert!(link["schemaVersion"] == 2 && !link["rootIdentity"].is_null(), "{case}: {link}");
        } else {
            assert!(answer.is_err(), "{case}: {answer:?}");
            assert!(!kept.join("workspace.json").exists(), "{case}");
            if case == "a folder in the way" {
                let error = answer.unwrap_err();
                assert_eq!(error.code, "metadata_migration_interrupted");
                assert!(error.message.contains("copied 1 of 3 files") && error.message.contains("Retry opening this project"), "{}", error.message);
            }
            if case == "another id" { assert!(files(&kept) == before.0) }
            // Once the way is free the same read ends what was begun.
            if case.ends_with("in the way") {
                let _ = fs::remove_dir(kept.join("two.json"));
                let _ = fs::remove_file(kept.join("notes"));
                registry::get(&ctx, &id).unwrap();
                assert_eq!(fs::read(kept.join("two.json")).unwrap(), [0, 255, 13, 10], "{case}");
                assert_eq!(fs::read(kept.join("notes/deep/one.json")).unwrap(), b"{\"kept\":true}\n", "{case}");
            }
        }
    }
}

#[test]
fn a_folder_that_is_away_keeps_its_record_until_it_is_back() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    let away = ctx.home_dir.join("away");
    let before = files(&kept);
    fs::rename(&external, &away).unwrap();
    assert!(registry::get(&ctx, &id).is_err());
    registry::list(&ctx).unwrap();
    assert!(before.iter().all(|(file, bytes)| fs::read(file).unwrap() == *bytes));
    fs::rename(&away, &external).unwrap();
    assert_eq!(registry::get(&ctx, &id).unwrap()["id"], id);
    // The app's own folder may vanish between two reads: that is a project less.
    fs::remove_dir_all(kept.parent().unwrap()).unwrap();
    assert!(registry::get(&ctx, &id).is_err());
    assert!(registry::list(&ctx).unwrap().is_empty());
}

#[test]
fn each_account_has_its_own_record_of_the_same_folder() {
    let (_t, ctx) = fixture();
    let (external, id, _) = adopted(&ctx);
    let mut other = ctx.clone();
    (other.tenant_id, other.owner_id) = ("other".into(), "someone".into());
    assert!(registry::get(&other, &id).is_err());
    let theirs = create(&other, json!({"name": "Theirs", "rootDir": external})).unwrap()["id"].as_str().unwrap().to_owned();
    assert_ne!(theirs, id);
    assert_eq!(registry::get(&other, &theirs).unwrap()["name"], "Theirs");
    assert_eq!(registry::get(&ctx, &id).unwrap()["name"], "External");
    assert_eq!((registry::list(&ctx).unwrap().len(), registry::list(&other).unwrap().len()), (1, 1));
}

#[test]
fn a_folder_given_without_its_full_path_or_that_is_gone_is_refused_and_leaves_no_record() {
    let (_t, ctx) = fixture();
    for root in ["project", "./project", "..", "~/project"] {
        assert!(create(&ctx, json!({"name": "Relative", "rootDir": root})).is_err(), "{root}");
    }
    let gone = ctx.home_dir.join("gone");
    let refused = create(&ctx, json!({"name": "Gone", "rootDir": gone})).unwrap_err();
    assert_eq!(refused.code, "folder_unavailable");
    assert!(!refused.message.contains(&*gone.to_string_lossy()), "{}", refused.message);
    assert!(registry::list(&ctx).unwrap().is_empty() && !gone.exists());
}

#[test]
fn a_long_brief_is_kept_to_the_letter() {
    let (_t, ctx) = fixture();
    let brief = format!("Long brief\n{}", "preserve-this-requirement-exactly\n".repeat(300));
    let made = create(&ctx, json!({"name": "Long", "brief": brief})).unwrap();
    let id = made["id"].as_str().unwrap();
    let folder = ctx.workspace_dir(id).unwrap().join(".creator");
    let first = fs::read(folder.join("workspace.json")).unwrap();
    assert_eq!(registry::get(&ctx, id).unwrap()["brief"], brief);
    assert_eq!(serde_json::from_slice::<Value>(&first).unwrap()["brief"], brief);
    assert_eq!(fs::read(folder.join("workspace.json")).unwrap(), first, "reading writes nothing");
    assert!(!files(&folder).keys().any(|file| file.to_string_lossy().contains("workspace.json.")));
}

#[cfg(unix)]
#[test]
fn a_link_in_place_of_a_folder_never_receives_what_the_app_keeps() {
    let (_t, ctx) = fixture();
    let outside = ctx.home_dir.join("outside");
    let external = ctx.home_dir.join("project");
    fs::create_dir(&outside).unwrap();
    fs::create_dir(&external).unwrap();
    // A folder of the app replaced by a link is not followed.
    let id = create(&ctx, json!({"name": "Linked", "rootDir": external})).unwrap()["id"].as_str().unwrap().to_owned();
    let kept = ctx.workspace_dir(&id).unwrap();
    let real = ctx.home_dir.join("copy");
    fs::rename(&kept, &real).unwrap();
    std::os::unix::fs::symlink(&real, &kept).unwrap();
    let before = files(&real);
    assert!(registry::get(&ctx, &id).is_err());
    assert!(files(&real) == before);
    // Nor is the account's folder.
    let account = kept.parent().unwrap().to_owned();
    fs::remove_file(&kept).unwrap();
    fs::remove_dir_all(&account).unwrap();
    std::os::unix::fs::symlink(&outside, &account).unwrap();
    assert!(create(&ctx, json!({"name": "Again", "rootDir": external})).is_err());
    assert!(files(&outside).is_empty());
}

#[test]
fn a_project_from_before_accounts_moves_whole_or_stays_where_it_is() {
    let (_t, ctx) = fixture();
    let old = ctx.storage_root.join("cws_older");
    let now = ctx.workspace_dir("cws_older").unwrap();
    fs::create_dir_all(old.join(".creator")).unwrap();
    fs::write(old.join("README.md"), "older project\n").unwrap();
    let keep = |id: &str| {
        let manifest = json!({"id": id, "name": "Older", "slug": "older", "templateId": "general_code_project", "brief": null,
            "intakeCreatedAt": null, "createdAt": ctx.now, "updatedAt": ctx.now, "rootDir": old, "gitInitialized": false, "latestCommitSha": null});
        fs::write(old.join(".creator/workspace.json"), manifest.to_string()).unwrap();
    };
    keep("cws_someone_else");
    let before = files(&old);
    assert!(registry::get(&ctx, "cws_older").is_err());
    assert!(files(&old) == before && !now.exists());
    // Something else already has its new place.
    keep("cws_older");
    fs::create_dir_all(&now).unwrap();
    fs::write(now.join("interloper.txt"), "already here\n").unwrap();
    assert_eq!(registry::get(&ctx, "cws_older").unwrap_err().code, "workspace_migration_refused");
    assert!(old.join(".creator/workspace.json").is_file() && files(&now).len() == 1);
    assert_eq!(fs::read(old.join("README.md")).unwrap(), b"older project\n");
    fs::remove_dir_all(&now).unwrap();
    let opened = registry::get(&ctx, "cws_older").unwrap();
    assert_eq!((&opened["tenantId"], &opened["ownerId"], &opened["rootDir"]), (&json!("local-dev"), &json!("local-user"), &json!(now)));
    assert_eq!(fs::read(now.join("README.md")).unwrap(), b"older project\n");
    assert!(!old.exists());
}

#[test]
fn a_new_project_holds_the_request_and_no_code_nobody_asked_for() {
    let (_t, ctx) = fixture();
    let brief = "Build a mobile onboarding flow with one task per screen.";
    let made = create(&ctx, json!({"name": "New", "templateId": "general_code_project", "brief": brief, "fidelityMode": "exact"})).unwrap();
    let root = ctx.workspace_dir(made["id"].as_str().unwrap()).unwrap();
    assert_eq!((&made["templateId"], &made["fidelityMode"]), (&json!("general_code_project"), &json!("exact")));
    let read = |name: &str| fs::read_to_string(root.join(name)).unwrap();
    assert!(read("README.md").contains("General code project"));
    let intake = read("docs/codevalanche-intake.md");
    for text in [brief, "Template: `general_code_project`", "Fidelity mode: `exact`", "General-purpose codebase"] {
        assert!(intake.contains(text), "{text}: {intake}");
    }
    for name in ["package.json", "app", "components"] {
        assert!(!root.join(name).exists(), "{name}");
    }
    // What other programs add is seen at the next look.
    let tree = || codevalanche_projects::files::list_tree(&ctx, &made).unwrap();
    fs::create_dir_all(root.join("app/target")).unwrap();
    fs::create_dir_all(root.join("src/a/b/c/d")).unwrap();
    fs::write(root.join("app/target/page.tsx"), "x").unwrap();
    assert!(tree().to_string().contains("app/target/page.tsx"));
    fs::write(root.join("src/a/b/c/d/external.ts"), "x").unwrap();
    assert!(tree().to_string().contains("src/a/b/c/d/external.ts"));
    fs::remove_file(root.join("src/a/b/c/d/external.ts")).unwrap();
    assert!(!tree().to_string().contains("external.ts"));
    assert_eq!(tree()["truncated"], false);
    for index in 0..401 { fs::write(root.join(format!("root-{index}.txt")), "x").unwrap(); }
    assert_eq!(tree()["truncated"], true);
}

#[test]
fn a_renamed_project_keeps_its_id_and_a_copy_takes_the_files_but_not_the_records() {
    let (_t, ctx) = fixture();
    let made = create(&ctx, json!({"name": "Original"})).unwrap();
    let id = made["id"].as_str().unwrap();
    let root = ctx.workspace_dir(id).unwrap();
    fs::create_dir_all(root.join("app/custom/.creator")).unwrap();
    fs::write(root.join("app/custom/page.tsx"), "copied\n").unwrap();
    fs::write(root.join("app/custom/.creator/private.json"), "internal\n").unwrap();
    let renamed = registry::handle(&ctx, "PATCH", Some(id), &BTreeMap::new(), &json!({"name": "Renamed Project"})).unwrap()["workspace"].clone();
    assert_eq!((&renamed["id"], &renamed["name"], &renamed["slug"]), (&json!(id), &json!("Renamed Project"), &json!("renamed-project")));
    let copy = registry::duplicate(&ctx, id, &json!({"name": "Duplicated Project"})).unwrap();
    assert_ne!(copy["id"], id);
    assert_eq!((&copy["slug"], &copy["projectContextId"]), (&json!("duplicated-project"), &Value::Null));
    let copied = ctx.workspace_dir(copy["id"].as_str().unwrap()).unwrap();
    assert_eq!(fs::read(copied.join("app/custom/page.tsx")).unwrap(), b"copied\n");
    assert!(!copied.join("app/custom/.creator").exists());
    assert_eq!(registry::get(&ctx, id).unwrap()["name"], "Renamed Project");
    assert_eq!(registry::list(&ctx).unwrap().len(), 2);
}

#[test]
fn a_folder_taken_off_the_list_and_chosen_again_is_the_same_project() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    fs::write(kept.join("kept.json"), "{\"preserved\":true}\n").unwrap();
    let marker = kept.parent().unwrap().join("registry-removed.json");
    fs::write(&marker, json!({"workspaceId": id, "tenantId": ctx.tenant_id, "removedAt": ctx.now, "removedBy": ctx.owner_id}).to_string()).unwrap();
    assert!(registry::list(&ctx).unwrap().is_empty());
    assert_eq!(create(&ctx, json!({"name": "Again", "rootDir": external.join(".")})).unwrap()["id"], id);
    assert_eq!(registry::list(&ctx).unwrap().len(), 1);
    assert_eq!(fs::read(kept.join("kept.json")).unwrap(), b"{\"preserved\":true}\n");
    assert!(!marker.exists());
}

#[cfg(unix)]
#[test]
fn a_file_of_the_app_or_behind_a_link_is_neither_read_nor_written() {
    use codevalanche_projects::{files as project_files, studio};
    let (_t, ctx) = fixture();
    let made = create(&ctx, json!({"name": "Links"})).unwrap();
    let root = ctx.workspace_dir(made["id"].as_str().unwrap()).unwrap();
    let outside = ctx.home_dir.join("outside");
    for (folder, file, link) in [(outside.clone(), "host.txt", "linked"), (root.join("secrets"), "token.txt", "public-data"), (root.join("private-env"), ".env", "public-env")] {
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join(file), "secret\n").unwrap();
        std::os::unix::fs::symlink(&folder, root.join(link)).unwrap();
    }
    let save = |path: &str| project_files::handle(&ctx, &made, "PUT", "files", &BTreeMap::new(), &json!({"path": path, "content": "must-not-write\n"}));
    for path in ["linked/host.txt", "public-data/token.txt", "public-env/.env"] {
        assert!(studio::read_files(&ctx, &made, Some(path)).is_err(), "{path}");
        assert!(save(path).is_err(), "{path}");
        assert_eq!(fs::read(root.join(path)).unwrap(), b"secret\n", "{path}");
    }
    for path in ["../escape.txt", ".creator/agent-overwrite.json", "nested/.creator/state.json", ".codex-run/external-agent/leases.jsonl", ".git/config"] {
        assert!(save(path).is_err(), "{path}");
        assert!(!fs::read_to_string(root.join(path)).is_ok_and(|text| text.contains("must-not-write")), "{path}");
    }
}

#[cfg(unix)]
#[test]
fn a_folder_replaced_by_a_link_is_refused_and_the_other_one_is_not_read() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    let other = ctx.home_dir.join("other");
    fs::create_dir(&other).unwrap();
    fs::rename(&external, ctx.home_dir.join("original")).unwrap();
    std::os::unix::fs::symlink(&other, &external).unwrap();
    let before = files(&kept);
    assert!(registry::get(&ctx, &id).is_err());
    assert!(files(&other).is_empty() && files(&kept) == before);
}

#[test]
fn another_folder_in_the_place_of_a_project_does_not_become_a_second_project() {
    let (_t, ctx) = fixture();
    let (external, id, kept) = adopted(&ctx);
    fs::rename(&external, ctx.home_dir.join("original")).unwrap();
    fs::create_dir(&external).unwrap();
    let before = files(&kept);
    assert_eq!(create(&ctx, json!({"name": "Second", "rootDir": external})).unwrap_err().code, "folder_replaced");
    assert_eq!(registry::get(&ctx, &id).unwrap_err().code, "folder_replaced");
    let projects = fs::read_dir(kept.parent().unwrap().parent().unwrap()).unwrap().filter(|entry| entry.as_ref().unwrap().file_name().to_string_lossy().starts_with("cws_"));
    assert_eq!(projects.count(), 1);
    assert!(files(&kept) == before);
}

#[test]
fn a_store_that_is_already_the_accounts_own_gets_no_second_folder_for_it() {
    let (_t, mut ctx) = fixture();
    ctx.storage_root = ctx.storage_root.join("local-dev");
    let made = create(&ctx, json!({"name": "Scoped"})).unwrap();
    let root = PathBuf::from(made["rootDir"].as_str().unwrap());
    assert_eq!(root.parent().unwrap(), ctx.storage_root);
    assert_eq!(registry::list(&ctx).unwrap().len(), 1);
}

#[derive(Debug)]
struct ProjectAdmin;
impl codevalanche_projects::context::WorkspaceAuthorization for ProjectAdmin {
    fn authorize(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> { Ok(()) }
}

#[test]
fn the_same_value_written_again_changes_no_file_and_a_new_one_only_the_record() {
    let (_t, mut ctx) = fixture();
    ctx.authorization = Some(std::sync::Arc::new(ProjectAdmin));
    let id = create(&ctx, json!({"name": "Bound"})).unwrap()["id"].as_str().unwrap().to_owned();
    let root = ctx.workspace_dir(&id).unwrap();
    let record = root.join(".creator/workspace.json");
    let changed = |before: &BTreeMap<PathBuf, Vec<u8>>| files(&root).into_iter().filter(|(file, bytes)| before.get(file) != Some(bytes)).map(|(file, _)| file).collect::<Vec<_>>();
    let before = files(&root);
    registry::set_project_context_id(&ctx, &id, Some("project-a")).unwrap();
    assert_eq!(changed(&before), [record.clone()]);
    assert_eq!(serde_json::from_slice::<Value>(&fs::read(&record).unwrap()).unwrap()["projectContextId"], "project-a");
    let mut later = ctx.clone();
    later.now = "2026-10-28T12:00:09.000Z".into();
    let before = files(&root);
    registry::set_project_context_id(&later, &id, Some("project-a")).unwrap();
    assert!(changed(&before).is_empty());
}

#[test]
fn a_project_whose_creator_folder_is_a_link_opens_and_what_the_app_keeps_stays_out_of_the_link() {
    use codevalanche_projects::files as project_files;
    for linked_first in [true, false] {
        let (_t, ctx) = fixture();
        let external = ctx.home_dir.join("project");
        let outside = ctx.home_dir.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::create_dir_all(external.join(".git/info")).unwrap();
        fs::write(outside.join("mine.txt"), "mine\n").unwrap();
        let link = || link_folder(&outside, &external.join(".creator"));
        if linked_first { link() }
        let (external, id, kept) = adopted(&ctx);
        if !linked_first { link() }
        let other = create(&ctx, json!({"name": "Other"})).unwrap()["id"].clone();
        let project = registry::get(&ctx, &id).unwrap();
        let listed = registry::list(&ctx).unwrap().into_iter().map(|row| row["id"].clone()).collect::<Vec<_>>();
        assert!(listed.contains(&other) && listed.contains(&json!(id)), "{listed:?}");
        let before = project_files::tree::hash(b"user project\n");
        project_files::handle(&ctx, &project, "PUT", "files", &BTreeMap::new(), &json!({"path": "README.md", "content": "saved\n", "expectedPreviousContentSha256": before})).unwrap();
        assert_eq!(fs::read(external.join("README.md")).unwrap(), b"saved\n");
        assert!(registry::get(&ctx, &id).is_ok());
        // The journal of the save is with the app's own files, and the link is the person's to track.
        assert!(kept.join("folder-mutations/journal").is_dir());
        // So are the activity and the copy the save can be taken back to.
        let activity = fs::read_to_string(kept.join("activity.json")).unwrap();
        assert!(activity.contains("README.md"), "{activity}");
        let copies: Value = serde_json::from_slice(&fs::read(kept.join("snapshots/index.json")).unwrap()).unwrap();
        assert_eq!(copies["snapshots"][0]["changedPaths"], json!(["README.md"]), "{copies}");
        assert_eq!(files(&outside).into_keys().collect::<Vec<_>>(), [outside.join("mine.txt")]);
        assert!(!external.join(".git/info/exclude").exists());
    }
}

#[test]
fn a_save_cut_short_is_undone_when_the_creator_folder_is_a_link() {
    use codevalanche_projects::files as project_files;
    let (_t, ctx) = fixture();
    let outside = ctx.home_dir.join("outside");
    fs::create_dir(&outside).unwrap();
    let (external, id, kept) = adopted(&ctx);
    link_folder(&outside, &external.join(".creator"));
    let project = registry::get(&ctx, &id).unwrap();
    let before = project_files::tree::hash(b"user project\n");
    project_files::handle(&ctx, &project, "PUT", "files", &BTreeMap::new(), &json!({"path": "README.md", "content": "half\n", "expectedPreviousContentSha256": before})).unwrap();
    // The journal as it is when the app stops before the last record.
    let journal = fs::read_dir(kept.join("folder-mutations/journal")).unwrap().map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|kind| kind == "log")).unwrap();
    let file = fs::OpenOptions::new().write(true).open(&journal).unwrap();
    file.set_len(file.metadata().unwrap().len() - 1).unwrap();
    registry::get(&ctx, &id).unwrap();
    assert_eq!(fs::read(external.join("README.md")).unwrap(), b"user project\n");
    assert!(files(&outside).is_empty());
}

#[test]
fn one_project_whose_records_cannot_be_read_does_not_empty_the_list() {
    let (_t, ctx) = fixture();
    let (_, _, kept) = adopted(&ctx);
    let other = create(&ctx, json!({"name": "Other"})).unwrap()["id"].clone();
    let aside = ctx.home_dir.join("aside");
    fs::rename(&kept, &aside).unwrap();
    link_folder(&aside, &kept);
    let before = files(&aside);
    let listed = registry::list(&ctx).unwrap();
    assert_eq!(listed.iter().map(|row| row["id"].clone()).collect::<Vec<_>>(), [other]);
    assert!(files(&aside) == before);
}

/// Only a `.creator` that is itself the person's link sends the journal elsewhere:
/// any other link on the way is refused, and nothing is saved.
#[test]
fn a_link_inside_the_creator_folder_is_refused_and_the_save_is_not_kept_elsewhere() {
    use codevalanche_projects::files as project_files;
    let (_t, ctx) = fixture();
    let outside = ctx.home_dir.join("outside");
    fs::create_dir(&outside).unwrap();
    let (external, id, kept) = adopted(&ctx);
    let project = registry::get(&ctx, &id).unwrap();
    fs::remove_dir_all(external.join(".creator")).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) }).unwrap();
    fs::create_dir(external.join(".creator")).unwrap();
    link_folder(&outside, &external.join(".creator/mutations"));
    let before = project_files::tree::hash(b"user project\n");
    let refused = project_files::handle(&ctx, &project, "PUT", "files", &BTreeMap::new(), &json!({"path": "README.md", "content": "saved\n", "expectedPreviousContentSha256": before})).unwrap_err();
    assert_eq!(refused.code, "path_invalid", "{refused:?}");
    assert_eq!(fs::read(external.join("README.md")).unwrap(), b"user project\n");
    assert!(files(&outside).is_empty() && !kept.join("folder-mutations").exists());
}

/// The id of a new project is taken by a folder that is already there: refused, and that folder stays whole.
#[test]
fn a_new_project_never_takes_or_removes_a_folder_that_already_has_its_id() {
    let (_temp, ctx) = fixture();
    let external = ctx.home_dir.join("project");
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("README.md"), "user project\n").unwrap();
    let taken = "00000000-0000-4000-8000-000000000001".parse().unwrap();
    let there = ctx.workspace_dir("cws_00000000-0000-4000-8000-000000000001").unwrap();
    fs::create_dir_all(&there).unwrap();
    fs::write(there.join("pre-existing.txt"), "must survive\n").unwrap();
    let folder = files(&external);
    for body in [json!({"name": "Collision", "rootDir": external}), json!({"name": "Collision"})] {
        assert!(registry::create_with_identity_source(&ctx, &body, std::sync::Arc::new(move || Ok(taken))).is_err());
        assert_eq!(fs::read(there.join("pre-existing.txt")).unwrap(), b"must survive\n");
        assert!(!there.join(".creator/workspace.json").exists());
        assert_eq!(files(&external), folder);
    }
}
