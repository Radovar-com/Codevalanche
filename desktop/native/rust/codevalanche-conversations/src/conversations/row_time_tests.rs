//! What a person does to a row in the list is not activity in the chat.
use super::super::*;

fn at(ctx: &Context, now: &str) -> Context {
    let mut projects = ctx.projects.clone();
    projects.now = now.into();
    Context::new(projects)
}

#[test]
fn renaming_pinning_and_read_marks_keep_the_time_of_the_last_activity() {
    let (_dir, ctx, wid) = test_fixture();
    let (_, made) = test_http(&ctx, &wid, "POST", r#"{"title":"Old chat"}"#);
    let row = &made["conversation"];
    let (cid, created) = (row["id"].as_str().unwrap(), &row["updatedAt"]);
    let later = at(&ctx, "2026-12-01T00:00:00.000Z");
    for patch in [json!({"title":"New name"}), json!({"pinned":true}), json!({"readAt":null})] {
        assert_eq!(&update(&later, &wid, cid, &patch).unwrap()["updatedAt"], created, "{patch}");
    }
    let row = update(&later, &wid, cid, &json!({})).unwrap();
    assert_eq!((&row["title"], &row["pinned"]), (&json!("New name"), &json!(true)));
    for sweep in [
        json!({"archived":true,"archiveReason":"auto_inactive","expectedUpdatedAt":created}),
        json!({"archived":true,"expectedUpdatedAt":created}),
    ] {
        assert_eq!(update(&later, &wid, cid, &sweep).unwrap_err().status, 409, "a chat pinned meanwhile is not swept away: {sweep}");
    }
    assert_ne!(&update(&later, &wid, cid, &json!({"archived":true})).unwrap()["updatedAt"], created);
}
