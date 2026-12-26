//! The person's page actions run on the agents' publication path: a new
//! version or a new page, by the person, replayed by its request id.
use super::super::{detail, publish, read_version};
use super::*;
use crate::registry;
use std::collections::BTreeMap;

struct Fixture {
    _temp: tempfile::TempDir,
    ctx: ProjectsContext,
    workspace: String,
    run_root: std::path::PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ProjectsContext {
            storage_root: temp.path().join("registry"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-11-27T02:00:00.000Z".into(),
            authorization: None,
        };
        std::fs::create_dir_all(&ctx.home_dir).unwrap();
        let workspace: String = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Reports","fidelityMode":"close"}))
            .unwrap()["workspace"]["id"].as_str().unwrap().into();
        let run_root = temp.path().join("agent-copy");
        std::fs::create_dir_all(&run_root).unwrap();
        Self { _temp: temp, ctx, workspace, run_root }
    }
    fn publish(&self, call: &str, html: &str, page: Option<&str>) -> String {
        std::fs::write(self.run_root.join("report.html"), html).unwrap();
        let mut args = json!({"title":"Weekly figures","path":"report.html"});
        if let Some(page) = page {
            args["page_id"] = json!(page);
            args["base_version"] = detail(&self.ctx, &self.workspace, page, None).unwrap()["version"].clone();
        }
        publish(&self.ctx, &self.workspace, "chat", "codex", "run-1", call, &self.run_root, args.as_object().unwrap()).unwrap()["page_id"]
            .as_str().unwrap().to_owned()
    }
}

#[test]
fn editing_replays_the_same_document_and_preserves_history_and_authorship() {
    let f = Fixture::new();
    let first = "<p>Prima</p>";
    let changed = "<p>Tampere · 42</p>";
    let page = f.publish("call-1", first, None);
    let receipt = edit_version(&f.ctx, &f.workspace, &page, 1, "save-0001", changed.into(), |html| {
        assert_eq!(html, changed);
        Ok(json!({"ok":true,"bytes":html.len(),"emptyBody":false}))
    }).unwrap();
    assert_eq!(receipt["version"], 2);
    assert_eq!(receipt["page_id"], page);
    assert_eq!(read_version(&f.ctx, &f.workspace, &page, Some(1)).unwrap(), first);
    let shown = detail(&f.ctx, &f.workspace, &page, None).unwrap();
    assert_eq!(shown["source"], changed);
    assert_eq!(shown["page"]["title"], "Weekly figures");
    assert_eq!(shown["page"]["createdBy"]["agent"], "codex");
    assert_eq!(shown["page"]["versions"][1]["by"], json!({"kind":"person"}));
    assert_eq!(shown["page"]["versions"][1]["checks"]["ok"], true);
    assert_eq!(std::fs::read_to_string(f.run_root.join("report.html")).unwrap(), first);

    // A disconnected client retries after a newer publication. It gets its
    // original receipt, not a second version and not a stale-version error.
    f.publish("call-2", "<p>Agent</p>", Some(&page));
    let retry = |base, html: &str| edit_version(
        &f.ctx, &f.workspace, &page, base, "save-0001", html.into(), |_| panic!("unexpected check"),
    );
    assert_eq!(retry(1, changed).unwrap(), receipt);
    assert_eq!(retry(1, "other").unwrap_err().status, 400);
    assert_eq!(retry(2, changed).unwrap_err().status, 400);
    assert_eq!(detail(&f.ctx, &f.workspace, &page, None).unwrap()["version"], 3);
}

