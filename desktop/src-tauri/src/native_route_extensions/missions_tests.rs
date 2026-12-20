use super::*;

#[test]
fn only_the_projects_paths_are_answered_here() {
    assert!(matches!(route_of("/api/codevalanche/workspaces/ws_1/projects"), Some((id, Kind::Projects)) if id == "ws_1"));
    assert!(matches!(route_of("/api/creator/workspaces/ws%201/projects/attention"), Some((id, Kind::Attention)) if id == "ws 1"));
    assert!(matches!(route_of("/api/codevalanche/workspaces/ws_1/projects/attention/stream"), Some((_, Kind::Stream))));
    assert!(matches!(route_of("/api/codevalanche/workspaces/ws_1/projects/approvals"), Some((_, Kind::Approvals))));
    // n10 A3 0005: the owner's cards and their "try again".
    assert!(matches!(route_of("/api/codevalanche/workspaces/ws_1/projects/owner-cards"), Some((_, Kind::OwnerCards))));
    assert!(matches!(route_of("/api/creator/workspaces/ws_1/projects/owner-cards/12/retry"), Some((_, Kind::OwnerCardRetry(12)))));
    for bad in ["projects/owner-cards/x/retry", "projects/owner-cards/0/retry", "projects/owner-cards/-1/retry", "projects/owner-cards/12", "projects/owner-cards/12/retry/x"] {
        assert!(route_of(&format!("/api/codevalanche/workspaces/ws_1/{bad}")).is_none(), "{bad}");
    }
    for other in [
        "/api/codevalanche/workspaces/ws_1/projects/memory",
        "/api/codevalanche/workspaces//projects",
        "/api/codevalanche/workspaces/a%2Fb/projects",
        "/api/codevalanche/workspaces/ws_1",
    ] {
        assert!(route_of(other).is_none(), "{other}");
    }
}

