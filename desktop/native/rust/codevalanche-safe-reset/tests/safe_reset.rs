use codevalanche_safe_reset::{
    apply_reset, capture_path_identity, delete_taken_away, finish_at_start, preview_reset,
    window_reset_id, window_reset_kept, FinishedReset, ResetRequest, TargetCategory,
};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn fixture(name: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codevalanche-safe-reset-{name}-{}-{nonce}",
        std::process::id()
    ));
    fs::create_dir_all(&root).expect("fixture root");
    root
}

fn write(path: impl AsRef<Path>, content: &str) {
    let path = path.as_ref();
    fs::create_dir_all(path.parent().expect("parent")).expect("parent directory");
    fs::write(path, content).expect("fixture file");
}

fn register_external(storage: &Path, id: &str, project: &Path) {
    let metadata = storage.join("local").join(id).join(".creator");
    let identity = capture_path_identity(project).expect("project identity");
    write(
        metadata.join("workspace.json"),
        &json!({
            "id": id,
            "rootDir": project,
            "gitManagement": "external_read_only"
        })
        .to_string(),
    );
    write(
        metadata.join("workspace-root.json"),
        &json!({
            "schemaVersion": 2,
            "rootDir": project,
            "rootIdentity": identity
        })
        .to_string(),
    );
    write(metadata.join("conversations/thread.json"), "conversation");
}

fn request(
    state_root: &Path,
    storage: &Path,
    selected: Vec<PathBuf>,
    allowed_external_roots: Vec<PathBuf>,
) -> ResetRequest {
    ResetRequest {
        state_root: state_root.to_path_buf(),
        workspace_storage_root: storage.to_path_buf(),
        selected_project_paths: selected,
        allowed_external_roots,
        legacy_settings_path: None,
        legacy_settings_allowed_root: None,
    }
}

