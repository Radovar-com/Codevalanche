use super::*;
use codevalanche_projects::{git, ProjectsContext};
use std::sync::{atomic::AtomicBool, Arc, Mutex};
fn native_git_path(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    let plain = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_owned()
    };
    plain.replace('\\', "/")
}
fn sandbox() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../../.fn1-tools")
        });
    std::fs::create_dir_all(&parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let root = dir.path().join("workspaces/local-dev/cws_fixture");
    std::fs::create_dir_all(&root).unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("workspaces"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-14T15:00:00.000Z".into(),
        authorization: None,
    };
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/fn1/search-node-oracle.json"
    ))
    .unwrap();
    let mut m = fixture["workspace"].clone();
    m["id"] = json!("cws_fixture");
    m["rootDir"] = json!(root);
    m["createdAt"] = json!(ctx.now);
    m["updatedAt"] = json!(ctx.now);
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(
        root.join(".creator/workspace.json"),
        serde_json::to_vec_pretty(&m).unwrap(),
    )
    .unwrap();
    (dir, ctx, m)
}

fn project() -> Project {
    Project {
        workspace_id: "cws_fixture".into(),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        coordinator_conversation_id: "coord".into(),
        lifecycle: codevalanche_missions::Lifecycle::Active,
        model_id: None,
        settings: codevalanche_missions::Settings {
            local_access: true,
            ..Default::default()
        },
        settings_revision: 0,
        autonomy: Some(json!({"mode":"autonomous"})),
        autonomy_revision: 0,
        data_policy: None,
        data_policy_revision: 0,
        coordinator_run_id: None,
        revision: 0,
        migrated_from: None,
        created_at_ms: 0,
        updated_at_ms: 0,
    }
}
/// Every test's copies drive has plenty of room unless the test says
/// otherwise (n10 PC 1855: a nearly full C: added the low-space notice to
/// what the owner is told). The warning itself is unchanged.
fn plenty_of_space() {
    FREE_BYTES.with(|v| v.set(Some(u64::MAX)));
}
fn checkout() -> (tempfile::TempDir, PathBuf, PathBuf) {
    plenty_of_space();
    let (dir, ctx, m) = sandbox();
    let repo = ctx.root(&m).unwrap().join("source repo");
    fs::create_dir_all(&repo).unwrap();
    git::run(&repo, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&repo, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&repo, &["config", "user.email", "fixture@example.test"]).unwrap();
    fs::write(repo.join("file.txt"), "fixture\n").unwrap();
    git::run(&repo, &["add", "file.txt"]).unwrap();
    git::run(&repo, &["commit", "-m", "fixture"]).unwrap();
    let answer=git::handle_owned_worktree_in(&ctx,&m,&repo,"agent",&json!({"action":"worktree-create","branch":"projects/worker-preparation","createBranch":true,"startPoint":"HEAD"})).unwrap();
    let result = if answer["result"].is_object() {
        &answer["result"]
    } else {
        &answer
    };
    let path = PathBuf::from(result["worktreePath"].as_str().unwrap());
    created(&path, &repo, "agent", None).unwrap();
    (dir, repo, path)
}
fn request(path: &Path) -> AcquireModel {
    AcquireModel {
        choice: codevalanche_agent_runtime::ports::ModelChoice {
            connection_id: "fixture".into(),
            driver_id: "fixture".into(),
            model_id: "fixture".into(),
            harness_id: "fixture".into(),
        },
        native_default: None,
        effort: None,
        native_permission: None,
        workspace: path.into(),
        workspace_id: "cws_fixture".into(),
        conversation_id: "agent".into(),
        provider_request: json!({}),
        stop: Arc::new(AtomicBool::new(false)),
        notice: None,
    }
}
#[test]
fn n10_g3b_03_full_setup_once_without_card() {
    let (_dir, _repo, path) = checkout();
    let mut p = project();
    p.settings.setup_command = Some(
        if cfg!(windows) {
            "echo once>>count.txt"
        } else {
            "echo once >> count.txt"
        }
        .into(),
    );
    let env = std::env::vars().collect();
    let req = request(&path);
    prepare(&path, &p, &req, &env).unwrap();
    prepare(&path, &p, &req, &env).unwrap();
    assert_eq!(
        fs::read_to_string(path.join("count.txt"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}
/// RV4 G3b-F1: on "ask" a saved setup command without the owner's yes never
/// refuses the start. The agent starts without it, is told once per start,
/// and the copy waits for the yes (phase awaiting_setup), so nothing runs.
#[test]
fn n10_g3b_f1_ask_setup_without_yes_starts_and_runs_nothing() {
    let (_dir, _repo, path) = checkout();
    let mut p = project();
    p.settings.local_access = false;
    p.autonomy = Some(json!({"mode":"ask"}));
    p.settings.setup_command = Some(
        if cfg!(windows) {
            "echo ran>ran.txt"
        } else {
            "echo ran > ran.txt"
        }
        .into(),
    );
    let told = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let mut req = request(&path);
    let sink = told.clone();
    req.notice = Some(Arc::new(move |m: &str| {
        sink.lock().unwrap().push(m.to_string())
    }));
    let env = std::env::vars().collect();
    prepare(&path, &p, &req, &env)
        .expect("an ask start with a saved setup command is never refused");
    prepare(&path, &p, &req, &env).expect("nor the next one");
    assert!(
        !path.join("ran.txt").exists(),
        "nothing runs before the owner's yes"
    );
    assert_eq!(
        told.lock().unwrap().len(),
        2,
        "each start says the setup waits for the yes"
    );
    let receipt: Receipt =
        serde_json::from_reader(fs::File::open(receipt_path(&path).unwrap()).unwrap()).unwrap();
    assert_eq!(receipt.phase, "awaiting_setup");
}
/// V16 (23 Dec 2026): preparing an agent's copy ran the project's setup
/// command, and Git, with the app's whole environment: its session secrets and
/// saved provider keys included. They get the person's terminal and the
/// project's own values, and only that.
#[test]
fn the_copys_preparation_never_gets_what_the_app_holds_for_itself() {
    use super::super::child_environment_tests::{app_environment, witnessed, PERSONS_OWN};
    let (dir, _repo, path) = checkout();
    let mut p = project();
    p.settings.agent_env.insert("PROJECT_OWN".into(), "kept".into());
    p.settings.agent_env.insert("PORT".into(), "3000".into());
    let (app, internal) = app_environment(&dir.path().join("profile"));
    let env = environment(&p, &app);
    let seen = dir.path().join("seen.txt");
    p.settings.setup_command = Some(if cfg!(windows) {
        format!("(for /f \"delims==\" %v in ('set') do @echo %v)>\"{}\"", seen.display())
    } else {
        format!("/usr/bin/env | /bin/sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' > '{}'", seen.display())
    });
    prepare(&path, &p, &request(&path), &env).unwrap();
    let names = witnessed(&fs::read_to_string(&seen).unwrap());
    let leaked: Vec<_> = internal.iter().filter(|name| *name != "PORT" && names.contains(*name)).collect();
    assert!(leaked.is_empty(), "the setup command was handed {leaked:?}");
    for own in ["PATH", "PROJECT_OWN", "PORT", PERSONS_OWN] {
        assert!(names.contains(own), "{own} is the person's or the project's");
    }
    // A key the project names for its own copies is the project's, not the app's.
    let (_dir, _repo, path) = checkout();
    p.settings.agent_env.insert("OPENAI_API_KEY".into(), "project-key".into());
    p.settings.setup_command = Some(if cfg!(windows) {
        "if not \"%OPENAI_API_KEY%\"==\"project-key\" exit /b 1".into()
    } else {
        "test \"$OPENAI_API_KEY\" = project-key".into()
    });
    prepare(&path, &p, &request(&path), &environment(&p, &app)).unwrap();
}
#[test]
fn n10_g3b_04_setup_failure_is_safe_and_masks_private_output() {
    let (_dir, _repo, path) = checkout();
    let mut p = project();
    p.settings
        .agent_env
        .insert("PRIVATE_X".into(), "synthetic-private-value".into());
    p.settings.setup_command = Some(
        if cfg!(windows) {
            "echo %PRIVATE_X% & exit /b 1"
        } else {
            "echo $PRIVATE_X; exit 1"
        }
        .into(),
    );
    let env = environment(&p, &std::env::vars().collect());
    let error = prepare(&path, &p, &request(&path), &env).unwrap_err();
    assert_eq!(error.code, "missions_setup_failed");
    assert!(!error.message.contains("synthetic-private-value"));
    assert_eq!(
        codevalanche_agent_runtime::runtime::failure_classes::class_of(&error.code),
        Some(codevalanche_agent_runtime::runtime::failure_classes::FailureClass::Safe)
    );
    assert_eq!(
        prepare(&path, &p, &request(&path), &env).unwrap_err().code,
        "missions_setup_failed"
    );
}
#[test]
fn n10_g3b_05_low_disk_only_informs_and_setup_still_runs() {
    let (_dir, _repo, path) = checkout();
    let mut p = project();
    p.settings.min_free_gb = 1_000_000;
    p.settings.setup_command = Some("echo ready>ready.txt".into());
    let notes = Arc::new(Mutex::new(Vec::<String>::new()));
    let copy = notes.clone();
    let mut req = request(&path);
    req.notice = Some(Arc::new(move |text| {
        copy.lock().unwrap().push(text.to_owned())
    }));
    // The drive reports 1 GB free (fake port), below the 1,000,000 GB asked.
    FREE_BYTES.with(|v| v.set(Some(1024 * 1024 * 1024)));
    prepare(&path, &p, &req, &std::env::vars().collect()).unwrap();
    assert!(path.join("ready.txt").is_file());
    assert_eq!(
        *notes.lock().unwrap(),
        vec!["There is little free space on the copies drive.".to_owned()],
        "the owner is told, and nothing else changes"
    );
}
/// n10 PC 1855: every test's copies drive is the test's own (fake port), so
/// a nearly full real drive cannot add a notice to what a test counts.
#[test]
fn n10_g3b_pc_a_low_real_drive_does_not_reach_other_tests() {
    let (_dir, _repo, path) = checkout();
    assert_eq!(free_bytes(&path), Some(u64::MAX), "the test's own drive");
    FREE_BYTES.with(|v| v.set(None));
    #[cfg(not(windows))]
    assert_eq!(free_bytes(&path), None, "without the fake port the real drive is read");
}
#[test]
fn n10_g3b_interrupted_setup_does_not_repeat_effects() {
    let (_dir, _repo, path) = checkout();
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(receipt_path(&path).unwrap())
        .unwrap();
    let mut receipt: Receipt = serde_json::from_reader(&mut file).unwrap();
    receipt.phase = "started".into();
    save(&mut file, &receipt).unwrap();
    drop(file);
    let mut p = project();
    p.settings.setup_command = Some("echo wrong>must-not-exist".into());
    assert_eq!(
        prepare(&path, &p, &request(&path), &std::env::vars().collect())
            .unwrap_err()
            .code,
        "missions_setup_unknown"
    );
    assert!(!path.join("must-not-exist").exists());
    assert!(!can_compensate_or_remove(&path));
}
#[test]
fn n10_g3b_18_existing_copy_without_receipt_is_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = project();
    p.settings.setup_command = Some("echo wrong>must-not-exist".into());
    assert!(prepare(
        dir.path(),
        &p,
        &request(dir.path()),
        &std::env::vars().collect()
    )
    .unwrap()
    .is_empty());
    assert!(!dir.path().join("must-not-exist").exists());
}
#[test]
fn n10_g3b_private_environment_overrides_only_the_named_keys() {
    let mut p = project();
    p.settings
        .agent_env
        .insert("CACHE_ROOT".into(), "private-value".into());
    let original = BTreeMap::from([("NATIVE_HOME".into(), "keep-native-home".into())]);
    let applied = environment(&p, &original);
    assert_eq!(applied["CACHE_ROOT"], "private-value");
    assert_eq!(applied["NATIVE_HOME"], "keep-native-home");
    assert!(!original.contains_key("CACHE_ROOT"));
}
#[test]
fn n10_g3b_messages_cover_all_product_locales() {
    let all: Value = serde_json::from_str(include_str!("missions_worktree_messages.json")).unwrap();
    assert_eq!(all.as_object().unwrap().len(), crate::desktop_integration::languages::Language::all().count());
    for (_, rows) in all.as_object().unwrap() {
        assert_eq!(rows.as_array().unwrap().len(), 10);
        assert!(rows
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s.as_str().is_some_and(|s| !s.trim().is_empty())));
    }
}

#[test]
fn n10_g3b_11_submodule_failure_is_a_notice_not_a_gate() {
    let (_dir, _repo, path) = checkout();
    fs::write(
        path.join(".gitmodules"),
        "[submodule \"missing\"]\npath = missing\nurl = C:/g3b-nonexistent-local-submodule\n",
    )
    .unwrap();
    // A gitlink is required for Git to try initialization; commit it in this disposable repository.
    let hash = git::run(&path, &["rev-parse", "HEAD"]).unwrap();
    git::run(
        &path,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{},missing", hash.trim()),
        ],
    )
    .unwrap();
    let result = prepare(
        &path,
        &project(),
        &request(&path),
        &std::env::vars().collect(),
    )
    .unwrap();
    assert_eq!(result, vec!["submodules_missing"]);
    assert!(path.is_dir());
}
#[test]
fn n10_g3b_10_submodule_is_initialized_without_login() {
    let (_dir, repo, path) = checkout();
    let sub = repo.parent().unwrap().join("local-submodule");
    fs::create_dir(&sub).unwrap();
    git::run(&sub, &["init", "--initial-branch", "main"]).unwrap();
    git::run(&sub, &["config", "user.name", "Fixture"]).unwrap();
    git::run(&sub, &["config", "user.email", "fixture@example.test"]).unwrap();
    fs::write(sub.join("inside.txt"), "submodule content").unwrap();
    git::run(&sub, &["add", "inside.txt"]).unwrap();
    git::run(&sub, &["commit", "-m", "fixture"]).unwrap();
    let hash = git::run(&sub, &["rev-parse", "HEAD"]).unwrap();
    fs::write(
        path.join(".gitmodules"),
        format!(
            "[submodule \"local\"]\npath = local\nurl = {}\n",
            native_git_path(&sub)
        ),
    )
    .unwrap();
    git::run(
        &path,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{},local", hash.trim()),
        ],
    )
    .unwrap();
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    env.insert("GIT_ALLOW_PROTOCOL".into(), "file".into());
    let notices = prepare(&path, &project(), &request(&path), &env).unwrap();
    assert!(
        notices.is_empty(),
        "{notices:?}; native local fixture diagnostic: {:?}",
        run(
            git(&["submodule", "update", "--init", "--recursive"]),
            &path,
            &env,
            None,
            GIT_STEP_LIMIT
        )
    );
    assert_eq!(
        fs::read_to_string(path.join("local/inside.txt")).unwrap(),
        "submodule content"
    );
}

