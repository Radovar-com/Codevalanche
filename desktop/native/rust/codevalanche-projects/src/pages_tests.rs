//! Exercise both sides of the page store's commit boundary using only isolated project registries.
use super::*;
use std::{collections::BTreeMap, fs as disk};

struct Fixture {
    _temp: tempfile::TempDir,
    ctx: ProjectsContext,
    workspace: String,
    run_root: PathBuf,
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
            now: "2026-11-26T19:30:00.000Z".into(),
            authorization: None,
        };
        disk::create_dir_all(&ctx.home_dir).unwrap();
        let workspace = Self::create_project(&ctx, "Reports");
        let run_root = temp.path().join("agent-copy");
        disk::create_dir_all(&run_root).unwrap();
        disk::write(run_root.join("report.html"), "<script>1</script>").unwrap();
        Self {
            _temp: temp,
            ctx,
            workspace,
            run_root,
        }
    }
    fn create_project(ctx: &ProjectsContext, name: &str) -> String {
        registry::handle(
            ctx,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":name,"fidelityMode":"close"}),
        )
        .unwrap()["workspace"]["id"]
            .as_str()
            .unwrap()
            .into()
    }
    fn args(&self) -> Value {
        json!({"title":"Weekly figures","path":"report.html"})
    }
    fn publish(&self, run: &str, call: &str, args: &Value) -> ProjectsResult<Value> {
        publish(
            &self.ctx,
            &self.workspace,
            "chat",
            "codex",
            run,
            call,
            &self.run_root,
            args.as_object().unwrap(),
        )
    }
    fn root(&self) -> PathBuf {
        storage_root(
            &self.ctx.workspace_dir(&self.workspace).unwrap(),
            &self.workspace,
            false,
        )
        .unwrap()
        .unwrap()
    }
}

#[test]
fn durable_project_scoped_pages_use_the_run_copy_and_replay_the_original_receipt() {
    let f = Fixture::new();
    disk::write(
        f.ctx
            .workspace_dir(&f.workspace)
            .unwrap()
            .join("report.html"),
        "wrong project copy",
    )
    .unwrap();
    let first = f.publish("r", "a", &f.args()).unwrap();
    let id = first["page_id"].as_str().unwrap();
    let ctx_after_restart = f.ctx.clone();
    assert_eq!(
        first,
        json!({"page_id":id,"version":1,"link":format!("codevalanche://page/{id}"),"checks":null})
    );
    assert_eq!(
        read(&ctx_after_restart, &f.workspace, id).unwrap(),
        "<script>1</script>"
    );
    assert_eq!(
        list(&ctx_after_restart, &f.workspace).unwrap()[0]["createdBy"],
        json!({"conversationId":"chat","agent":"codex"})
    );
    let mut update = f.args();
    update["page_id"] = json!(id);
    update["base_version"] = json!(1);
    assert_eq!(f.publish("r", "b", &update).unwrap(), first);
    disk::write(f.run_root.join("report.html"), "<h1>Next result</h1>").unwrap();
    assert_eq!(f.publish("r", "c", &update).unwrap()["version"], 2);
    assert_eq!(f.publish("r", "a", &f.args()).unwrap(), first);
    assert!(f.publish("r", "a", &update).is_err());
    assert_eq!(
        disk::read_to_string(f.root().join(id).join("v0001/index.html")).unwrap(),
        "<script>1</script>"
    );
    let second = Fixture::create_project(&f.ctx, "Other");
    let missing_id = Uuid::new_v4().to_string();
    let absent = read(&f.ctx, &second, &missing_id).unwrap_err();
    let foreign = read(&f.ctx, &second, id).unwrap_err();
    assert_eq!(
        (absent.status, absent.code, absent.message),
        (foreign.status, foreign.code, foreign.message)
    );
    let mut other_args = update.clone();
    let foreign = publish(
        &f.ctx,
        &second,
        "chat",
        "codex",
        "r",
        "c",
        &f.run_root,
        other_args.as_object().unwrap(),
    )
    .unwrap_err();
    other_args["page_id"] = json!(missing_id);
    let absent = publish(
        &f.ctx,
        &second,
        "chat",
        "codex",
        "r",
        "c",
        &f.run_root,
        other_args.as_object().unwrap(),
    )
    .unwrap_err();
    assert_eq!(
        (absent.status, absent.message),
        (foreign.status, foreign.message)
    );
}

