//! What the Coordinator keeps: its own model, and a plan reading that ends its rest.
use super::*;
use codevalanche_projects::registry;
use std::collections::BTreeMap;

#[test]
fn a_stored_plan_reading_ends_the_rest_of_idle_projects() {
    const CHILD: &str = "CV_PLAN_READING_WAKES_CHILD";
    const NAME: &str = "a_stored_plan_reading_ends_the_rest_of_idle_projects";
    if std::env::var_os(CHILD).is_none() {
        assert!(std::process::Command::new(std::env::current_exe().unwrap())
            .args([NAME, "--nocapture"]).env(CHILD, "1").status().unwrap().success());
        return;
    }
    use codevalanche_ai_connections::usage::{write_provider_usage, WriteOptions};
    let profile = tempfile::tempdir().unwrap();
    let mut context = super::super::agents_owners_plans::tests::ai_context(profile.path());
    context.on_plan_reading = Some(wake_poll);
    let write = |patch: &str| {
        write_provider_usage(&context, "codex", &codevalanche_ai_connections::json_compat::from_str(patch).unwrap(), WriteOptions::default())
    };
    let (tx, rx) = std::sync::mpsc::channel();
    let rest = std::thread::spawn(move || {
        for _ in 0..2 {
            wait_poll(IDLE_POLL_INTERVAL);
            tx.send(()).unwrap();
        }
    });
    assert!(write("{\"planTier\":\"pro\"}"));
    assert!(rx.recv_timeout(Duration::from_millis(500)).is_err(), "no plan reading, no pass");
    for used in [42, 43] {
        assert!(write(&json!({"rateLimitWindows": [{"windowName": "primary", "windowMinutes": 300, "usedPercent": used}]}).to_string()));
        rx.recv_timeout(Duration::from_secs(2)).expect("a new reading is looked at");
    }
    rest.join().unwrap();
}

/// N80: without a model of its own the Coordinator opened on the one last
/// picked in any chat. Its first turn saves the model it runs on; a turn
/// after that never replaces what is saved.
#[test]
fn the_coordinators_first_turn_saves_its_model_and_later_ones_leave_the_saved_choice() {
    let dir = tempfile::tempdir().unwrap();
    let projects = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "account-a".into(),
        now: "2026-12-23T15:00:00.000Z".into(),
        authorization: None,
    };
    let ctx = codevalanche_conversations::Context::new(projects.clone());
    let created = registry::handle(&projects, "POST", None, &BTreeMap::new(), &json!({"name": "Own model"})).unwrap();
    let ws = created["workspace"]["id"].as_str().unwrap().to_owned();
    let connection = "cvconn_00000000-0000-4000-8000-000000000001";
    let exact = |model: &str| json!({"connectionId": connection, "driverId": "anthropic-cli", "harnessId": "claude-code", "modelId": model});
    let automatic = json!({"kind": "agent_default", "connectionId": connection, "driverId": "anthropic-cli", "harnessId": "claude-code"});
    let later = json!({"modelChoice": exact("claude-haiku-5-5"), "reasoningEffort": "low"});
    for (sent, saved) in [
        (json!({"selectedModelId": "claude:claude-sonnet-5-5", "modelChoice": exact("claude-sonnet-5-5"), "reasoningEffort": "high"}), ("modelPreference", json!({"modelChoice": exact("claude-sonnet-5-5"), "reasoningEffort": "high"}))),
        (json!({"modelChoice": automatic.clone()}), ("modelPreference", json!({"modelChoice": automatic, "reasoningEffort": null}))),
        (json!({"selectedModelId": "claude:claude-sonnet-5-5"}), ("modelId", json!("claude:claude-sonnet-5-5"))),
    ] {
        let row = codevalanche_conversations::conversations::create(&ctx, &ws, &json!({"title": "Coordinator"})).unwrap();
        let cid = row["id"].as_str().unwrap();
        let read = || codevalanche_conversations::conversations::get(&ctx, &ws, cid).unwrap().unwrap();
        agent_selection::keep_coordinator_model(&projects, &ws, cid, &json!({}));
        assert!(!agent_selection::has_model(&read()), "nothing known, nothing saved");
        agent_selection::keep_coordinator_model(&projects, &ws, cid, &sent);
        assert_eq!(read()[saved.0], saved.1, "{}", read());
        agent_selection::keep_coordinator_model(&projects, &ws, cid, &later);
        assert_eq!(read()[saved.0], saved.1, "a later turn leaves the saved choice");
    }
}
