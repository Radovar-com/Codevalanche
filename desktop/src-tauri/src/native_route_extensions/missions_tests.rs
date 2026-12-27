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
    let view = usage_view(&missions, &project, &[], &Default::default(), &[]).unwrap();
    assert_eq!(view["budget"], json!({"kind": "tokens", "limit": 5000, "window": null, "since": 5000, "used": 0, "percent": 0.0, "estimatedRuns": 0}), "{view}");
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
    assert_eq!(usage_view(&missions, &project, &[], &Default::default(), &[]).unwrap()["budget"], Value::Null);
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

/// N42: the overview says which request an agent stopped at, so its alert says "question" for a question.
#[test]
fn a_waiting_agent_names_its_request_in_the_overview() {
    use codevalanche_missions::{model::AgentState, Agent};
    let agent = |id: &str, state| Agent {
        agent_id: id.into(), workspace_id: "ws1".into(), conversation_id: format!("cwc_{id}"), title: "Tests".into(), instructions: String::new(),
        state, run_id: Some(format!("run_{id}")), worktree_path: None, waiting_reason: None, last_answer: None, unread: false, restarts: 0,
        nudged_at_ms: None, observed_seq: 0, last_activity_at_ms: None, revision: 1, created_at_ms: 0, updated_at_ms: 0, requirement_rev: 1, expected: None,
    };
    let agents = [agent("a", AgentState::Waiting), agent("b", AgentState::Working)];
    let mut view = json!({"tasks": [{"assignmentId": "a", "attentionItems": [{"itemId": "plain"}]}, {"assignmentId": "b", "attentionItems": []}]});
    name_requests(&agents, &|agent| Some((9, json!({"kind": "question", "requestId": format!("q_{}", agent.agent_id)}))), &mut view);
    assert_eq!(view["tasks"][0]["attentionItems"][0]["request"], json!({"kind": "question", "requestId": "q_a"}));
    assert_eq!(view["tasks"][0]["attentionItems"][0]["requestEventRef"], "native-request:run_a:9");
    assert_eq!(view["tasks"][1]["attentionItems"], json!([]), "an agent that works asks nothing");
    name_requests(&agents, &|_| None, &mut view);
    assert_eq!(view["tasks"][0]["attentionItems"][0]["request"]["requestId"], "q_a", "an unread request changes nothing");
}

