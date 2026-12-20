//! The beat's two housekeeping passes: which projects the attachment expiry
//! visits (the rule itself is replayed against Node in the agent runtime's
//! `tests/attachment_expiry.rs`), the registry roots the stale-entry census
//! reads, and that each pass starts once per tenant.
use super::*;
use std::collections::BTreeMap;

fn projects(root: &Path, now: &str) -> ProjectsContext {
    for dir in ["workspaces", "profile", "home"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    ProjectsContext {
        storage_root: root.join("workspaces"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: now.into(),
        authorization: None,
    }
}

/// A registered project holding one attachment picked at `picked` and never sent.
fn project_with_attachment(ctx: &ProjectsContext, folder: &Path, name: &str, picked: &str) -> (String, PathBuf) {
    std::fs::create_dir_all(folder).unwrap();
    let manifest = codevalanche_projects::registry::handle(
        ctx,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name": name, "rootDir": folder, "fidelityMode": "close"}),
    )
    .unwrap()["workspace"]
        .clone();
    let id = manifest["id"].as_str().unwrap().to_owned();
    let root = ctx.root(&manifest).unwrap();
    let relative = ".creator/chat-attachments/b1/cwaa_one-note.txt.b64";
    std::fs::create_dir_all(root.join(".creator/chat-attachments/b1")).unwrap();
    std::fs::write(root.join(relative), "aGVsbG8=\n").unwrap();
    let row = json!({"id": "cwaa_one", "batchId": "b1", "runId": null, "fileName": "note.txt", "mimeType": "text/plain", "sizeBytes": 5,
        "assetRelativePath": relative, "kind": "document", "createdAt": picked, "consumedAt": null});
    std::fs::write(
        root.join(".creator/chat-attachments/index.json"),
        json!({"version": 1, "workspaceId": id, "attachments": [row], "updatedAt": picked}).to_string(),
    )
    .unwrap();
    (id, root.join(relative))
}

#[test]
fn every_registered_project_is_visited_and_an_unreadable_one_costs_the_others_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    // The pass reads the clock itself; the picks are a few days old.
    let old = domain::iso(domain::millis(&now_iso()).unwrap() - 3 * 86_400_000).unwrap();
    let ctx = projects(&root, &now_iso());
    let (_, first) = project_with_attachment(&ctx, &root.join("one"), "One", &old);
    let (second_id, second) = project_with_attachment(&ctx, &root.join("two"), "Two", &old);
    // A project whose index is damaged is a failure, not the end of the pass.
    std::fs::write(second.parent().unwrap().parent().unwrap().join("index.json"), "{ not json").unwrap();
    let (_, third) = project_with_attachment(&ctx, &root.join("three"), "Three", &old);
    let report = sweep_expired_attachments(&ctx);
    assert_eq!(report, ExpiryReport { projects: 2, deleted: 2, failed: 1 }, "{second_id}");
    assert!(!first.exists() && !third.exists());
    assert!(second.exists(), "the damaged project keeps what it holds");
}

#[test]
fn a_fresh_pick_stays() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let ctx = projects(&root, &now_iso());
    let (_, file) = project_with_attachment(&ctx, &root.join("one"), "One", &now_iso());
    assert_eq!(sweep_expired_attachments(&ctx), ExpiryReport { projects: 1, deleted: 0, failed: 0 });
    assert!(file.exists());
}

#[test]
fn an_empty_registry_has_nothing_to_sweep() {
    let temp = tempfile::tempdir().unwrap();
    let ctx = projects(&dunce::canonicalize(temp.path()).unwrap(), &now_iso());
    assert_eq!(sweep_expired_attachments(&ctx), ExpiryReport::default());
}

#[test]
fn the_census_reads_the_stores_registry_and_the_profiles_default_once() {
    // Absolute on every OS: "/data" has no drive on Windows, so it is not absolute there.
    let base = std::env::temp_dir();
    let storage_buf = base.join("data").join("workspaces");
    let profile_buf = base.join("data").join("profile");
    let (storage, profile) = (storage_buf.as_path(), profile_buf.as_path());
    assert_eq!(registry_roots(storage, Some(profile)), vec![storage.to_path_buf(), profile.join(".creator-workspaces")]);
    // Where the store already is the profile's default, it is read once.
    let same = profile.join(".creator-workspaces");
    assert_eq!(registry_roots(&same, Some(profile)), vec![same.clone()]);
    assert_eq!(registry_roots(storage, None), vec![storage.to_path_buf()]);
    // A relative profile folder is not trusted for a second root.
    assert_eq!(registry_roots(storage, Some(Path::new("relative"))), vec![storage.to_path_buf()]);
}

#[test]
fn each_pass_starts_once_per_tenant_for_the_life_of_the_process() {
    let set = Mutex::new(HashSet::new());
    assert!(Housekeeping::first(&set, "tenant-a"));
    assert!(!Housekeeping::first(&set, "tenant-a"));
    assert!(Housekeeping::first(&set, "tenant-b"));
}
