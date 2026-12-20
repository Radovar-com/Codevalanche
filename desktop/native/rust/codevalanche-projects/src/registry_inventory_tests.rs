use crate::registry::*;

#[test]
fn current_registry_has_one_locked_location_read_and_rechecks_after_deletion() {
    let (_dir, ctx) = inventory();
    let id = "cws_locked";
    let path = project(&ctx, id);
    let root = ctx.workspace_dir(id).unwrap();
    let initial = get(&ctx, id).unwrap();
    REQUEST_POINTER_READS.with(|n| n.set(0));
    assert_eq!(get_with_request_manifest_source(&ctx, id).unwrap(), initial);
    assert_eq!(REQUEST_POINTER_READS.with(|n| n.replace(0)), 1);

    let ledger = path.with_file_name("archive-deletions.json");
    disk::write_json(&ledger, &json!([{
        "conversationId": "cwc_gone", "projectId": id, "deletedAt": ctx.now,
        "runIds": ["run_gone"]
    }])).unwrap();
    assert!(!conversation_deletions::settled(&ctx, &root, id).unwrap());
    assert_eq!(get_with_request_manifest_source(&ctx, id).unwrap(), initial);
    fs::rename(&ledger, ledger.with_extension("before")).unwrap();
    assert!(!conversation_deletions::settled(&ctx, &root, id).unwrap());
    assert_eq!(get_with_request_manifest_source(&ctx, id).unwrap(), initial);
    assert_eq!(disk::read_json(&ledger).unwrap()[0]["conversationId"], "cwc_gone");
    let mut doc = disk::read_json(&path).unwrap();
    doc["ownerId"] = json!("other-user");
    disk::write_json(&path, &doc).unwrap();
    assert_eq!(get_with_request_manifest_source(&ctx, id).unwrap_err().status, 403);
}

#[test]
fn run_manifest_confirms_live_owner_and_avoids_repeated_location_reads() {
    let (_dir, ctx) = inventory();
    let id = "cws_grant";
    let path = project(&ctx, id);
    let initial = ctx.manifest(id).unwrap();
    REQUEST_POINTER_READS.with(|n| n.set(0));
    assert_eq!(read_manifest_for_run(&ctx, id).unwrap(), initial);
    let reads = REQUEST_POINTER_READS.with(|n| n.replace(0));
    assert_eq!(reads, 1, "location checks per grant confirmation");
    let mut changed = disk::read_json(&path).unwrap();
    changed["ownerId"] = json!("other-user");
    disk::write_json(&path, &changed).unwrap();
    let current = read_manifest_for_run(&ctx, id).unwrap();
    assert_eq!(current, ctx.manifest(id).unwrap());
    assert_eq!(ctx.authorize_workspace(&current, "agent.run").unwrap_err().status, 403);
    changed["tenantId"] = json!("other-tenant");
    disk::write_json(&path, &changed).unwrap();
    assert_eq!(read_manifest_for_run(&ctx, id).unwrap_err().status, 404);
}

