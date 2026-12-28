use super::{tests::waiting_agent, *};

/// The card is written in the project's manifest, and a manifest the registry
/// cannot read takes the whole project out of the app: every card must fit it.
#[test]
fn every_card_the_engine_writes_fits_the_project_manifest() {
    let source = include_str!("../../codevalanche-projects/src/manifest_schema.rs");
    let schema = source.split("r###\"").nth(1).and_then(|rest| rest.split("\"###").next()).unwrap();
    let schema: Value = serde_json::from_str(schema).unwrap();
    let schema = &schema["properties"]["coordinatorSummary"];
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let base = missions.set_settings(crate::engine_tests::WS, 0, &json!({"nudgeAfterSeconds": 120})).unwrap();
    let long = "\u{1F600}".repeat(9_000);
    let mut seen = std::collections::BTreeSet::new();
    for lifecycle in [Lifecycle::Active, Lifecycle::Stopped, Lifecycle::Archived] {
        for (goal, model, finished, own) in [("", None, None, false), ("Ship", Some("m"), None, true), (&*long, Some(&*long), Some(1), false)] {
            let mut project = base.clone();
            project.lifecycle = lifecycle;
            project.model_id = model.map(Into::into);
            project.settings.goal = goal.into();
            project.settings.finished_at_ms = finished;
            project.settings.watch_only_own = own;
            for state in [AgentState::Waiting, AgentState::Queued, AgentState::Starting, AgentState::Working,
                AgentState::Idle, AgentState::Done, AgentState::Failed, AgentState::Cancelled] {
                for (reason, run, title) in [(None, None, ""), (Some("quota"), Some("run_a"), &*long)] {
                    let agent = Agent { state, waiting_reason: reason.map(Into::into), run_id: run.map(Into::into),
                        title: title.into(), last_activity_at_ms: Some(1), ..waiting_agent() };
                    for working in [false, true] {
                        let card = summary(&project, &[agent.clone()], working);
                        if let Err(error) = codevalanche_projects::studio::history::parse_schema(schema, &card) {
                            panic!("{}: {card}", error.message);
                        }
                        seen.extend(card.as_object().unwrap().keys().cloned());
                    }
                }
            }
        }
    }
    for key in ["finishedAt", "watchOnlyOwn", "waitingForLimit"] {
        assert!(seen.contains(key), "{key} was never on a card here");
    }
}

/// Export from the Serialize declarations used for actual reads and receipts.
/// Object order is immaterial. The next test checks values too, including a
/// swap of two fields with identical Rust types.
#[test]
fn export_public_project_settings_and_owner_receipt() {
    let exported = json!({
        "settings": PublicSettings::wire_fields(),
        "agentModel": PublicAgentModel::wire_fields(),
        "ownerCard": crate::wake_batches::OwnerCard::receipt_fields(),
        "write": crate::controls::settings_write_contract(),
    });
    let checked: Value = serde_json::from_str(include_str!(
        "../../../../../lib/generated/contracts/workspace-routes/project-settings.json"
    )).unwrap();
    println!("{exported}");
    assert_eq!(exported, checked);
}

/// One public state and one receipt consumed by the real Studio clients.
#[test]
fn public_project_settings_and_owner_receipt_match_studio() {
    use crate::wake_batches::{OwnerCard, OwnerCardKind};
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/contracts/fixtures/project-settings.json"
    )).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = crate::engine_tests::setup(&dir);
    let mut p = missions.store.project(crate::engine_tests::WS).unwrap().unwrap();
    p.workspace_id = "shop".into();
    p.coordinator_conversation_id = "coord".into();
    p.updated_at_ms = 181;
    p.lifecycle = Lifecycle::Active;
    p.model_id = Some("m".into());
    p.settings_revision = 4;
    p.autonomy_revision = 2;
    p.autonomy = Some(json!({"mode": "controlled"}));
    p.data_policy_revision = 3;
    p.data_policy = Some(json!({"boundary": "device_only"}));
    let s = &mut p.settings;
    s.goal = "Șantier 🧰".into();
    s.local_access = false;
    s.preapproved_folder_paths = vec!["/tmp/ș".into()];
    s.use_worktrees = true;
    s.fetch_before_start = false;
    s.project_messages = true;
    s.agent_env = [("DEMO".into(), "never public".into())].into();
    s.setup_command = Some("check".into());
    s.min_free_gb = 12;
    s.heavy_commands = vec!["check".into()];
    s.nudge_after_seconds = 61;
    s.restart_after_seconds = 127;
    s.give_up_after_seconds = 301;
    s.resume_after_limit = true;
    s.unreadable = false;
    s.agent_default_target = Some(json!({"selectedModelId": "secondary"}));
    assert_eq!(public_state(&p, &[], false), fixture["state"]);
    // Each bool is independently observable, including fields that happen
    // to have equal values in the shared fixture.
    for (wire, apply) in [
        ("localAccess", (|s: &mut crate::Settings| s.local_access = true) as fn(&mut crate::Settings)),
        ("useWorktrees", |s| s.use_worktrees = false),
        ("fetchBeforeStart", |s| s.fetch_before_start = true),
        ("projectMessages", |s| s.project_messages = false),
        ("resumeAfterLimit", |s| s.resume_after_limit = false),
        ("unreadable", |s| s.unreadable = true),
    ] {
        let mut changed = p.clone();
        apply(&mut changed.settings);
        let mut expected = fixture["state"]["project"]["settings"].clone();
        let flipped = !expected[wire].as_bool().unwrap();
        expected[wire] = json!(flipped);
        assert_eq!(settings_json(&changed), expected, "{wire}");
    }
    p.settings.agent_default_target = Some(json!({"selectedModelId":"secondary","reasoningEffort":"high"}));
    assert_eq!(settings_json(&p)["agentModel"]["effort"], "high");
    p.settings.agent_default_target = None;
    p.settings.setup_command = None;
    p.settings.unreadable = true;
    let mut locked = fixture["state"]["project"]["settings"].clone();
    locked["agentModel"] = Value::Null;
    locked["setupCommand"] = Value::Null;
    locked["unreadable"] = json!(true);
    assert_eq!(settings_json(&p), locked);
    let card = OwnerCard {
        id: 31, kind: OwnerCardKind::WakeRefused, event_ids: vec![42, 43],
        resolved: false, reference: "hidden".into(), created_at_ms: 990,
    };
    assert_eq!(card.as_json(), fixture["card"]);
}