#[test]
fn editing_refuses_a_stale_base_even_if_the_agent_publishes_during_the_check() {
    let f = Fixture::new();
    let page = f.publish("call-1", "<p>Prima</p>", None);
    let error = edit_version(&f.ctx, &f.workspace, &page, 1, "save-0001", "<p>Draft</p>".into(), |html| {
        f.publish("call-2", "<p>Agent</p>", Some(&page));
        Ok(json!({"ok":true,"bytes":html.len()}))
    }).unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (409, "page_version_conflict"));
    let stale = edit_version(&f.ctx, &f.workspace, &page, 1, "save-0002", "<p>Draft</p>".into(),
        |_| panic!("already stale before checking")).unwrap_err();
    assert_eq!(stale.status, 409);
    assert_eq!(read_version(&f.ctx, &f.workspace, &page, None).unwrap(), "<p>Agent</p>");
}

#[test]
fn edits_obey_the_utf8_byte_budget_and_reject_empty_or_mismatched_checks() {
    let f = Fixture::new();
    let page = f.publish("call-1", "<p>Prima</p>", None);
    let reject = |base, request, html| edit_version(
        &f.ctx, &f.workspace, &page, base, request, html, |_| panic!("invalid input reached the browser"),
    ).unwrap_err().status;
    assert_eq!(reject(0, "save-0001", "x".into()), 400);
    assert_eq!(reject(1, "short", "x".into()), 400);
    assert_eq!(reject(1, "save-0001", " \n ".into()), 400);
    assert_eq!(reject(1, "save-0001", "a\0b".into()), 400);
    let limit = super::super::MAX_BYTES;
    assert_eq!(reject(1, "save-0001", "ș".repeat(limit / 2 + 1)), 400);
    for checks in [json!({"bytes":1, "emptyBody":true}), json!({"bytes":2})] {
        assert_eq!(edit_version(&f.ctx, &f.workspace, &page, 1, "save-0001", "x".into(),
            |_| Ok(checks)).unwrap_err().status, 400);
    }
    let ok = edit_version(&f.ctx, &f.workspace, &page, 1, "save-0001", "ș".repeat(limit / 2),
        |html| Ok(json!({"ok":true,"bytes":html.len()}))).unwrap();
    assert_eq!(ok["version"], 2);
}

#[test]
fn restoring_a_version_makes_a_new_version_by_the_person_with_the_old_content() {
    let f = Fixture::new();
    let page = f.publish("call-1", "<p>Prima</p>", None);
    f.publish("call-2", "<p>A doua</p>", Some(&page));
    let receipt = restore_version(&f.ctx, &f.workspace, &page, 1, "restore-0001").unwrap();
    assert_eq!(receipt["version"], 3);
    assert_eq!(read_version(&f.ctx, &f.workspace, &page, Some(3)).unwrap(), "<p>Prima</p>");
    let shown = detail(&f.ctx, &f.workspace, &page, None).unwrap();
    let last = shown["page"]["versions"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["by"], json!({"kind":"person","restoredFrom":1}));
    // The same click again changes nothing; restoring the content already
    // latest makes no version either.
    assert_eq!(restore_version(&f.ctx, &f.workspace, &page, 1, "restore-0001").unwrap()["version"], 3);
    assert_eq!(restore_version(&f.ctx, &f.workspace, &page, 3, "restore-0002").unwrap()["version"], 3);
    // A person is not held to an agent turn's six publications.
    for (n, version) in [2u64, 1, 2, 1, 2, 1, 2].iter().enumerate() {
        restore_version(&f.ctx, &f.workspace, &page, *version, &format!("restore-1{n:03}")).unwrap();
    }
    assert_eq!(detail(&f.ctx, &f.workspace, &page, None).unwrap()["page"]["latestVersion"], 10);
    // A version that is not kept, a page that is not there, a request without its id.
    assert_eq!(restore_version(&f.ctx, &f.workspace, &page, 40, "restore-0003").unwrap_err().status, 400);
    assert_eq!(restore_version(&f.ctx, &f.workspace, "4f6c3d4e-1f2a-4b5c-8d9e-0a1b2c3d4e5f", 1, "restore-0004").unwrap_err().status, 404);
    assert_eq!(restore_version(&f.ctx, &f.workspace, &page, 1, "").unwrap_err().status, 400);
}

