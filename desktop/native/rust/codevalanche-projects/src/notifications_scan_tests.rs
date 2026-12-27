//! Speed audit item 8 (2026-11-08): the unread scan opens every project once.
use super::*;
use std::path::Path;

fn context() -> (tempfile::TempDir, ProjectsContext) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tmp");
    std::fs::create_dir_all(&base).unwrap();
    let t = tempfile::tempdir_in(base).unwrap();
    let c = ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-08T12:00:00.000Z".into(),
        authorization: None,
    };
    (t, c)
}

fn project(c: &ProjectsContext, name: &str, read: &[bool]) -> String {
    let created =
        registry::handle(c, "POST", None, &BTreeMap::new(), &json!({ "name": name })).unwrap();
    let id = created["workspace"]["id"].as_str().unwrap().to_owned();
    let conversations: Vec<Value> = read
        .iter()
        .enumerate()
        .map(|(i, read)| {
            json!({"id": format!("c{i}"), "workspaceId": id, "title": format!("{name} {i}"),
                "createdAt": c.now, "updatedAt": format!("2026-11-08T12:00:0{i}.000Z"),
                "lastRunId": format!("run-{i}"), "lastActivityId": format!("activity-{i}"),
                "lastActivityOrder": format!("{}|1|{i}", c.now),
                "readAt": if *read { json!(c.now) } else { Value::Null }})
        })
        .collect();
    let root = c.workspace_dir(&id).unwrap();
    std::fs::write(
        root.join(".creator/conversations.json"),
        serde_json::to_vec(&json!({ "workspaceId": id, "conversations": conversations })).unwrap(),
    )
    .unwrap();
    id
}

/// The scan as it was before: the list, then `get` for every row.
fn scan_before(c: &ProjectsContext) -> Value {
    let mut items = vec![];
    for workspace in registry::list(c).unwrap() {
        let m = registry::get(c, registry::text(&workspace, "id")).unwrap();
        let w: Workspace = serde_json::from_value(workspace).unwrap();
        items.extend(unread(&w, &PersistedSources.conversations(c, &m).unwrap()).into_iter().map(|row| json!(row)));
    }
    items.sort_by(|a, b| registry::text(b, "updatedAt").cmp(registry::text(a, "updatedAt")));
    json!({"ok": true, "unreadCount": items.len(), "items": items})
}

#[test]
fn native_unread_projection_matches_the_preserved_node_fixture() -> ProjectsResult<()> {
    let oracle: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/fn1-projects/registry-notifications-node.json"
    )))?;
    let input = &oracle["input"];
    let conversations: Vec<Value> = serde_json::from_value(input["conversations"].clone())?;
    assert_eq!(conversations.len(), 9);
    let projected = project_unread(&input["workspace"], &conversations)?;
    assert_eq!(projected, oracle["unread"]);
    assert_eq!(projected.as_array().map(Vec::len), Some(5));
    // A draft (nothing happened in it yet) is not an unread answer.
    let mut draft = conversations[0].clone();
    draft["lastActivityId"] = Value::Null;
    assert_eq!(project_unread(&input["workspace"], &[draft])?, json!([]));
    Ok(())
}

#[test]
fn the_unread_scan_opens_every_project_once_and_answers_as_before() {
    let (_t, c) = context();
    project(&c, "Alpha", &[false, true, false]);
    project(&c, "Beta", &[true]);
    let gamma = project(&c, "Gamma", &[false, false]);
    std::fs::write(
        c.workspace_dir(&gamma).unwrap().join(".creator/archive-deletions.json"),
        serde_json::to_vec(&json!([{"conversationId": "c1", "projectId": gamma, "deletedAt": c.now, "runIds": ["run-1"]}])).unwrap(),
    )
    .unwrap();
    let expected = scan_before(&c);
    assert_eq!(expected["unreadCount"], 3, "{expected}");
    let projects = registry::list(&c).unwrap().len();
    registry::MANIFEST_OPENS.with(|opens| opens.set(0));
    let answer = handle(
        &c,
        "GET",
        "unread-notifications",
        &BTreeMap::new(),
        &Value::Null,
    )
    .unwrap();
    assert_eq!(answer, expected);
    assert_eq!(registry::MANIFEST_OPENS.with(|opens| opens.get()), projects);
}

#[test]
fn studio_visible_read_combined_registry_still_opens_every_project_once() {
    let (_t, c) = context();
    let selected = project(&c, "Selected", &[false]);
    let other = project(&c, "Other", &[true]);
    project(&c, "Third", &[]);
    let preference = json!({"modelId":"selected-after-load","reasoningEffort":null});
    crate::preferences::write_model(&c, &registry::get(&c, &selected).unwrap(), &preference).unwrap();

    registry::MANIFEST_OPENS.with(|opens| opens.set(0));
    let registry_only = registry::handle(&c, "GET", None, &BTreeMap::new(), &Value::Null).unwrap();
    let dedicated = registry::handle(&c, "GET", Some(&selected), &BTreeMap::new(), &Value::Null).unwrap();
    let separate_count = registry::MANIFEST_OPENS.with(|opens| opens.replace(0));
    assert_eq!(separate_count, 4);

    let query = BTreeMap::from([("studioWorkspaceId".into(), selected.clone())]);
    let combined = registry::handle(&c, "GET", None, &query, &Value::Null).unwrap();
    let combined_count = registry::MANIFEST_OPENS.with(|opens| opens.get());
    assert_eq!(combined_count, 3);
    assert_eq!(combined["workspaces"], registry_only["workspaces"]);
    assert_eq!(combined["studioSelection"]["workspace"], dedicated["workspace"]);
    assert_eq!(combined["studioSelection"]["studioModelPreference"], preference);
    assert!(combined["studioSelection"].get("tree").is_none());

    let guard = |_: &std::path::Path, id: Option<&str>| {
        if id == Some(selected.as_str()) {
            return Err(crate::ProjectsError::new(403, "test_forbidden", "Selected is outside this route's scope"));
        }
        Ok(())
    };
    let denied = registry::handle_with_root_guard(
        &c, "GET", None, &query, &Value::Null,
        &crate::preferences::ExistingProjectsSettings,
        &registry::NoScheduledProjectAuthorities,
        &registry::NoProjectAgentState,
        Some(&guard),
    ).unwrap();
    assert!(denied.get("studioSelection").is_none());
    assert!(denied["workspaces"].as_array().unwrap().iter().any(|row| row["id"] == other));
    println!("workspace_manifest_read_calls_before={separate_count} after={combined_count} admitted_projects=3");
}

