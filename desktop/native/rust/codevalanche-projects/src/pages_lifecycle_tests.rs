//! Verify both native deletion paths after reopening an isolated published page in a fresh process.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Layout {
    Managed,
    Adopted,
    LegacyAdopted,
}

/// Reopen and delete in a fresh test process so an in-memory index cannot satisfy this check.
fn verify_deletion(test_name: &str, layout: Layout) {
    const FIXTURE: &str = "CODEVALANCHE_PAGE_LIFECYCLE_TEST_FIXTURE";
    if let Ok(serialized) = std::env::var(FIXTURE) {
        let data: Value = serde_json::from_str(&serialized).unwrap();
        let base = Path::new(data["base"].as_str().unwrap());
        assert!(base
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        assert_eq!(
            disk::read_to_string(base.join("page-lifecycle-fixture")).unwrap(),
            data["nonce"].as_str().unwrap()
        );
        let ctx = ProjectsContext {
            storage_root: base.join("registry"),
            profile_dir: base.join("profile"),
            home_dir: base.join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-11-26T19:31:00.000Z".into(),
            authorization: None,
        };
        let workspace = data["workspace"].as_str().unwrap();
        let id = data["id"].as_str().unwrap();
        assert_eq!(read(&ctx, workspace, id).unwrap(), "<script>1</script>");
        let receipt = registry::handle(
            &ctx,
            "DELETE",
            Some(workspace),
            &BTreeMap::new(),
            &Value::Null,
        )
        .unwrap();
        assert_eq!(receipt["result"]["ok"], true);
        return;
    }
    let f = Fixture::new();
    let (workspace, code) = if layout != Layout::Managed {
        let code = f.ctx.home_dir.join("adopted");
        disk::create_dir(&code).unwrap();
        let project = registry::handle(
            &f.ctx,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":"Adopted","rootDir":code}),
        )
        .unwrap();
        (
            project["workspace"]["id"].as_str().unwrap().to_owned(),
            code,
        )
    } else {
        (
            f.workspace.clone(),
            f.ctx.workspace_dir(&f.workspace).unwrap(),
        )
    };
    let legacy_manifest = if layout == Layout::LegacyAdopted {
        let registry = f.ctx.workspace_dir(&workspace).unwrap();
        let historical = code.join(".creator");
        disk::create_dir(&historical).unwrap();
        let path = historical.join("workspace.json");
        disk::rename(registry.join(".creator/workspace.json"), &path).unwrap();
        disk::write(
            registry.join(".creator/workspace-root.json"),
            serde_json::to_vec(&json!({"rootDir":code})).unwrap(),
        )
        .unwrap();
        Some((path.clone(), disk::read(path).unwrap()))
    } else {
        None
    };
    let person_page = code.join("pagini").join("index.html");
    disk::create_dir_all(person_page.parent().unwrap()).unwrap();
    disk::write(&person_page, b"the person's original document").unwrap();
    let receipt = publish(
        &f.ctx,
        &workspace,
        "chat",
        "codex",
        "turn",
        "call",
        &f.run_root,
        f.args().as_object().unwrap(),
    )
    .unwrap();
    let id = receipt["page_id"].as_str().unwrap();
    let root = storage_root(&f.ctx.workspace_dir(&workspace).unwrap(), &workspace, false)
        .unwrap()
        .unwrap();
    assert!(root.join(id).join("v0001/index.html").is_file());
    if layout == Layout::LegacyAdopted {
        assert!(
            f.ctx
                .workspace_dir(&workspace)
                .unwrap()
                .join(".creator/workspace.json")
                .is_file(),
            "First publication must prepare the existing registry deletion path"
        );
    }
    let nonce = Uuid::new_v4().to_string();
    disk::write(f._temp.path().join("page-lifecycle-fixture"), &nonce).unwrap();
    let payload = json!({"workspace":workspace,"id":id,"base":f._temp.path(),"nonce":nonce});
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test_name, "--nocapture"])
        .env(FIXTURE, payload.to_string())
        .output()
        .unwrap();
    let output = String::from_utf8_lossy(&child.stdout);
    assert!(
        child.status.success() && output.contains("1 passed"),
        "{output}\n{}",
        String::from_utf8_lossy(&child.stderr)
    );
    assert_eq!(
        disk::read(&person_page).unwrap(),
        b"the person's original document"
    );
    assert!(
        !root.exists(),
        "Published content and receipts survived project deletion"
    );
    assert!(read(&f.ctx, &workspace, id).is_err());
    if let Some((path, expected)) = legacy_manifest {
        assert_eq!(disk::read(path).unwrap(), expected);
    }
}

#[test]
fn managed_project_deletion_removes_published_pages_after_restart_and_preserves_personal_html() {
    verify_deletion(concat!(module_path!(),"::managed_project_deletion_removes_published_pages_after_restart_and_preserves_personal_html")
        .strip_prefix("codevalanche_projects::").unwrap(), Layout::Managed);
}

#[test]
fn adopted_project_deletion_removes_published_pages_after_restart_and_preserves_personal_html() {
    verify_deletion(concat!(module_path!(),"::adopted_project_deletion_removes_published_pages_after_restart_and_preserves_personal_html")
        .strip_prefix("codevalanche_projects::").unwrap(), Layout::Adopted);
}

#[test]
fn legacy_publication_then_direct_deletion_preserve_external_manifest_and_personal_html() {
    verify_deletion(concat!(module_path!(),"::legacy_publication_then_direct_deletion_preserve_external_manifest_and_personal_html")
        .strip_prefix("codevalanche_projects::").unwrap(), Layout::LegacyAdopted);
}
