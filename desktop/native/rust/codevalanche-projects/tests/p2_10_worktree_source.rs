use codevalanche_projects::{git, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const PROBE_PATHS: &[&str] = &[
    "both.txt",
    "staged.txt",
    "unstaged.txt",
    "delete-staged.txt",
    "delete-unstaged.txt",
    "untracked.txt",
    "ignored.txt",
    ".env.local",
    "credentials/synthetic.txt",
];

fn synthetic_reads(root: &Path) -> BTreeMap<&'static str, Option<Vec<u8>>> {
    PROBE_PATHS
        .iter()
        .map(|&path| {
            let bytes = match fs::read(root.join(path)) {
                Ok(bytes) => Some(bytes),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => panic!("reading synthetic path {path}: {error}"),
            };
            (path, bytes)
        })
        .collect()
}

fn request_copy(
    ctx: &ProjectsContext,
    manifest: &Value,
    root: &Path,
    id: &str,
    mode: &str,
) -> codevalanche_projects::ProjectsResult<Value> {
    let mut request = json!({
        "action": "worktree-create",
        "branch": format!("projects/p2-10-{id}"),
        "createBranch": true,
        "startPoint": "HEAD",
        "reuseOwn": true,
        "worktreeSource": mode,
    });
    if mode == "implicit" { request.as_object_mut().unwrap().remove("worktreeSource"); }
    git::handle_owned_worktree_in(ctx, manifest, root, id, &request)
}

fn copy(ctx: &ProjectsContext, manifest: &Value, root: &Path, mode: &str) -> PathBuf {
    let answer = request_copy(ctx, manifest, root, mode, mode).unwrap();
    let result = answer.get("result").unwrap_or(&answer);
    assert_eq!(result["ok"], true, "{answer}");
    PathBuf::from(result["worktreePath"].as_str().unwrap())
}

