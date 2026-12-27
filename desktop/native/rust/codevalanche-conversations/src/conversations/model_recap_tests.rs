//! The local recap reaches `lastReplyRecap` only for the conversation's latest run.
use super::coordinator_tests::{fixture, http};
use super::*;

fn message(cid: &str, id: &str, role: &str, run: Option<&str>, body: &str, at: &str) -> messages::Message {
    let mut row = json!({"id": id, "conversationId": cid, "role": role, "title": "t", "body": body, "createdAt": at, "modelId": "claude:claude-opus-5-5"});
    if let Some(run) = run {
        row["runId"] = json!(run);
    }
    serde_json::from_value(row).unwrap()
}
fn recap(ctx: &Context, wid: &str) -> Value {
    let (status, listed) = http(ctx, wid, "GET", "");
    assert_eq!(status, 200, "{listed}");
    listed["conversations"][0]["lastReplyRecap"].clone()
}
fn at(ctx: &Context, now: &str) -> Context {
    let mut later = ctx.projects.clone();
    later.now = now.into();
    Context::new(later)
}

#[test]
fn the_recap_is_written_only_for_the_latest_run() {
    let (_dir, ctx, wid) = fixture();
    let (status, created) = http(&ctx, &wid, "POST", "{}");
    assert_eq!(status, 201, "{created}");
    let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
    let reply = "I looked at everything first. Then I fixed the export on Safari and all 42 tests pass now.";
    touch(&ctx, &wid, &cid, &message(&cid, "desktop-run-assistant:r1", "assistant", Some("r1"), reply, "2026-11-07T00:00:01.000Z")).unwrap();
    // Saving a reply does not overwrite the line until recap work completes.
    assert_eq!(recap(&ctx, &wid), Value::Null);

    assert!(apply_reply_recap(&ctx, &wid, &cid, "r1", "\"Export fixed on Safari; all 42 tests pass.\"\n").unwrap());
    assert_eq!(recap(&ctx, &wid), json!("Export fixed on Safari; all 42 tests pass"));

    // A failed or empty answer writes nothing: the line there was stays.
    assert!(!apply_reply_recap(&ctx, &wid, &cid, "r1", "  \n").unwrap());
    assert_eq!(recap(&ctx, &wid), json!("Export fixed on Safari; all 42 tests pass"));

    // A newer run took over (later on the store's clock): the late answer of the old one is dropped.
    let ctx = at(&ctx, "2026-11-07T00:00:05.000Z");
    touch(&ctx, &wid, &cid, &message(&cid, "desktop-run-assistant:r2", "assistant", Some("r2"), "Gata. Build-ul 1.1.36 e instalat și pornit.", "2026-11-07T00:00:02.000Z")).unwrap();
    assert!(!apply_reply_recap(&ctx, &wid, &cid, "r1", "Old answer arriving late").unwrap());
    assert!(apply_reply_recap(&ctx, &wid, &cid, "r2", "Build-ul 1.1.36 instalat și pornit").unwrap());
    assert_eq!(recap(&ctx, &wid), json!("Build-ul 1.1.36 instalat și pornit"));
    assert!(!apply_reply_recap(&ctx, &wid, "missing", "r2", "No such conversation").unwrap());
}

