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
