use codevalanche_conversations::{goals, Context};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
fn fixture() -> (tempfile::TempDir, Context, String) {
    let parent = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").expect("set FN4_TEST_ROOT"));
    fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let seq = AtomicU64::new(1);
    let ctx = Context {
        projects: ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "goal-owner".into(),
            now: "2026-10-29T01:00:00.000Z".into(),
            authorization: None,
        },
        ids: Arc::new(move || format!("goal-id-{}", seq.fetch_add(1, Ordering::SeqCst))),
    };
    let wid = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"FN4 goals fixture"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (temp, ctx, wid)
}
#[test]
fn goal_control_revision_replay_never_restores_stale_snapshot() {
    let (_temp, mut ctx, wid) = fixture();
    let created = goals::action(
        &ctx,
        &wid,
        "conversation-a",
        &json!({"action":"set_goal","objective":"Do the work","actorId":"untrusted"}),
        None,
    )
    .unwrap();
    let id = &created["goal"]["id"];
    assert_eq!(created["goal"]["actorId"], "goal-owner");
    let pause =
        json!({"action":"pause_goal","goalId":id,"expectedControlRevision":1,"intentId":"pause-1"});
    goals::action(&ctx, &wid, "conversation-a", &pause, None).unwrap();
    ctx.projects.now = "2026-10-29T01:00:01.000Z".into();
    let resumed=goals::action(&ctx,&wid,"conversation-a",&json!({"action":"resume_goal","goalId":id,"expectedControlRevision":2,"intentId":"resume-1"}),None).unwrap();
    assert_eq!(resumed["activeGoal"]["controlRevision"], 3);
    let replay = goals::action(&ctx, &wid, "conversation-a", &pause, None).unwrap();
    assert_eq!(replay["activeGoal"]["controlState"], "running");
    assert_eq!(replay["activeGoal"]["controlRevision"], 3);
    let mut reused = pause;
    reused["reason"] = json!("different");
    assert_eq!(
        goals::action(&ctx, &wid, "conversation-a", &reused, None)
            .unwrap_err()
            .code,
        "goal_control_intent_conflict"
    );
    assert_eq!(goals::action(&ctx,&wid,"conversation-a",&json!({"action":"stop_goal","goalId":id,"expectedControlRevision":1,"intentId":"stale"}),None).unwrap_err().code,"goal_control_conflict");
}
#[test]
fn goal_file_evidence_is_advisory_and_completion_is_attested_with_cas() {
    let (_temp, mut ctx, wid) = fixture();
    let created = goals::action(
        &ctx,
        &wid,
        "conversation-a",
        &json!({"action":"set_goal","objective":"Create proof.txt with marker FN4_PROOF"}),
        None,
    )
    .unwrap();
    let id = created["goal"]["id"].clone();
    let root = ctx
        .projects
        .root(&ctx.workspace(&wid, "workspace.read").unwrap())
        .unwrap();
    fs::write(root.join("proof.txt"), b"FN4_PROOF\n").unwrap();
    ctx.projects.now = "2026-10-29T01:00:01.000Z".into();
    let proof = goals::action(
        &ctx,
        &wid,
        "conversation-a",
        &json!({"action":"refresh_evidence"}),
        None,
    )
    .unwrap();
    assert_eq!(proof["activeGoal"]["status"], "active");
    assert!(proof["activeGoal"]["evidenceRefs"]
        .as_array()
        .unwrap()
        .contains(&json!("marker:FN4_PROOF")));
    let complete = json!({"action":"complete_goal","goalId":id,"expectedUpdatedAt":proof["activeGoal"]["updatedAt"],"objectiveAchieved":true,"noRequiredWorkRemaining":true,"evidenceReviewed":true,"summary":"Verified proof"});
    // The page reads this 409 as "the goal changed" and reads the goal again.
    let mut stale = complete.clone();
    stale["expectedUpdatedAt"] = created["goal"]["updatedAt"].clone();
    let refused = goals::action(&ctx, &wid, "conversation-a", &stale, None).unwrap_err();
    assert_eq!((refused.status, refused.message.as_str()), (409, "Goal completion conflict: the goal changed after it was reviewed."));
    ctx.projects.now = "2026-10-29T01:00:02.000Z".into();
    let result = goals::action(&ctx, &wid, "conversation-a", &complete, None).unwrap();
    assert!(result["activeGoal"].is_null());
    assert_eq!(
        result["goals"][0]["completionAttestation"]["actorId"],
        "goal-owner"
    );
    let again = goals::action(&ctx, &wid, "conversation-a", &complete, None).unwrap();
    assert_eq!(again, result);
    let reopened = goals::list(&ctx.clone(), &wid, "conversation-a", true).unwrap();
    assert_eq!(reopened, result);
}
#[test]
fn goal_controls_receipts_runs_and_evidence_stay_bounded() {
    let (_temp, ctx, wid) = fixture();
    let created = goals::action(
        &ctx,
        &wid,
        "conversation-a",
        &json!({"action":"set_goal","objective":"Work"}),
        None,
    )
    .unwrap();
    let id = &created["goal"]["id"];
    for i in 0..70 {
        goals::action(&ctx,&wid,"conversation-a",&json!({"action":"pause_goal","goalId":id,"expectedControlRevision":i+1,"intentId":format!("intent-{i}"),"runId":format!("run-{i}")}),None).unwrap();
    }
    let doc = goals::list(&ctx, &wid, "conversation-a", true).unwrap();
    let active = &doc["activeGoal"];
    assert_eq!(active["controlReceipts"].as_array().unwrap().len(), 32);
    assert_eq!(active["relatedRunIds"].as_array().unwrap().len(), 64);
    assert_eq!(active["relatedRunIds"][0], "run-6");
    let err = goals::action(
        &ctx,
        &wid,
        "conversation-a",
        &json!({"action":"refresh_evidence","runId":"run-fn3"}),
        None,
    )
    .unwrap_err();
    assert_eq!(err.code, "fn3_goal_evidence_owner_required");
    let _: Value = doc;
}