#[test]
fn keeping_a_working_file_makes_a_page_by_the_person_checked_once() {
    let f = Fixture::new();
    let folder = f.ctx.workspace_dir(&f.workspace).unwrap();
    std::fs::create_dir_all(folder.join("rapoarte")).unwrap();
    std::fs::write(folder.join("rapoarte/vanzari-noiembrie.html"), "<!doctype html><title>  Vânzări\n noiembrie </title><p>1200</p>").unwrap();
    let mut checked = 0;
    let receipt = keep_file_as_page(&f.ctx, &f.workspace, "rapoarte/vanzari-noiembrie.html", "keep-00001", |html| {
        checked += 1;
        Ok(json!({"bytes":html.len(),"emptyBody":false}))
    }).unwrap();
    assert_eq!(checked, 1);
    assert_eq!(receipt["version"], 1);
    let page = receipt["page_id"].as_str().unwrap().to_owned();
    let shown = detail(&f.ctx, &f.workspace, &page, None).unwrap();
    assert_eq!(shown["page"]["title"], "Vânzări noiembrie");
    assert_eq!(shown["page"]["createdBy"], json!({"conversationId":null,"agent":"person"}));
    assert_eq!(shown["page"]["versions"][0]["by"], json!({"kind":"person","keptFrom":"rapoarte/vanzari-noiembrie.html"}));
    assert_eq!(shown["page"]["source"], json!({"kind":"published"}));
    // The same click again is the same page.
    let again = keep_file_as_page(&f.ctx, &f.workspace, "rapoarte/vanzari-noiembrie.html", "keep-00001", |_| Ok(json!({"emptyBody":false}))).unwrap();
    assert_eq!(again["page_id"], receipt["page_id"]);
    assert_eq!(super::super::list(&f.ctx, &f.workspace).unwrap().len(), 1);
    // Outside the folder, not HTML, or an empty body: refused.
    assert_eq!(keep_file_as_page(&f.ctx, &f.workspace, "../x.html", "keep-00002", |_| Ok(json!({}))).unwrap_err().status, 400);
    assert_eq!(keep_file_as_page(&f.ctx, &f.workspace, "notes.txt", "keep-00003", |_| Ok(json!({}))).unwrap_err().status, 400);
    std::fs::write(folder.join("gol.html"), "  ").unwrap();
    assert_eq!(keep_file_as_page(&f.ctx, &f.workspace, "gol.html", "keep-00004", |_| Ok(json!({}))).unwrap_err().status, 400);
}

#[test]
fn keeping_a_file_of_an_agents_copy_never_takes_the_projects_file_of_the_same_name() {
    let f = Fixture::new();
    std::fs::write(f.ctx.workspace_dir(&f.workspace).unwrap().join("raport.html"), "<p>project</p>").unwrap();
    let manifest = registry::read_manifest_raw(&f.ctx, &f.workspace).unwrap();
    let copy = crate::git::owned_worktree_path(&f.ctx, &manifest, "conv-a");
    std::fs::create_dir_all(&copy).unwrap();
    std::fs::write(copy.join(".git"), "gitdir: fixture").unwrap();
    std::fs::write(copy.join("raport.html"), "<p>copy</p>").unwrap();
    // A thread without a copy works in the project.
    for (request, conversation, wanted) in [("keep-4001", Some("conv-a"), "<p>copy</p>"), ("keep-4002", Some("conv-b"), "<p>project</p>"), ("keep-4003", None, "<p>project</p>")] {
        let receipt = keep_file_as_page_from(&f.ctx, &f.workspace, "raport.html", request, conversation, |_| Ok(json!({"emptyBody":false}))).unwrap();
        assert_eq!(read_version(&f.ctx, &f.workspace, receipt["page_id"].as_str().unwrap(), Some(1)).unwrap(), wanted, "{conversation:?}");
    }
}

