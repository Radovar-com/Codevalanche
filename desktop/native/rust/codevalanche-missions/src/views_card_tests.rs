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