fn edit(goal: &Value, objective: &str) -> Value {
    json!({"action":"set_goal","objective":objective,"goalId":goal["id"],
           "expectedControlRevision":goal["controlRevision"].as_u64().unwrap_or(0)})
}
fn reopened(ctx: &Context, wid: &str, cid: &str) -> Value {
    let next = Context::new(ctx.projects.clone());
    goals::list(&next, wid, cid, true).unwrap()["activeGoal"].clone()
}
#[test]
fn competing_edits_from_one_snapshot_have_one_winner_in_either_order() {
    for (first, last) in [("A", "B"), ("B", "A")] {
        let (_temp, ctx, wid) = fixture();
        let other = Context::new(ctx.projects.clone());
        let set = |c: &Context, body: Value| goals::action(c, &wid, "thread", &body, None);
        let empty = reopened(&ctx, &wid, "thread");
        let winner = set(&ctx, edit(&empty, first)).unwrap()["goal"].clone();
        assert_eq!(winner["controlRevision"], 1);
        assert_eq!(set(&other, edit(&empty, last)).unwrap_err().code, "goal_control_conflict");
        assert_eq!(reopened(&ctx, &wid, "thread"), winner);
        let update = set(&other, edit(&winner, last)).unwrap()["goal"].clone();
        assert_eq!(update["controlRevision"], 2);
        assert_eq!(update["objective"], last);
        assert_eq!(set(&ctx, edit(&winner, first)).unwrap_err().code, "goal_control_conflict");
        assert_eq!(reopened(&ctx, &wid, "thread"), update);
    }
}
#[test]
fn a_delayed_edit_cannot_undo_a_stop_or_pause_even_from_a_legacy_client() {
    for action in ["pause_goal", "stop_goal"] {
        let (_temp, ctx, wid) = fixture();
        let set = |body: Value| goals::action(&ctx, &wid, "thread", &body, None);
        let initial = set(json!({"action":"set_goal","objective":"Initial"})).unwrap()["goal"].clone();
        let held = set(json!({"action":action,"goalId":initial["id"],
            "expectedControlRevision":1,"intentId":"hold"})).unwrap()["activeGoal"].clone();
        for stale in [
            edit(&initial, "Late"),
            json!({"action":"set_goal","objective":"Legacy"}),
            json!({"action":"set_goal","objective":"Wrong","goalId":"other","expectedControlRevision":2}),
        ] {
            assert_eq!(set(stale).unwrap_err().code, "goal_control_conflict");
            assert_eq!(reopened(&ctx, &wid, "thread"), held);
        }
    }
}
#[test]
fn a_partial_or_invalid_goal_precondition_never_becomes_a_blind_write() {
    let (_temp, ctx, wid) = fixture();
    for mut body in [json!({"goalId":null}),json!({"expectedControlRevision":0}),
        json!({"goalId":null,"expectedControlRevision":"0"}),json!({"goalId":"","expectedControlRevision":0})] {
        body["action"] = json!("set_goal");
        body["objective"] = json!("Bad");
        assert!(goals::action(&ctx, &wid, "thread", &body, None).is_err());
        assert!(reopened(&ctx, &wid, "thread").is_null());
    }
}