#[test]
fn request_rechecks_the_adopted_project_without_repeating_migration_probes() {
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
    struct Policy(AtomicBool);
    impl crate::WorkspaceAuthorization for Policy {
        fn authorize(&self, _: &ProjectsContext, _: &Value, action: &str) -> ProjectsResult<()> {
            assert_eq!(action, "workspace.read");
            if self.0.load(Ordering::Relaxed) {
                Ok(())
            } else {
                Err(error(403, "withdrawn", "Access denied"))
            }
        }
    }

    let (dir, mut ctx) = inventory();
    let id = "cws_current";
    let path = project(&ctx, id);
    let root = dir.path().join("adopted");
    fs::create_dir_all(root.join(".creator")).unwrap();
    let pointer = path.with_file_name("workspace-root.json");
    disk::write_json(&pointer, &json!({
        "schemaVersion": 2, "rootDir": path_text(&root),
        "rootIdentity": identity::capture(&root).unwrap(),
    })).unwrap();
    let mut doc = disk::read_json(&path).unwrap();
    doc["gitManagement"] = json!("external_read_only");
    doc["rootDir"] = json!(path_text(&root));
    disk::write_json(&path, &doc).unwrap();
    let read = |ctx: &ProjectsContext| get_with_request_manifest_source(ctx, id);
    let expected = get(&ctx, id).unwrap();
    let policy = Arc::new(Policy(AtomicBool::new(true)));
    ctx.authorization = Some(policy.clone());
    REQUEST_POINTER_READS.with(|n| n.set(0));
    assert_eq!(read(&ctx).unwrap(), expected);
    let reads = REQUEST_POINTER_READS.with(|n| n.replace(0));
    assert!((1..=2).contains(&reads), "pointer reads per stable request: {reads}");

    policy.0.store(false, Ordering::Relaxed);
    assert_eq!(read(&ctx).unwrap_err().status, 403);
    ctx.authorization = None;
    doc["ownerId"] = json!("other-user");
    disk::write_json(&path, &doc).unwrap();
    assert_eq!(read(&ctx).unwrap_err().status, 403);
    doc["ownerId"] = json!(ctx.owner_id);
    disk::write_json(&path, &doc).unwrap();
    assert_eq!(read(&ctx).unwrap(), expected);

    let parked = dir.path().join("original");
    fs::rename(&root, &parked).unwrap();
    fs::create_dir(&root).unwrap();
    assert_eq!(read(&ctx).unwrap_err().code, "folder_replaced");
    fs::rename(&root, dir.path().join("replacement")).unwrap();
    fs::rename(&parked, &root).unwrap();
    assert_eq!(read(&ctx).unwrap(), expected);
    fs::rename(&pointer, pointer.with_extension("parked")).unwrap();
    assert_eq!(read(&ctx).unwrap_err().code, "missing_workspace_pointer");
}

fn inventory() -> (tempfile::TempDir, ProjectsContext) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("storage"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-08T12:00:00.000Z".into(),
        authorization: None,
    };
    (dir, ctx)
}

fn project(ctx: &ProjectsContext, id: &str) -> PathBuf {
    let root = ctx.workspace_dir(id).unwrap();
    fs::create_dir_all(root.join(".creator")).unwrap();
    let path = root.join(".creator/workspace.json");
    let manifest = json!({
        "id": id, "name": id, "slug": id, "rootDir": path_text(&root),
        "ownerId": ctx.owner_id, "tenantId": ctx.tenant_id,
        "templateId": "general_code_project", "gitManagement": "codevalanche",
        "gitInitialized": false, "createdAt": ctx.now, "updatedAt": ctx.now,
    });
    disk::write_json(&path, &manifest).unwrap();
    path
}

fn counts() -> (usize, usize, usize) {
    let (reads, bytes) = MANIFEST_CONTENT_READS.with(|c| c.replace((0, 0)));
    (MANIFEST_OPENS.with(|c| c.replace(0)), reads, bytes)
}

#[cfg(windows)]
#[test]
fn inventories_read_each_stable_document_once_per_load() {
    let (_dir, ctx) = inventory();
    let n = 12;
    let bytes: usize = (0..n)
        .map(|i| project(&ctx, &format!("cws_inventory_{i}")))
        .map(|path| fs::metadata(path).unwrap().len() as usize)
        .sum();
    counts();
    let reference = list_with_manifest_reader(&ctx, read_manifest, |_, m| m).unwrap();
    let original = counts();
    assert_eq!(reference.len(), n);
    let rows: Vec<_> = reference.iter().map(|(row, _)| row.clone()).collect();
    assert_eq!(list(&ctx).unwrap(), rows);
    let first = counts();
    assert_eq!(list(&ctx).unwrap(), rows);
    let repeated = counts();
    assert_eq!(list_with_manifests(&ctx).unwrap(), reference);
    let full = counts();
    assert_eq!(list_for_folder_owner(&ctx).unwrap(), rows);
    let candidates = counts();
    println!(
        "inventory (loads, reads, bytes) reference={original:?} list={first:?} repeat={repeated:?} full={full:?} candidates={candidates:?}"
    );
    assert_eq!(original, (n, 3 * n, 3 * bytes));
    for measured in [first, repeated, full, candidates] {
        assert_eq!(measured, (n, n, bytes));
    }
}