#[test]
fn interrupted_create_is_repaired_even_if_source_changes_before_retry() {
    let f = Fixture::new();
    store::STOP_AFTER_HTML.with(|flag| flag.set(true));
    assert_eq!(
        f.publish("r", "1", &f.args()).unwrap_err().code,
        "interrupted"
    );
    assert!(list(&f.ctx, &f.workspace).unwrap().is_empty());
    let root = f.root();
    let id = store::page_ids(&root).unwrap()[0];
    assert!(root.join(store::version_path(id, 1)).is_file());
    assert!(!root.join(id.to_string()).join("pagina.json").exists());
    disk::write(
        f.run_root.join("report.html"),
        "different after interruption",
    )
    .unwrap();
    let receipt = f.publish("r", "1", &f.args()).unwrap();
    assert_eq!(receipt["page_id"], id.to_string());
    assert_eq!(
        read(&f.ctx, &f.workspace, &id.to_string()).unwrap(),
        "<script>1</script>"
    );
    assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 1);
    assert_eq!(f.publish("r", "1", &f.args()).unwrap(), receipt);
}

#[test]
fn publication_applies_path_length_content_and_turn_limits() {
    let f = Fixture::new();
    let mut args = f.args();
    for path in [
        "../report.html",
        "C:/outside.html",
        "dir//report.html",
        "folder%20/report.html",
        ".git/report.html",
        "credentials/report.html",
        "report.txt",
        "CON/report.html",
        "//share/report.html",
    ] {
        args["path"] = json!(path);
        assert!(f.publish("r", "1", &args).is_err(), "{path}");
    }
    let source = f.run_root.join("report.html");
    args = f.args();
    args["title"] = json!("one");
    assert!(f.publish("r", "1", &args).is_err());
    args = f.args();
    args["summary"] = json!("ș".repeat(201));
    assert!(f.publish("r", "1", &args).is_err());
    args = f.args();
    args["workspace_id"] = json!("override");
    assert!(f.publish("r", "1", &args).is_err());
    disk::write(&source, [0xff]).unwrap();
    assert!(f.publish("r", "1", &f.args()).is_err());
    disk::write(&source, b"text\0hidden").unwrap();
    assert!(f.publish("r", "1", &f.args()).is_err());
    disk::write(&source, "x".repeat(MAX_BYTES + 1)).unwrap();
    assert!(f
        .publish("r", "1", &f.args())
        .unwrap_err()
        .message
        .contains("2 MiB"));
    disk::write(&source, "x".repeat(MAX_BYTES)).unwrap();
    let one = f.publish("r", "1", &f.args()).unwrap();
    args = f.args();
    args["page_id"] = one["page_id"].clone();
    args["base_version"] = json!(1);
    disk::write(&source, "small update").unwrap();
    for i in 2..=MAX_CALLS {
        args["base_version"] = f.publish("r", &i.to_string(), &args).unwrap()["version"].clone();
    }
    assert!(f
        .publish("r", "7", &args)
        .unwrap_err()
        .message
        .contains("six"));
    assert_eq!(f.publish("r", "1", &f.args()).unwrap(), one);
    f.publish("next turn", "7", &args).unwrap();
}

#[test]
fn source_alias_to_outside_the_copy_is_refused() {
    let f = Fixture::new();
    let outside = f._temp.path().join("private.html");
    disk::write(&outside, "outside").unwrap();
    disk::hard_link(&outside, f.run_root.join("alias.html")).unwrap();
    let mut args = f.args();
    args["path"] = json!("alias.html");
    assert!(f.publish("r", "1", &args).is_err());
    let folder = f._temp.path().join("outside");
    disk::create_dir(&folder).unwrap();
    disk::write(folder.join("outside.html"), "private").unwrap();
    let link = f.run_root.join("link");
    #[cfg(windows)]
    {
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&folder)
            .output()
            .unwrap();
        assert!(
            made.status.success(),
            "{}",
            String::from_utf8_lossy(&made.stderr)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&folder, &link).unwrap();
    args["path"] = json!("link/outside.html");
    assert!(f.publish("r", "2", &args).is_err());
}

#[test]
fn simultaneous_retries_create_one_page_and_charge_one_call() {
    let f = Fixture::new();
    std::thread::scope(|scope| {
        let a = scope.spawn(|| f.publish("turn", "same", &f.args()).unwrap());
        let b = scope.spawn(|| f.publish("turn", "same", &f.args()).unwrap());
        assert_eq!(a.join().unwrap(), b.join().unwrap());
    });
    assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 1);
}

