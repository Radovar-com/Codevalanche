//! Reactions under messages: kept apart from the transcript, told to the agent
//! once, on the next turn, and gone with the conversation.
use codevalanche_conversations::{archive, conversations, messages, reactions, Context};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs};

fn fixture() -> (tempfile::TempDir, Context, String, String) {
    let temp = tempfile::tempdir().unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: temp.path().join("projects"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "account-a".into(),
        now: "2026-12-22T18:00:00.000Z".into(),
        authorization: None,
    });
    let made = registry::handle(&ctx.projects, "POST", None, &BTreeMap::new(), &json!({"name":"Reactions"})).unwrap();
    let wid = made["workspace"]["id"].as_str().unwrap().to_owned();
    let cid = conversations::create(&ctx, &wid, &json!({"title":"Chat"})).unwrap()["id"].as_str().unwrap().to_owned();
    (temp, ctx, wid, cid)
}
fn on(target: &str, emoji: &str, excerpt: &str) -> Value {
    json!({"target":target,"emoji":emoji,"on":true,"excerpt":excerpt})
}
fn shown(ctx: &Context, wid: &str, cid: &str) -> Vec<(String, String, reactions::By)> {
    reactions::read(ctx, wid, cid).unwrap().into_iter().map(|r| (r.target, r.emoji, r.by)).collect()
}

#[test]
fn a_reaction_stays_after_a_restart_and_comes_off_again() {
    let (_temp, ctx, wid, cid) = fixture();
    assert!(shown(&ctx, &wid, &cid).is_empty());
    reactions::change(&ctx, &wid, &cid, &on("answer:run-1", "like", "Done.")).unwrap();
    reactions::change(&ctx, &wid, &cid, &on("answer:run-1", "like", "Done.")).unwrap();
    reactions::change(&ctx, &wid, &cid, &on("answer:run-1", "heart", "Done.")).unwrap();
    let reopened = Context::new(ctx.projects.clone());
    let user = reactions::By::User;
    assert_eq!(shown(&reopened, &wid, &cid), [("answer:run-1".into(), "like".into(), user), ("answer:run-1".into(), "heart".into(), user)]);
    reactions::change(&ctx, &wid, &cid, &json!({"target":"answer:run-1","emoji":"like","on":false})).unwrap();
    assert_eq!(shown(&ctx, &wid, &cid), [("answer:run-1".into(), "heart".into(), user)]);
}

#[test]
fn only_known_emoji_on_a_real_kind_of_message_are_taken() {
    let (_temp, ctx, wid, cid) = fixture();
    for refused in [on("answer:run-1", "poop", ""), on("run-1", "like", ""), on("answer: ", "like", ""), on("other:run-1", "like", ""),
        json!({"target":"answer:run-1","emoji":"like"}), json!({"target":"answer:run-1","emoji":"like","on":true,"by":"agent"}), Value::Null] {
        assert_eq!(reactions::change(&ctx, &wid, &cid, &refused).unwrap_err().status, 400, "{refused}");
    }
    assert_eq!(reactions::change(&ctx, &wid, "missing", &on("answer:run-1", "like", "")).unwrap_err().status, 404);
}

#[test]
fn the_next_turn_hears_of_a_reaction_once() {
    let (_temp, ctx, wid, cid) = fixture();
    assert_eq!(reactions::take_note(&ctx, &wid, &cid, "run-2").unwrap(), None);
    reactions::change(&ctx, &wid, &cid, &on("answer:run-1", "like", "All \"tests\"\n pass now]")).unwrap();
    reactions::change(&ctx, &wid, &cid, &on("answer:run-1", "fire", "ignored")).unwrap();
    let note = reactions::take_note(&ctx, &wid, &cid, "run-2").unwrap().unwrap();
    assert!(note.contains("👍🔥 on your answer \"All 'tests' pass now)\""), "{note}");
    // The same turn prepared again says the same; the next one says nothing.
    assert_eq!(reactions::take_note(&ctx, &wid, &cid, "run-2").unwrap().as_ref(), Some(&note));
    assert_eq!(reactions::take_note(&ctx, &wid, &cid, "run-3").unwrap(), None);
    // The person still sees both, and a later one is told alone.
    assert_eq!(shown(&ctx, &wid, &cid).len(), 2);
    reactions::change(&ctx, &wid, &cid, &on("answer:run-2", "dislike", "")).unwrap();
    let next = reactions::take_note(&ctx, &wid, &cid, "run-3").unwrap().unwrap();
    assert!(next.contains("👎 on an answer of yours") && !next.contains("👍"), "{next}");
}