#[test]
fn a_new_reply_keeps_the_shown_recap_until_its_recap_is_written() {
    let (_dir, ctx, wid) = fixture();
    let (_, created) = http(&ctx, &wid, "POST", "{}");
    let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
    touch(&ctx, &wid, &cid, &message(&cid, "desktop-run-assistant:r1", "assistant", Some("r1"), "The release notes are ready for review.", "2026-11-07T00:00:01.000Z")).unwrap();
    assert!(apply_reply_recap(&ctx, &wid, &cid, "r1", "Release notes ready for review").unwrap());

    // The next reply arrives: the shown line does not change, and nothing of the reply's own text appears.
    let ctx = at(&ctx, "2026-11-07T00:00:05.000Z");
    touch(&ctx, &wid, &cid, &message(&cid, "desktop-run-assistant:r2", "assistant", Some("r2"), "I translated them. Romanian and German are both done now.", "2026-11-07T00:00:02.000Z")).unwrap();
    assert_eq!(recap(&ctx, &wid), json!("Release notes ready for review"));
    // A reply with no prose keeps the old line until its local recap is ready.
    let ctx = at(&ctx, "2026-11-07T00:00:09.000Z");
    let code = format!("```rust\nfn write_build_log() {{\n{}}}\n```", "    write_line();\n".repeat(150));
    assert!(code.len() > 2_000);
    touch(&ctx, &wid, &cid, &message(&cid, "desktop-run-assistant:r3", "assistant", Some("r3"), &code, "2026-11-07T00:00:03.000Z")).unwrap();
    assert_eq!(recap(&ctx, &wid), json!("Release notes ready for review"));
    assert!(apply_reply_recap(&ctx, &wid, &cid, "r3", &code).unwrap());
    assert_eq!(recap(&ctx, &wid), json!("fn write_build_log()"));
}

#[test]
fn a_persons_message_never_gets_a_recap_and_keeps_the_agents_line() {
    let (_dir, ctx, wid) = fixture();
    let (_, created) = http(&ctx, &wid, "POST", "{}");
    let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
    touch(&ctx, &wid, &cid, &message(&cid, "desktop-run-assistant:r1", "assistant", Some("r1"), "The release notes are ready for review.", "2026-11-07T00:00:01.000Z")).unwrap();
    assert!(apply_reply_recap(&ctx, &wid, &cid, "r1", "Release notes ready for review").unwrap());
    // The person writes later than the reply (the store orders by its clock).
    let ctx = at(&ctx, "2026-11-07T00:00:05.000Z");
    touch(&ctx, &wid, &cid, &message(&cid, "m-user-2", "user", None, "Please also translate them into Romanian and German.", "2026-11-07T00:00:02.000Z")).unwrap();
    assert_eq!(recap(&ctx, &wid), json!("Release notes ready for review"));
    // The person's message is the latest activity now: a model answer for the old run is not written.
    assert!(!apply_reply_recap(&ctx, &wid, &cid, "r1", "Something else").unwrap());
    assert_eq!(recap(&ctx, &wid), json!("Release notes ready for review"));
}

#[test]
fn a_reply_after_the_clock_went_back_takes_the_card() {
    let (_dir, ctx, wid) = fixture();
    let (_, created) = http(&ctx, &wid, "POST", "{}");
    let cid = created["conversation"]["id"].as_str().unwrap().to_owned();
    let run = |now: &str, run: &str, status: &str| {
        let mut row = message(&cid, &format!("desktop-run-assistant:{run}"), "assistant", Some(run), "A reply.", now);
        row.run_status = Some(status.into());
        touch(&at(&ctx, now), &wid, &cid, &row).unwrap();
        let (_, listed) = http(&ctx, &wid, "GET", "");
        (listed["conversations"][0]["lastRunId"].clone(), listed["conversations"][0]["lastRunFailed"].clone())
    };
    // Two replies whose times are past: the older one never takes the card back.
    assert_eq!(run("2026-11-07T00:00:05.000Z", "r1", "completed"), (json!("r1"), json!(false)));
    assert_eq!(run("2026-11-07T00:00:04.000Z", "late", "completed"), (json!("r1"), json!(false)));
    // Saved while the computer's date was wrong, then a failed reply with the date put right.
    assert_eq!(run("2099-01-01T00:00:00.000Z", "r2", "completed"), (json!("r2"), json!(false)));
    assert_eq!(run("2026-11-07T00:00:09.000Z", "r3", "failed"), (json!("r3"), json!(true)));
    assert_eq!(run("2026-11-07T00:00:10.000Z", "r4", "completed"), (json!("r4"), json!(false)));
}