#[test]
fn visible_read_registry_opens_only_the_changed_manifest_contents() {
    let (_t, c) = context();
    let selected = project(&c, "Selected", &[false]);
    let other = project(&c, "Sibling", &[true]);
    project(&c, "Third", &[]);
    let query = BTreeMap::from([("studioWorkspaceId".into(), selected.clone())]);
    let get = |query: &BTreeMap<String, String>| registry::handle(&c, "GET", None, query, &Value::Null).unwrap();
    registry::MANIFEST_CONTENT_READS.with(|reads| reads.set((0, 0)));
    let initial = get(&BTreeMap::new());
    let cold = registry::MANIFEST_CONTENT_READS.with(|reads| reads.replace((0, 0)));
    println!("cold manifest reads={} bytes={}", cold.0, cold.1);
    assert_eq!(initial["workspaces"].as_array().unwrap().len(), 3);
    let unchanged = get(&query);
    let warm = registry::MANIFEST_CONTENT_READS.with(|reads| reads.replace((0, 0)));
    println!("stable manifest reads={} bytes={}", warm.0, warm.1);
    assert_eq!(warm, (0, 0));
    assert_eq!(unchanged["workspaces"], initial["workspaces"]);

    let old = c.workspace_dir(&other).unwrap().join(".creator/workspace.json");
    let before = crate::fs::read_json(&old).unwrap();
    let mut next = before.clone();
    next["name"] = json!("Edited!");
    crate::fs::write_json(&old, &next).unwrap();
    let edited = get(&query);
    let changed = registry::MANIFEST_CONTENT_READS.with(|reads| reads.replace((0, 0)));
    println!("edited manifest reads={} bytes={}", changed.0, changed.1);
    assert_eq!(changed.0, 1);
    let edited = edited["workspaces"].as_array().unwrap().iter().find(|row| row["id"] == other).unwrap();
    assert_eq!(edited["name"], "Edited!");
    assert_eq!(edited["updatedAt"], before["updatedAt"]);

    let entry = c.workspace_dir(&other).unwrap();
    let displaced = c.storage_root.join("displaced-synthetic-project");
    std::fs::rename(&entry, &displaced).unwrap();
    assert!(!get(&query)["workspaces"].as_array().unwrap().iter().any(|row| row["id"] == other));
    std::fs::rename(&displaced, &entry).unwrap();
    assert!(get(&query)["workspaces"].as_array().unwrap().iter().any(|row| row["name"] == "Edited!"));
    let marker = entry.join("registry-removed.json");
    crate::fs::write_json(&marker, &json!({"workspaceId":other,"tenantId":c.tenant_id,"removedAt":c.now,"note":"Fixture removal"})).unwrap();
    assert!(!get(&query)["workspaces"].as_array().unwrap().iter().any(|row| row["id"] == other));
    std::fs::remove_file(&marker).unwrap();

    next["ownerId"] = json!("another-user");
    crate::fs::write_json(&old, &next).unwrap();
    assert!(!get(&query)["workspaces"].as_array().unwrap().iter().any(|row| row["id"] == other));
    next["ownerId"] = before["ownerId"].clone();
    crate::fs::write_json(&old, &next).unwrap();
    assert!(get(&query)["workspaces"].as_array().unwrap().iter().any(|row| row["id"] == other));
}

#[cfg(windows)]
#[test]
fn request_manifest_reads_contents_once_and_checks_each_new_load() {
    let (_t, c) = context();
    let id = project(&c, "Selected", &[]);
    let reads = || registry::MANIFEST_CONTENT_READS.with(|count| count.replace((0, 0)).0);
    reads();
    let before = registry::get(&c, &id).unwrap();
    assert_eq!(reads(), 3);
    for _ in 0..2 {
        assert_eq!(registry::get_with_request_manifest_source(&c, &id).unwrap(), before);
        assert_eq!(reads(), 1);
    }

    let file = c.workspace_dir(&id).unwrap().join(".creator/workspace.json");
    let mut manifest = crate::fs::read_json(&file).unwrap();
    manifest["name"] = json!("Renamed");
    crate::fs::write_json(&file, &manifest).unwrap();
    let current = registry::get_with_request_manifest_source(&c, &id).unwrap();
    assert_eq!(current["name"], "Renamed");
    assert_eq!(reads(), 1);
    for (field, invalid) in [
        ("id", "synthetic-other-project"),
        ("tenantId", "synthetic-other-tenant"),
        ("ownerId", "synthetic-other-owner"),
    ] {
        let mut changed = manifest.clone();
        changed[field] = json!(invalid);
        crate::fs::write_json(&file, &changed).unwrap();
        let before = registry::get(&c, &id).unwrap_err();
        let after = registry::get_with_request_manifest_source(&c, &id).unwrap_err();
        assert_eq!((after.status, after.code), (before.status, before.code), "{field}");
    }
}
