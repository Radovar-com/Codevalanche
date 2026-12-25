mod support;
use codevalanche_projects::{bindings, registry, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
#[derive(Debug)]
struct Admin;
impl codevalanche_projects::context::WorkspaceAuthorization for Admin {
    fn authorize(
        &self,
        _: &ProjectsContext,
        _: &Value,
        _: &str,
    ) -> codevalanche_projects::ProjectsResult<()> {
        Ok(())
    }
}
fn oracle() -> Value {
    platform_paths(
        serde_json::from_str(include_str!(
            "../../../../../tests/fixtures/fn1-projects/bindings-node.json"
        ))
        .unwrap(),
    )
}
/// The recorded Node oracle was captured on Windows, where Node writes
/// `$ROOT\home\a` (`$ROOT\\home\\a` inside serialized JSON). On every other
/// platform Node joins the same path with `/`, so only the separators of
/// `$ROOT`-relative paths are adjusted; every other byte must still match.
fn platform_paths(v: Value) -> Value {
    if cfg!(windows) {
        return v;
    }
    match v {
        Value::String(s) => Value::String(
            regex::Regex::new(r#"\$ROOT(?:(?:\\\\|\\)[^\\"\s]+)+"#)
                .unwrap()
                .replace_all(&s, |m: &regex::Captures| {
                    m[0].replace(r"\\", "/").replace('\\', "/")
                })
                .into_owned(),
        ),
        Value::Array(values) => Value::Array(values.into_iter().map(platform_paths).collect()),
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(k, v)| (k, platform_paths(v)))
                .collect(),
        ),
        other => other,
    }
}
fn fixture() -> (tempfile::TempDir, ProjectsContext, Value, Value) {
    let base =
        Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    fs::create_dir_all(&base).unwrap();
    let real = base.canonicalize().unwrap();
    let spelling = real.to_string_lossy();
    let t = tempfile::tempdir_in(Path::new(
        spelling.strip_prefix(r"\\?\").unwrap_or(&spelling),
    ))
    .unwrap();
    let mut c = ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: Some(std::sync::Arc::new(Admin)),
    };
    let create = |leaf: &str, name: &str| {
        let root = c.home_dir.join(leaf);
        fs::create_dir_all(&root).unwrap();
        registry::handle(
            &c,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":name,"rootDir":root}),
        )
        .unwrap()["workspace"]
            .clone()
    };
    let a = create("a", "Binding A");
    c.now = "2026-10-28T12:00:01.000Z".into();
    let root = c.home_dir.join("b");
    fs::create_dir_all(&root).unwrap();
    let b = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Binding B","rootDir":root}),
    )
    .unwrap()["workspace"]
        .clone();
    (t, c, a, b)
}

fn normalized(v: Value, c: &ProjectsContext, a: &str, b: &str) -> Value {
    match v {
        Value::String(s) => {
            let root = c.storage_root.parent().unwrap().to_string_lossy();
            let escaped = serde_json::to_string(root.as_ref()).unwrap();
            let escaped = &escaped[1..escaped.len() - 1];
            let text = s
                .replace(escaped, "$ROOT")
                .replace(root.as_ref(), "$ROOT")
                .replace(a, "$A")
                .replace(b, "$B");
            Value::String(
                regex::Regex::new(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z")
                    .unwrap()
                    .replace_all(&text, regex::NoExpand("$TIME"))
                    .into_owned(),
            )
        }
        Value::Array(values) => {
            Value::Array(values.into_iter().map(|v| normalized(v, c, a, b)).collect())
        }
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(k, v)| (k, normalized(v, c, a, b)))
                .collect(),
        ),
        other => other,
    }
}