/// n10 A3 0005: the owner's card routes over the real engine and store:
/// the open cards (what and how many, never the events). Retry stays pending
/// until the host proves the original run was never dispatched.
#[test]
fn n10_a3_0005_the_owner_card_routes_list_and_retry_a_card() {
    use codevalanche_missions::{model::NewProject, wake_batches::OwnerCardKind, Missions, MissionsStore};
    use std::sync::atomic::{AtomicBool, Ordering};
    let dir = tempfile::tempdir().unwrap();
    let (db, _) = codevalanche_store::Store::open(dir.path().join("missions.db"), Default::default()).unwrap();
    let store = MissionsStore::new(Arc::new(db));
    let ws = "ws-n10-a3-0005-cards";
    store
        .ensure_project(NewProject { workspace_id: ws.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_c".into(), model_id: None, settings: Default::default(), migrated_from: None })
        .unwrap();
    store.add_owner_card(ws, OwnerCardKind::WakeFailed, "run-failed", &[7, 8]).unwrap();
    #[derive(Default)]
    struct Quiet {
        proven_not_dispatched: AtomicBool,
    }
    impl codevalanche_missions::Ports for Quiet {
        fn now_ms(&self) -> i64 { 1 }
        fn create_conversation(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn create_worktree(&self, _: &Project, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn start_run(&self, _: &Project, _: &codevalanche_missions::RunStart) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn observe(&self, _: &str) -> Option<codevalanche_missions::Observation> { None }
        fn wake_proven_not_dispatched(&self, run: &str) -> bool {
            run == "run-failed" && self.proven_not_dispatched.load(Ordering::SeqCst)
        }
        fn steer(&self, _: &str, _: &str) -> bool { false }
        fn cancel(&self, _: &str) {}
        fn post(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<()> { Ok(()) }
        fn append_memory(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
    }
    let ports = Arc::new(Quiet::default());
    let missions = Missions::new(store, ports.clone());
    let body = |r: &ExtensionResponse| serde_json::from_slice::<Value>(&r.body).unwrap();
    let listed = owner_cards_answer(&missions, ws);
    assert_eq!(listed.status, 200);
    let cards = body(&listed)["cards"].clone();
    assert_eq!(cards.as_array().unwrap().len(), 1, "{cards}");
    let card = &cards[0];
    assert_eq!((card["kind"].as_str(), card["eventCount"].as_u64()), (Some("wake_failed"), Some(2)), "{card}");
    assert!(card.get("eventIds").is_none() && card.get("reference").is_none(), "no ids on screen: {card}");
    let id = card["id"].as_i64().unwrap();

    let pending = owner_card_retry_answer(&missions, ws, id);
    assert_eq!((pending.status, body(&pending)["error"].as_str()), (409, Some("wake_recovery_pending")));
    assert_eq!(body(&owner_cards_answer(&missions, ws))["cards"], cards);
    ports.proven_not_dispatched.store(true, Ordering::SeqCst);
    let retried = owner_card_retry_answer(&missions, ws, id);
    assert_eq!((retried.status, body(&retried)["card"]["id"].as_i64()), (200, Some(id)));
    assert_eq!(body(&owner_cards_answer(&missions, ws))["cards"], json!([]));
    let again = owner_card_retry_answer(&missions, ws, id);
    assert_eq!((again.status, body(&again)["error"].as_str()), (409, Some("owner_card_resolved")));
    let unknown = owner_card_retry_answer(&missions, ws, id + 1);
    assert_eq!((unknown.status, body(&unknown)["error"].as_str()), (409, Some("owner_card_not_found")));
}

/// n10-I2: the owner's budget over the real engine and store: set, read
/// on the usage screen in U-2's names, removed with `null`. A plan
/// percentage without a reading is refused with its own code; nothing
/// in the answer is money.
#[test]
fn n10_i2_the_budget_route_sets_shows_and_removes_the_budget() {
    use codevalanche_missions::{model::NewProject, Missions, MissionsStore};
    let dir = tempfile::tempdir().unwrap();
    let (db, _) = codevalanche_store::Store::open(dir.path().join("missions.db"), Default::default()).unwrap();
    let store = MissionsStore::new(Arc::new(db));
    let ws = "ws-n10-i2-budget";
    store
        .ensure_project(NewProject { workspace_id: ws.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_c".into(), model_id: None, settings: Default::default(), migrated_from: None })
        .unwrap();
    struct Quiet;
    impl codevalanche_missions::Ports for Quiet {
        fn now_ms(&self) -> i64 { 5_000 }
        fn create_conversation(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn create_worktree(&self, _: &Project, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn start_run(&self, _: &Project, _: &codevalanche_missions::RunStart) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn observe(&self, _: &str) -> Option<codevalanche_missions::Observation> { None }
        fn steer(&self, _: &str, _: &str) -> bool { false }
        fn cancel(&self, _: &str) {}
        fn post(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<()> { Ok(()) }
        fn append_memory(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
    }
    let missions = Missions::new(store, Arc::new(Quiet));
    let body = |r: &ExtensionResponse| serde_json::from_slice::<Value>(&r.body).unwrap();
    let set = set_budget_answer(&missions, ws, &json!({"budget": {"kind": "tokens", "limit": 5000}}));
    assert_eq!(set.status, 200, "{}", body(&set));
    let project = missions.store.project(ws).unwrap().unwrap();
    let view = usage_view(&missions, &project, &[], &[], &[]);
    assert_eq!(view["budget"], json!({"kind": "tokens", "limit": 5000, "window": null, "since": 5000, "used": 0, "percent": 0.0}), "{view}");
    assert_eq!(view["planPercent"]["available"], false, "{view}");
    assert_eq!((view["runningTurns"].as_u64(), view["runningTurnCounted"].as_bool()), (Some(0), Some(true)), "{view}");
    assert!(view["cost"].is_null(), "K15: the cost stays null: {view}");
    let text = view.to_string().to_lowercase();
    assert!(["usd", "price", "dollar", "$", "€"].iter().all(|money| !text.contains(money)), "no money: {view}");
    let refused = set_budget_answer(&missions, ws, &json!({"budget": {"kind": "planPercent", "limit": 80, "window": "codex/primary"}}));
    assert_eq!((refused.status, body(&refused)["error"].as_str()), (400, Some("projects_plan_percent_unavailable")));
    assert_eq!(set_budget_answer(&missions, ws, &json!({})).status, 400);
    let removed = set_budget_answer(&missions, ws, &json!({"budget": null}));
    assert_eq!(removed.status, 200);
    assert_eq!(usage_view(&missions, &project, &[], &[], &[])["budget"], Value::Null);
}

/// n10 A3 0005 (RV1 F3): only a refusal that says the request itself is
/// wrong keeps its status; the cards' signal is the owner-cards one.
#[test]
fn n10_a3_0005_a_refusal_for_good_keeps_its_status_and_a_card_change_is_announced() {
    use crate::native_composition::missions::permanent_refusal;
    for status in [400, 404, 410, 422] {
        assert!(permanent_refusal(status), "{status}");
    }
    for status in [401, 403, 408, 409, 429, 500, 502, 503] {
        assert!(!permanent_refusal(status), "{status}");
    }
    let before = crate::native_composition::missions_approvals::owner_cards_published();
    crate::native_composition::missions_approvals::owner_cards_changed();
    assert_eq!(crate::native_composition::missions_approvals::owner_cards_published(), before + 1);
}
