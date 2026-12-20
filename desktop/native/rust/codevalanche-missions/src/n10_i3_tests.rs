use crate::{engine_tests::Fake, routines::RoutineProposal, Missions};
use crate::{
    engine_tests::{args, setup, WS},
    tools,
};
use serde_json::json;
use std::sync::Arc;

fn fixture() -> (std::mem::ManuallyDrop<tempfile::TempDir>, Missions, Fake) {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (missions, ports) = setup(&dir);
    (dir, missions, ports)
}
fn proposal(missions: &Missions) -> RoutineProposal {
    missions
        .propose_routine(
            WS,
            Some("run_coord_1"),
            "Morning check",
            "Keep the exact prompt.\r\n",
            &json!({"preset":"daily","time":"09:00"}),
        )
        .unwrap()
}

#[test]
fn n10_i3_01_proposal_creates_card_not_routine() {
    let dir = std::mem::ManuallyDrop::new(tempfile::tempdir().unwrap());
    let (missions, ports) = setup(&dir);
    let answer = tools::call(
        &missions,
        WS,
        "propose",
        "missions_propose_routine",
        &args(json!({
            "title":"Verificarea de dimineață", "prompt":"Verifică proiectul fără să publici nimic.\r\n",
            "schedule":{"preset":"daily","time":"09:00"}
        })),
    );
    assert_eq!(
        answer["ok"], true,
        "the coordinator needs a durable proposal, not an unknown tool: {answer}"
    );
    assert_eq!(answer["proposal"]["title"], "Verificarea de dimineață");
    assert_eq!(
        answer["proposal"]["prompt"],
        "Verifică proiectul fără să publici nimic.\r\n"
    );
    assert_eq!(answer["proposal"]["state"], "open");
    assert_eq!(ports.started_len(), 0, "a proposal must not start a model");
    let listed = tools::call(
        &missions,
        WS,
        "list",
        "missions_list_routines",
        &args(json!({})),
    );
    assert_eq!(
        listed["routines"],
        json!([]),
        "no routine exists before the owner says Yes"
    );
    println!("retained I3 proposal DB: {}", dir.path().display());
}

#[test]
fn n10_i3_02_yes_creates_once_and_recovers_after_lost_creation_ack() {
    let (dir, missions, ports) = fixture();
    let p = proposal(&missions);
    ports.w().fail_routine_after_create = true;
    assert!(missions
        .answer_routine_proposal(WS, &p.request_id, true)
        .is_err());
    assert_eq!(
        ports.w().routines.len(),
        1,
        "the effect happened before the simulated crash"
    );
    drop(missions);
    let restarted = Missions::new(crate::store_tests::open(&dir), Arc::new(ports.clone()));
    restarted.reconcile_routines(WS).unwrap();
    restarted.reconcile_routines(WS).unwrap();
    assert_eq!(
        ports.w().routines.len(),
        1,
        "the stable proposal key must recover the same automation"
    );
    assert!(restarted
        .store
        .pending_routine_creations(WS)
        .unwrap()
        .is_empty());
    assert_eq!(
        restarted.routine_proposals(WS).unwrap()[0].state,
        "accepted"
    );
}

#[test]
fn n10_i3_03_no_creates_nothing_and_informs_coordinator() {
    let (_dir, missions, ports) = fixture();
    let p = proposal(&missions);
    missions
        .answer_routine_proposal(WS, &p.request_id, false)
        .unwrap();
    assert!(ports.w().routines.is_empty());
    assert_eq!(missions.routine_proposals(WS).unwrap()[0].state, "declined");
    ports.advance_for_tests(10_000);
    missions.tick(WS).unwrap();
    ports.advance_for_tests(10_000);
    missions.tick(WS).unwrap();
    assert!(
        ports
            .prompts()
            .iter()
            .any(|text| text.contains(&p.request_id) && text.contains("declined")),
        "the owner's answer must not be discarded as an orphan agent event"
    );
}

#[test]
fn n10_i3_05_only_existing_presets_and_valid_times_are_accepted() {
    let (_dir, missions, _) = fixture();
    for schedule in [
        json!({"preset":"interval","minutes":5}),
        json!({"preset":"daily","time":"25:00"}),
        json!({"preset":"weekly","weekday":0}),
        json!({"preset":"hourly","minutes":5}),
        json!({"preset":"daily","time":"é:23"}),
    ] {
        assert_eq!(
            missions
                .propose_routine(WS, None, "Title", "Prompt", &schedule)
                .unwrap_err()
                .code,
            "missions_routine_schedule_invalid"
        );
    }
    for preset in ["hourly", "daily", "weekdays"] {
        assert!(missions
            .propose_routine(WS, None, preset, "Prompt", &json!({"preset":preset}))
            .is_ok());
    }
    assert!(missions
        .propose_routine(
            WS,
            None,
            "Weekly",
            "Prompt",
            &json!({"preset":"weekly","weekday":7,"time":"09:00"})
        )
        .is_ok());
    assert!(missions
        .propose_routine(
            WS,
            None,
            "Monday default",
            "Prompt",
            &json!({"preset":"weekly"})
        )
        .is_ok());
}