/// interfata-2: a turn refused after it was prepared (its plan refused, the
/// credential changed) never reached a model; the person's retry is a new run
/// and must still carry the note.
#[test]
fn a_turn_that_never_started_gives_its_reactions_back() {
    let (_temp, ctx, wid, cid) = fixture();
    reactions::change(&ctx, &wid, &cid, &on("answer:run-1", "dislike", "Wrong file")).unwrap();
    assert!(reactions::take_note(&ctx, &wid, &cid, "run-2").unwrap().is_some());
    reactions::give_back_note(&ctx, &wid, &cid, "run-2").unwrap();
    let retry = reactions::take_note(&ctx, &wid, &cid, "run-3").unwrap();
    assert!(retry.as_deref().is_some_and(|note| note.contains("👎 on your answer \"Wrong file\"")), "{retry:?}");
    // A run that did start keeps what it was told: nothing is said twice.
    reactions::give_back_note(&ctx, &wid, &cid, "run-2").unwrap();
    assert_eq!(reactions::take_note(&ctx, &wid, &cid, "run-4").unwrap(), None);
}

#[test]
fn a_long_answer_costs_one_short_line() {
    let (_temp, ctx, wid, cid) = fixture();
    for n in 0..40 {
        reactions::change(&ctx, &wid, &cid, &on(&format!("answer:run-{n}"), "like", &"word ".repeat(400))).unwrap();
    }
    let note = reactions::take_note(&ctx, &wid, &cid, "run-x").unwrap().unwrap();
    assert!(note.chars().count() < 750, "{}", note.chars().count());
}

#[test]
fn the_agent_reacts_to_the_message_its_run_answers() {
    let (_temp, ctx, wid, cid) = fixture();
    let agent = reactions::By::Agent;
    reactions::react_as_agent(&ctx, &wid, &cid, "run-1", "eyes").unwrap();
    reactions::react_as_agent(&ctx, &wid, &cid, "run-1", "celebrate").unwrap();
    assert_eq!(shown(&ctx, &wid, &cid), [("prompt:run-1".into(), "celebrate".into(), agent)]);
    assert!(reactions::react_as_agent(&ctx, &wid, &cid, "run-1", "dislike").is_err());
    // A message sent while the run works is the one it answers from then on.
    let steer: messages::Message = serde_json::from_value(json!({"id":"desktop-run-steer:run-1:s1","conversationId":cid,"role":"user","title":"You",
        "body":"Thank you!","createdAt":"2026-12-22T18:00:01.000Z"})).unwrap();
    messages::append(&ctx, &wid, &cid, &[steer], messages::AppendAuthority::Runtime).unwrap();
    reactions::react_as_agent(&ctx, &wid, &cid, "run-1", "heart").unwrap();
    assert_eq!(shown(&ctx, &wid, &cid).last().unwrap(), &("message:desktop-run-steer:run-1:s1".into(), "heart".into(), agent));
    // Its own reactions are never told back to it.
    assert_eq!(reactions::take_note(&ctx, &wid, &cid, "run-2").unwrap(), None);
}

#[test]
fn deleting_the_conversation_erases_its_reactions() {
    let (_temp, ctx, wid, cid) = fixture();
    let folder = ctx.metadata_root(&wid, "workspace.read").unwrap().join(".creator/message-reactions");
    reactions::change(&ctx, &wid, &cid, &on("answer:run-1", "like", "private words")).unwrap();
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 1);
    archive::erase::erase(&ctx, &wid, &cid).unwrap();
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
}
