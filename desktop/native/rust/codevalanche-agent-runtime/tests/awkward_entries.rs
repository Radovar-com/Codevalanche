//! One entry an agent's tools may not or cannot read must not end the listing
//! or the search of everything else.
use codevalanche_agent_runtime::workspace::tools;
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

struct Fixture {
    ctx: ProjectsContext,
    manifest: Value,
    root: PathBuf,
    dir: tempfile::TempDir,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    };
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    let manifest = registry::handle(
        &ctx,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Fixture"}),
    )
    .unwrap()["workspace"]
        .clone();
    let root = ctx.root(&manifest).unwrap();
    std::fs::write(root.join("a.txt"), "needle\n").unwrap();
    Fixture {
        ctx,
        manifest,
        root,
        dir,
    }
}

/// Both tools, in the order list_files, search_codebase.
fn both(f: &Fixture) -> [Value; 2] {
    [
        (
            "list_files",
            json!({"maxFiles":200,"includeContentPreview":true}),
        ),
        ("search_codebase", json!({"query":"needle"})),
    ]
    .map(|(name, input)| tools::invoke(&f.ctx, &f.manifest, name, &input).unwrap())
}

fn assert_both_answer(f: &Fixture) {
    let [listed, searched] = both(f);
    // Both outcomes in one message: a failure of the first hides nothing.
    assert!(
        listed["status"] == "success" && searched["status"] == "success",
        "list_files: {} {}; search_codebase: {} {}",
        listed["status"],
        listed["summary"],
        searched["status"],
        searched["summary"]
    );
    for rows in [&listed["data"]["files"], &searched["data"]["results"]] {
        assert!(
            rows.as_array()
                .unwrap()
                .iter()
                .any(|row| row["path"] == "a.txt"),
            "{rows}"
        );
    }
}

/// Close an entry; false when the permission bits do not bind this account.
#[cfg(unix)]
fn close(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::File::open(path).is_ok() {
        eprintln!("SKIPPED, NOT PROVEN: this account opens entries without permission (root?)");
        return false;
    }
    true
}

#[test]
fn tools_survive_a_file_with_two_names() {
    let f = fixture();
    std::fs::create_dir_all(f.root.join("sub/target/deps")).unwrap();
    std::fs::write(f.root.join("sub/target/x.exe"), "needle").unwrap();
    std::fs::hard_link(
        f.root.join("sub/target/x.exe"),
        f.root.join("sub/target/deps/x.exe"),
    )
    .unwrap();
    assert_both_answer(&f);
}

#[test]
fn tools_name_what_they_left_out_and_never_a_protected_file() {
    let f = fixture();
    std::fs::write(f.root.join("image.png"), "\0").unwrap();
    std::fs::write(f.root.join(".env.local"), "KEY=1\n").unwrap();
    std::fs::hard_link(f.root.join(".env.local"), f.dir.path().join("env")).unwrap();
    for answer in both(&f) {
        assert!(answer["data"].get("skippedFiles").is_none(), "{answer}");
    }
    std::fs::write(f.root.join("linked.txt"), "needle\n").unwrap();
    std::fs::hard_link(f.root.join("linked.txt"), f.dir.path().join("linked")).unwrap();
    for answer in both(&f) {
        assert_eq!(
            answer["data"]["skippedFiles"],
            json!([{"path":"linked.txt","reason":"unreadable"}]),
            "{answer}"
        );
    }
}

#[cfg(unix)]
#[test]
fn tools_survive_a_file_they_may_not_open() {
    let f = fixture();
    let locked = f.root.join("locked.txt");
    std::fs::write(&locked, "needle").unwrap();
    if close(&locked) {
        assert_both_answer(&f);
    }
}

#[cfg(unix)]
#[test]
fn tools_survive_a_folder_they_may_not_open() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture();
    let folder = f.root.join("closed");
    std::fs::create_dir(&folder).unwrap();
    if close(&folder) {
        let answers = both(&f);
        // Reopen before any assertion, so the fixture can be removed.
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        for answer in answers {
            assert_eq!(answer["status"], "success", "{answer}");
            assert!(answer["data"].to_string().contains("a.txt"), "{answer}");
        }
    }
}

#[test]
fn tools_survive_a_catch_all_route_folder() {
    let f = fixture();
    let folder = f.root.join("app/[...slug]");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("page.tsx"), "needle").unwrap();
    assert_both_answer(&f);
}

#[test]
fn guard_tools_never_show_what_a_linked_file_holds() {
    let f = fixture();
    let secret = f.dir.path().join("secret.txt");
    std::fs::write(&secret, "needle outside-secret\n").unwrap();
    std::fs::hard_link(&secret, f.root.join("inside.txt")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&secret, f.root.join("pointer.txt")).unwrap();
    for answer in both(&f) {
        assert!(!answer.to_string().contains("outside-secret"), "{answer}");
    }
}