#[test]
fn n10_i3_09_coordinator_has_no_edit_delete_or_owner_answer_tool() {
    for name in [
        "missions_create_routine",
        "missions_delete_routine",
        "missions_update_routine",
        "answer_routine_proposal",
        "missions_answer_routine_proposal",
    ] {
        assert!(
            !tools::is_tool(name),
            "{name} must not turn a coordinator call into the owner's consent"
        );
    }
    assert!(tools::is_tool("missions_propose_routine"));
    assert!(tools::READ_ONLY_TOOLS.contains(&"missions_list_routines"));
}

#[test]
fn n10_i3_10_max_10_active_routines() {
    let (_dir, missions, ports) = fixture();
    for i in 0..10 {
        ports.w().routines.insert(
            format!("existing-{i}"),
            json!({"id":format!("r-{i}"),"enabled":true,"workspaceId":WS}),
        );
    }
    assert_eq!(
        missions
            .propose_routine(WS, None, "Eleven", "Prompt", &json!({"preset":"hourly"}))
            .unwrap_err()
            .code,
        "missions_routine_limit"
    );
    ports.w().routines.get_mut("existing-0").unwrap()["enabled"] = json!(false);
    assert!(missions
        .propose_routine(WS, None, "Eleven", "Prompt", &json!({"preset":"hourly"}))
        .is_ok());
}

#[test]
fn n10_i3_11_list_routines_read_only() {
    let (_dir, missions, ports) = fixture();
    for i in 0..2 {
        let p = missions
            .propose_routine(
                WS,
                None,
                &format!("R{i}"),
                "Prompt",
                &json!({"preset":"hourly"}),
            )
            .unwrap();
        missions
            .answer_routine_proposal(WS, &p.request_id, true)
            .unwrap();
    }
    let creates = ports.w().routine_create_calls;
    let listed = tools::call(
        &missions,
        WS,
        "list",
        "missions_list_routines",
        &args(json!({})),
    );
    assert_eq!(listed["ok"], true);
    assert_eq!(listed["routines"].as_array().unwrap().len(), 2);
    assert!(listed["routines"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["nextRunAt"].is_string()));
    assert_eq!(ports.w().routine_create_calls, creates);
}

#[test]
fn n10_i3_proposals_are_idempotent_and_use_exact_u2_shape() {
    let (_dir, missions, _) = fixture();
    let a = proposal(&missions);
    let b = missions
        .propose_routine(
            WS,
            Some("run_coord_1"),
            "Morning check",
            "Keep the exact prompt.\r\n",
            &json!({"time":"09:00","preset":"daily"}),
        )
        .unwrap();
    assert_eq!(a, b);
    assert_eq!(missions.routine_proposals(WS).unwrap().len(), 1);
    let exposed = serde_json::to_value(a).unwrap();
    let mut fields: Vec<_> = exposed
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    fields.sort();
    assert_eq!(
        fields,
        vec!["atMs", "prompt", "requestId", "schedule", "state", "title"]
    );
}

#[test]
fn n10_i3_owner_decision_is_final_and_project_scoped() {
    let (_dir, missions, ports) = fixture();
    let p = proposal(&missions);
    assert!(missions
        .store
        .decide_routine_proposal("another-project", &p.request_id, true)
        .is_err());
    missions
        .answer_routine_proposal(WS, &p.request_id, false)
        .unwrap();
    assert_eq!(
        missions
            .answer_routine_proposal(WS, &p.request_id, true)
            .unwrap_err()
            .code,
        "missions_routine_proposal_answered"
    );
    assert!(ports.w().routines.is_empty());
}