#[test]
fn version_and_project_limits_preserve_first_and_latest_documents() {
    let f = Fixture::new();
    let first = f.publish("1", "call", &f.args()).unwrap();
    let mut args = f.args();
    args["page_id"] = first["page_id"].clone();
    let id = first["page_id"].as_str().unwrap();
    for i in 2..=51 {
        args["base_version"] = json!(i - 1);
        disk::write(f.run_root.join("report.html"), format!("version {i}")).unwrap();
        f.publish(&i.to_string(), "call", &args).unwrap();
    }
    let folder = f.root().join(id);
    let record = fs::read_json(&folder.join("pagina.json")).unwrap();
    assert_eq!(record["versions"].as_array().unwrap().len(), MAX_VERSIONS);
    assert_eq!(record["versions"][0]["version"], 1);
    assert_eq!(record["versions"][1]["version"], 3);
    assert!(!folder.join("v0002/index.html").exists());
    for i in 32..=51 {
        assert_eq!(
            disk::read_to_string(folder.join(format!("v{i:04}/index.html"))).unwrap(),
            format!("version {i}")
        );
    }
    for _ in 1..MAX_PAGES {
        disk::create_dir(f.root().join(Uuid::new_v4().to_string())).unwrap();
    }
    assert!(f
        .publish("next", "create", &f.args())
        .unwrap_err()
        .message
        .contains("200 pages"));
    args["base_version"] = json!(51);
    assert_eq!(f.publish("next", "update", &args).unwrap()["version"], 51);
}

#[test]
fn adopted_project_with_legacy_in_tree_manifest_stores_pages_only_in_the_registry() {
    let f = Fixture::new();
    let external = f.ctx.home_dir.join("external");
    disk::create_dir(&external).unwrap();
    let created = registry::handle(
        &f.ctx,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Old project","fidelityMode":"close","rootDir":external}),
    )
    .unwrap();
    let id = created["workspace"]["id"].as_str().unwrap();
    let workspace = f.ctx.workspace_dir(id).unwrap();
    let historical = external.join(".creator");
    disk::create_dir_all(&historical).unwrap();
    disk::rename(
        workspace.join(".creator/workspace.json"),
        historical.join("workspace.json"),
    )
    .unwrap();
    let m = registry::read_manifest_raw(&f.ctx, id).unwrap();
    assert!(registry::equal_path(
        &f.ctx.metadata_root(&m).unwrap(),
        &external
    ));
    let page = publish(
        &f.ctx,
        id,
        "chat",
        "claude",
        "run",
        "call",
        &f.run_root,
        f.args().as_object().unwrap(),
    )
    .unwrap();
    let root = storage_root(&workspace, id, false).unwrap().unwrap();
    assert_eq!(
        root,
        workspace.canonicalize().unwrap().join(".creator/pagini")
    );
    assert!(!external.join("pagini").exists());
    assert!(!historical.join("pagini").exists());
    assert_eq!(
        read(&f.ctx, id, page["page_id"].as_str().unwrap()).unwrap(),
        "<script>1</script>"
    );
}

#[test]
fn publication_requires_edit_authority_and_all_reads_require_project_access() {
    struct Reader;
    impl crate::WorkspaceAuthorization for Reader {
        fn authorize(&self, _: &ProjectsContext, _: &Value, action: &str) -> ProjectsResult<()> {
            if action == "workspace.read" {
                Ok(())
            } else {
                Err(ProjectsError::new(
                    403,
                    "forbidden",
                    "Workspace access denied.",
                ))
            }
        }
    }
    let mut f = Fixture::new();
    let first = f.publish("1", "call", &f.args()).unwrap();
    let page_id = first["page_id"].as_str().unwrap();
    f.ctx.authorization = Some(std::sync::Arc::new(Reader));
    assert_eq!(f.publish("2", "call", &f.args()).unwrap_err().status, 403);
    assert!(read(&f.ctx, &f.workspace, page_id).is_ok());
    f.ctx.owner_id = "other-account".into();
    f.ctx.authorization = None;
    assert_eq!(read(&f.ctx, &f.workspace, page_id).unwrap_err().status, 403);
    assert_eq!(list(&f.ctx, &f.workspace).unwrap_err().status, 403);
}