/// F04: a model, an effort or a note over its limit refuses the takeover; nothing is dropped in silence.
#[test]
fn a_takeover_with_too_long_words_is_refused_before_the_engine_is_asked() {
    use codevalanche_missions::{Missions, MissionsStore};
    struct Quiet;
    impl codevalanche_missions::Ports for Quiet {
        fn now_ms(&self) -> i64 { 1 }
        fn create_conversation(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn create_worktree(&self, _: &Project, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn start_run(&self, _: &Project, _: &codevalanche_missions::RunStart) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
        fn observe(&self, _: &str) -> Option<codevalanche_missions::Observation> { None }
        fn steer(&self, _: &str, _: &str) -> bool { false }
        fn cancel(&self, _: &str) {}
        fn post(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<()> { Ok(()) }
        fn append_memory(&self, _: &Project, _: &str, _: &str) -> codevalanche_missions::MissionsResult<String> { unreachable!() }
    }
    let dir = tempfile::tempdir().unwrap();
    let (db, _) = codevalanche_store::Store::open(dir.path().join("missions.db"), Default::default()).unwrap();
    let missions = Missions::new(MissionsStore::new(Arc::new(db)), Arc::new(Quiet));
    let ask = |key: &str, length: usize| {
        let mut body = json!({"assignmentId": "agent"});
        body[key] = json!("é".repeat(length));
        let answer = teamwork::act(&missions, "ws", "take_over", &body).unwrap();
        (answer.status, serde_json::from_slice::<Value>(&answer.body).unwrap()["error"].as_str().unwrap().to_owned())
    };
    for (key, most, code) in [("model", 200, "projects_command_invalid"), ("effort", 40, "projects_command_invalid"), ("note", 4_000, "missions_takeover_too_long")] {
        assert_eq!(ask(key, most + 1), (400, code.to_owned()), "{key}");
        assert_ne!(ask(key, most).1, code, "{key} at its limit reaches the engine");
    }
}

/// A store that cannot be read is not a project without agents, nor no project
/// at all: the screens get a refusal and keep what they had. In its own
/// process, since the engine is the process's one.
#[test]
fn a_project_that_cannot_be_read_now_is_not_shown_empty() {
    use codevalanche_missions::{model::{AgentState, NewAgent, NewProject}, Missions, MissionsStore};
    const CHILD: &str = "CV_UNREADABLE_PROJECT_CHILD";
    if std::env::var_os(CHILD).is_none() {
        assert!(std::process::Command::new(std::env::current_exe().unwrap())
            .args(["a_project_that_cannot_be_read_now_is_not_shown_empty", "--nocapture"])
            .env(CHILD, "1").status().unwrap().success());
        return;
    }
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
    let dir = tempfile::tempdir().unwrap();
    let (db, _) = codevalanche_store::Store::open(dir.path().join("missions.db"), Default::default()).unwrap();
    let db = Arc::new(db);
    let store = MissionsStore::new(db.clone());
    let ws = "ws-unreadable";
    let coordinator = engine::coordinator_conversation(ws);
    store.ensure_project(NewProject { workspace_id: ws.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: coordinator.clone(), model_id: None, settings: Default::default(), migrated_from: None }).unwrap();
    store.insert_agents(vec![NewAgent { agent_id: "a1".into(), workspace_id: ws.into(), conversation_id: "cwc_a1".into(), title: "Fix it".into(), instructions: "Fix it".into(), state: AgentState::Idle, worktree_path: None }]).unwrap();
    assert!(engine::install(Missions::new(store, Arc::new(Quiet))));
    let ctx = codevalanche_projects::ProjectsContext {
        storage_root: dir.path().join("workspaces"), profile_dir: dir.path().join("profile"), home_dir: dir.path().join("home"),
        tenant_id: "t".into(), owner_id: "o".into(), now: "2026-10-30T12:00:00.000Z".into(), authorization: None,
    };
    let session = AdmittedSession { tenant_id: "t".into(), user_id: "o".into(), provider: "local".into(), source: crate::proxy::http_ingress::session::SessionSource::LocalDev,
        jti: "j".into(), issued_at_ms: 0, expires_at_ms: i64::MAX, source_version: None, account_subject: None };
    let read = |q: &[(&str, &str)]| {
        let q = q.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let answer = MissionsIngress.get_projects(&ctx, &session, ws, &q).unwrap();
        (answer.status, serde_json::from_slice::<Value>(&answer.body).unwrap())
    };
    let attention = || MissionsIngress.attention(&ctx, ws, &BTreeMap::from([("conversationId".to_owned(), coordinator.clone())]));
    let sql = |statement: &'static str| db.write(move |w| w.connection().execute_batch(statement).map_err(codevalanche_store::StoreError::from)).unwrap();
    let overview = read(&[("view", "overview")]);
    assert_eq!((overview.0, overview.1["view"]["tasks"].as_array().map(Vec::len)), (200, Some(1)), "{}", overview.1);
    let discovery = [("attentionDiscovery", "1"), ("conversationId", coordinator.as_str())];
    for (table, broken, whole) in [
        ("agents", "ALTER TABLE missions_agents RENAME TO away", "ALTER TABLE away RENAME TO missions_agents"),
        ("projects", "ALTER TABLE missions_projects RENAME TO away", "ALTER TABLE away RENAME TO missions_projects"),
    ] {
        sql(broken);
        let answers = [read(&[("view", "overview")]), read(&[]), read(&discovery)];
        let needs = attention().map_err(|refusal| refusal.status);
        sql(whole);
        for (status, body) in answers {
            assert_eq!((status, body["ok"].as_bool()), (409, Some(false)), "{table}: {body}");
            assert_ne!(body["error"], "projects_mode_unavailable", "{table}: the project is on: {body}");
        }
        assert_eq!(needs.err(), Some(409), "{table}: what waits on the owner is not known, not nothing");
    }
    assert_eq!(read(&[("view", "overview")]).1["view"]["tasks"].as_array().map(Vec::len), Some(1));

    // Exercise the real read, refusal and write after the store has recovered.
    // Reuse the isolated engine above. A second process-wide install would race.
    let spec: Value = serde_json::from_str(include_str!(
        "../../../../lib/generated/contracts/workspace-routes/project-settings.json"
    )).unwrap();
    let (status, page) = read(&[]);
    assert_eq!((status, page["ok"].as_bool()), (200, Some(true)));
    assert_eq!(page["state"]["project"]["workspaceIds"], json!([ws]));
    let shown = &page["presentation"];
    assert_eq!(shown["settings"]["capabilities"]["actions"], spec["write"]["actions"]);
    assert_eq!(shown["autonomy"]["supportedModes"], spec["write"]["modes"]);
    let post = |request: Value| {
        let response = MissionsIngress.post_projects(&ctx, &session, ws, &request).unwrap();
        (response.status, serde_json::from_slice::<Value>(&response.body).unwrap())
    };
    let revision = page["state"]["project"]["settings"]["revision"].as_u64().unwrap();
    let request = json!({"action":"settings", "expectedSettingsRevision":revision, "patch":{"goal":"Șantier 🧰"}});
    let (status, receipt) = post(request.clone());
    assert_eq!((status, receipt["ok"].as_bool()), (200, Some(true)));
    let saved = &receipt["state"]["project"]["settings"];
    assert_eq!(saved["revision"], revision + 1);
    assert_eq!(saved["goal"], "Șantier 🧰");
    let (status, stale) = post(request);
    assert_eq!((status, stale["error"].as_str()), (409, Some("projects_settings_revision_stale")));
    let (status, page) = read(&[]);
    assert_eq!(status, 200);
    assert_eq!(&page["state"]["project"]["settings"], saved);
    assert_eq!(page["presentation"]["settings"]["goal"], saved["goal"]);
    for (request, key, field, value) in [
        (json!({"action":"autonomy","expectedAutonomyRevision":0,"mode":"automatic"}), "autonomy", "mode", "automatic"),
        (json!({"action":"data_policy","expectedPolicyRevision":0,"boundary":"device_only"}), "dataPolicy", "boundary", "device_only"),
    ] {
        let (status, receipt) = post(request);
        assert_eq!((status, receipt["ok"].as_bool()), (200, Some(true)));
        let result = &receipt["state"]["project"][key];
        assert_eq!(result[field], value);
        assert_eq!(result["revision"], 1);
    }
}

#[test]
fn attention_read_headers_and_historical_refusals() {
    for (path, kind) in [(panel::ATTENTION.path, Kind::Attention), (panel::STREAM.path, Kind::Stream)] {
        assert_eq!(route_of(&format!("/api/codevalanche/workspaces/w/{path}")), Some(("w".into(), kind)));
    }
    let stream = attention_stream_head();
    assert_eq!(stream.status, 200);
    assert!(stream.body.is_empty());
    assert_eq!(stream.headers, vec![
        (String::from("content-type"), String::from("text/event-stream")),
        ("cache-control".into(), "no-store".into()),
        ("connection".into(), "keep-alive".into()),
    ]);
    let page = attention_response(panel::Attention {
        registry_revision: 0, materialization_revision: 0, blocks: vec![], ok: panel::Success,
    });
    assert_eq!(page.status, 200);
    assert_eq!(page.headers, vec![
        (String::from("content-type"), String::from("application/json")),
        ("cache-control".into(), "no-store".into()),
    ]);
    assert_eq!(serde_json::from_slice::<Value>(&page.body).unwrap(), json!({
        "ok":true,"registryRevision":0,"materializationRevision":0,"blocks":[]
    }));
    let (status, body) = panel::forbidden();
    assert_eq!(status, 403);
    assert_eq!(body, json!({"ok":false}));
    let (status, body) = panel::missing_conversation();
    let refusal = answer(status, body);
    assert_eq!(refusal.status, 400);
    assert_eq!(refusal.headers, page.headers);
    assert_eq!(serde_json::from_slice::<Value>(&refusal.body).unwrap(), json!({
        "ok":false,"error":"projects_attention_conversation_required",
        "message":"projects_attention_conversation_required"
    }));
    assert_eq!(unavailable().status, 409);
}