#[test]
fn inventories_recheck_visibility_and_recover_after_invalid_data() {
    let (_dir, mut ctx) = inventory();
    let path = project(&ctx, "cws_alpha");
    let mut doc = disk::read_json(&path).unwrap();
    assert_eq!(list(&ctx).unwrap()[0]["name"], "cws_alpha");
    let bytes = fs::metadata(&path).unwrap().len();
    doc["name"] = json!("cws_bravo");
    disk::write_json(&path, &doc).unwrap();
    assert_eq!(fs::metadata(&path).unwrap().len(), bytes);
    assert_eq!(list_with_manifests(&ctx).unwrap()[0].1["name"], "cws_bravo");

    ctx.owner_id = "other-user".into();
    assert!(list(&ctx).unwrap().is_empty());
    assert!(list_with_manifests(&ctx).unwrap().is_empty());
    assert_eq!(list_for_folder_owner(&ctx).unwrap()[0]["name"], "cws_bravo");
    doc["ownerId"] = json!(ctx.owner_id);
    doc["lifecycle"] = json!("creating");
    disk::write_json(&path, &doc).unwrap();
    assert!(list_binding_candidates(&ctx).unwrap().is_empty());

    doc["lifecycle"] = json!("ready");
    doc["tenantId"] = json!("other-tenant");
    disk::write_json(&path, &doc).unwrap();
    assert!(list_binding_candidates(&ctx).unwrap().is_empty());
    let marker = path.with_file_name("registry-unreadable.json");
    assert!(marker.is_file());
    doc["tenantId"] = json!(ctx.tenant_id);
    doc["templateId"] = json!("retired-template");
    disk::write_json(&path, &doc).unwrap();
    assert_eq!(list(&ctx).unwrap()[0]["name"], "cws_bravo");
    assert!(!marker.exists());
    assert_eq!(
        disk::read_json(&path).unwrap()["templateId"],
        "general_code_project"
    );
}

#[test]
fn inventory_uses_the_manifest_rewritten_by_recovery_for_both_results() {
    use sha2::{Digest, Sha256};

    let (_dir, ctx) = inventory();
    let id = "cws_recovered";
    let path = project(&ctx, id);
    let root = ctx.workspace_dir(id).unwrap();
    let bytes = b"completed\n";
    fs::write(root.join("recovered.txt"), bytes).unwrap();
    let later = "2026-11-08T13:00:00.000Z";
    let journal = path.with_file_name("mutation-journal.json");
    disk::write_json(
        &journal,
        &json!({
            "version": 1, "workspaceId": id, "runId": "recover-run",
            "source": "assistant", "actor": "assistant", "summary": "Recovery fixture",
            "files": [{
                "relativePath": "recovered.txt", "action": "write",
                "contentSha256": format!("{:x}", Sha256::digest(bytes)),
                "previousContentSha256": null
            }],
            "turnId": null, "createdAt": later
        }),
    )
    .unwrap();
    assert_eq!(disk::read_json(&path).unwrap()["updatedAt"], ctx.now);
    let entries = list_with_manifests(&ctx).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].0["updatedAt"], later);
    assert_eq!(entries[0].1["updatedAt"], later);
    assert_eq!(disk::read_json(&path).unwrap()["updatedAt"], later);
    assert!(!journal.exists());

    // On a cache hit a newly arrived journal must still take precedence.
    let next = "2026-11-08T14:00:00.000Z";
    assert_eq!(get_with_request_manifest_source(&ctx, id).unwrap()["updatedAt"], later);
    disk::write_json(&journal, &json!({
        "version": 1, "workspaceId": id, "runId": "recover-again",
        "source": "assistant", "actor": "assistant", "summary": "New recovery",
        "files": [{
            "relativePath": "recovered.txt", "action": "write",
            "contentSha256": format!("{:x}", Sha256::digest(bytes)),
            "previousContentSha256": null
        }],
        "turnId": null, "createdAt": next
    })).unwrap();
    assert_eq!(get_with_request_manifest_source(&ctx, id).unwrap()["updatedAt"], next);
    assert_eq!(disk::read_json(&path).unwrap()["updatedAt"], next);
    assert!(!journal.exists());
}