#[test]
fn preview_is_read_only_and_lists_exact_codevalanche_state_targets() {
    let root = fixture("preview");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    write(state.join("settings.json"), "{}");
    write(state.join("auth/creator-desktop-secrets.json"), "secret");
    write(state.join("chromium-cache/cache.bin"), "cache");
    write(state.join("codex-threads.json"), "[]");
    write(state.join("pty-transcripts/session.txt"), "transcript");
    write(state.join("activity-notifications.json"), "{}");
    fs::create_dir_all(&storage).expect("storage");

    let plan = preview_reset(&request(&state, &storage, vec![], vec![])).expect("preview");

    assert!(!plan.plan_id.is_empty());
    assert!(plan.targets.iter().any(|target| {
        target.path == state.join("settings.json") && target.category == TargetCategory::Settings
    }));
    assert!(plan.targets.iter().any(|target| {
        target.path == state.join("auth") && target.category == TargetCategory::Connections
    }));
    assert!(plan.targets.iter().any(|target| {
        target.path == state.join("chromium-cache") && target.category == TargetCategory::Cache
    }));
    assert!(plan.targets.iter().any(|target| {
        target.path == state.join("codex-threads.json")
            && target.category == TargetCategory::ConversationState
    }));
    assert!(plan.targets.iter().any(|target| {
        target.path == state.join("pty-transcripts")
            && target.category == TargetCategory::ConversationState
    }));
    assert!(plan.targets.iter().any(|target| {
        target.path == state.join("activity-notifications.json")
            && target.category == TargetCategory::Settings
    }));
    assert!(
        state.join("settings.json").exists(),
        "preview must not delete"
    );
    assert!(state.join("auth/creator-desktop-secrets.json").exists());
    assert!(state.join("chromium-cache/cache.bin").exists());

    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[test]
fn apply_requires_the_exact_preview_plan_id() {
    let root = fixture("binding");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    write(state.join("settings.json"), "{}");
    fs::create_dir_all(&storage).expect("storage");

    let error = apply_reset(
        &request(&state, &storage, vec![], vec![]),
        "not-the-preview-plan-id",
    )
    .expect_err("mismatched confirmation must fail");

    assert_eq!(error.code(), "plan_confirmation_mismatch");
    assert!(state.join("settings.json").exists());

    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[test]
fn apply_clears_codevalanche_state_and_registry_metadata_but_preserves_unselected_project_files() {
    let root = fixture("preserve-unselected");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    let projects = root.join("projects");
    let project = projects.join("keep-me");
    write(project.join("src/main.ts"), "export const keep = true");
    register_external(&storage, "keep-id", &project);
    write(state.join("settings.json"), "{}");
    write(
        state.join("providers/codex-subscription/auth.json"),
        "credential",
    );
    write(state.join("Cache/item"), "cache");

    let request = request(&state, &storage, vec![], vec![projects]);
    let plan = preview_reset(&request).expect("preview");
    let report = apply_reset(&request, &plan.plan_id).expect("apply");

    assert!(!state.join("settings.json").exists());
    assert!(!state.join("providers").exists());
    assert!(!state.join("Cache").exists());
    assert!(project.join("src/main.ts").exists());
    assert!(!storage.join("local/keep-id/.creator").exists());
    assert!(report
        .removed
        .iter()
        .any(|entry| entry.category == Some(TargetCategory::ProjectMetadata)));
    assert!(report.preserved.iter().any(|entry| entry.path == project));

    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[test]
fn apply_preserves_explicitly_selected_and_unselected_registered_project_roots() {
    let root = fixture("selected-preserved");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let selected = root.join("selected");
    let unselected = root.join("unselected");
    write(selected.join("keep.txt"), "selected contents");
    write(unselected.join("keep.txt"), "unselected contents");
    register_external(&storage, "selected", &selected);
    register_external(&storage, "unselected", &unselected);
    let req = request(&state, &storage, vec![selected.clone()], vec![root.clone()]);
    let plan = preview_reset(&req).unwrap();
    assert!(plan
        .targets
        .iter()
        .all(|target| target.category != TargetCategory::SelectedProject));
    let report = apply_reset(&req, &plan.plan_id).unwrap();
    assert!(report.completed);
    assert_eq!(
        fs::read_to_string(selected.join("keep.txt")).unwrap(),
        "selected contents"
    );
    assert_eq!(
        fs::read_to_string(unselected.join("keep.txt")).unwrap(),
        "unselected contents"
    );
    fs::remove_dir_all(root).unwrap();
}

/// Lot C — C4: the confirmation says how many files the selected project folder
/// holds, and that number is exactly what the apply then deletes.
#[test]
fn the_preview_counts_only_app_owned_cache_files_for_deletion() {
    let root = fixture("app-cache-count");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    for name in ["a", "b", "nested/c", "nested/d"] {
        write(state.join("Cache").join(name), "cache");
    }
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    let target = plan
        .targets
        .iter()
        .find(|target| target.path == state.join("Cache"))
        .unwrap();
    assert_eq!(target.category, TargetCategory::Cache);
    assert_eq!(
        serde_json::to_value(target).unwrap()["fileCount"],
        json!({ "files": 4, "moreThanCap": false })
    );
    assert!(state.join("Cache/a").exists());
    apply_reset(&req, &plan.plan_id).unwrap();
    assert!(!state.join("Cache").exists());
    fs::remove_dir_all(root).unwrap();
}

/// The count informs; the plan id still binds identities only. A file that
/// appears inside the tree after the preview changes the count of the next
/// preview, not the id of the plan the person confirmed.
#[test]
fn app_cache_file_count_is_not_part_of_the_plan_id() {
    let root = fixture("cache-plan-id");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("Cache/a"), "a");
    write(state.join("Cache/b"), "b");
    let req = request(&state, &storage, vec![], vec![]);
    let first = preview_reset(&req).unwrap();
    write(state.join("Cache/c"), "c");
    let second = preview_reset(&req).unwrap();
    let count = |plan: &codevalanche_safe_reset::ResetPlan| {
        plan.targets
            .iter()
            .find(|target| target.path == state.join("Cache"))
            .unwrap()
            .file_count
            .unwrap()
            .files
    };
    assert_eq!(count(&first), 2);
    assert_eq!(count(&second), 3);
    assert_eq!(first.plan_id, second.plan_id);
    fs::remove_dir_all(root).unwrap();
}

/// Never through a junction: a junction anywhere inside the selected project
/// refuses the whole folder, so nothing behind it is counted or deleted.
#[cfg(windows)]
#[test]
fn a_junction_inside_a_selected_project_refuses_the_folder_and_nothing_behind_it_is_touched() {
    let root = fixture("junction-inside");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    let projects = root.join("projects");
    let selected = projects.join("project-with-junction");
    let elsewhere = root.join("elsewhere");
    write(selected.join("src/main.ts"), "main");
    write(elsewhere.join("precious.txt"), "precious");
    let junction = selected.join("node_modules");
    let created = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&junction)
        .arg(&elsewhere)
        .output();
    if !created.is_ok_and(|output| output.status.success()) {
        fs::remove_dir_all(root).expect("cleanup fixture");
        return;
    }
    register_external(&storage, "junction-id", &selected);

    let request = request(
        &state,
        &storage,
        vec![selected.clone()],
        vec![projects.clone()],
    );
    let plan = preview_reset(&request).expect("preview");
    assert!(
        !plan.targets.iter().any(|target| target.path == selected),
        "a folder with a junction inside is not a target"
    );
    assert!(plan.preserved.iter().any(|entry| entry.path == selected));
    let report = apply_reset(&request, &plan.plan_id).expect("apply");
    assert!(!report.removed.iter().any(|entry| entry.path == selected));
    assert!(selected.join("src/main.ts").exists());
    assert!(elsewhere.join("precious.txt").exists());

    // Remove the junction itself first, so the cleanup cannot walk through it.
    fs::remove_dir(&junction).expect("remove the junction, not its target");
    assert!(elsewhere.join("precious.txt").exists());
    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[test]
fn commsuite_is_never_planned_for_deletion_case_insensitively() {
    let root = fixture("commsuite");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    let projects = root.join("projects");
    let commsuite = projects.join("CoMmSuItE");
    write(commsuite.join("precious.txt"), "preserve");
    register_external(&storage, "commsuite-id", &commsuite);

    let plan = preview_reset(&request(
        &state,
        &storage,
        vec![commsuite.clone()],
        vec![projects],
    ))
    .expect("preview");

    assert!(!plan.targets.iter().any(|target| target.path == commsuite));
    assert!(plan.preserved.iter().any(|entry| entry.path == commsuite));
    assert!(commsuite.join("precious.txt").exists());

    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[test]
fn unregistered_and_outside_allowed_project_roots_are_preserved() {
    let root = fixture("refusals");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    let allowed = root.join("allowed");
    let outside = root.join("outside/registered");
    let unregistered = allowed.join("not-registered");
    write(outside.join("keep.txt"), "keep");
    write(unregistered.join("keep.txt"), "keep");
    register_external(&storage, "outside-id", &outside);

    let plan = preview_reset(&request(
        &state,
        &storage,
        vec![outside.clone(), unregistered.clone()],
        vec![allowed],
    ))
    .expect("preview");

    assert!(plan
        .targets
        .iter()
        .all(|target| target.path != outside && target.path != unregistered));
    apply_reset(
        &request(
            &state,
            &storage,
            vec![outside.clone(), unregistered.clone()],
            vec![],
        ),
        &plan.plan_id,
    )
    .unwrap();
    assert!(outside.join("keep.txt").exists());
    assert!(unregistered.join("keep.txt").exists());

    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[test]
fn changing_the_registry_after_preview_invalidates_apply() {
    let root = fixture("stale-plan");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    let projects = root.join("projects");
    let project = projects.join("project");
    write(project.join("keep.txt"), "keep");
    register_external(&storage, "project-id", &project);

    let request = request(&state, &storage, vec![project.clone()], vec![projects]);
    let plan = preview_reset(&request).expect("preview");
    write(
        storage.join("local/project-id/.creator/workspace-root.json"),
        "{}",
    );

    let error = apply_reset(&request, &plan.plan_id).expect_err("stale plan must fail");
    assert_eq!(error.code(), "reset_protection_history_unavailable");
    assert!(project.join("keep.txt").exists());

    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[cfg(any(unix, windows))]
#[test]
fn legacy_selected_symlink_or_reparse_target_is_never_deleted() {
    let root = fixture("link");
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    let projects = root.join("projects");
    let physical = projects.join("physical");
    let linked = projects.join("linked");
    write(physical.join("keep.txt"), "keep");
    fs::create_dir_all(&storage).expect("storage");
    fs::create_dir_all(&projects).expect("projects");

    #[cfg(unix)]
    std::os::unix::fs::symlink(&physical, &linked).expect("symlink");
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_dir(&physical, &linked).is_err() {
            fs::remove_dir_all(root).expect("cleanup fixture");
            return;
        }
    }

    let plan = preview_reset(&request(
        &state,
        &storage,
        vec![linked.clone()],
        vec![projects],
    ))
    .expect("preview");
    assert!(plan
        .targets
        .iter()
        .all(|target| target.path != linked && target.path != physical));
    assert!(physical.join("keep.txt").exists());

    fs::remove_dir_all(root).expect("cleanup fixture");
}

#[test]
fn legacy_selected_project_payload_cannot_delete_registered_project_files() {
    let root = fixture("w2-legacy-selection");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let project = root.join("project");
    write(project.join("keep.txt"), "precious");
    register_external(&storage, "sample", &project);
    let req = request(&state, &storage, vec![project.clone()], vec![root.clone()]);
    let plan = preview_reset(&req).expect("preview");
    assert!(plan
        .targets
        .iter()
        .all(|target| target.category != TargetCategory::SelectedProject));
    apply_reset(&req, &plan.plan_id).expect("apply");
    assert_eq!(
        fs::read_to_string(project.join("keep.txt")).unwrap(),
        "precious"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn legacy_delete_workspace_paths_payload_is_refused_without_touching_project_files() {
    let root = fixture("legacy-delete-workspace");
    let project = root.join("project");
    write(project.join("keep.txt"), "keep all bytes");
    let payload = json!({ "stateRoot": root.join("state"), "workspaceStorageRoot": root.join("state/.creator-workspaces"), "deleteWorkspacePaths": [project] });
    assert!(serde_json::from_value::<ResetRequest>(payload).is_err());
    assert_eq!(
        fs::read_to_string(project.join("keep.txt")).unwrap(),
        "keep all bytes"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn registered_project_inside_an_app_cache_target_is_preserved() {
    let root = fixture("nested-project-cache");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let project = state.join("Cache/project");
    write(project.join("keep.txt"), "preserve nested project");
    register_external(&storage, "nested", &project);
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    apply_reset(&req, &plan.plan_id).unwrap();
    assert_eq!(
        fs::read_to_string(project.join("keep.txt")).unwrap(),
        "preserve nested project"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn registered_project_inside_another_registry_metadata_target_is_preserved() {
    let root = fixture("nested-project-metadata");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let outside = root.join("outside");
    write(outside.join("keep.txt"), "outside");
    register_external(&storage, "container", &outside);
    let project = storage.join("local/container/.creator/nested-project");
    write(project.join("keep.txt"), "preserve nested project");
    register_external(&storage, "nested", &project);
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    apply_reset(&req, &plan.plan_id).unwrap();
    assert_eq!(
        fs::read_to_string(project.join("keep.txt")).unwrap(),
        "preserve nested project"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn three_resets_preserve_nested_project_after_registry_is_removed_and_clear_credentials() {
    let root = fixture("three-resets");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let project = state.join("Cache/project");
    write(project.join("keep.txt"), "keep through all resets");
    register_external(&storage, "protected", &project);
    let req = request(&state, &storage, vec![], vec![]);
    for cycle in 0..3 {
        write(state.join("auth/credentials.json"), "synthetic credential");
        let plan = preview_reset(&req).unwrap();
        apply_reset(&req, &plan.plan_id).unwrap();
        assert_eq!(
            fs::read_to_string(project.join("keep.txt")).unwrap(),
            "keep through all resets",
            "cycle {cycle}"
        );
        assert!(
            !state.join("auth/credentials.json").exists(),
            "owned credentials cleared every cycle"
        );
        assert!(
            !storage.join("local/protected/.creator").exists(),
            "registry really removed"
        );
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn malformed_or_unsupported_protection_refuses_every_deletion() {
    for content in [
        "broken json",
        "{\"schemaVersion\":2,\"protectedTargetIds\":[]}",
        "{\"schemaVersion\":1,\"protectedTargetIds\":[\"untrusted:path\"]}",
    ] {
        let root = fixture("invalid-protection");
        let state = root.join("state");
        let storage = state.join(".creator-workspaces");
        fs::create_dir_all(&storage).unwrap();
        write(state.join("settings.json"), "preserve settings");
        write(
            state.join(codevalanche_safe_reset::SAFE_RESET_PROTECTION_FILE),
            content,
        );
        let req = request(&state, &storage, vec![], vec![]);
        assert_eq!(
            preview_reset(&req).unwrap_err().code(),
            "reset_protection_invalid"
        );
        assert_eq!(
            apply_reset(&req, "a").unwrap_err().code(),
            "reset_protection_invalid"
        );
        assert_eq!(
            fs::read_to_string(state.join("settings.json")).unwrap(),
            "preserve settings"
        );
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn protection_file_type_mismatch_and_missing_legacy_history_fail_closed() {
    let root = fixture("protection-file-type");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("settings.json"), "keep");
    let guard = state.join(codevalanche_safe_reset::SAFE_RESET_PROTECTION_FILE);
    fs::create_dir_all(&guard).unwrap();
    let req = request(&state, &storage, vec![], vec![]);
    assert_eq!(
        preview_reset(&req).unwrap_err().code(),
        "reset_protection_invalid"
    );
    fs::remove_dir(&guard).unwrap();
    fs::create_dir_all(storage.join("local/legacy-id")).unwrap();
    write(state.join("Cache/project/keep.txt"), "legacy project");
    assert_eq!(
        preview_reset(&req).unwrap_err().code(),
        "reset_protection_history_unavailable"
    );
    assert_eq!(
        apply_reset(&req, "a").unwrap_err().code(),
        "reset_protection_history_unavailable"
    );
    assert_eq!(
        fs::read_to_string(state.join("Cache/project/keep.txt")).unwrap(),
        "legacy project"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn protection_changes_invalidate_a_confirmed_plan_without_deleting_data() {
    let root = fixture("protection-plan-binding");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("settings.json"), "keep");
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    write(
        state.join(codevalanche_safe_reset::SAFE_RESET_PROTECTION_FILE),
        "{\"schemaVersion\":1,\"protectedTargetIds\":[\"state:Cache\"]}",
    );
    assert_eq!(
        apply_reset(&req, &plan.plan_id).unwrap_err().code(),
        "plan_confirmation_mismatch"
    );
    assert_eq!(
        fs::read_to_string(state.join("settings.json")).unwrap(),
        "keep"
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn unwritable_protection_refuses_reset_before_credentials_or_registry_are_deleted() {
    let root = fixture("readonly-protection");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let project = state.join("Cache/project");
    write(project.join("keep.txt"), "keep");
    register_external(&storage, "readonly", &project);
    write(state.join("auth/credentials.json"), "synthetic credential");
    let guard = state.join(codevalanche_safe_reset::SAFE_RESET_PROTECTION_FILE);
    write(&guard, "{\"schemaVersion\":1,\"protectedTargetIds\":[]}");
    let mut permissions = fs::metadata(&guard).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&guard, permissions).unwrap();
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    assert_eq!(
        apply_reset(&req, &plan.plan_id).unwrap_err().code(),
        "reset_protection_persist_failed"
    );
    assert!(state.join("auth/credentials.json").exists());
    assert!(storage
        .join("local/readonly/.creator/workspace.json")
        .exists());
    assert!(project.join("keep.txt").exists());
    let mut permissions = fs::metadata(&guard).unwrap().permissions();
    permissions.set_readonly(false);
    fs::set_permissions(&guard, permissions).unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn repeated_resets_protect_cache_aliases_and_registry_overlap_scopes() {
    for target in ["Cache", "Code Cache", "GPUCache", "chromium-cache"] {
        let root = fixture("protection-scopes");
        let state = root.join("state");
        let storage = state.join(".creator-workspaces");
        let project = state.join(target).join("project");
        write(project.join("keep.txt"), "keep");
        register_external(&storage, "scope", &project);
        let req = request(&state, &storage, vec![], vec![]);
        for _ in 0..3 {
            let plan = preview_reset(&req).unwrap();
            apply_reset(&req, &plan.plan_id).unwrap();
            assert_eq!(
                fs::read_to_string(project.join("keep.txt")).unwrap(),
                "keep"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn credential_directory_overlap_refuses_instead_of_completing_a_reset_that_retains_credentials() {
    let root = fixture("credential-overlap");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let project = state.join("providers/project");
    write(project.join("keep.txt"), "keep");
    register_external(&storage, "credentials", &project);
    write(state.join("settings.json"), "keep settings");
    let req = request(&state, &storage, vec![], vec![]);
    assert_eq!(
        preview_reset(&req).unwrap_err().code(),
        "reset_protection_credentials_overlap"
    );
    assert_eq!(
        fs::read_to_string(project.join("keep.txt")).unwrap(),
        "keep"
    );
    assert!(state.join("settings.json").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn three_resets_keep_project_inside_registry_metadata_after_its_own_registry_is_removed() {
    let root = fixture("three-metadata-resets");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let outside = root.join("outside");
    write(outside.join("keep.txt"), "outside");
    register_external(&storage, "container", &outside);
    let project = storage.join("local/container/.creator/nested-project");
    write(project.join("keep.txt"), "nested bytes");
    register_external(&storage, "nested", &project);
    let req = request(&state, &storage, vec![], vec![]);
    for _ in 0..3 {
        write(state.join("auth/credentials.json"), "synthetic credential");
        let plan = preview_reset(&req).unwrap();
        apply_reset(&req, &plan.plan_id).unwrap();
        assert_eq!(
            fs::read_to_string(project.join("keep.txt")).unwrap(),
            "nested bytes"
        );
        assert!(!storage.join("local/nested/.creator").exists());
        assert!(!state.join("auth/credentials.json").exists());
    }
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn path_birth_identity_survives_directory_entry_changes() {
    let root = fixture("stable-birth-identity");
    let cache = root.join("Cache");
    fs::create_dir_all(&cache).unwrap();
    let before = capture_path_identity(&cache).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    write(cache.join("new-entry"), "cache");
    let after = capture_path_identity(&cache).unwrap();
    assert_eq!(before, after, "ctime is a change time, not a birth time");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn cache_directory_growth_does_not_invalidate_a_confirmed_plan() {
    let root = fixture("growing-cache-plan");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("Cache/a"), "a");
    let req = request(&state, &storage, vec![], vec![]);
    let first = preview_reset(&req).unwrap();
    let original_size = fs::metadata(state.join("Cache")).unwrap().len();
    for i in 0..256 {
        write(
            state
                .join("Cache")
                .join(format!("entry-{i:04}-{}", "x".repeat(80))),
            "cached",
        );
    }
    let second = preview_reset(&req).unwrap();
    assert_eq!(
        first.plan_id, second.plan_id,
        "directory allocation size is not identity (before {original_size})"
    );
    assert!(apply_reset(&req, &first.plan_id).is_ok());
    assert!(!state.join("Cache").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn replacing_a_cache_directory_invalidates_the_confirmed_plan() {
    let root = fixture("replaced-cache-plan");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("Cache/a"), "a");
    let req = request(&state, &storage, vec![], vec![]);
    let first = preview_reset(&req).unwrap();
    fs::rename(state.join("Cache"), root.join("old-cache")).unwrap();
    write(state.join("Cache/precious"), "keep");
    assert!(apply_reset(&req, &first.plan_id).is_err());
    assert_eq!(
        fs::read_to_string(state.join("Cache/precious")).unwrap(),
        "keep"
    );
    fs::remove_dir_all(root).unwrap();
}

/// Each save of the app's own files makes a new one, and an agent that ends
/// saves some. Seen in the built app: the reset stopped halfway because of it.
#[test]
fn a_state_file_the_app_saved_again_neither_refuses_nor_stops_a_confirmed_reset() {
    let root = fixture("saved-again");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("claude-threads.json"), "{}");
    write(state.join("settings.json"), "{}");
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    write(
        state.join("claude-threads.json.next"),
        "{\"records\":[1,2,3]}",
    );
    fs::rename(
        state.join("claude-threads.json.next"),
        state.join("claude-threads.json"),
    )
    .unwrap();

    let report = apply_reset(&req, &plan.plan_id).unwrap();

    assert!(report.completed, "{report:?}");
    assert!(!state.join("claude-threads.json").exists() && !state.join("settings.json").exists());
    fs::remove_dir_all(root).unwrap();
}

/// A folder in the file's place is something else than what was confirmed.
/// 23 Dec 2026: a reset that stopped midway had already taken the projects out
/// of the list, and the next start said "No projects yet".
#[test]
fn a_journal_in_use_stops_the_reset_with_everything_in_place_and_projects_go_last() {
    let root = fixture("projects-last");
    let (state, project) = (root.join("state"), root.join("mine"));
    let storage = state.join(".creator-workspaces");
    write(project.join("main.rs"), "mine");
    register_external(&storage, "cws_one", &project);
    write(state.join("settings.json"), "{}");
    write(state.join("agent-events-v2").join("events.jsonl"), "");
    let request = request(&state, &storage, vec![], vec![root.clone()]);
    let metadata = storage.join("local/cws_one/.creator/workspace.json");

    let lock = state.join("agent-events-v2").join("events.append.lock");
    let held = codevalanche_agent_durable_writer::FileLock::take_for_append(lock).unwrap();
    let plan = preview_reset(&request).unwrap();
    let report = apply_reset(&request, &plan.plan_id).unwrap();
    drop(held);
    assert!(!report.completed && report.removed.is_empty(), "{report:?}");
    assert!(metadata.exists() && state.join("settings.json").exists());

    let plan = preview_reset(&request).unwrap();
    let report = apply_reset(&request, &plan.plan_id).unwrap();
    assert!(report.completed, "{report:?}");
    let order: Vec<_> = report
        .removed
        .iter()
        .map(|entry| entry.path.clone())
        .collect();
    assert!(
        order.first().unwrap().ends_with("agent-events-v2"),
        "{order:?}"
    );
    assert!(order.last().unwrap().ends_with(".creator"), "{order:?}");
}

/// Seen in the built app, 10 of 10 times: the agent that was working made its
/// first `ai-usage-ledger` after the preview, and the reset was refused.
#[test]
fn what_the_app_makes_or_removes_after_the_preview_does_not_refuse_a_confirmed_reset() {
    let root = fixture("made-after-preview");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    write(root.join("mine/main.rs"), "mine");
    register_external(&storage, "cws_one", &root.join("mine"));
    write(state.join("settings.json"), "{}");
    write(state.join("tool-output/one.txt"), "");
    write(state.join("browser-history.json"), "[]");
    let req = request(&state, &storage, vec![], vec![root.clone()]);
    let plan = preview_reset(&req).unwrap();
    write(state.join("ai-usage-ledger/events.jsonl"), "");
    write(state.join("codex-threads.json"), "{}");
    fs::remove_dir_all(state.join("tool-output")).unwrap();
    fs::remove_file(state.join("browser-history.json")).unwrap();

    let report = apply_reset(&req, &plan.plan_id).unwrap();

    assert!(report.completed && report.refused.is_empty(), "{report:?}");
    finish_at_start(&state).unwrap();
    for name in ["settings.json", "codex-threads.json", "ai-usage-ledger"] {
        assert!(!state.join(name).exists(), "{name} is still there");
    }
    assert!(root.join("mine/main.rs").exists());
    fs::remove_dir_all(root).unwrap();
}

/// A project put where the app deletes, after the preview, is still not deleted.
#[test]
fn a_project_registered_in_a_folder_of_the_next_start_after_the_preview_refuses() {
    let root = fixture("project-after-preview");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("settings.json"), "{}");
    let req = request(&state, &storage, vec![], vec![root.clone()]);
    let plan = preview_reset(&req).unwrap();
    write(state.join("generated-images/mine/main.rs"), "mine");
    register_external(&storage, "cws_one", &state.join("generated-images/mine"));
    assert_eq!(
        apply_reset(&req, &plan.plan_id).unwrap_err().code(),
        "plan_confirmation_mismatch"
    );
    assert!(state.join("settings.json").exists());
    assert!(state.join("generated-images/mine/main.rs").exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_folder_that_took_a_state_files_place_is_not_deleted() {
    let root = fixture("other-kind");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("claude-threads.json"), "{}");
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    fs::remove_file(state.join("claude-threads.json")).unwrap();
    write(state.join("claude-threads.json/keep.txt"), "keep");
    assert_eq!(
        apply_reset(&req, &plan.plan_id).unwrap_err().code(),
        "plan_confirmation_mismatch"
    );
    assert!(state.join("claude-threads.json/keep.txt").exists());
    fs::remove_dir_all(root).unwrap();
}

/// Seen in the built app: `settings.json` held open stopped the reset after
/// the journal and the projects' records were already deleted.
#[cfg(windows)]
#[test]
fn a_file_held_open_is_found_before_anything_is_deleted() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = fixture("held-file");
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("auth/key.json"), "secret");
    write(state.join("settings.json"), "{}");
    let req = request(&state, &storage, vec![], vec![]);
    let plan = preview_reset(&req).unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(state.join("settings.json"))
        .unwrap();
    let report = apply_reset(&req, &plan.plan_id).unwrap();
    assert!(!report.completed && report.removed.is_empty(), "{report:?}");
    assert!(
        report
            .refused
            .iter()
            .any(|entry| entry.path == state.join("settings.json")),
        "{report:?}"
    );
    assert!(state.join("auth/key.json").exists());
    drop(held);
    assert!(apply_reset(&req, &plan.plan_id).unwrap().completed);
    fs::remove_dir_all(root).unwrap();
}

/// Unlike a single file, a folder is not opened ahead of the reset: a terminal
/// record that another program keeps open waits for the next start.
#[cfg(windows)]
#[test]
fn a_terminal_record_held_open_ends_at_the_next_start_and_keeps_only_itself() {
    use std::os::windows::fs::OpenOptionsExt;
    let hold = |path: PathBuf| {
        fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(path)
            .unwrap()
    };
    for released in [true, false] {
        let (root, state, _, request) = used_profile("held-transcript");
        let records = state.join("pty-transcripts");
        write(records.join("held.jsonl"), "old");
        write(records.join("free.jsonl"), "old");
        write(records.join("inner/free.jsonl"), "old");
        let plan = preview_reset(&request).unwrap();
        let held = hold(records.join("held.jsonl"));
        let report = apply_reset(&request, &plan.plan_id).unwrap();
        assert!(report.completed && report.refused.is_empty(), "{report:?}");
        assert!(report
            .removed
            .iter()
            .any(|entry| entry.path == records && entry.reason == "removed_at_next_start"));
        assert!(!state.join("settings.json").exists());
        let mut held = Some(held);
        if released {
            held = None;
        }
        let finished = finish_at_start(&state).unwrap();
        assert_eq!(finished.kept, usize::from(!released));
        let kept = if released {
            vec![]
        } else {
            vec!["pty-transcripts"]
        };
        assert_eq!(window_reset_kept(&state), kept);
        assert_eq!(records.join("held.jsonl").exists(), !released);
        assert!(!records.join("free.jsonl").exists());
        assert!(!records.join("inner/free.jsonl").exists());
        for name in GONE {
            assert!(!state.join(name).exists(), "{name} is still there");
        }
        assert!(root.join("mine/main.rs").exists());
        drop(held);
        fs::remove_dir_all(root).unwrap();
    }
}

/// The files of the app a stopped reset is judged by.
fn used_profile(name: &str) -> (PathBuf, PathBuf, PathBuf, ResetRequest) {
    let root = fixture(name);
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    write(root.join("mine/main.rs"), "mine");
    register_external(&storage, "cws_one", &root.join("mine"));
    write(state.join("settings.json"), "{}");
    write(state.join("agent-events-v2/events.jsonl"), "");
    write(
        state.join("webview2/main-studio/localstorage/theme"),
        "dark",
    );
    write(
        state.join("agent-turns/one/before.txt"),
        "the person's file",
    );
    write(state.join("ai-usage-ledger/events.jsonl"), "");
    write(state.join("browser-history.json"), "[]");
    write(
        storage.join("local/.creator-private/studio-ui-state.json"),
        "{}",
    );
    for name in PERSONAL {
        write(state.join(name), "a message that was not sent");
    }
    write(state.join("codevalanche-models/model.gguf"), "kept");
    let request = request(&state, &storage, vec![], vec![root.clone()]);
    (root, state, storage, request)
}
/// What the person or their agents wrote, outside the journal and the projects.
const PERSONAL: &[&str] = &[
    "session-recovery/session/current.json",
    "session-recovery/session/previous.json",
    "voice-dialogue/one.json",
    "agent-wakes.json",
    "tool-output/run/output.txt",
    "gemini-sessions/one.json",
    "dsh-sessions/one/session.json",
    "import-tmp/one/chat.jsonl",
    "conversation-imports.json",
    "conversation-imports.json.corrupt",
    "control-plane/studio-approvals/one.json",
    "agent-events/run.jsonl",
    "agent-events-dev/run.jsonl",
    "dev-agent-events/run.jsonl",
    "mobile-live-agent-events/run.jsonl",
];
const GONE: &[&str] = &[
    "settings.json",
    "agent-events-v2",
    "agent-turns",
    "ai-usage-ledger",
    "browser-history.json",
    ".creator-workspaces/local/.creator-private/studio-ui-state.json",
    ".creator-workspaces/local/cws_one/.creator",
];

#[test]
fn the_next_start_deletes_what_the_app_holds_and_what_it_wrote_again() {
    let (root, state, _, request) = used_profile("next-start");
    let plan = preview_reset(&request).unwrap();
    for name in GONE {
        assert!(
            plan.targets
                .iter()
                .any(|target| target.path == state.join(name)),
            "{name} is not shown"
        );
    }
    // Saved recipes and dictation words exist only there: the plan says it stays.
    let windows = state.join("webview2");
    assert!(plan
        .preserved
        .iter()
        .any(|entry| entry.path == windows && entry.reason == "window_storage_preserved"));
    let report = apply_reset(&request, &plan.plan_id).unwrap();
    assert!(report.completed && report.refused.is_empty(), "{report:?}");
    let later = |name: &str| {
        report
            .removed
            .iter()
            .any(|entry| entry.path == state.join(name) && entry.reason == "removed_at_next_start")
    };
    assert!(later("agent-turns") && !later("settings.json"));
    // The app closes some seconds later and saves what it still had.
    write(state.join("settings.json"), "{\"old\":true}");

    let finished = finish_at_start(&state).unwrap();
    assert_eq!(finished.kept, 0);
    for name in GONE {
        assert!(!state.join(name).exists(), "{name} is still there");
    }
    assert!(windows.join("main-studio/localstorage/theme").exists());
    delete_taken_away(&state).unwrap();
    assert!(!state.join(".safe-reset-removing").exists());
    assert!(
        root.join("mine/main.rs").exists() && state.join("codevalanche-models/model.gguf").exists()
    );
    // Once: what the person makes from now on is theirs.
    write(state.join("settings.json"), "{}");
    assert_eq!(finish_at_start(&state), None);
    assert!(state.join("settings.json").exists());
    fs::remove_dir_all(root).unwrap();
}

/// The process that deletes is killed at any step: the next start has either
/// everything as it was or nothing of it.
#[test]
fn a_reset_that_died_at_any_step_is_undone_or_ended_by_the_next_start() {
    let (root, state, _, request) = used_profile("died");
    let plan = preview_reset(&request).unwrap();
    apply_reset(&request, &plan.plan_id).unwrap();
    let record = fs::read_to_string(state.join(".safe-reset-pending.json")).unwrap();
    let folder = |root: &Path| root.file_name().unwrap().to_str().unwrap().to_owned();
    let of = folder(&root);
    // The same record, in the folder of another profile like it.
    let record = |root: &Path| {
        let text = record.replace(&of, &folder(root));
        let mut record: serde_json::Value = serde_json::from_str(&text).unwrap();
        for target in record["targets"].as_array_mut().unwrap() {
            if target.get("identity").is_some() {
                let path = Path::new(target["path"].as_str().unwrap()).to_path_buf();
                target["identity"] = json!(capture_path_identity(path).unwrap());
            }
        }
        record.to_string()
    };
    fs::remove_dir_all(root).unwrap();

    // Before the journal left, also between its two moves.
    let (root, state, _, _) = used_profile("died");
    fs::write(state.join(".safe-reset-pending.json"), record(&root)).unwrap();
    let anchor =
        codevalanche_agent_durable_writer::Journal::anchor_for_root(&state.join("agent-events-v2"))
            .unwrap();
    write(
        state.join("agent-events-v2/reset-anchor.head.json"),
        "anchor",
    );
    fs::create_dir_all(anchor.parent().unwrap()).unwrap();
    assert_eq!(finish_at_start(&state), None);
    for name in GONE {
        assert!(state.join(name).exists(), "{name} is gone");
    }
    assert_eq!(fs::read_to_string(&anchor).unwrap(), "anchor");
    assert!(!state.join(".safe-reset-pending.json").exists());
    fs::remove_dir_all(root).unwrap();

    // After it left, with any number of the rest deleted.
    for deleted in 0..GONE.len() {
        let (root, state, _, _) = used_profile("died");
        fs::write(state.join(".safe-reset-pending.json"), record(&root)).unwrap();
        fs::rename(
            state.join("agent-events-v2"),
            state.join(".agent-events-v2.removing"),
        )
        .unwrap();
        for name in GONE.iter().take(deleted) {
            let _ =
                fs::remove_file(state.join(name)).or_else(|_| fs::remove_dir_all(state.join(name)));
        }
        assert_eq!(finish_at_start(&state).unwrap().kept, 0);
        for name in GONE.iter().chain(&[".agent-events-v2.removing"]) {
            assert!(
                !state.join(name).exists(),
                "{name} survived after {deleted} deletions"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}

/// The record names paths; a start deletes only the app's own.
#[test]
fn a_record_that_names_something_else_deletes_nothing_of_it() {
    let (root, state, _, _) = used_profile("foreign-record");
    fs::remove_dir_all(state.join("agent-events-v2")).unwrap();
    let outside = root.join("mine");
    for (path, kind) in [
        (&outside, "directory"),
        (&state, "directory"),
        (&state.join("settings.json"), "directory"),
    ] {
        let record = serde_json::json!({"schemaVersion":1,"stateRoot":state,"journalStays":false,"targets":[{"path":path,"kind":kind}]});
        fs::write(state.join(".safe-reset-pending.json"), record.to_string()).unwrap();
        assert_eq!(
            finish_at_start(&state).unwrap(),
            FinishedReset {
                removed: 0,
                kept: 1
            }
        );
    }
    assert!(outside.join("main.rs").exists() && state.join("settings.json").exists());
    fs::remove_dir_all(root).unwrap();
}

/// A project kept inside a folder of the next start stays protected, and the
/// record of it does not refuse every reset after this one.
#[test]
fn a_project_inside_a_folder_of_the_next_start_leaves_resets_working() {
    let (root, state, storage, request) = used_profile("later-project");
    let project = state.join("generated-images/my-site");
    write(project.join("index.html"), "mine");
    register_external(&storage, "cws_images", &project);
    let plan = preview_reset(&request).unwrap();
    assert!(apply_reset(&request, &plan.plan_id).unwrap().completed);
    finish_at_start(&state);
    assert!(project.join("index.html").exists());
    write(state.join("settings.json"), "{}");
    let again = preview_reset(&request).expect("the second reset can be prepared");
    assert!(again
        .targets
        .iter()
        .all(|target| target.path != state.join("generated-images")));
    assert!(apply_reset(&request, &again.plan_id).unwrap().completed);
    finish_at_start(&state);
    assert!(project.join("index.html").exists());
    fs::remove_dir_all(root).unwrap();
}

/// The journal the plan leaves alone is no point of no return: the reset must
/// not delete some files and then stop on its own list for the next start.
#[cfg(unix)]
#[test]
fn a_journal_the_plan_refuses_stops_the_reset_before_the_first_deletion() {
    let (root, state, _, request) = used_profile("moved-journal");
    // The person moved the large folder to another disk and linked it back.
    fs::rename(state.join("agent-events-v2"), root.join("journal")).unwrap();
    std::os::unix::fs::symlink(root.join("journal"), state.join("agent-events-v2")).unwrap();
    write(state.join("activity-notifications.json"), "{}");
    let plan = preview_reset(&request).unwrap();
    assert!(plan
        .refused
        .iter()
        .any(|entry| entry.path == state.join("agent-events-v2")));
    let report = apply_reset(&request, &plan.plan_id).unwrap();
    assert!(report.completed, "{report:?}");
    assert!(
        report
            .refused
            .iter()
            .all(|entry| entry.reason != "removed_at_next_start"),
        "left untouched, yet said to be removed: {report:?}"
    );
    finish_at_start(&state).unwrap();
    for name in GONE.iter().filter(|name| **name != "agent-events-v2") {
        assert!(!state.join(name).exists(), "{name} is still there");
    }
    assert!(root.join("journal/events.jsonl").exists());
    fs::remove_dir_all(root).unwrap();
}

/// A profile copied before the next start names the settings of the one it was
/// copied from.
#[test]
fn a_copied_profile_never_deletes_the_settings_of_the_first() {
    let root = fixture("copied");
    let first = root.join("one/CodevalancheDesktop");
    write(first.join("settings.json"), "{\"mine\":true}");
    let copy = root.join("two/CodevalancheDesktop");
    fs::create_dir_all(copy.join(".creator-workspaces")).unwrap();
    fs::create_dir_all(first.join(".creator-workspaces")).unwrap();
    let request = request(
        &first,
        &first.join(".creator-workspaces"),
        vec![],
        vec![root.clone()],
    );
    let plan = preview_reset(&request).unwrap();
    apply_reset(&request, &plan.plan_id).unwrap();
    fs::copy(
        first.join(".safe-reset-pending.json"),
        copy.join(".safe-reset-pending.json"),
    )
    .unwrap();
    finish_at_start(&first);
    write(first.join("settings.json"), "{\"since\":true}");
    finish_at_start(&copy);
    assert!(
        first.join("settings.json").exists(),
        "another profile's settings are gone"
    );
    fs::remove_dir_all(root).unwrap();
}

/// Where nothing else keeps a second start of the app away, the record does.
#[cfg(not(windows))]
#[test]
fn a_second_start_leaves_a_reset_that_still_runs_alone() {
    let (root, state, _, request) = used_profile("second-start");
    let plan = preview_reset(&request).unwrap();
    apply_reset(&request, &plan.plan_id).unwrap();
    let applying = fs::File::open(state.join(".safe-reset-pending.json")).unwrap();
    applying.lock().unwrap();
    assert_eq!(finish_at_start(&state), None);
    assert!(state.join("agent-turns").exists() && state.join(".safe-reset-pending.json").exists());
    drop(applying);
    assert!(finish_at_start(&state).is_some());
    assert!(!state.join("agent-turns").exists());
    fs::remove_dir_all(root).unwrap();
}

/// Found in 1.1.90.6: an unsent message outlived a whole reset.
#[test]
fn nothing_the_person_wrote_outlives_a_reset() {
    let (root, state, _, request) = used_profile("personal");
    assert_eq!(window_reset_id(&state), None);
    let plan = preview_reset(&request).unwrap();
    assert!(plan.refused.is_empty(), "{:?}", plan.refused);
    assert!(
        apply_reset(&request, &plan.plan_id).unwrap().completed
            && window_reset_id(&state).is_none()
    );
    assert_eq!(finish_at_start(&state).unwrap().kept, 0);
    delete_taken_away(&state).unwrap();
    for name in PERSONAL {
        assert!(!state.join(name).exists(), "{name} is still there");
    }
    // The page clears its own storage for this reset, and for the next again.
    let first = window_reset_id(&state).unwrap();
    assert_eq!(finish_at_start(&state), None);
    assert_eq!(window_reset_id(&state).as_ref(), Some(&first));
    write(state.join("agent-events-v2/events.jsonl"), "");
    let plan = preview_reset(&request).unwrap();
    apply_reset(&request, &plan.plan_id).unwrap();
    finish_at_start(&state).unwrap();
    assert_ne!(window_reset_id(&state).unwrap(), first);
    fs::write(state.join(".safe-reset-window"), "1\"); alert(\"1").unwrap();
    assert_eq!(window_reset_id(&state), None);
    fs::remove_dir_all(root).unwrap();
}

/// Found in 1.1.90.6: settings that could not be deleted at the next start
/// either stayed without a word, after "Reset completed".
#[test]
fn what_the_next_start_cannot_delete_is_named_for_the_window() {
    let (root, state, _, request) = used_profile("kept");
    let plan = preview_reset(&request).unwrap();
    assert!(apply_reset(&request, &plan.plan_id).unwrap().completed);
    // No longer what was confirmed: it stays, as a file that is held open does.
    fs::create_dir_all(state.join("settings.json")).unwrap();
    assert_eq!(finish_at_start(&state).unwrap().kept, 1);
    assert!(window_reset_id(&state).is_some());
    assert_eq!(window_reset_kept(&state), ["settings.json"]);
    // The next reset has its own answer.
    fs::remove_dir_all(state.join("settings.json")).unwrap();
    write(state.join("agent-events-v2/events.jsonl"), "");
    let plan = preview_reset(&request).unwrap();
    apply_reset(&request, &plan.plan_id).unwrap();
    assert_eq!(finish_at_start(&state).unwrap().kept, 0);
    assert!(window_reset_kept(&state).is_empty());
    fs::remove_dir_all(root).unwrap();
}

/// Kept on purpose, or without a word of the person's. A new store of the app
/// has to be named here or in the reset.
const KNOWN_TO_STAY: &[&str] = &[
    // Sign-ins and what agents keep in their own homes: the person's decision.
    "claude-account-profiles",
    "claude-auth-verification*.json",
    "claude-local-sessions",
    "claude-parked-work",
    "codex-account-profiles",
    "codex-api-key-homes",
    "codex-local-homes",
    "harness-private",
    "zcode-native-sessions",
    // The windows' storage, and the key that opens it.
    "webview2",
    "Local State",
    "Login Data*",
    "Cookies-journal",
    "Shared Dictionary",
    // The signed marks of journals, and the reset's own record.
    ".creator-agent-log-anchors",
    ".safe-reset-protection-v1.json",
    // Downloads, measurements, switches and logs.
    ".tmp-private",
    "ai-usage-spool",
    "appearance",
    "automation-clock",
    "codevalanche-local-ai-browse-installs.json",
    "codevalanche-local-ai-runtime-settings.json",
    "codevalanche-models",
    "codevalanche-natural-voices",
    "codevalanche-speech-models",
    "codex-reset-credits.json",
    "codex-run-refusals.json",
    "computer-use",
    "creator-speech-models",
    "diagnostics",
    "feature-flags.json",
    "harness-choices.json",
    "harness-manifest",
    "learned-auto-compact-thresholds.json",
    "learned-model-windows.json",
    "logs",
    "model-catalog",
    "model-index-cache",
    "models-route-snapshot.json",
    "permissions-harness-mode-snapshot.json",
    "permissions-route-snapshot.json",
    "plugins-registry.json",
    "power-state.json",
    "pull-request-watches.json",
    "remote-kill-switch.json",
    "runtime-inventory-cache.json",
    "runtime-packs",
    "settings.json.bak*",
    "supabase-folders.json",
    "update-boot-failures.jsonl",
    "update-boot-health.json",
    "updates",
    "usage.json.lock",
];

#[test]
fn every_store_of_the_app_is_reset_or_known_to_stay() {
    let catalog = include_str!("../../codevalanche-store/src/import/catalog.rs");
    let catalog = &catalog[catalog.find("static CATALOG").unwrap()..];
    let catalog = &catalog[..catalog.find("\n];").unwrap()];
    let reset = concat!(
        include_str!("../src/lib.rs"),
        include_str!("../src/next_start.rs")
    );
    let mut stores = 0;
    for rule in catalog.split("rule!(").skip(1) {
        let patterns = &rule[rule.find('[').unwrap()..rule.find(']').unwrap()];
        for pattern in patterns.split('"').skip(1).step_by(2) {
            let store = pattern.split('/').next().unwrap();
            // Inside a project: its records go with it, its files stay.
            if ["<M>", "**", "*.lock", ".creator-workspaces"].contains(&store) {
                continue;
            }
            stores += 1;
            assert!(
                KNOWN_TO_STAY.contains(&store)
                    || reset.contains(&format!("\"{store}\""))
                    || reset.contains(&format!("\"{store}/"))
                    || store == "agent-events-v2",
                "{pattern}: say what a reset does with it"
            );
        }
    }
    assert!(stores > 100, "{stores}");
}
