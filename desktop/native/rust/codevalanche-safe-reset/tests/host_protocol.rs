use codevalanche_safe_reset::{capture_path_identity, ResetRequest};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Two tests that start in the same tick of the clock must not share, and remove, one folder.
static FIXTURES: AtomicUsize = AtomicUsize::new(0);

fn fixture() -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codevalanche-safe-reset-host-{}-{nonce}-{}",
        std::process::id(),
        FIXTURES.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir(&root).expect("fixture");
    root
}

fn invoke(input: Value) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-safe-reset-host"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn host");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(input.to_string().as_bytes())
        .expect("write request");
    child.wait_with_output().expect("host output")
}

fn request(state: &Path, storage: &Path) -> ResetRequest {
    ResetRequest {
        state_root: state.to_path_buf(),
        workspace_storage_root: storage.to_path_buf(),
        selected_project_paths: vec![],
        allowed_external_roots: vec![],
        legacy_settings_path: None,
        legacy_settings_allowed_root: None,
    }
}

#[test]
fn stdin_preview_returns_a_structured_read_only_plan() {
    let root = fixture();
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).expect("storage");
    fs::write(state.join("settings.json"), "{}").expect("settings");

    let output = invoke(json!({
        "operation": "preview",
        "request": request(&state, &storage)
    }));
    let response: Value = serde_json::from_slice(&output.stdout).expect("response json");

    assert!(output.status.success());
    assert_eq!(response["ok"], true);
    assert!(response["plan"]["planId"]
        .as_str()
        .is_some_and(|value| !value.is_empty()));
    assert!(state.join("settings.json").exists());

    fs::remove_dir_all(root).expect("cleanup");
}