#[test]
fn owner_replacement_during_a_load_invalidates_the_decoded_document() {
    let (_dir, ctx) = inventory();
    let id = "cws_replaced";
    let path = project(&ctx, id);
    let original = fs::metadata(&path).unwrap();
    let cache = Mutex::new(std::collections::VecDeque::new());
    let checkpoints = std::cell::Cell::new(0);
    counts();
    let manifest = read_manifest_with(&ctx, id, |file| {
        let doc = super::read_document(&ctx, file, &cache)?;
        checkpoints.set(checkpoints.get() + 1);
        if checkpoints.get() == 1 {
            let mut next = doc.clone();
            next["ownerId"] = json!("other-user");
            disk::write_json(file, &next)?;
            let handle = fs::OpenOptions::new().write(true).open(file)?;
            handle.set_modified(original.modified()?)?;
            assert_eq!(handle.metadata()?.len(), original.len());
        }
        Ok(doc)
    })
    .unwrap();
    assert_eq!(checkpoints.get(), 3);
    assert_eq!(manifest["ownerId"], "other-user");
    assert_eq!(
        ctx.authorize_workspace(&summary(&manifest), "workspace.read")
            .unwrap_err()
            .status,
        403
    );
    #[cfg(windows)]
    assert_eq!(counts(), (1, 2, 2 * original.len() as usize));
}

#[test]
fn access_is_decided_again_on_the_summary_even_when_the_file_is_unchanged() {
    use std::sync::{Arc, Mutex};

    struct Policy(Mutex<Vec<Value>>);
    impl crate::WorkspaceAuthorization for Policy {
        fn authorize(&self, _: &ProjectsContext, row: &Value, action: &str) -> ProjectsResult<()> {
            assert_eq!(action, "workspace.read");
            let mut calls = self.0.lock().unwrap();
            calls.push(row.clone());
            if calls.len() == 1 {
                Ok(())
            } else {
                Err(error(403, "", "Access denied"))
            }
        }
    }

    let (_dir, mut ctx) = inventory();
    project(&ctx, "cws_policy");
    let policy = Arc::new(Policy(Mutex::new(Vec::new())));
    ctx.authorization = Some(policy.clone());
    let row = list(&ctx).unwrap().pop().unwrap();
    assert!(row.get("brief").is_none());
    assert!(list(&ctx).unwrap().is_empty());
    assert!(list_with_manifests(&ctx).unwrap().is_empty());
    assert_eq!(list_binding_candidates(&ctx).unwrap(), [row.clone()]);
    assert_eq!(*policy.0.lock().unwrap(), vec![row; 3]);
}

#[test]
fn large_documents_are_reread_at_each_checkpoint() {
    let (_dir, ctx) = inventory();
    let path = project(&ctx, "cws_large");
    let mut doc = disk::read_json(&path).unwrap();
    doc["brief"] = json!("x".repeat(64 * 1024));
    disk::write_json(&path, &doc).unwrap();
    let bytes = fs::metadata(path).unwrap().len() as usize;
    counts();
    assert_eq!(
        list_with_manifests(&ctx).unwrap()[0].1["brief"],
        doc["brief"]
    );
    assert_eq!(counts(), (1, 3, 3 * bytes));
}