#[test]
fn two_concurrent_binds_cannot_claim_one_catalog_project() {
    let (_t, c, a, b) = fixture();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let mut workers = vec![];
    for m in [&a, &b] {
        let c = c.clone();
        let barrier = barrier.clone();
        let id = m["id"].as_str().unwrap().to_string();
        workers.push(std::thread::spawn(move || {
            barrier.wait();
            bindings::bind_workspace_to_project(&c, &id, "cards-management")
        }));
    }
    let results = workers
        .into_iter()
        .map(|w| w.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| r.as_ref().is_err_and(|e| e.code == "already_bound"))
            .count(),
        1
    );
    let rows = bindings::list_workspace_project_bindings(&c).unwrap();
    assert_eq!(
        rows.iter()
            .filter(|row| row.project_context_id.as_deref() == Some("cards-management"))
            .count(),
        1
    );
}
/// B-2 sweep: the catalog's TypeScript sources (`data/projects.ts`,
/// `lib/projects/workspaceProjectBinding.ts`, `projectContextIdAliases.ts`)
/// were deleted before n10, so `bindings_catalog.json` is the authority now
/// and the drift check against them (`scripts/fn1/bindings-oracle.mts`,
/// archived) could only fail. What stays checkable is that the catalog
/// holds together: unique ids, an alias for every id, the two maps inverse
/// to each other, and every alias resolving back to its id.
#[test]
fn the_bindings_catalog_is_consistent() {
    let catalog: Value = serde_json::from_str(include_str!("../src/bindings_catalog.json")).unwrap();
    assert_eq!(catalog["schemaVersion"], 1);
    let ids: Vec<&str> = catalog["catalogIds"].as_array().unwrap().iter().map(|id| id.as_str().unwrap()).collect();
    assert!(!ids.is_empty());
    let unique: std::collections::BTreeSet<&str> = ids.iter().copied().collect();
    assert_eq!(unique.len(), ids.len(), "duplicate catalog ids: {ids:?}");
    let to_alias = catalog["studioUrlIdByCatalogId"].as_object().unwrap();
    let to_id = catalog["catalogIdByStudioUrlId"].as_object().unwrap();
    assert_eq!(to_alias.keys().map(String::as_str).collect::<std::collections::BTreeSet<_>>(), unique, "an alias for every id, none for another");
    assert_eq!(to_alias.len(), to_id.len(), "the two maps have the same size");
    for (id, alias) in to_alias {
        let alias = alias.as_str().unwrap();
        assert_eq!(to_id.get(alias).and_then(Value::as_str), Some(id.as_str()), "{alias} maps back to {id}");
        assert_eq!(bindings::resolve_project_context_id_to_catalog(Some(alias)).as_deref(), Some(id.as_str()));
        assert_eq!(bindings::resolve_project_context_id_to_catalog(Some(id)).as_deref(), Some(id.as_str()));
    }
    assert_eq!(bindings::list_valid_project_context_ids(), ids);
}
#[test]
fn ordinary_owner_cannot_rebind_or_unbind_a_project_bound_workspace() {
    let (_t, c, a, _) = fixture();
    let aid = a["id"].as_str().unwrap();
    let project = "codevalanche-sample-workspace";
    bindings::bind_workspace_to_project(&c, aid, project).unwrap();
    let file = c
        .workspace_dir(aid)
        .unwrap()
        .join(".creator/workspace.json");
    let before = fs::read(&file).unwrap();
    let mut owner = c.clone();
    owner.authorization = None;
    let expected = oracle()["stages"]["ownerDenied"].clone();
    for error in [
        bindings::bind_workspace_to_project(&owner, aid, project).unwrap_err(),
        bindings::unbind_workspace_from_project(&owner, aid).unwrap_err(),
    ] {
        assert_eq!(error.status, expected["status"].as_u64().unwrap() as u16);
        assert_eq!(error.message, expected["message"]);
    }
    assert_eq!(fs::read(file).unwrap(), before);
}
#[test]
fn a_hidden_existing_binding_still_prevents_a_duplicate_without_id_disclosure() {
    let (_t, c, a, b) = fixture();
    let aid = a["id"].as_str().unwrap();
    let bid = b["id"].as_str().unwrap();
    bindings::bind_workspace_to_project(&c, aid, "cards-management").unwrap();
    let file = c
        .workspace_dir(bid)
        .unwrap()
        .join(".creator/workspace.json");
    let before = fs::read(&file).unwrap();
    let mut owner = c.clone();
    owner.authorization = None;
    let error = bindings::bind_workspace_to_project(&owner, bid, "cards-management").unwrap_err();
    assert_eq!(error.status, 403);
    assert!(!error.message.contains(aid));
    assert_eq!(fs::read(file).unwrap(), before);
    assert_eq!(
        bindings::list_workspace_project_bindings(&c)
            .unwrap()
            .iter()
            .filter(|row| row.project_context_id.as_deref() == Some("cards-management"))
            .count(),
        1
    );
}
#[test]
fn trusted_admin_can_bind_shared_resource_without_changing_its_owner() {
    let (_t, c, _, b) = fixture();
    let bid = b["id"].as_str().unwrap();
    let file = c
        .workspace_dir(bid)
        .unwrap()
        .join(".creator/workspace.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    manifest["ownerId"] = json!("resource-collaborator");
    codevalanche_projects::fs::write_json(&file, &manifest).unwrap();
    let result = bindings::bind_workspace_to_project(&c, bid, "wealth-management").unwrap();
    assert_eq!(result["ownerId"], "resource-collaborator");
    assert_eq!(c.owner_id, "local-user");
    assert_eq!(
        bindings::unbind_workspace_from_project(&c, bid).unwrap()["ownerId"],
        "resource-collaborator"
    );
}
#[test]
fn legacy_duplicate_lookup_returns_the_first_latest_registry_summary() {
    let (_t, mut c, a, b) = fixture();
    let aid = a["id"].as_str().unwrap();
    let bid = b["id"].as_str().unwrap();
    c.now = "2026-10-28T12:00:02.000Z".into();
    registry::set_project_context_id(&c, aid, Some("onboarding-platform")).unwrap();
    c.now = "2026-10-28T12:00:03.000Z".into();
    registry::set_project_context_id(&c, bid, Some("onboarding-platform")).unwrap();
    assert_eq!(
        bindings::get_workspace_for_project(&c, "onboarding-platform")
            .unwrap()
            .unwrap()["id"],
        bid
    );
    let error = bindings::bind_workspace_to_project(&c, aid, "onboarding-platform").unwrap_err();
    assert_eq!(error.code, "already_bound");
    assert!(error.message.contains(bid));
}
#[test]
fn the_coordinator_summary_is_published_and_removed_without_touching_updated_at() {
    let (_t, c, a, _b) = fixture();
    let aid = a["id"].as_str().unwrap();
    let before = registry::get(&c, aid).unwrap();
    let summary = json!({"sourceRevision":1,"coordinatorConversationId":"cwc_lead","lifecycle":"active","goal":"Ship","modelId":"m","modelLabel":null,"providerId":null,"working":true,"lastActivityAt":null,"counts":{"total":2,"verified":null,"working":1,"queued":1,"waiting":0,"accepted":0,"notVerified":0,"stopped":0},"oldestAttention":null,"waitingCount":0});
    let saved = registry::set_coordinator_summary(&c, aid, Some(&summary)).unwrap();
    assert_eq!(saved["coordinatorSummary"], summary);
    assert_eq!(saved["updatedAt"], before["updatedAt"]);
    let rows = registry::list(&c).unwrap();
    assert_eq!(rows.iter().find(|row| row["id"] == aid).unwrap()["coordinatorSummary"], summary);
    let removed = registry::set_coordinator_summary(&c, aid, None).unwrap();
    assert!(removed.get("coordinatorSummary").is_none());
}
#[test]
fn a_finished_mission_card_is_published_and_listed() {
    // Missions (owner, 8 Nov 2026): a mission that ended by itself carries
    // `finishedAt`, so the sidebar shows it finished.
    let (_t, c, a, _b) = fixture();
    let aid = a["id"].as_str().unwrap();
    let mut summary = json!({"sourceRevision":4,"coordinatorConversationId":"cwc_lead","lifecycle":"active","goal":"Ship","modelId":null,"modelLabel":null,"providerId":null,"working":false,"lastActivityAt":null,"counts":{"total":1,"verified":null,"working":0,"queued":0,"waiting":0,"accepted":1,"notVerified":0,"stopped":0},"oldestAttention":null,"waitingCount":0,"finishedAt":"2026-11-08T21:00:00.000Z"});
    let saved = registry::set_coordinator_summary(&c, aid, Some(&summary)).unwrap();
    assert_eq!(saved["coordinatorSummary"]["finishedAt"], "2026-11-08T21:00:00.000Z");
    let rows = registry::list(&c).unwrap();
    assert_eq!(rows.iter().find(|row| row["id"] == aid).unwrap()["coordinatorSummary"], summary);
    // Reopened: the field is gone again.
    summary.as_object_mut().unwrap().remove("finishedAt");
    let saved = registry::set_coordinator_summary(&c, aid, Some(&summary)).unwrap();
    assert!(saved["coordinatorSummary"].get("finishedAt").is_none());
}
#[test]
fn a_card_that_waits_for_the_limit_or_watches_only_its_own_keeps_the_project_listed() {
    // The missions engine puts these keys on the card. A manifest the registry
    // cannot read takes the whole project out of the app.
    let (_t, c, a, _b) = fixture();
    let aid = a["id"].as_str().unwrap();
    let file = registry::metadata_root(&c, &a).unwrap().join(".creator/workspace.json");
    let marker = file.with_file_name("registry-unreadable.json");
    let card = json!({"sourceRevision":4,"coordinatorConversationId":"cwc_lead","lifecycle":"active","goal":"Ship","modelId":null,"modelLabel":null,"providerId":null,"working":false,"lastActivityAt":null,"counts":{"total":1,"verified":null,"working":0,"queued":0,"waiting":0,"accepted":0,"notVerified":0,"stopped":0},"oldestAttention":null,"waitingCount":0});
    for keys in [&["waitingForLimit"][..], &["watchOnlyOwn"][..], &["waitingForLimit", "watchOnlyOwn"][..]] {
        let mut summary = card.clone();
        for key in keys {
            summary[*key] = json!(true);
        }
        let mut manifest: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        manifest["coordinatorSummary"] = summary.clone();
        std::fs::write(&file, serde_json::to_vec(&manifest).unwrap()).unwrap();
        // An older build already marked this project unreadable.
        std::fs::write(&marker, br#"{"schemaVersion":1}"#).unwrap();
        let rows = registry::list(&c).unwrap();
        let row = rows.iter().find(|row| row["id"] == aid).expect("the project stays listed");
        assert_eq!(row["coordinatorSummary"], summary, "{keys:?}");
        assert!(!marker.exists(), "the project opens again after the older build's mark");
        assert_eq!(registry::get(&c, aid).unwrap()["coordinatorSummary"], summary);
        let saved = registry::set_coordinator_summary(&c, aid, Some(&summary)).unwrap();
        assert_eq!(saved["coordinatorSummary"], summary);
    }
}
#[test]
fn a_native_manifest_rewrite_keeps_the_lead_summary_and_the_list_shows_it() {
    let (_t, mut c, a, _b) = fixture();
    let aid = a["id"].as_str().unwrap();
    let file = registry::metadata_root(&c, &a).unwrap().join(".creator/workspace.json");
    let summary = json!({"sourceRevision":3,"coordinatorConversationId":"lead","lifecycle":"active","goal":"Ship","modelId":null,"modelLabel":null,"providerId":null,"working":false,"lastActivityAt":null,"counts":{"total":0,"verified":0,"working":0,"queued":0,"waiting":0,"accepted":0,"notVerified":0,"stopped":0},"oldestAttention":null,"waitingCount":0});
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    manifest["coordinatorSummary"] = summary.clone();
    std::fs::write(&file, serde_json::to_vec(&manifest).unwrap()).unwrap();
    c.now = "2026-10-28T12:00:02.000Z".into();
    registry::set_project_context_id(&c, aid, Some("onboarding-platform")).unwrap();
    let saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved["coordinatorSummary"], summary);
    let rows = registry::list(&c).unwrap();
    let row = rows.iter().find(|row| row["id"] == aid).unwrap();
    assert_eq!(row["coordinatorSummary"], summary);
}
