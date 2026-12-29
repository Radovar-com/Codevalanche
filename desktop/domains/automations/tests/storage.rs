use codevalanche_automations_domain::{create_definition, Workspace, WorkspaceStore};
use serde_json::json;
use std::{path::PathBuf, process::Command};

fn temp() -> PathBuf {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&p).unwrap();
    p
}
fn w(p: PathBuf) -> Workspace {
    Workspace {
        id: "w".into(),
        root: "C:/isolated-workspace".into(),
        metadata_root: p,
        time_zone: "UTC".into(),
    }
}
fn draft() -> serde_json::Value {
    json!({"name":"one","instructions":" byte exact \r\n","modelId":"m","connectionId":"c","harnessId":"grok","trigger":{"type":"manual"}})
}
#[test]
fn writes_existing_ledger_shapes_and_fails_closed_on_corruption() {
    let p = temp();
    let store = WorkspaceStore::open(&w(p.clone())).unwrap();
    {
        let g = store.lock().unwrap();
        let a = create_definition(&w(p.clone()), &draft(), &[], 1_800_000_000_000).unwrap();
        g.write_definitions(std::slice::from_ref(&a)).unwrap();
        assert_eq!(g.definitions().unwrap()[0].instructions, a.instructions);
    }
    let bytes = std::fs::read(p.join("automations/automations.json")).unwrap();
    assert!(serde_json::from_slice::<serde_json::Value>(&bytes)
        .unwrap()
        .is_array());
    std::fs::write(p.join("automations/automations.json"), b"{bad").unwrap();
    assert!(store.lock().unwrap().definitions().is_err());
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn legacy_policy_rows_are_normalized_without_losing_prompt_bytes() {
    let p = temp();
    let workspace = w(p.clone());
    let store = WorkspaceStore::open(&workspace).unwrap();
    let a = create_definition(&workspace, &draft(), &[], 1_800_000_000_000).unwrap();
    let mut legacy = serde_json::to_value(a).unwrap();
    legacy["retryPolicy"] =
        json!({"strategy":"fixed","maxAttempts":100,"baseDelayMs":-1,"maxDelayMs":1});
    legacy["cooldown"] = json!({"enabled":true,"afterConsecutiveFailures":99,"cooldownMs":1});
    std::fs::write(
        p.join("automations/automations.json"),
        serde_json::to_vec(&vec![legacy]).unwrap(),
    )
    .unwrap();
    let rows = store.lock().unwrap().definitions().unwrap();
    assert_eq!(rows[0].retry_policy.max_attempts, 10);
    assert_eq!(rows[0].retry_policy.base_delay_ms, 1000);
    assert_eq!(rows[0].cooldown.cooldown_ms, 60_000);
    assert_eq!(rows[0].instructions, " byte exact \r\n");
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn semantically_invalid_run_history_is_not_treated_as_valid() {
    let p = temp();
    let store = WorkspaceStore::open(&w(p.clone())).unwrap();
    std::fs::write(
        p.join("automations/runs.json"),
        serde_json::to_vec(&vec![
            json!({"runId":"run","automationId":"a","outcome":"invented"}),
        ])
        .unwrap(),
    )
    .unwrap();
    assert!(store.lock().unwrap().runs().is_err());
    std::fs::remove_dir_all(p).unwrap();
}
#[test]
fn real_process_writers_do_not_lose_updates() {
    let p = temp();
    let mut children = Vec::new();
    for i in 0..4 {
        children.push(
            Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "subprocess_store_writer"])
                .env("FN7_AUTOMATION_STORE_ROOT", &p)
                .env("FN7_AUTOMATION_STORE_INDEX", i.to_string())
                .spawn()
                .unwrap(),
        );
    }
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
    assert_eq!(
        WorkspaceStore::open(&w(p.clone()))
            .unwrap()
            .lock()
            .unwrap()
            .definitions()
            .unwrap()
            .len(),
        12
    );
    std::fs::remove_dir_all(p).unwrap();
}
#[test]