#[test]
fn traversal_budget_lists_a_scoped_storage_root_once() {
    let (_dir, mut ctx) = inventory();
    ctx.storage_root = ctx.tenant_root().unwrap();
    for i in 0..12 {
        project(&ctx, &format!("cws_inventory_{i}"));
    }
    DIRECTORY_LISTINGS.with(|n| n.set(0));
    counts();
    let rows = list(&ctx).unwrap();
    assert_eq!(rows.len(), 12);
    assert_eq!(counts().0, 12);
    let listings = DIRECTORY_LISTINGS.with(|n| n.replace(0));
    println!("traversal_budget: 12 projects, {listings} directory listings");
    assert_eq!(listings, 1);
}

#[test]
fn discovery_and_open_agree_on_tenant_and_legacy_precedence() {
    let (_dir, mut ctx) = inventory();
    let tenant = ctx.tenant_root().unwrap();
    let nested = tenant.join(&ctx.tenant_id);
    let id = "cws_shared";
    for root in [&ctx.storage_root, &nested, &tenant] {
        let path = root.join(id).join(".creator");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("workspace.json"), "{}").unwrap();
        let (found, _, external) = locations(&ctx, id, ManagedRootCheck::CaptureHere).unwrap();
        assert_eq!(found, root.join(id));
        assert!(!external);
        assert_eq!(ids(&ctx).unwrap().into_iter().collect::<Vec<_>>(), [id]);
    }
    ctx.tenant_id = "other-tenant".into();
    assert!(ids(&ctx).unwrap().is_empty());
    assert_eq!(read_manifest_raw(&ctx, id).unwrap_err().status, 404);
    ctx.tenant_id = "..".into();
    assert_eq!(ids(&ctx).unwrap_err().status, 403);
}

#[test]
fn studio_switches_large_manifests_and_keeps_only_the_admitted_selection() {
    let (_dir, mut ctx) = inventory();
    let ids = ["cws_a", "cws_b"];
    for id in ids {
        let path = project(&ctx, id);
        let mut m = disk::read_json(&path).unwrap();
        m["brief"] = json!(id.repeat(4096));
        disk::write_json(&path, &m).unwrap();
        let root = ctx.workspace_dir(id).unwrap();
        fs::write(root.join(format!("{id}.txt")), "file").unwrap();
    }
    let select = |ctx: &ProjectsContext, id: &str| {
        let query = BTreeMap::from([("studioWorkspaceId".into(), id.to_owned())]);
        handle(ctx, "GET", None, &query, &Value::Null).unwrap()
    };
    for id in ids {
        let combined = select(&ctx, id);
        let rows = combined["workspaces"].as_array().unwrap();
        assert_eq!(rows.iter().map(|row| text(row, "id")).collect::<Vec<_>>(), ids);
        assert!(rows.iter().all(|row| row.get("brief").is_none()));
        let direct = handle(&ctx, "GET", Some(id), &BTreeMap::new(), &Value::Null).unwrap();
        assert_eq!(combined["studioSelection"]["workspace"], direct["workspace"]);
        assert_eq!(direct["workspace"]["brief"], id.repeat(4096));
        let tree = crate::files::list_tree(&ctx, &direct["workspace"]).unwrap();
        assert!(!tree["entries"].as_array().unwrap().is_empty());
        assert_eq!(direct["tree"], tree["entries"]);
        assert_eq!(direct["treeTruncated"], tree["truncated"]);
    }
    ctx.owner_id = "another-owner".into();
    let denied = select(&ctx, ids[1]);
    assert_eq!(denied["workspaces"], json!([]));
    assert!(denied.get("studioSelection").is_none());
    assert_eq!(handle(&ctx, "GET", Some(ids[1]), &BTreeMap::new(), &Value::Null).unwrap_err().status, 403);
}