fn erase_clean_test_copy(repo: &Path, path: &Path) -> bool {
    git::run(repo, &["worktree", "remove", &path.to_string_lossy()]).is_ok()
}
fn recreate(repo: &Path, path: &Path) {
    git::run(
        repo,
        &[
            "worktree",
            "add",
            "-b",
            "projects/worker-reopened",
            &path.to_string_lossy(),
            "HEAD",
        ],
    )
    .unwrap();
}
#[test]
fn n10_g3b_review_cleanup_keeps_the_os_lock_until_remove_finishes() {
    let (_dir, repo, path) = checkout();
    assert!(remove_copy_when_idle(&path, |_| {
        let contender = OpenOptions::new()
            .read(true)
            .write(true)
            .open(receipt_path(&path).unwrap())
            .unwrap();
        assert!(
            contender.try_lock().is_err(),
            "preparation can start while cleanup is in progress"
        );
        erase_clean_test_copy(&repo, &path)
    }));
}
#[test]
fn n10_g3b_review_reopen_retires_the_previous_receipt() {
    let (_dir, repo, path) = checkout();
    assert!(remove_copy_when_idle(&path, |_| erase_clean_test_copy(
        &repo, &path
    )));
    recreate(&repo, &path);
    created(&path, &repo, "agent", None)
        .expect("a new copy after explicit cleanup must get a new receipt");
}
/// Sol W14 follow-up C1: removal hands over the branch the receipt recorded
/// at creation; an older receipt without one hands over none, so no branch
/// is deleted by its name alone.
#[test]
fn n10_g3b_c1_removal_hands_over_only_the_recorded_branch() {
    let (_dir, repo, path) = checkout();
    let mut seen = None;
    assert!(remove_copy_when_idle(&path, |recorded| {
        seen = Some(recorded.map(str::to_owned));
        erase_clean_test_copy(&repo, &path)
    }));
    assert_eq!(
        seen,
        Some(None),
        "an older receipt (no branch) gives no branch"
    );
    recreate(&repo, &path);
    created(
        &path,
        &repo,
        "agent",
        Some("projects/worker-reopened".into()),
    )
    .unwrap();
    let mut seen = None;
    assert!(remove_copy_when_idle(&path, |recorded| {
        seen = Some(recorded.map(str::to_owned));
        erase_clean_test_copy(&repo, &path)
    }));
    assert_eq!(seen, Some(Some("projects/worker-reopened".to_owned())));
}
/// MANDAT-FINAL G3b test 09 (X7): a copy no agent holds, 8 days old, is
/// listed on the owner's card with its size; listing leaves it untouched;
/// "Delete" removes it. Younger than 7 days it is not listed yet.
#[test]
fn n10_g3b_09_orphan_card_after_7_days() {
    let (_dir, repo, path) = checkout();
    let day = 24 * 3600 * 1000;
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(receipt_path(&path).unwrap())
        .unwrap();
    let mut receipt: Receipt = serde_json::from_reader(&mut file).unwrap();
    let now = receipt.created_at_ms + 8 * day;
    drop(file);
    assert!(
        copy_row(&path, None, true, &repo, receipt.created_at_ms + 6 * day, read_copy_receipt(&path)).is_none(),
        "a 6-day-old orphan is not on the card yet"
    );
    let before = fs::read_to_string(path.join("file.txt")).unwrap();
    let row = copy_row(&path, None, true, &repo, now, read_copy_receipt(&path)).expect("an 8-day-old orphan is on the card");
    assert_eq!(row.value["orphan"], true);
    assert!(
        row.value["bytes"].as_u64().unwrap() > 0,
        "with its size: {}",
        row.value
    );
    assert_eq!(
        row.value["removable"], true,
        "clean, delivered, with proof: {}",
        row.value
    );
    assert_eq!(row.agent, None);
    assert_eq!(
        fs::read_to_string(path.join("file.txt")).unwrap(),
        before,
        "listing leaves the copy untouched"
    );
    assert!(git::registered_worktree(&repo, &path));
    // "Delete" (remove_retained's last step, under the copy's lock).
    receipt.phase = "ready".into();
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(receipt_path(&path).unwrap())
        .unwrap();
    save(&mut file, &receipt).unwrap();
    drop(file);
    assert!(remove_copy_when_idle(&path, |_| erase_clean_test_copy(
        &repo, &path
    )));
    assert!(!path.exists(), "Delete removes it");
    assert!(!git::registered_worktree(&repo, &path));
}
/// MANDAT-FINAL G3b test 13 (G3b.8): `.gitattributes` asks for LFS and this
/// computer has no `git lfs` (fake port): the agent still starts, the owner
/// is told once in plain words, and the agent's task header carries the
/// notice (`lfs_missing`, shown as "LFS files are pointers ...").
#[test]
fn n10_g3b_13_missing_lfs_card() {
    let (_dir, _repo, path) = checkout();
    fs::write(
        path.join(".gitattributes"),
        "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    )
    .unwrap();
    let told = Arc::new(Mutex::new(Vec::<String>::new()));
    let mut req = request(&path);
    let sink = told.clone();
    req.notice = Some(Arc::new(move |m: &str| {
        sink.lock().unwrap().push(m.to_string())
    }));
    let env: BTreeMap<String, String> = std::env::vars().collect();
    NO_GIT_LFS.with(|v| v.set(true));
    let notices = prepare(&path, &project(), &req, &env);
    NO_GIT_LFS.with(|v| v.set(false));
    assert_eq!(
        notices.expect("the agent starts"),
        vec!["lfs_missing"],
        "the header's notice"
    );
    assert_eq!(
        *told.lock().unwrap(),
        vec![message(&env, 7)],
        "the owner is told once"
    );
    assert!(message(&env, 7).contains("LFS"));
    assert!(path.is_dir());
}

#[test]
fn stop_during_git_lfs_probe_releases_copy_before_setup() {
    let (dir, _repo, path) = checkout();
    fs::write(path.join(".gitattributes"), "*.bin filter=lfs\n").unwrap();
    let helpers = dir.path().join("git-helpers");
    fs::create_dir(&helpers).unwrap();
    let probe = helpers.join("git-lfs");
    fs::write(&probe, b"#!/bin/sh\necho started > lfs-started\nsleep 5\necho ended > lfs-ended\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&probe, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    env.insert("GIT_EXEC_PATH".into(), helpers.to_string_lossy().into_owned());
    let mut p = project();
    p.settings.setup_command = Some("echo setup > setup-started".into());
    let ask = request(&path);
    let stop = ask.stop.clone();
    let started = path.join("lfs-started");
    let stopper = std::thread::spawn(move || {
        let observed = b2_within(Duration::from_secs(8), || started.is_file());
        stop.store(true, std::sync::atomic::Ordering::Release);
        assert!(observed, "the normal Git LFS probe must run");
    });
    let result = prepare(&path, &p, &ask, &env);
    stopper.join().unwrap();
    assert_eq!(result.unwrap_err().code, "missions_setup_stopped");
    assert!(!path.join("lfs-ended").exists(), "the LFS helper ran to completion");
    assert!(!path.join("setup-started").exists());
    let receipt: Receipt = serde_json::from_reader(File::open(receipt_path(&path).unwrap()).unwrap()).unwrap();
    assert_eq!(receipt.phase, "new");
    assert!(can_compensate_or_remove(&path));
}

#[test]
fn a_stop_already_received_never_launches_the_setup_process() {
    let dir = tempfile::tempdir().unwrap();
    let stopped = AtomicBool::new(true);
    let result = run(Command::new(dir.path().join("must-not-be-launched")), dir.path(),
        &BTreeMap::new(), Some(&stopped), Duration::from_secs(1));
    assert!(matches!(result, Ok(Ran::NotStarted)), "unexpected launch result: {result:?}");
}

/// R4 (RV2b N1): a kept copy is listed and removed through the repository it
/// was made from: its agent's own (repo-b in a project folder that is not a
/// repository), else its receipt's, else the project folder's.
#[test]
fn r4_n1_a_copy_is_handled_through_its_own_repository() {
    use std::path::PathBuf;
    let (agent, receipt, project) = (Some(PathBuf::from("/p/repo-b")), Some(PathBuf::from("/p/repo-r")), Some(PathBuf::from("/p")));
    let unexpected = || panic!("a known repository must not rescan the project");
    assert_eq!(super::pick_repository(agent.clone(), receipt.as_deref(), unexpected), agent);
    assert_eq!(super::pick_repository(None, receipt.as_deref(), unexpected), receipt);
    assert_eq!(super::pick_repository(None, None, || project.clone()), project);
    assert_eq!(super::pick_repository(None, None, || None), None);
}

#[test]
fn inventory_receipt_is_bound_to_the_copy_and_never_grants_removal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("copy");
    let other = dir.path().join("other");
    let repo = dir.path().join("repo");
    created(&path, &repo, "synthetic", None).unwrap();
    let location = receipt_path(&path).unwrap();
    fs::copy(&location, receipt_path(&other).unwrap()).unwrap();
    assert!(read_copy_receipt(&other).is_none());
    let snapshot = read_copy_receipt(&path).unwrap();
    assert_eq!(snapshot.repository, repo);
    fs::write(location, "{}").unwrap();
    assert!(read_copy_receipt(&path).is_none());
    assert!(!remove_copy_when_idle(&path, |_| panic!("invalid proof")));
}

/// Plan fundație B2 (3 Dec 2026): Stop reaches the copy's preparation. A slow setup with its own
/// child is ended with that child; the lock is let go; the person's files stay; the copy is
/// usable again, and the setup that may already have had effects is not run a second time.
#[cfg(windows)]
#[test]
fn n10_g3b_b2_stop_during_setup_ends_its_child_and_the_copy_is_usable_again() {
    let (_dir, _repo, path) = checkout();
    fs::write(path.join("user-file.txt"), "mine\n").unwrap();
    let mut p = project();
    p.settings.setup_command = Some(
        "echo x>>setup-started.txt & cmd /c \"ping -n 5 127.0.0.1 >nul & echo late>child-late.txt\" & echo done>setup-finished.txt".into(),
    );
    let ask = request(&path);
    let stop = ask.stop.clone();
    let started_file = path.join("setup-started.txt");
    let stopper = std::thread::spawn(move || {
        // Stop once the setup is really running.
        assert!(b2_within(std::time::Duration::from_secs(10), || started_file.exists()));
        stop.store(true, std::sync::atomic::Ordering::Release);
    });
    let started = std::time::Instant::now();
    let refused = prepare(&path, &p, &ask, &std::env::vars().collect()).unwrap_err();
    stopper.join().unwrap();
    assert_eq!(refused.code, "missions_setup_stopped");
    assert!(started.elapsed() < std::time::Duration::from_secs(3), "Stop ended the preparation: {:?}", started.elapsed());
    // The child the setup started ends too: it never writes its late file (it would after ~4 s).
    assert!(!b2_within(std::time::Duration::from_secs(6), || path.join("child-late.txt").exists()), "the setup's own child kept running after Stop");
    assert!(!path.join("setup-finished.txt").exists());
    assert_eq!(fs::read_to_string(path.join("user-file.txt")).unwrap(), "mine\n", "the person's files stay");
    assert!(can_compensate_or_remove(&path), "the copy's lock was let go");
    // The next start uses the copy, says the setup was interrupted, and does not run it again.
    let again = prepare(&path, &p, &request(&path), &std::env::vars().collect()).unwrap();
    assert!(again.iter().any(|n| n == "setup_interrupted"), "{again:?}");
    assert_eq!(fs::read_to_string(path.join("setup-started.txt")).unwrap().lines().count(), 1, "no second run of the setup");
}

/// B2: a setup that outlives its limit without a Stop is ended the same way, and is a failure.
#[cfg(windows)]
#[test]
fn n10_g3b_b2_a_setup_past_its_limit_is_ended_and_releases_the_copy() {
    let (_dir, _repo, path) = checkout();
    let mut p = project();
    p.settings.setup_command = Some("cmd /c \"ping -n 5 127.0.0.1 >nul & echo late>child-late.txt\"".into());
    STEP_LIMIT_MS.with(|v| v.set(Some(500)));
    let started = std::time::Instant::now();
    let failed = prepare(&path, &p, &request(&path), &std::env::vars().collect()).unwrap_err();
    STEP_LIMIT_MS.with(|v| v.set(None));
    assert_eq!(failed.code, "missions_setup_failed");
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
    assert!(!b2_within(std::time::Duration::from_secs(6), || path.join("child-late.txt").exists()));
    assert!(can_compensate_or_remove(&path));
}

/// Astra's review of B2 (M3): the setup shell exits at once, but a child it started in the
/// background inherited stdout and stderr and keeps them open. The preparation still answers Stop
/// and its limit within the bound, the child ends with it, and a process the setup does not own
/// (a witness started outside it) keeps running.
#[cfg(windows)]
#[test]
fn n10_g3b_b2_a_child_holding_the_setup_output_still_answers_stop_and_the_limit() {
    let setup = "start \"\" /b cmd /c \"ping -n 6 127.0.0.1 >nul & echo late>child-late.txt\" & echo x>>setup-started.txt";
    for by_stop in [true, false] {
        let (_dir, _repo, path) = checkout();
        let mut witness = std::process::Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut p = project();
        p.settings.setup_command = Some(setup.into());
        let ask = request(&path);
        let stop = ask.stop.clone();
        let started_file = path.join("setup-started.txt");
        let stopper = std::thread::spawn(move || {
            if by_stop {
                assert!(b2_within(std::time::Duration::from_secs(10), || started_file.exists()));
                // The shell has exited by now; only the background child holds the streams.
                b2_within(std::time::Duration::from_millis(400), || false);
                stop.store(true, std::sync::atomic::Ordering::Release);
            }
        });
        if !by_stop {
            STEP_LIMIT_MS.with(|v| v.set(Some(1_500)));
        }
        let started = std::time::Instant::now();
        let ended = prepare(&path, &p, &ask, &std::env::vars().collect()).unwrap_err();
        STEP_LIMIT_MS.with(|v| v.set(None));
        stopper.join().unwrap();
        assert_eq!(ended.code, if by_stop { "missions_setup_stopped" } else { "missions_setup_failed" });
        assert!(started.elapsed() < std::time::Duration::from_secs(4), "by_stop={by_stop}: {:?}", started.elapsed());
        assert!(!b2_within(std::time::Duration::from_secs(7), || path.join("child-late.txt").exists()), "by_stop={by_stop}: the child holding the output kept running");
        assert!(can_compensate_or_remove(&path), "by_stop={by_stop}: the copy's lock was let go");
        assert!(witness.try_wait().unwrap().is_none(), "a process the setup does not own keeps running");
        let _ = witness.kill();
        let _ = witness.wait();
    }
}

/// B2: a second preparation of the same copy waits for the first one's lock, and that wait ends on
/// Stop or at its limit instead of holding the run forever.
#[test]
fn n10_g3b_b2_a_concurrent_preparation_waits_with_stop_and_a_limit() {
    let (_dir, _repo, path) = checkout();
    let held = OpenOptions::new().read(true).write(true).open(receipt_path(&path).unwrap()).unwrap();
    held.lock().unwrap();
    let ask = request(&path);
    let stop = ask.stop.clone();
    let stopper = std::thread::spawn(move || {
        // The preparation is waiting on the held lock well before this ends.
        b2_within(std::time::Duration::from_millis(300), || false);
        stop.store(true, std::sync::atomic::Ordering::Release);
    });
    let started = std::time::Instant::now();
    let stopped = prepare(&path, &project(), &ask, &std::env::vars().collect()).unwrap_err();
    stopper.join().unwrap();
    assert_eq!(stopped.code, "missions_setup_stopped");
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
    STEP_LIMIT_MS.with(|v| v.set(Some(300)));
    let waited = prepare(&path, &project(), &request(&path), &std::env::vars().collect()).unwrap_err();
    STEP_LIMIT_MS.with(|v| v.set(None));
    assert_eq!(waited.code, "missions_setup_failed");
    drop(held);
    assert!(prepare(&path, &project(), &request(&path), &std::env::vars().collect()).is_ok(), "once free, the copy prepares");
}

/// B2 tests: whether `settled` becomes true before `deadline`, checked every 25 ms.
fn b2_within(deadline: std::time::Duration, mut settled: impl FnMut() -> bool) -> bool {
    let end = std::time::Instant::now() + deadline;
    loop {
        if settled() {
            return true;
        }
        let now = std::time::Instant::now();
        if now >= end {
            return false;
        }
        std::thread::park_timeout((end - now).min(std::time::Duration::from_millis(25)));
    }
}

#[test]
fn case12_local_staged_and_ignored_files_survive_review() {
    let (_dir, repo, path) = checkout();
    let held = removal_receipt(&path, false).unwrap().unwrap();
    let check = || review::identity(&path, &repo, None, Some(&held.receipt));
    let before = check().unwrap();
    assert!(review::matches_owners(&[], &path, &repo, &before, Some(&held.receipt)));
    fs::write(path.join("file.txt"), "changed contents").unwrap();
    assert_eq!(check(), Err("local"));
    git::run(&path, &["add", "file.txt"]).unwrap();
    assert_eq!(check(), Err("local"));
    assert_eq!(git::run(&path, &["show", ":file.txt"]).unwrap().trim(), "changed contents");
    assert_eq!(fs::read_to_string(path.join("file.txt")).unwrap(), "changed contents");

    let (_dir2, repo, path) = checkout();
    let held = removal_receipt(&path, false).unwrap().unwrap();
    let check = || review::identity(&path, &repo, None, Some(&held.receipt));
    assert!(check().is_ok());
    fs::create_dir_all(repo.join(".git/info")).unwrap();
    fs::write(repo.join(".git/info/exclude"), "private.log").unwrap();
    fs::write(path.join("private.log"), "private").unwrap();
    assert_eq!(check(), Err("local"));
    assert_eq!(fs::read_to_string(path.join("private.log")).unwrap(), "private");
}

#[test]
fn case12_same_commit_other_branch_or_locked_copy_invalidates_confirmation() {
    let (_dir, repo, path) = checkout();
    let held = removal_receipt(&path, false).unwrap().unwrap();
    let check = || review::identity(&path, &repo, None, Some(&held.receipt)).unwrap();
    let before = check();
    git::run(&path, &["switch", "-c", "another-copy"]).unwrap();
    let switched = check();
    assert_ne!(before, switched);
    git::run(&repo, &["switch", "-c", "another-target"]).unwrap();
    assert_ne!(switched, check());
    git::run(&repo, &["worktree", "lock", &native_git_path(&path)]).unwrap();
    assert_eq!(review::identity(&path, &repo, None, Some(&held.receipt)), Err("busy"));
    assert!(path.join("file.txt").is_file());
}

#[test]
fn case12_new_owner_shared_copy_and_restarted_run_are_refused() {
    use codevalanche_missions::{Agent, AgentState};
    let (_dir, repo, path) = checkout();
    let held = removal_receipt(&path, false).unwrap().unwrap();
    let receipt = Some(&held.receipt);
    let mut agent = Agent {
        agent_id: "one".into(), workspace_id: "cws_fixture".into(), conversation_id: "agent".into(),
        title: String::new(), instructions: String::new(), state: AgentState::Done, run_id: None,
        worktree_path: Some(path.to_string_lossy().into_owned()), waiting_reason: None, last_answer: None,
        unread: false, restarts: 0, nudged_at_ms: None, observed_seq: 0, last_activity_at_ms: None,
        revision: 1, created_at_ms: 0, updated_at_ms: 0, requirement_rev: 1, expected: None,
    };
    let valid = |owners: &[Agent], id: &str| review::matches_owners(owners, &path, &repo, id, receipt);
    let orphan = review::identity(&path, &repo, None, receipt).unwrap();
    assert!(!valid(std::slice::from_ref(&agent), &orphan));
    let preview = review::identity(&path, &repo, Some(&agent), receipt).unwrap();
    assert!(valid(std::slice::from_ref(&agent), &preview));
    let second = Agent { agent_id: "two".into(), ..agent.clone() };
    assert!(!valid(&[agent.clone(), second.clone()], &preview));
    let no_path = Agent { worktree_path: None, ..second.clone() };
    let other = Agent { worktree_path: Some("other".into()), ..second.clone() };
    let agents = [agent.clone(), no_path, other, second.clone(), second.clone()];
    let (copies, seen) = copy_inventory::owned_paths(&agents);
    assert_eq!(copies.len(), 2);
    assert_eq!(seen.len(), 2);
    assert_eq!(seen.get(&path), Some(&0));
    assert_eq!(copies[0].path, path);
    assert_eq!(copies[0].first.map(|owner| owner.agent_id.as_str()), Some("one"));
    assert!(copies[0].shared);
    assert_eq!(copies[1].path, Path::new("other"));
    assert!(!copies[1].shared);
    assert!(!valid(&[second], &preview));
    agent.revision += 1;
    assert!(!valid(std::slice::from_ref(&agent), &preview));
    agent.state = AgentState::Working;
    assert_eq!(review::identity(&path, &repo, Some(&agent), receipt), Err("busy"));
    assert!(path.join("file.txt").is_file());
}
