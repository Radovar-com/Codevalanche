//! A folder in the place of one that a reset has still to delete is not what
//! the person confirmed, and stays. The confirmed one goes, whatever the app
//! wrote in it while it closed.
use codevalanche_safe_reset::{
    apply_reset, apply_shown_reset, finish_at_start, preview_reset, window_reset_kept, ResetPlan,
    ResetRequest, ShownFolder,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn write(path: impl AsRef<Path>, content: &str) {
    let path = path.as_ref();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

/// A used profile without agents' records, and a folder from a backup.
fn profile(name: &str) -> (PathBuf, PathBuf, ResetRequest) {
    let root = std::env::temp_dir().join(format!("safe-reset-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).unwrap();
    write(state.join("settings.json"), "{}");
    write(state.join("generated-images/old.png"), "old");
    write(state.join("pty-transcripts/old.jsonl"), "old");
    write(root.join("backup/witness.png"), "keep");
    let request = ResetRequest {
        state_root: state.clone(),
        workspace_storage_root: storage,
        selected_project_paths: vec![],
        allowed_external_roots: vec![],
        legacy_settings_path: None,
        legacy_settings_allowed_root: None,
    };
    (root, state, request)
}

/// Returns once a folder made now is born later than one made at the call.
fn next_birth_time(clock: &Path) {
    let born = |tick: u32| {
        let folder = clock.join(tick.to_string());
        fs::create_dir_all(&folder).unwrap();
        let since_epoch = fs::metadata(&folder).unwrap().created().unwrap().duration_since(std::time::UNIX_EPOCH);
        since_epoch.unwrap().as_millis()
    };
    let first = born(0);
    assert!((1..1_000_000).any(|tick| born(tick) > first), "the clock stood still");
}

fn reset(request: &ResetRequest) {
    let plan = preview_reset(request).unwrap();
    let report = apply_reset(request, &plan.plan_id).unwrap();
    assert!(report.completed && report.refused.is_empty(), "{report:?}");
}

#[test]
fn a_folder_put_in_the_place_of_a_confirmed_one_before_the_next_start_stays() {
    for copied in [false, true] {
        let (root, state, request) = profile(&format!("replaced-{copied}"));
        let images = state.join("generated-images");
        reset(&request);
        fs::rename(&images, root.join("moved-away")).unwrap();
        if copied {
            write(images.join("witness.png"), "keep");
        } else {
            fs::rename(root.join("backup"), &images).unwrap();
        }

        let finished = finish_at_start(&state).unwrap();

        assert_eq!(
            fs::read_to_string(images.join("witness.png")).unwrap(),
            "keep"
        );
        assert_eq!(finished.kept, 1);
        assert_eq!(window_reset_kept(&state), ["generated-images"]);
        assert!(!state.join("settings.json").exists());
        assert_eq!(finish_at_start(&state), None);
        assert!(images.join("witness.png").exists());
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn the_confirmed_folder_goes_with_what_the_app_wrote_in_it_while_closing() {
    let (root, state, request) = profile("rewritten");
    let images = state.join("generated-images");
    reset(&request);
    fs::remove_file(images.join("old.png")).unwrap();
    write(images.join("new.png"), "new");
    // Already deleted, and made again by the app as it closes.
    assert!(!state.join("pty-transcripts").exists());
    write(state.join("pty-transcripts/last.jsonl"), "last");

    assert_eq!(finish_at_start(&state).unwrap().kept, 0);

    assert!(!images.exists() && !state.join("pty-transcripts").exists());
    assert!(window_reset_kept(&state).is_empty());
    fs::remove_dir_all(root).unwrap();
}

/// The app can only have made its folder again after the reset began.
#[test]
fn an_older_folder_put_where_the_reset_already_deleted_one_stays() {
    let (root, state, request) = profile("older");
    let records = state.join("pty-transcripts");
    // Birth times that differ from the app's folder and from the reset.
    next_birth_time(&root.join("before"));
    write(root.join("older/witness.png"), "keep");
    next_birth_time(&root.join("after"));
    reset(&request);
    fs::rename(root.join("older"), &records).unwrap();

    assert_eq!(finish_at_start(&state).unwrap().kept, 1);

    assert!(records.join("witness.png").exists());
    assert_eq!(window_reset_kept(&state), ["pty-transcripts"]);
    fs::remove_dir_all(root).unwrap();
}

fn shown(plan: &ResetPlan) -> Vec<ShownFolder> {
    let folders = plan.targets.iter().filter(|it| it.kind == "directory");
    folders
        .map(|it| ShownFolder {
            path: it.path.clone(),
            fingerprint: it.fingerprint.clone(),
        })
        .collect()
}

#[test]
fn a_folder_replaced_between_the_list_and_the_confirmation_refuses_the_reset() {
    let (root, state, request) = profile("before-yes");
    let images = state.join("generated-images");
    let plan = preview_reset(&request).unwrap();
    fs::rename(&images, root.join("moved-away")).unwrap();
    fs::rename(root.join("backup"), &images).unwrap();
    let refused = apply_shown_reset(&request, &plan.plan_id, &shown(&plan)).unwrap_err();
    assert_eq!(refused.code(), "plan_confirmation_mismatch");
    assert!(images.join("witness.png").exists() && state.join("settings.json").exists());

    // The app's own work in between refuses nothing: a folder it made, one it
    // removed, and new files in one that was shown.
    let plan = preview_reset(&request).unwrap();
    write(state.join("tool-output/one.txt"), "");
    write(images.join("new.png"), "new");
    let folders = shown(&plan);
    assert!(
        apply_shown_reset(&request, &plan.plan_id, &folders)
            .unwrap()
            .completed
    );
    write(state.join("tool-output/two.txt"), "");
    assert_eq!(finish_at_start(&state).unwrap().kept, 0);
    write(images.join("again.png"), "");
    let plan = preview_reset(&request).unwrap();
    fs::remove_dir_all(&images).unwrap();
    assert!(
        apply_shown_reset(&request, &plan.plan_id, &shown(&plan))
            .unwrap()
            .completed
    );
    fs::remove_dir_all(root).unwrap();
}

/// A record written before folders were remembered still ends its reset.
#[test]
fn a_record_of_an_earlier_version_is_still_finished() {
    let (root, state, _) = profile("earlier-record");
    let images = state.join("generated-images");
    let record = serde_json::json!({"schemaVersion":1,"stateRoot":state,"journalStays":false,
        "targets":[{"path":images,"kind":"directory"}]});
    fs::write(state.join(".safe-reset-pending.json"), record.to_string()).unwrap();
    assert_eq!(finish_at_start(&state).unwrap().kept, 0);
    assert!(!images.exists());
    fs::remove_dir_all(root).unwrap();
}
