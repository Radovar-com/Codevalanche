//! "Archive project" marks each chat in the write that archives it, so "Bring back" knows its own chats.
use super::super::*;

fn chat(ctx: &Context, wid: &str) -> (String, std::path::PathBuf) {
    let row = create(ctx, wid, &json!({"title":"Chat"})).unwrap();
    let root = ctx.projects.workspace_dir(wid).unwrap();
    (row["id"].as_str().unwrap().to_owned(), root.join(".creator/conversations.json"))
}

#[test]
fn the_mark_lives_as_long_as_the_archive_it_was_made_by() {
    let (_dir, ctx, wid) = test_fixture();
    let (cid, _) = chat(&ctx, &wid);
    let archived = update(&ctx, &wid, &cid, &json!({"archived":true,"archivedWithProject":true})).unwrap();
    assert!(archived["archivedWithProject"].is_string(), "{archived}");
    assert_eq!(archived["archivedWithProject"], archived["archiveRecord"]["archivedAt"]);
    let read = list(&ctx, &wid, "include").unwrap();
    assert_eq!(read[0]["archivedWithProject"], archived["archivedWithProject"], "the list the Studio reads carries it");

    let back = update(&ctx, &wid, &cid, &json!({"archived":false})).unwrap();
    assert!(back.get("archivedWithProject").is_none(), "{back}");
    let by_hand = update(&ctx, &wid, &cid, &json!({"archived":true})).unwrap();
    assert!(by_hand.get("archivedWithProject").is_none(), "archived again by hand is the person's own: {by_hand}");
}

#[test]
fn a_mark_an_older_build_left_behind_names_no_other_archive() {
    let (_dir, ctx, wid) = test_fixture();
    let (cid, file) = chat(&ctx, &wid);
    update(&ctx, &wid, &cid, &json!({"archived":true,"archivedWithProject":true})).unwrap();
    // An older build writes back a field it does not know, also over an archive of its own.
    let mut document: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    document["conversations"][0]["archiveRecord"]["archivedAt"] = json!("2027-01-05T00:00:00.000Z");
    std::fs::write(&file, serde_json::to_vec(&document).unwrap()).unwrap();
    let read = list(&ctx, &wid, "include").unwrap();
    assert_eq!(read[0]["archived"], true);
    assert!(read[0].get("archivedWithProject").is_none(), "{}", read[0]);
}