fn adopted_project(f: &Fixture) -> (String, std::path::PathBuf) {
    let root = f.ctx.home_dir.join("atlas");
    std::fs::create_dir(&root).unwrap();
    let created = registry::handle(
        &f.ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Atlas","rootDir":root}),
    ).unwrap();
    let id = created["workspace"]["id"].as_str().unwrap();
    assert_ne!(root, f.ctx.workspace_dir(id).unwrap());
    (id.into(), root)
}

#[test]
fn keeping_an_external_file_reads_the_project_and_stores_only_in_the_registry() {
    let f = Fixture::new();
    let (id, root) = adopted_project(&f);
    let registry = f.ctx.workspace_dir(&id).unwrap();
    let html = "<title>Atlas</title><p>Rezultat local</p>";
    for (name, request) in [("sample.html", "keep-1001"), ("other.html", "keep-1002")] {
        std::fs::write(root.join(name), html).unwrap();
        if name == "other.html" {
            std::fs::write(registry.join(name), "<p>Registry trap</p>").unwrap();
        }
        let receipt = keep_file_as_page(&f.ctx, &id, name, request, |source| {
            assert_eq!(source, html);
            Ok(json!({"bytes":source.len(),"emptyBody":false}))
        }).unwrap();
        let page = receipt["page_id"].as_str().unwrap();
        assert_eq!(receipt["version"], 1);
        assert_eq!(read_version(&f.ctx, &id, page, Some(1)).unwrap(), html);
        assert_eq!(std::fs::read_to_string(root.join(name)).unwrap(), html);
    }
    assert!(registry.join(".creator/pagini/store.json").is_file());
    assert!(!root.join(".creator/pagini").exists());
}

#[test]
fn keeping_an_external_file_refuses_missing_or_forbidden_sources_without_fallback() {
    let f = Fixture::new();
    let (id, root) = adopted_project(&f);
    let registry = f.ctx.workspace_dir(&id).unwrap();
    std::fs::write(registry.join("missing.html"), "<p>Registry trap</p>").unwrap();
    std::fs::write(root.join("private.txt"), "<p>Not HTML</p>").unwrap();
    for (path, status) in [
        ("missing.html", 404), ("../missing.html", 400), ("private.txt", 400), (".creator/page.html", 400),
    ] {
        let err = keep_file_as_page(&f.ctx, &id, path, "keep-2001", |_| {
            panic!("unexpected rendering of {path}")
        }).unwrap_err();
        assert_eq!(err.status, status);
    }
    let outside = f.ctx.home_dir.join("outside.html");
    std::fs::write(&outside, "<p>Other project</p>").unwrap();
    std::fs::hard_link(&outside, root.join("alias.html")).unwrap();
    assert!(keep_file_as_page(&f.ctx, &id, "alias.html", "keep-2002", |_| {
        panic!("unexpected rendering of a linked file")
    }).is_err());
    assert!(super::super::list(&f.ctx, &id).unwrap().is_empty());
}

#[test]
fn keeping_an_external_file_requires_edit_access_and_the_registered_folder() {
    struct ReadOnly;
    impl crate::WorkspaceAuthorization for ReadOnly {
        fn authorize(&self, _: &ProjectsContext, _: &Value, action: &str) -> ProjectsResult<()> {
            assert_eq!(action, "workspace.edit");
            Err(ProjectsError::new(403, "forbidden", "Read only"))
        }
    }
    let f = Fixture::new();
    let (id, root) = adopted_project(&f);
    let mut reader = f.ctx.clone();
    reader.authorization = Some(std::sync::Arc::new(ReadOnly));
    std::fs::write(root.join("sample.html"), "<p>Atlas</p>").unwrap();
    let refuse = |ctx: &ProjectsContext| {
        keep_file_as_page(ctx, &id, "sample.html", "keep-3001", |_| {
            panic!("unauthorized content reached the renderer")
        }).unwrap_err()
    };
    assert_eq!(refuse(&reader).status, 403);
    std::fs::rename(&root, f.ctx.home_dir.join("original")).unwrap();
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("sample.html"), "<p>Other project</p>").unwrap();
    let replaced = refuse(&f.ctx);
    assert_eq!((replaced.status, replaced.code.as_str()), (409, "folder_replaced"));
}