fn subprocess_store_writer() {
    let Some(root) = std::env::var_os("FN7_AUTOMATION_STORE_ROOT") else {
        return;
    };
    let p = PathBuf::from(root);
    let allowed = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .canonicalize()
        .unwrap();
    assert!(p.canonicalize().unwrap().starts_with(allowed));
    let workspace = w(p);
    let store = WorkspaceStore::open(&workspace).unwrap();
    for _ in 0..3 {
        let g = store.lock().unwrap();
        let mut rows = g.definitions().unwrap();
        rows.push(create_definition(&workspace, &draft(), &rows, 1_800_000_000_000).unwrap());
        g.write_definitions(&rows).unwrap();
    }
}

/// V7 (B-1 native audit): an automation saved before permission modes, for an
/// agent that has them, runs on the CLI's own mode (no flag), exactly as a new
/// one does when nothing is picked. It is not shown disabled or refused at start.
#[test]
fn a_legacy_row_without_a_permission_mode_runs_on_the_clis_own_mode() {
    use codevalanche_automations_domain::permission_valid;
    for (harness, field) in [("codex", "permissions"), ("claude-code", "permissionMode"), ("zcode", "mode")] {
        let p = temp();
        let workspace = w(p.clone());
        let store = WorkspaceStore::open(&workspace).unwrap();
        let a = create_definition(&workspace, &draft(), &[], 1_800_000_000_000).unwrap();
        let mut legacy = serde_json::to_value(a).unwrap();
        legacy["harnessId"] = json!(harness);
        legacy.as_object_mut().unwrap().remove("nativePermission");
        let mut explicit_null = legacy.clone();
        explicit_null["id"] = json!("automation-null");
        explicit_null["nativePermission"] = serde_json::Value::Null;
        std::fs::write(p.join("automations/automations.json"), serde_json::to_vec(&vec![legacy, explicit_null]).unwrap()).unwrap();
        let rows = store.lock().unwrap().definitions().unwrap();
        for row in &rows {
            let expected = json!({"contractId":harness,"value":"codevalanche:harness-default","native":{field:"codevalanche:harness-default"}});
            assert_eq!(row.native_permission.as_ref(), Some(&expected), "{harness}");
            assert!(permission_valid(row.harness_id.as_deref(), row.native_permission.as_ref()), "{harness}");
        }
        std::fs::remove_dir_all(p).unwrap();
    }
}

/// The rows are the ones an older version wrote for its retention automations.
#[test]
fn a_retention_run_saved_by_an_older_version_does_not_refuse_the_history() {
    let recorded: serde_json::Value =
        serde_json::from_str(include_str!("../../../../tests/fixtures/fn7-automations/thread-retention-node.json")).unwrap();
    fn rows(value: &serde_json::Value, found: &mut Vec<serde_json::Value>) {
        if value["mode"] == "propose" && value["runId"].is_string() {
            found.push(value.clone());
        }
        match value {
            serde_json::Value::Array(items) => items.iter().for_each(|item| rows(item, found)),
            serde_json::Value::Object(items) => items.values().for_each(|item| rows(item, found)),
            _ => {}
        }
    }
    let mut old = Vec::new();
    rows(&recorded, &mut old);
    assert!(!old.is_empty());
    let p = temp();
    let store = WorkspaceStore::open(&w(p.clone())).unwrap();
    let recent = json!({"runId":"recent","automationId":"a","triggerFired":"manual","startedAt":"2026-12-01T00:00:00.000Z",
        "outcome":"success","mode":"worktree","findings":[],"changedPaths":[]});
    for (index, row) in old.iter_mut().enumerate() {
        row["runId"] = json!(format!("old-{index}"));
    }
    old.push(recent.clone());
    std::fs::write(p.join("automations/runs.json"), serde_json::to_vec(&old).unwrap()).unwrap();
    let guard = store.lock().unwrap();
    let read = guard.runs().unwrap();
    assert_eq!(read.len(), old.len());
    assert_eq!(read[0], recent);
    assert!(read[1..].iter().all(|row| row["mode"] == "local"));
    // A mode that no version wrote is still damage.
    old[0]["mode"] = json!("cloud");
    std::fs::write(p.join("automations/runs.json"), serde_json::to_vec(&old).unwrap()).unwrap();
    assert!(guard.runs().is_err());
    drop(guard);
    std::fs::remove_dir_all(p).unwrap();
}
