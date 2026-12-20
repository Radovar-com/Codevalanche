use crate::engine::ChatRow;
use crate::engine_tests::{args, setup, start, WS};
use crate::{text, tools, Phase};
use serde_json::{json, Value};

#[test]
fn repetition_native_preview_reuses_only_the_page_that_contains_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "start", 1);
    let agent = &started["agents"][0];
    let run = fake.w().started[0].0.clone();
    let answer = "🧪ă\n".repeat(5400) + "last";
    // Same conversion as ShellPorts::read_conversation.
    let preview = text::bound(&answer, text::ANSWER_MAX_CHARS);
    let chat = vec![
        ChatRow {
            role: "user".into(),
            at: "u".into(),
            text: preview.clone(),
        },
        ChatRow {
            role: "assistant".into(),
            at: "a".into(),
            text: preview.clone(),
        },
    ];
    fake.w()
        .chats
        .insert(agent["conversationId"].as_str().unwrap().into(), chat);
    fake.set(&run, Phase::Finished, &answer, 3);
    missions.tick(WS).unwrap();
    let page = |off: usize| {
        tools::call_in_run(
            &missions,
            WS,
            Some("run_coord_1"),
            "read",
            "missions_read_agent",
            &args(json!({"agent":agent["id"],"offset":off})),
        )
    };
    let first = page(0);
    let next = page(first["nextOffset"].as_u64().unwrap() as usize);
    assert_eq!(
        first["answer"].as_str().unwrap().to_owned() + next["answer"].as_str().unwrap(),
        answer
    );
    assert_eq!(first["messages"][0]["text"], preview);
    assert_eq!(next["messages"][1]["text"], preview);
    let mut baseline = first.clone();
    baseline["messages"][1] = json!({"role":"assistant","at":"a","text":preview});
    let bytes = |x: Value| serde_json::to_vec(&x).unwrap().len();
    for bridge in [tools::codex, tools::mcp] {
        let (before, after) = (bytes(bridge(&baseline)), bytes(bridge(&first)));
        eprintln!("native preview {before} -> {after} bytes");
        assert!(after < before);
    }
    let row = &first["messages"][1];
    let source = first
        .pointer(row["textRef"].as_str().unwrap())
        .unwrap()
        .as_str()
        .unwrap();
    let recovered = source
        .chars()
        .take(row["prefixChars"].as_u64().unwrap() as usize)
        .collect::<String>()
        + row["suffix"].as_str().unwrap();
    assert_eq!(recovered, preview);
    assert_eq!(row["at"], "a");
}