#[path = "pages_lifecycle_tests.rs"]
mod lifecycle;

#[path = "pages_git_tests.rs"]
mod git_visibility;
#[path="pages_stage_one_tests.rs"]
mod versions;
#[path="pages_boards_tests.rs"]
mod boards;
#[path = "pages_journal_tests.rs"]
mod journal;

#[test]
fn working_html_rejections_match_for_keep_read_and_publish() {
    let f = Fixture::new();
    for path in ["report.txt", "../report.html"] {
        let mut args = f.args();
        args["path"] = json!(path);
        for error in [
            f.publish("run", "call", &args).unwrap_err(),
            read_working_html(&f.ctx, &f.workspace, &f.run_root, path).unwrap_err(),
            keep_file_as_page(&f.ctx, &f.workspace, path, "keep-001", |_| {
                Ok(json!({"unexpected":true}))
            }).unwrap_err(),
        ] {
            let response = crate::http::error_response(error);
            assert_eq!(response.status, 400);
            assert_eq!(response.body, json!({
                "ok": false, "code": "invalid_publication", "pageIssue": "page_html",
                "error": "Choose an HTML file inside the working folder."
            }));
        }
    }
    let html = "<p>Example</p>";
    disk::write(f.run_root.join("Report.HTML"), html).unwrap();
    assert_eq!(read_working_html(&f.ctx, &f.workspace, &f.run_root, "Report.HTML").unwrap(), html);
}

#[test]
fn oversized_page_export_does_not_replace_the_original() {
    let f = Fixture::new();
    let receipt = f.publish("first", "one", &f.args()).unwrap();
    let id = receipt["page_id"].as_str().unwrap();
    let original = read_version(&f.ctx, &f.workspace, id, Some(1)).unwrap();
    let result = browser_export(&f.ctx, &f.workspace, id, Some(1), |_| Ok("x".repeat(MAX_BYTES * 2)));
    let response = crate::http::error_response(result.unwrap_err());
    assert_eq!(response.status, 400);
    assert_eq!(response.body, json!({
        "ok": false, "code": "invalid_publication", "pageIssue": "page_export_too_large",
        "error": "The exported page is too large."
    }));
    assert_eq!(read_version(&f.ctx, &f.workspace, id, Some(1)).unwrap(), original);
}

#[test]
fn a_damaged_page_is_listed_as_damaged_beside_the_good_ones_and_its_file_stays() {
    let f = Fixture::new();
    let good = f.publish("1", "call", &f.args()).unwrap();
    let mut args = f.args();
    args["title"] = json!("Cut short");
    let bad = f.publish("2", "call", &args).unwrap()["page_id"].as_str().unwrap().to_owned();
    let good_row = list(&f.ctx, &f.workspace).unwrap().into_iter().find(|row| row["pageId"] == good["page_id"]).unwrap();
    let file = f.root().join(&bad).join("pagina.json");
    let whole = disk::read_to_string(&file).unwrap();
    let changed = |key: &str, value: Value| {
        let mut doc: Value = serde_json::from_str(&whole).unwrap();
        doc[key] = value;
        doc.to_string()
    };
    // Cut short by a sudden stop, emptied, and readable but no longer this page.
    for (content, title) in [
        (whole[..whole.len() / 2].to_owned(), Value::Null),
        (String::new(), Value::Null),
        ("null".into(), Value::Null),
        ("{}".into(), Value::Null),
        (changed("title", json!(7)), Value::Null),
        (changed("versions", json!([])), json!("Cut short")),
        (changed("pageId", json!("another")), json!("Cut short")),
        (changed("kind", json!(null)), json!("Cut short")),
        (changed("kind", json!("later")).replace("\"latestVersion\":1", "\"latestVersion\":null"), json!("Cut short")),
    ] {
        disk::write(&file, &content).unwrap();
        // The place it takes still counts: the row stays, last, and the good one is as before.
        let damaged = json!({"pageId":bad,"title":title,"damaged":true});
        assert_eq!(list(&f.ctx, &f.workspace).unwrap(), [good_row.clone(), damaged], "{content}");
        assert_eq!(disk::read_to_string(&file).unwrap(), content);
    }
    disk::remove_file(&file).unwrap();
    assert_eq!(list(&f.ctx, &f.workspace).unwrap(), [good_row]);
}