fn ledger(ctx: &Context, wid: &str, size: usize, state: &str) -> PathBuf {
    let set = edit(&Value::Null, "Original");
    let mut row = goals::action(ctx, wid, "oldest", &set, None).unwrap()["goal"].clone();
    row["controlState"] = json!(state);
    let mut rows = vec![row.clone()];
    for i in 1..size {
        row["id"] = json!(format!("goal_{i}"));
        row["conversationId"] = json!(format!("thread-{i}"));
        row["updatedAt"] = json!("2026-10-29T01:00:01.000Z");
        rows.push(row.clone());
    }
    let file = ctx.creator_root(wid, "workspace.read").unwrap().join("conversation-goals.json");
    fs::write(&file, serde_json::to_vec(&json!({"workspaceId":wid,"goals":rows})).unwrap()).unwrap();
    file
}
#[test]
fn refusing_an_addition_never_truncates_an_active_or_paused_ledger() {
    for (size, state) in [(500, "running"), (500, "paused"), (501, "paused")] {
        let (_temp, ctx, wid) = fixture();
        let file = ledger(&ctx, &wid, size, state);
        let before = fs::read(&file).unwrap();
        let res = goals::action(&ctx, &wid, "new", &edit(&Value::Null, "New"), None);
        assert_eq!(res.unwrap_err().code, "goal_capacity_reached");
        assert_eq!(fs::read(&file).unwrap(), before);
        assert_eq!(reopened(&ctx, &wid, "oldest")["controlState"], state);
        assert_eq!(reopened(&ctx, &wid, "thread-499")["objective"], "Original");
        assert!(reopened(&ctx, &wid, "new").is_null());
    }
}
#[test]
fn concurrent_additions_share_only_the_last_free_goal_slot() {
    let (_temp, ctx, wid) = fixture();
    let file = ledger(&ctx, &wid, 499, "running");
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let jobs = ["one", "two"].map(|cid| {
        let (ctx, wid, go) = (ctx.clone(), wid.clone(), barrier.clone());
        std::thread::spawn(move || {
            go.wait();
            goals::action(&ctx, &wid, cid, &edit(&Value::Null, cid), None)
        })
    });
    let results = jobs.map(|job| job.join().unwrap());
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(results.iter().find_map(|r| r.as_ref().err()).unwrap().code, "goal_capacity_reached");
    let original = reopened(&ctx, &wid, "oldest");
    assert_eq!(original["objective"], "Original");
    goals::action(&ctx, &wid, "oldest", &edit(&original, "Updated"), None).unwrap();
    assert_eq!(reopened(&ctx, &wid, "oldest")["objective"], "Updated");
    let doc: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
    assert_eq!(doc["goals"].as_array().unwrap().len(), 500);
}