/// Lot C — C4: a directory target reaches the shell with its file count, in the
/// camelCase shape the Settings page reads.
#[test]
fn stdin_preview_carries_the_file_count_of_a_directory_target() {
    let root = fixture();
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).expect("storage");
    fs::create_dir_all(state.join("chromium-cache/index")).expect("cache folder");
    fs::write(state.join("chromium-cache/data_0"), "a").expect("cache file");
    fs::write(state.join("chromium-cache/index/data_1"), "b").expect("cache file");
    fs::write(state.join("settings.json"), "{}").expect("settings");

    let output = invoke(json!({
        "operation": "preview",
        "request": request(&state, &storage)
    }));
    let response: Value = serde_json::from_slice(&output.stdout).expect("response json");

    assert!(output.status.success());
    let targets = response["plan"]["targets"].as_array().expect("targets");
    let cache = targets
        .iter()
        .find(|target| {
            target["path"]
                .as_str()
                .is_some_and(|value| Path::new(value).ends_with("chromium-cache"))
        })
        .expect("the cache folder is a target");
    assert_eq!(
        cache["fileCount"],
        json!({ "files": 2, "moreThanCap": false })
    );
    let settings = targets
        .iter()
        .find(|target| {
            target["path"]
                .as_str()
                .is_some_and(|value| Path::new(value).ends_with("settings.json"))
        })
        .expect("the settings file is a target");
    assert!(
        settings.get("fileCount").is_none(),
        "a file target carries no count"
    );

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn stdin_apply_refuses_a_nonmatching_plan_without_mutation() {
    let root = fixture();
    let state = root.join("Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).expect("storage");
    fs::write(state.join("settings.json"), "{}").expect("settings");
    let _identity = capture_path_identity(&state).expect("identity");

    let output = invoke(json!({
        "operation": "apply",
        "request": request(&state, &storage),
        "confirmedPlanId": "wrong"
    }));
    let response: Value = serde_json::from_slice(&output.stdout).expect("response json");

    assert_eq!(output.status.code(), Some(2));
    assert_eq!(response["ok"], false);
    assert_eq!(response["code"], "plan_confirmation_mismatch");
    assert!(state.join("settings.json").exists());

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn stdin_apply_refuses_an_oversized_request_before_deleting_settings() {
    let root = fixture();
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    fs::create_dir_all(&storage).expect("storage");
    let settings = state.join("settings.json");
    fs::write(&settings, "original settings").expect("settings");
    let preview = invoke(json!({
        "operation": "preview",
        "request": request(&state, &storage)
    }));
    assert!(preview.status.success(), "preview succeeds");
    let preview: Value = serde_json::from_slice(&preview.stdout).expect("preview response");
    let mut input = json!({
        "operation": "apply",
        "request": request(&state, &storage),
        "confirmedPlanId": preview["plan"]["planId"]
    })
    .to_string()
    .into_bytes();
    input.resize(1024 * 1024, b' ');
    input.push(b'x');
    let input_path = root.join("request.bin");
    fs::write(&input_path, input).expect("oversized request");

    let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-safe-reset-host"))
        .stdin(fs::File::open(input_path).expect("request input"))
        .output()
        .expect("host output");
    let response: Value = serde_json::from_slice(&output.stdout).expect("response json");

    assert_eq!(
        output.status.code(),
        Some(2),
        "oversized request must refuse"
    );
    assert_eq!(response["code"], "request_invalid");
    assert_eq!(
        fs::read_to_string(settings).expect("settings remain"),
        "original settings"
    );
    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn legacy_codevalanche_settings_are_planned_only_with_their_exact_allowed_root() {
    let root = fixture();
    let state = root.join("Roaming/Codevalanche Desktop");
    let storage = state.join(".creator-workspaces");
    let local_app_data = root.join("Local");
    let legacy_settings = local_app_data.join("CodevalancheDesktop/settings.json");
    fs::create_dir_all(&storage).expect("storage");
    fs::create_dir_all(legacy_settings.parent().expect("legacy parent")).expect("legacy parent");
    fs::write(&legacy_settings, "{}").expect("legacy settings");

    let output = invoke(json!({
        "operation": "preview",
        "request": {
            "stateRoot": state,
            "workspaceStorageRoot": storage,
            "selectedProjectPaths": [],
            "allowedExternalRoots": [],
            "legacySettingsPath": legacy_settings,
            "legacySettingsAllowedRoot": local_app_data
        }
    }));
    let response: Value = serde_json::from_slice(&output.stdout).expect("response json");

    assert!(output.status.success());
    let targets = response["plan"]["targets"].as_array().expect("targets");
    assert!(
        targets.iter().any(|target| {
            target["path"].as_str().is_some_and(|value| {
                Path::new(value)
                    .file_name()
                    .is_some_and(|name| name == "settings.json")
                    && Path::new(value)
                        .parent()
                        .and_then(Path::file_name)
                        .is_some_and(|name| {
                            name.to_string_lossy()
                                .eq_ignore_ascii_case("CodevalancheDesktop")
                        })
            }) && target["category"] == "settings"
        }),
        "targets: {targets:?}; response: {response:?}",
    );
    assert!(legacy_settings.exists(), "preview remains read-only");

    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn three_cold_host_resets_keep_nested_project_and_remove_owned_credentials() {
    let root = fixture();
    let state = root.join("state");
    let storage = state.join(".creator-workspaces");
    let project = state.join("Cache/project");
    let metadata = storage.join("local/protected/.creator");
    fs::create_dir_all(&project).unwrap();
    fs::create_dir_all(&metadata).unwrap();
    fs::write(project.join("keep.txt"), "persistent project bytes").unwrap();
    let identity = capture_path_identity(&project).unwrap();
    fs::write(
        metadata.join("workspace.json"),
        json!({ "id": "protected", "rootDir": project }).to_string(),
    )
    .unwrap();
    fs::write(
        metadata.join("workspace-root.json"),
        json!({ "schemaVersion": 2, "rootDir": project, "rootIdentity": identity }).to_string(),
    )
    .unwrap();
    for cycle in 0..3 {
        fs::create_dir_all(state.join("auth")).unwrap();
        fs::write(state.join("auth/credentials.json"), "synthetic credential").unwrap();
        let preview =
            invoke(json!({ "operation": "preview", "request": request(&state, &storage) }));
        let preview: Value = serde_json::from_slice(&preview.stdout).unwrap();
        assert_eq!(preview["ok"], true, "cycle {cycle}: {preview}");
        let apply = invoke(
            json!({ "operation": "apply", "request": request(&state, &storage), "confirmedPlanId": preview["plan"]["planId"] }),
        );
        let apply: Value = serde_json::from_slice(&apply.stdout).unwrap();
        assert_eq!(apply["ok"], true, "cycle {cycle}: {apply}");
        assert_eq!(apply["report"]["planId"], preview["plan"]["planId"], "the receipt names the confirmed plan");
        assert_eq!(apply["report"]["completed"], true, "cycle {cycle}: {apply}");
        assert_eq!(
            fs::read_to_string(project.join("keep.txt")).unwrap(),
            "persistent project bytes"
        );
        assert!(!metadata.exists(), "full registry removed");
        assert!(
            !state.join("auth/credentials.json").exists(),
            "credentials removed every cycle"
        );
    }
    let guard = fs::read_to_string(state.join(codevalanche_safe_reset::SAFE_RESET_PROTECTION_FILE))
        .unwrap();
    assert!(!guard.contains("synthetic credential"));
    assert!(
        !guard.contains(&project.to_string_lossy().to_string()),
        "ledger stores IDs, not project paths"
    );
    fs::remove_dir_all(root).unwrap();
}