#[test]
fn n10_i3_concurrent_owner_answers_create_exactly_one_routine() {
    let (_dir, missions, ports) = fixture();
    let p = proposal(&missions);
    let outcomes = std::thread::scope(|scope| {
        let one = scope.spawn(|| missions.answer_routine_proposal(WS, &p.request_id, true));
        let two = scope.spawn(|| missions.answer_routine_proposal(WS, &p.request_id, true));
        vec![one.join().unwrap(), two.join().unwrap()]
    });
    assert_eq!(outcomes.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(ports.w().routines.len(), 1);
}

#[test]
fn n10_i3_admission_payload_is_durable_and_cannot_drift_on_replay() {
    let (dir, missions, ports) = fixture();
    let start = json!({"engine":{"selectedModelId":"chosen-original"},"workspace":{"conversationId":"coordinator-original"}});
    let tool = json!({"toolInput":{"nativePermission":{"value":":danger-full-access"},"reasoningEffort":"high","prompt":"Exact original prompt"}});
    assert_eq!(
        missions
            .store
            .prepare_routine_run(WS, "scheduled-run", "routine", "delivery", &start, &tool)
            .unwrap(),
        (start.clone(), tool.clone())
    );
    drop(missions);
    let restarted = Missions::new(crate::store_tests::open(&dir), Arc::new(ports));
    let replayed = restarted
        .store
        .prepare_routine_run(
            WS,
            "scheduled-run",
            "routine",
            "delivery",
            &json!({"engine":{"selectedModelId":"changed"}}),
            &json!({"prompt":"changed"}),
        )
        .unwrap();
    assert_eq!(replayed, (start, tool));
    assert!(restarted.store.is_routine_run(WS, "scheduled-run").unwrap());
    assert!(!restarted
        .store
        .is_routine_run("another-project", "scheduled-run")
        .unwrap());
    assert!(restarted
        .store
        .prepare_routine_run(
            WS,
            "scheduled-run",
            "routine",
            "other-delivery",
            &json!({}),
            &json!({})
        )
        .is_err());
}

#[test]
fn n10_i3_read_only_views_write_nothing() {
    let (_dir, missions, _ports) = fixture();
    let revision = missions.store.project(WS).unwrap().unwrap().revision;
    assert!(missions.routine_proposals(WS).unwrap().is_empty());
    assert!(!missions
        .store
        .is_routine_run(WS, "not-a-scheduled-run")
        .unwrap());
    assert!(missions
        .store
        .routine_run_payloads(WS, "run", "delivery")
        .unwrap()
        .is_none());
    // The tables come with the store's migration 12; reading adds no row to them.
    let rows:i64=missions.store.database().read(|read|Ok(read.connection().query_row("SELECT (SELECT COUNT(*) FROM missions_routine_proposals)+(SELECT COUNT(*) FROM missions_scheduled_runs)",[],|r|r.get(0))?)).unwrap();
    assert_eq!(rows, 0, "opening an overview must not write");
    assert_eq!(
        missions.store.project(WS).unwrap().unwrap().revision,
        revision
    );
}

/// RV5 (I3-1310, non-blocking): one unreadable proposal row must not take the
/// whole Overview down. The cards degrade to none; the rest of the view stands.
#[test]
fn n10_i3_an_unreadable_proposal_shows_no_cards_instead_of_failing_the_overview() {
    let (_dir, missions, _ports) = fixture();
    let saved = proposal(&missions);
    assert_eq!(missions.routine_proposals_view(WS), vec![saved.clone()]);
    missions
        .store
        .transaction(|conn, _| {
            conn.execute(r#"UPDATE missions_routine_proposals SET proposal='{"unexpected":true}' WHERE workspace_id=?1"#, [WS])?;
            Ok(())
        })
        .unwrap();
    assert!(missions.routine_proposals(WS).is_err(), "the fixture must make the read fail");
    assert_eq!(missions.routine_proposals_view(WS), Vec::<RoutineProposal>::new());
}

/// The approvals tab lists the routine proposals still waiting for the owner,
/// in the Overview's shape; an answered one leaves the list.
#[test]
fn n10_i3_the_approvals_tab_lists_only_open_routine_proposals() {
    let (_dir, missions, _ports) = fixture();
    let open = proposal(&missions);
    assert_eq!(missions.approvals_extras(WS)["routineProposals"], json!([open]));
    missions.answer_routine_proposal(WS, &open.request_id, false).unwrap();
    assert_eq!(missions.approvals_extras(WS)["routineProposals"], json!([]));
}

/// RV5 (I3-1505, note): only the unreadable row is left out; the other
/// proposals keep their cards, on the Overview and in the approvals tab.
#[test]
fn n10_i3_an_unreadable_proposal_hides_only_its_own_card() {
    let (_dir, missions, _ports) = fixture();
    let broken = proposal(&missions);
    let kept = missions
        .propose_routine(WS, Some("run_coord_1"), "Evening check", "Second prompt.", &json!({"preset":"daily","time":"18:00"}))
        .unwrap();
    let request = broken.request_id.clone();
    missions
        .store
        .transaction(move |conn, _| {
            conn.execute(r#"UPDATE missions_routine_proposals SET proposal='{"unexpected":true}' WHERE workspace_id=?1 AND request_id=?2"#, [WS, request.as_str()])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(missions.routine_proposals_view(WS), vec![kept.clone()]);
    assert_eq!(missions.approvals_extras(WS)["routineProposals"], json!([kept]));
}
