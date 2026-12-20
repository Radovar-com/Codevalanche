use codevalanche_safe_reset::{
    apply_reset, capture_path_identity, preview_reset, ResetRequest, TargetCategory,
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
