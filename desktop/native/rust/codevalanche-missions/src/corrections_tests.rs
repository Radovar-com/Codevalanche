//! `missions_correct`: the coordinator corrects its own earlier words; the
//! overview carries the corrections for the Studio to strike through.

use serde_json::json;

use crate::engine::ChatRow;
use crate::engine_tests::{args, setup, start, WS};
use crate::{corrections, text, tools, views};

#[test]
fn the_coordinator_corrects_its_earlier_words_and_the_overview_carries_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let project = missions.store.project(WS).unwrap().unwrap();
    let said: Vec<String> = std::iter::once("Done. All 4  tests pass.".to_owned()).chain((0..corrections::KEEP + 3).map(|n| format!("old {n}"))).collect();
    coordinator_wrote(&fake, &project.coordinator_conversation_id, &said);
    assert!(text::playbook(&project, true).contains("missions_correct"), "the coordinator is told it can");
    let overview = |m: &crate::Missions| {
        let project = m.store.project(WS).unwrap().unwrap();
        views::overview(&project, &m.store.agents(WS).unwrap(), false)
    };
    assert_eq!(overview(&missions)["corrections"], json!([]), "nothing corrected: an empty list");

    let done = tools::call(&missions, WS, "c", "missions_correct", &args(json!({"wrong": " All 4 tests pass. ", "correction": "Only 3 of 4 tests pass; the login test fails."})));
    assert_eq!(done["ok"], true, "{done}");
    let shown = overview(&missions)["corrections"].clone();
    assert_eq!(shown.as_array().unwrap().len(), 1);
    assert_eq!((shown[0]["wrong"].as_str(), shown[0]["correction"].as_str()), (Some("All 4 tests pass."), Some("Only 3 of 4 tests pass; the login test fails.")));
    assert!(shown[0]["atMs"].as_i64().is_some());

    for bad in [json!({"wrong": "", "correction": "x"}), json!({"wrong": "a\nb", "correction": "x"}), json!({"wrong": "x".repeat(501), "correction": "y"}), json!({"wrong": "x"})] {
        assert_eq!(tools::call(&missions, WS, "c", "missions_correct", &args(bad.clone()))["ok"], false, "{bad}");
    }
    for n in 0..corrections::KEEP + 3 {
        missions.correct(WS, &format!("old {n}"), "new").unwrap();
    }
    let kept = overview(&missions)["corrections"].as_array().unwrap().clone();
    assert_eq!(kept.len(), corrections::KEEP, "only the last few are kept");
    assert_eq!(kept.last().unwrap()["wrong"], format!("old {}", corrections::KEEP + 2));
}

fn coordinator_wrote(fake: &crate::engine_tests::Fake, conversation: &str, texts: &[String]) {
    let rows = texts.iter().map(|text| ChatRow { role: "assistant".into(), at: "t".into(), text: text.clone() });
    let owner = ChatRow { role: "user".into(), at: "t".into(), text: "Did the build pass?".into() };
    fake.w().chats.insert(conversation.to_owned(), std::iter::once(owner).chain(rows).collect());
}

// Maintainer, 14 Nov 2026: a correction was accepted for words the coordinator never
// wrote (the trial "PROBĂ: corectare a unui text inexistent"). Only words from
// its own earlier messages can be corrected; spacing and emphasis do not count.
#[test]
fn a_correction_quotes_words_the_coordinator_really_wrote() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let conversation = missions.store.project(WS).unwrap().unwrap().coordinator_conversation_id;
    coordinator_wrote(&fake, &conversation, &["The **login fix** is merged
and  ready.".to_owned()]);

    for never in ["PROBĂ: corectare a unui text inexistent", "Did the build pass?", "The payment fix is merged"] {
        let refused = tools::call(&missions, WS, "c", "missions_correct", &args(json!({"wrong": never, "correction": "x"})));
        assert_eq!(refused["ok"], false, "{never}: {refused}");
        assert!(refused["error"].as_str().unwrap().contains("not in any of your earlier messages"), "{refused}");
    }
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(project.settings.corrections.is_empty(), "nothing recorded for words never written");

    let done = tools::call(&missions, WS, "c", "missions_correct", &args(json!({"wrong": "the login fix is merged and ready", "correction": "It is merged; the release is not ready yet."})));
    assert_eq!(done["ok"], true, "{done}");
}

// Execuție 36 (COR-K), Neon Coordinator 8: two of the coordinator's replies say
// "PDF gata"; one correction names ONE of them (the newest that said it), so
// the Studio strikes only that one. A correction kept by an older build gets
// its message when the Overview is read: the newest one written before it.
#[test]
fn cor_k_a_correction_names_the_one_message_it_corrects() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let conversation = missions.store.project(WS).unwrap().unwrap().coordinator_conversation_id;
    let reply = |at: &str| ChatRow { role: "assistant".into(), at: at.into(), text: "Raport: PDF gata, trimis la client.".into() };
    fake.w().chats.insert(conversation.clone(), vec![reply("2026-12-05T10:00:00.000Z"), reply("2026-12-05T10:05:00.000Z"),
        ChatRow { role: "assistant".into(), at: "2026-12-05T10:06:00.000Z".into(), text: "Altceva.".into() }]);
    let done = tools::call(&missions, WS, "c", "missions_correct", &args(json!({"wrong": "PDF gata", "correction": "Lipsește o pagină."})));
    assert_eq!(done["ok"], true, "{done}");
    let project = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(project.settings.corrections[0]["messageAt"], "2026-12-05T10:05:00.000Z", "the newest reply that said it, only");

    // An older build's correction (no message named), made between the two replies.
    let legacy = json!({"wrong": "PDF gata", "correction": "x", "atMs": chrono::DateTime::parse_from_rfc3339("2026-12-05T10:02:00Z").unwrap().timestamp_millis()});
    let gone = json!({"wrong": "never said", "correction": "y", "atMs": 1});
    missions.store.update_project(WS, move |p| { p.settings.corrections.push(legacy); p.settings.corrections.push(gone); Ok(()) }).unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let mut view = views::overview(&project, &missions.store.agents(WS).unwrap(), false);
    missions.mark_correction_targets(WS, &mut view);
    let shown = view["corrections"].as_array().unwrap();
    assert_eq!(shown[0]["messageAt"], "2026-12-05T10:05:00.000Z", "a named one is kept as it is");
    assert_eq!(shown[1]["messageAt"], "2026-12-05T10:00:00.000Z", "the reply written before the old correction, not the later identical one");
    assert!(shown[2]["messageAt"].is_null(), "no message holds the words: nothing is struck");
    // Nothing is rewritten on disk.
    assert!(missions.store.project(WS).unwrap().unwrap().settings.corrections[1].get("messageAt").is_none());
}
