//! Check the same untracked-file discovery and staging commands used by ordinary Git clients.
use super::*;

#[test]
fn ordinary_git_status_and_add_exclude_the_store_and_include_personal_html() {
    let f = Fixture::new();
    let project = f.ctx.workspace_dir(&f.workspace).unwrap();
    let gitconfig = f._temp.path().join("empty-gitconfig");
    disk::write(&gitconfig, "").unwrap();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .current_dir(&project)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", &gitconfig)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    };
    git(&["init", "--quiet"]);
    // Deliberately admit the registry and its page store in the enclosing synthetic repository.
    disk::write(
        project.join(".gitignore"),
        "!/.creator/\n!/.creator/pagini/\n",
    )
    .unwrap();
    disk::create_dir_all(project.join("pagini")).unwrap();
    disk::write(project.join("pagini/index.html"), "person").unwrap();
    let receipt = f.publish("run", "call", &f.args()).unwrap();
    let private = format!(
        ".creator/pagini/{}/v0001/index.html",
        receipt["page_id"].as_str().unwrap()
    );
    assert!(git(&["check-ignore", "-v", "--", &private]).contains(".creator/pagini/.gitignore:1:*"));
    let status = git(&["status", "--porcelain=v1", "--untracked-files=all"]);
    assert!(status.contains("pagini/index.html"));
    assert!(!status.contains(".creator/pagini/"), "{status}");
    git(&["add", "-A"]);
    assert!(git(&["ls-files", "--", ".creator/pagini"]).is_empty());
    assert_eq!(
        git(&["ls-files", "--", "pagini/index.html"]).trim(),
        "pagini/index.html"
    );
}

#[test]
fn old_stores_install_the_ignore_on_first_open_and_preserve_a_conflicting_rule() {
    let f = Fixture::new();
    let receipt = f.publish("initial", "call", &f.args()).unwrap();
    let store = f.root();
    let ignore = store.join(".gitignore");
    assert_eq!(disk::read(&ignore).unwrap(), b"*\n");
    disk::rename(&ignore, f._temp.path().join("saved-old-ignore")).unwrap();
    assert_eq!(list(&f.ctx, &f.workspace).unwrap().len(), 1);
    assert_eq!(disk::read(&ignore).unwrap(), b"*\n");
    disk::write(&ignore, "!*.html\n").unwrap();
    assert!(f.publish("next", "call", &f.args()).is_err());
    assert_eq!(disk::read(&ignore).unwrap(), b"!*.html\n");
    assert_eq!(
        disk::read(
            store
                .join(receipt["page_id"].as_str().unwrap())
                .join("v0001/index.html")
        )
        .unwrap(),
        b"<script>1</script>"
    );
}

#[test]
fn an_unowned_directory_is_left_intact_and_interrupted_ignore_initialization_resumes() {
    let f = Fixture::new();
    let root = f
        .ctx
        .workspace_dir(&f.workspace)
        .unwrap()
        .join(".creator/pagini");
    disk::create_dir(&root).unwrap();
    disk::write(root.join("original.html"), "person").unwrap();
    assert!(f.publish("run", "call", &f.args()).is_err());
    assert_eq!(disk::read(root.join("original.html")).unwrap(), b"person");
    assert!(!root.join(".gitignore").exists());
    assert!(!root.join("store.json").exists());

    let other = Fixture::new();
    let pending = other
        .ctx
        .workspace_dir(&other.workspace)
        .unwrap()
        .join(".creator/pagini");
    disk::create_dir(&pending).unwrap();
    disk::write(pending.join(".gitignore"), "*\n").unwrap();
    other.publish("run", "call", &other.args()).unwrap();
    assert!(pending.join("store.json").is_file());
}