fn fixture() -> (tempfile::TempDir, ProjectsContext, Value, PathBuf) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.fn1-tools")
        });
    fs::create_dir_all(&parent).unwrap();
    let scratch = tempfile::tempdir_in(parent).unwrap();
    let repo = scratch.path().join("workspaces/local-dev/cws_fixture");
    fs::create_dir_all(&repo).unwrap();
    let ctx = ProjectsContext {
        storage_root: scratch.path().join("workspaces"),
        profile_dir: scratch.path().join("profile"),
        home_dir: scratch.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-19T08:00:00.000Z".into(),
        authorization: None,
    };
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1/search-node-oracle.json"
    ))
    .unwrap();
    let mut manifest = fixture["workspace"].clone();
    manifest["id"] = json!("cws_fixture");
    manifest["rootDir"] = json!(repo);
    manifest["createdAt"] = json!(ctx.now);
    manifest["updatedAt"] = json!(ctx.now);
    fs::create_dir(repo.join(".creator")).unwrap();
    fs::write(
        repo.join(".creator/workspace.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();

    let run = |args: &[&str]| git::run(&repo, args).unwrap();
    run(&["init", "--template=", "--initial-branch=bench-p2-10"]);
    run(&["config", "user.name", "Fixture"]);
    run(&["config", "user.email", "fixture@example.invalid"]);
    run(&["config", "core.autocrlf", "false"]);

    fs::write(repo.join(".gitignore"), "/ignored.txt\n/.creator/\n").unwrap();
    (scratch, ctx, manifest, repo)
}

#[test]
fn p2_10_owned_worktree_starts_from_chosen_git_content() {
    let (_scratch, ctx, manifest, repo) = fixture();
    let run = |args: &[&str]| git::run(&repo, args).unwrap();
    for path in &PROBE_PATHS[..5] {
        fs::write(repo.join(path), b"committed\n").unwrap();
    }
    run(&[
        "add",
        "--",
        ".gitignore",
        "both.txt",
        "staged.txt",
        "unstaged.txt",
        "delete-staged.txt",
        "delete-unstaged.txt",
    ]);
    run(&["-c", "commit.gpgSign=false", "commit", "-m", "fixture"]);
    let head = run(&["rev-parse", "HEAD"]);
    let committed = synthetic_reads(&repo);

    fs::write(repo.join("both.txt"), b"staged version\n").unwrap();
    fs::write(repo.join("staged.txt"), b"staged version\n").unwrap();
    fs::create_dir(repo.join("credentials")).unwrap();
    fs::write(
        repo.join("credentials/synthetic.txt"),
        b"synthetic exclusion marker\n",
    )
    .unwrap();
    fs::remove_file(repo.join("delete-staged.txt")).unwrap();
    run(&[
        "add",
        "--",
        "both.txt",
        "staged.txt",
        "delete-staged.txt",
        "credentials/synthetic.txt",
    ]);
    for path in [
        "both.txt",
        "unstaged.txt",
        "untracked.txt",
        ".env.local",
        "ignored.txt",
    ] {
        fs::write(repo.join(path), b"worktree version\n").unwrap();
    }
    fs::remove_file(repo.join("delete-unstaged.txt")).unwrap();
    let source = synthetic_reads(&repo);
    let source_status = run(&[
        "--no-optional-locks",
        "status",
        "--porcelain",
        "--untracked-files=all",
    ]);
    let source_index = run(&["ls-files", "--stage"]);

    let implicit = copy(&ctx, &manifest, &repo, "implicit");
    assert_eq!(synthetic_reads(&implicit), committed);
    let clean = copy(&ctx, &manifest, &repo, "commit");
    let local = copy(&ctx, &manifest, &repo, "local");
    assert_ne!(clean, local);
    assert_eq!(git::run(&clean, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(git::run(&local, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(synthetic_reads(&clean), committed);
    assert_eq!(
        git::run(&local, &["ls-files", "--stage"]).unwrap(),
        git::run(&clean, &["ls-files", "--stage"]).unwrap(),
        "copied bytes must not be staged"
    );
    for path in &PROBE_PATHS[..6] {
        assert_eq!(
            synthetic_reads(&local)[path],
            source[path],
            "local copy of {path}"
        );
    }
    for path in &PROBE_PATHS[6..] {
        assert!(!local.join(path).exists(), "excluded path {path}");
    }
    assert_eq!(synthetic_reads(&repo), source);
    assert_eq!(run(&["rev-parse", "HEAD"]), head);
    assert_eq!(run(&["ls-files", "--stage"]), source_index);
    assert_eq!(
        run(&[
            "--no-optional-locks",
            "status",
            "--porcelain",
            "--untracked-files=all"
        ]),
        source_status
    );

    fs::write(local.join("both.txt"), b"worker edit\n").unwrap();
    assert_eq!(copy(&ctx, &manifest, &repo, "local"), local);
    assert_eq!(fs::read(local.join("both.txt")).unwrap(), b"worker edit\n");

    let hooks = repo.join(".git/hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    fs::write(
        &hook,
        b"#!/bin/sh\nprintf 'preserved hook bytes\\n' > both.txt\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let failed = request_copy(&ctx, &manifest, &repo, "another-worker", "local").unwrap();
    assert_eq!(failed["ok"], false, "{failed}");
    assert_eq!(failed["reason"], "worktree_preserved", "{failed}");
    let kept = git::owned_worktree_path(&ctx, &manifest, "another-worker");
    assert_eq!(
        fs::read(kept.join("both.txt")).unwrap(),
        b"preserved hook bytes\n"
    );
    assert_eq!(synthetic_reads(&repo), source);
    assert_eq!(run(&["ls-files", "--stage"]), source_index);
    let retry = request_copy(&ctx, &manifest, &repo, "another-worker", "local").unwrap_err();
    assert_eq!(retry.code, "worktree_source_unavailable", "{retry:?}");
    assert_eq!(
        fs::read(kept.join("both.txt")).unwrap(),
        b"preserved hook bytes\n"
    );

    fs::remove_file(hook).unwrap();
    fs::write(repo.join("advanced.txt"), b"new source commit\n").unwrap();
    run(&["add", "--", "advanced.txt"]);
    run(&["commit", "--only", "-m", "advance synthetic source", "--", "advanced.txt"]);
    assert_ne!(run(&["rev-parse", "HEAD"]), head);
    let reused = copy(&ctx, &manifest, &repo, "local");
    assert_eq!(reused, local);
    assert_eq!(git::run(&reused, &["rev-parse", "HEAD"]).unwrap(), head);
    assert_eq!(git::owned_worktree_source(&reused).unwrap().unwrap()["commit"], head.trim());
    assert_eq!(fs::read(reused.join("both.txt")).unwrap(), b"worker edit\n");
}

#[test]
fn p2_10_ignores_staged_deletion_followed_by_an_ignored_recreation() {
    let (_scratch, ctx, manifest, repo) = fixture();
    let run = |args: &[&str]| git::run(&repo, args).unwrap();
    fs::write(repo.join("kept.txt"), b"committed bytes\n").unwrap();
    run(&["add", "--", "kept.txt"]);
    run(&["commit", "-m", "fixture"]);

    fs::remove_file(repo.join("kept.txt")).unwrap();
    run(&["add", "-u", "--", "kept.txt"]);
    fs::create_dir_all(repo.join(".git/info")).unwrap();
    fs::write(repo.join(".git/info/exclude"), b"/kept.txt\n").unwrap();
    fs::write(repo.join("kept.txt"), b"recreated ignored bytes\n").unwrap();

    let index = fs::read(repo.join(".git/index")).unwrap();
    let local = copy(&ctx, &manifest, &repo, "local");
    assert_eq!(fs::read(local.join("kept.txt")).unwrap(), b"committed bytes\n", "ignored recreation must not overlay HEAD");
    assert_eq!(fs::read(repo.join("kept.txt")).unwrap(), b"recreated ignored bytes\n");
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
}

#[test]
fn p2_10_local_snapshot_follows_normal_file_directory_replacements() {
    let (_scratch, ctx, manifest, repo) = fixture();
    let run = |args: &[&str]| git::run(&repo, args).unwrap();
    fs::create_dir_all(repo.join("was-directory/nested")).unwrap();
    fs::write(repo.join("was-directory/nested/old.txt"), b"tracked\n").unwrap();
    fs::write(repo.join("was-file"), b"tracked\n").unwrap();
    run(&["add", "--", "was-directory", "was-file"]);
    run(&["commit", "-m", "fixture"]);

    fs::remove_file(repo.join("was-directory/nested/old.txt")).unwrap();
    fs::remove_dir(repo.join("was-directory/nested")).unwrap();
    fs::remove_dir(repo.join("was-directory")).unwrap();
    fs::write(repo.join("was-directory"), b"local file\n").unwrap();
    fs::remove_file(repo.join("was-file")).unwrap();
    fs::create_dir(repo.join("was-file")).unwrap();
    fs::write(repo.join("was-file/new.txt"), b"local nested file\n").unwrap();

    let status = run(&["status", "--porcelain", "--untracked-files=all"]);
    let local = copy(&ctx, &manifest, &repo, "local");
    assert_eq!(fs::read(local.join("was-directory")).unwrap(), b"local file\n");
    assert_eq!(fs::read(local.join("was-file/new.txt")).unwrap(), b"local nested file\n");
    assert_eq!(run(&["status", "--porcelain", "--untracked-files=all"]), status);
}

#[test]
fn p2_10_records_only_eligible_skipped_links_and_reuses_the_receipt() {
    let (scratch, ctx, manifest, repo) = fixture();
    let run = |args: &[&str]| git::run(&repo, args).unwrap();
    run(&["add", "--", ".gitignore"]);
    run(&["commit", "-m", "fixture"]);
    let outside = scratch.path().join("outside.txt");
    fs::write(&outside, b"synthetic bytes outside the granted folder").unwrap();
    fs::write(repo.join("normal.txt"), b"eligible bytes").unwrap();
    fs::hard_link(&outside, repo.join("hardlink.txt")).unwrap();
    fs::hard_link(&outside, repo.join(".env.link")).unwrap();
    fs::hard_link(&outside, repo.join("ignored.txt")).unwrap();
    fs::create_dir(repo.join("nested")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, repo.join("nested/symlink.txt")).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(&outside, repo.join("nested/symlink.txt"))
        .expect("the Windows fixture needs permission to create a synthetic symbolic link");
    let index = fs::read(repo.join(".git/index")).unwrap();

    let initial = request_copy(&ctx, &manifest, &repo, "links", "local").unwrap();
    assert_eq!(initial["ok"], true, "{initial}");
    let checkout = PathBuf::from(initial["worktreePath"].as_str().unwrap());
    let links = json!({"count": 2, "paths": ["hardlink.txt", "nested/symlink.txt"]});
    assert_eq!(initial["worktreeSource"]["skippedLinks"], links, "{initial}");
    assert_eq!(fs::read(checkout.join("normal.txt")).unwrap(), b"eligible bytes");
    for path in ["hardlink.txt", "nested/symlink.txt", ".env.link", "ignored.txt"] {
        assert!(!checkout.join(path).exists(), "unexpected materialized path {path}");
    }
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);

    fs::remove_file(repo.join("hardlink.txt")).unwrap();
    let repeated = request_copy(&ctx, &manifest, &repo, "links", "local").unwrap();
    assert_eq!(repeated["reusedExisting"], true, "{repeated}");
    assert_eq!(repeated["worktreeSource"]["skippedLinks"], links, "{repeated}");
    let mut legacy = git::owned_worktree_source(&checkout).unwrap().unwrap();
    assert_eq!(legacy["skippedLinks"], links);
    legacy.as_object_mut().unwrap().remove("skippedLinks");
    let receipt = checkout.with_file_name(format!(".{}.source.json", checkout.file_name().unwrap().to_string_lossy()));
    fs::write(receipt, serde_json::to_vec(&json!({"phase": "complete", "source": legacy})).unwrap()).unwrap();
    let reused_legacy = request_copy(&ctx, &manifest, &repo, "links", "local").unwrap();
    assert_eq!(reused_legacy["reusedExisting"], true, "{reused_legacy}");
    assert_eq!(reused_legacy["worktreeSource"], legacy, "{reused_legacy}");
}

#[test]
#[ignore = "controlled 256 MiB process memory measurement"]
fn p2_10_large_local_copy_preserves_bytes() {
    const BLOCKS: usize = 4096;
    const BLOCK_BYTES: usize = 64 * 1024;
    let (_scratch, ctx, manifest, repo) = fixture();
    let run = |args: &[&str]| git::run(&repo, args).unwrap();
    run(&["add", "--", ".gitignore"]);
    run(&["commit", "-m", "fixture"]);
    fs::write(repo.join("a-before.txt"), b"before").unwrap();
    fs::write(repo.join("z-after.txt"), b"after").unwrap();
    let mut file = fs::File::create(repo.join("large.bin")).unwrap();
    let mut block = vec![0x7b; BLOCK_BYTES];
    for i in 0..BLOCKS {
        block[..4].copy_from_slice(&(i as u32).to_le_bytes());
        file.write_all(&block).unwrap();
    }
    drop(file);
    let index = fs::read(repo.join(".git/index")).unwrap();
    let checkout = copy(&ctx, &manifest, &repo, "local");
    let mut received = fs::File::open(checkout.join("large.bin")).unwrap();
    assert_eq!(received.metadata().unwrap().len(), (BLOCKS * BLOCK_BYTES) as u64);
    let mut observed = vec![0; BLOCK_BYTES];
    for i in 0..BLOCKS {
        received.read_exact(&mut observed).unwrap();
        block[..4].copy_from_slice(&(i as u32).to_le_bytes());
        assert!(block == observed, "content changed at block {i}");
    }
    assert_eq!(fs::read(checkout.join("a-before.txt")).unwrap(), b"before");
    assert_eq!(fs::read(checkout.join("z-after.txt")).unwrap(), b"after");
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
    println!("verified {} bytes in {} blocks", BLOCKS * BLOCK_BYTES, BLOCKS);
}