#[test]
fn a_title_comes_from_the_document_or_the_file_name() {
    assert_eq!(title_of("<html><TITLE>Raport\tlunar</TITLE>", "a/b.html"), "Raport lunar");
    assert_eq!(title_of("<p>fără titlu</p>", "a/plan-de_lucru.HTML"), "plan de lucru");
    assert_eq!(title_of("<title></title>", "x.html"), "x");
    assert_eq!(title_of(&format!("<title>{}</title>", "a".repeat(80)), "x.html").chars().count(), 60);
}

#[test]
fn draft_reopens_guards_other_writers_and_expires_after_promotion() {
    let f = Fixture::new();
    let page = f.publish("call-1", "<p>First</p>", None);
    let save = |who, html:&str| write_draft(&f.ctx,&f.workspace,&page,1,who,html.into());
    let read = || read_draft(&f.ctx,&f.workspace,&page).unwrap();
    let html = "<p>Saved locally</p>";
    save("draft-001", html).unwrap();
    assert_eq!(read().unwrap()["source"], html);
    assert!(save("draft-002", "").is_err());
    assert!(restore_version_at(&f.ctx,&f.workspace,&page,1,"restore-001",Some(1)).is_err());
    save("draft-001","").unwrap();
    assert!(read().is_none());
    save("draft-001",html).unwrap();
    edit_version(&f.ctx,&f.workspace,&page,1,"save-001",html.into(),|s|Ok(json!({"bytes":s.len()}))).unwrap();
    assert!(read().is_none());
    assert!(save("draft-001","stale").is_err());
    assert!(restore_version_at(&f.ctx,&f.workspace,&page,1,"restore-001",Some(1)).is_err());
}

#[test]
fn delete_page_with_retired_draft() {
    let f = Fixture::new();
    let page = f.publish("call-1", "<p>First</p>", None);
    write_draft(&f.ctx,&f.workspace,&page,1,"draft-001","<p>New</p>".into()).unwrap();
    write_draft(&f.ctx,&f.workspace,&page,1,"draft-001",String::new()).unwrap();
    super::super::delete_page(&f.ctx,&f.workspace,&page).unwrap();
    assert!(detail(&f.ctx,&f.workspace,&page,None).is_err());
}

#[test]
fn page_issue_preserves_publication_errors_and_never_commits_a_rejected_edit() {
    let f = Fixture::new();
    let page = f.publish("call-1", "<p>Original</p>", None);
    let rejected = |html: String, checks: Value| {
        edit_version(&f.ctx, &f.workspace, &page, 1, "save-0001", html, |_| Ok(checks)).unwrap_err()
    };
    for (error, issue, legacy) in [
        (rejected("x".repeat(super::super::MAX_BYTES + 1), json!({})), "page_too_large", "The page exceeds the 2 MiB size limit."),
        (rejected("<p></p>".into(), json!({"emptyBody":true})), "page_empty", "The page body is empty."),
        (rejected("<p>A</p>".into(), json!({"bytes":1})), "page_check_mismatch", "The page check does not describe this document."),
        (restore_version(&f.ctx, &f.workspace, &page, 9, "save-0002").unwrap_err(), "page_version_gone", "This version is no longer kept."),
    ] {
        let response = crate::http::error_response(error);
        assert_eq!(response.status, 400);
        let wire: Value = serde_json::from_slice(&response.encoded_body()).unwrap();
        assert_eq!(wire, json!({"ok":false,"code":"invalid_publication","error":legacy,"pageIssue":issue}));
    }
    assert_eq!(detail(&f.ctx, &f.workspace, &page, None).unwrap()["version"], 1);
}
