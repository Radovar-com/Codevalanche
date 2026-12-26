//! Synthetic rollouts imported through the same file scan, state and journal as Settings.
use super::{imported, root, service_with_ids};
use serde_json::{json, Value};

fn response(role: &str, text: &str) -> Value {
    let kind = if role == "user" {
        "input_text"
    } else {
        "output_text"
    };
    json!({"type":"response_item","payload":{"type":"message","role":role,
        "content":[{"type":kind,"text":text}]}})
}

fn completed(kind: &str, text: &str) -> Value {
    let item = if kind.ends_with("serMessage") {
        json!({"type":kind,"content":[{"type":"text","text":text}]})
    } else {
        json!({"type":kind,"text":text})
    };
    json!({"type":"event_msg","payload":{"type":"item_completed","turn_id":"lab","item":item}})
}

fn session() -> Value {
    json!({"type":"session_meta","payload":{"id":"codex-demo","originator":"lab","cli_version":"0.156.1"}})
}

fn check(
    name: &str,
    mut lines: Vec<Value>,
    cuts: &[usize],
    title: &str,
    bodies: &[&str],
) -> Vec<String> {
    let dir = root();
    let folder = dir.path().join("codex");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("rollout-synthetic.jsonl");
    let mut bytes = String::new();
    let mut ends = vec![0];
    for (i, line) in lines.iter_mut().enumerate() {
        line["timestamp"] = json!(format!("2026-10-29T10:00:{i:02}.000Z"));
        bytes.push_str(&format!("{line}\n"));
        ends.push(bytes.len());
    }
    let expected = vec![(
        title.to_owned(),
        bodies.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
    )];
    let mut count = 0;
    let mut ids = Vec::new();
    for (i, &end) in cuts.iter().chain([lines.len(); 2].iter()).enumerate() {
        let input = &bytes[..ends[end]];
        if i <= cuts.len() {
            std::fs::write(&file, input).unwrap();
        }
        let service = service_with_ids(dir.path(), 10000 + 100 * i);
        let run = service.run(Some("codex"), "manual").unwrap().remove(0);
        assert!(run.error.is_none(), "{name}: {run:?}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), input);
        count += run.messages_imported;
        let actual = imported(&service);
        eprintln!("{name} cut={end} new={} {actual:?}", run.messages_imported);
        if i >= cuts.len() {
            assert_eq!(actual, expected, "{name} after {cuts:?}");
            assert_eq!(count, bodies.len(), "{name}");
            let state = service.store.load();
            assert_eq!(state.conversations.len(), 1);
            let record = state.conversations.values().next().unwrap();
            let keys: Vec<_> = record
                .imported_external_ids
                .iter()
                .map(|id| id.to_utf8_lossy())
                .collect();
            if i == cuts.len() {
                ids = keys;
            } else {
                assert_eq!(ids, keys, "{name}");
            }
        }
    }
    ids
}

#[test]
fn codex_import_preserves_questions_without_rendering_protocol_blocks() {
    let question = "Which button is selected?";
    let mut image = response("user", question);
    image["payload"]["content"] = json!([
        {"type":"input_text","text":r#"<image name=[Image #1] path="/lab/screen.png">"#},
        {"type":"input_image","image_url":"data:image/png;base64,AA=="},
        {"type":"input_text","text":"</image>"},
        {"type":"input_text","text":question}
    ]);
    for kind in ["user_message", "UserMessage", "userMessage"] {
        let event = if kind == "user_message" {
            json!({"type":"event_msg","payload":{"type":kind,"message":question,
                "local_images":["/lab/screen.png"]}})
        } else {
            let mut item = completed(kind, question);
            item["payload"]["item"]["content"].as_array_mut().unwrap().push(
                json!({"type":"localImage","path":"/lab/screen.png"}));
            item
        };
        for reverse in [false, true] {
            let mut lines = vec![
                session(), image.clone(), event.clone(),
                response("user", "<skill>\n<name>review</name>\n<path>/lab/SKILL.md</path>\nReview this.\n</skill>"),
                response("assistant", "Save"),
                response("user", "<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>"),
                response("user", "Keep <skill>literal</skill> here"),
                response("user", "<image>"),
                response("assistant", "</image>"),
                response("user", "<skill>example</skill>"),
            ];
            if reverse {
                lines.swap(1, 2);
            }
            check(kind, lines, &[2, 4], question, &[
                question, "Save", "Keep <skill>literal</skill> here", "<image>", "</image>",
                "<skill>example</skill>",
            ]);
        }
    }
}

const CONTEXT: &str =
    "# AGENTS.md instructions for /lab\n\n<INSTRUCTIONS>Use tests.</INSTRUCTIONS>";
const ASK: &str = "Choose a colour";

fn with_context(preamble: &str) -> Vec<Value> {
    vec![
        session(),
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"lab"}}),
        response("developer", "Developer"),
        response("user", preamble),
        json!({"type":"world_state","payload":{"full":true}}),
        json!({"type":"turn_context","payload":{"turn_id":"lab"}}),
    ]
}

#[test]
fn codex_context_is_not_the_question_or_the_title() {
    for (name, context, user, agent) in [
        (
            "environment",
            "<environment_context>lab</environment_context>",
            "userMessage",
            "agentMessage",
        ),
        ("upper", CONTEXT, "UserMessage", "AgentMessage"),
        ("lower", CONTEXT, "userMessage", "agentMessage"),
    ] {
        let mut lines = with_context(context);
        lines.extend([
            response("user", ASK),
            completed(user, ASK),
            completed(agent, "Blue"),
            response("assistant", "Blue"),
        ]);
        check(name, lines, &[], ASK, &[ASK, "Blue"]);
    }
}

#[test]
fn codex_setup_seen_before_the_question_cannot_become_its_title() {
    let mut lines = with_context(CONTEXT);
    lines.extend([
        response("user", ASK),
        completed("userMessage", ASK),
        response("assistant", "Blue"),
    ]);
    check("partial context", lines, &[4, 6, 7], ASK, &[ASK, "Blue"]);
}

#[test]
fn codex_untagged_instructions_need_a_complete_setup_frame() {
    let plain = "# AGENTS.md instructions for /lab\nUse the tests.";
    let mut lines = with_context(plain);
    lines.extend([
        response("user", ASK),
        completed("userMessage", ASK),
        response("assistant", "Blue"),
    ]);
    let title = "# AGENTS.md instructions for /lab Use the tests.";
    check(
        "unproven",
        lines.clone(),
        &[4, 6, 7],
        title,
        &[plain, ASK, "Blue"],
    );
    lines[0]["payload"]["cwd"] = json!("/lab");
    lines[5]["payload"]["cwd"] = json!("/lab");
    check("same cwd and turn", lines.clone(), &[], ASK, &[ASK, "Blue"]);
    lines[5]["payload"]["cwd"] = json!("/other");
    check("different cwd", lines, &[], title, &[plain, ASK, "Blue"]);
}

#[test]
fn codex_keeps_a_real_quote_and_a_response_only_follow_up() {
    let quote = "# AGENTS.md instructions for /lab: why are these needed?";
    let mut lines = with_context(CONTEXT);
    lines.extend([
        response("user", ASK),
        completed("userMessage", ASK),
        response("user", quote),
        response("assistant", "Blue"),
    ]);
    check("two questions", lines, &[], ASK, &[ASK, quote, "Blue"]);
    let mut same_text = with_context(CONTEXT);
    same_text.extend([
        response("user", ASK),
        completed("UserMessage", ASK),
        response("user", CONTEXT),
        completed("UserMessage", CONTEXT),
    ]);
    check("quoted verbatim", same_text, &[], ASK, &[ASK, CONTEXT]);
    check(
        "user quote",
        vec![session(), response("user", quote)],
        &[],
        quote,
        &[quote],
    );
    check(
        "events only",
        vec![
            session(),
            completed("userMessage", ASK),
            completed("agentMessage", "Blue"),
        ],
        &[],
        ASK,
        &[ASK, "Blue"],
    );
}

fn question_pair(format: &str, first_event: bool) -> Vec<Value> {
    let mut lines = vec![session()];
    for (role, text, legacy, upper, lower) in [
        ("user", ASK, "user_message", "UserMessage", "userMessage"),
        (
            "assistant",
            "Blue",
            "agent_message",
            "AgentMessage",
            "agentMessage",
        ),
    ] {
        let reply = response(role, text);
        let event = match format {
            "legacy" => json!({"type":"event_msg","payload":{"type":legacy,"message":text}}),
            "upper" => completed(upper, text),
            "lower" => completed(lower, text),
            _ => unreachable!(),
        };
        lines.extend(if first_event {
            [event, reply]
        } else {
            [reply, event]
        });
    }
    lines
}

#[test]
fn codex_reads_at_every_boundary_match_a_single_import() {
    for format in ["legacy", "upper", "lower"] {
        for first_event in [false, true] {
            let lines = question_pair(format, first_event);
            for cuts in [&[][..], &[1], &[2], &[3], &[4], &[1, 2, 3, 4]] {
                let label = format!("{format} event first={first_event} cuts={cuts:?}");
                let ids = check(&label, lines.clone(), cuts, ASK, &[ASK, "Blue"]);
                let expected = if first_event {
                    ["evt:1", "evt:3"]
                } else {
                    ["res:1", "res:3"]
                };
                assert_eq!(ids, expected, "{label}");
            }
        }
    }
}

#[test]
fn codex_deliberately_identical_turns_are_kept() {
    for with_ids in [true, false] {
        let mut lines = vec![session()];
        for turn in ["one", "two"] {
            if with_ids {
                lines.push(json!({"type":"turn_context","payload":{"turn_id":turn}}));
            }
            lines.extend(question_pair("legacy", false).into_iter().skip(1));
        }
        let cuts: Vec<_> = (1..lines.len()).collect();
        check(
            "twice",
            lines.clone(),
            &[],
            ASK,
            &[ASK, "Blue", ASK, "Blue"],
        );
        check("twice", lines, &cuts, ASK, &[ASK, "Blue", ASK, "Blue"]);
    }
}

#[test]
fn codex_honours_the_other_anchor_saved_by_an_older_reader() {
    use codevalanche_conversation_import::engine::{materialize, ImportState};
    use codevalanche_conversations::imports::{codex, sink::NativeImportSink};
    for (format, first_event, anchors) in [
        ("legacy", false, ["evt:2", "evt:4"]),
        ("upper", true, ["res:2", "res:4"]),
        ("lower", true, ["res:2", "res:4"]),
    ] {
        let dir = root();
        let folder = dir.path().join("codex");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("rollout-old.jsonl");
        let text = question_pair(format, first_event)
            .iter()
            .map(|line| format!("{line}\n"))
            .collect::<String>();
        std::fs::write(&file, &text).unwrap();
        let (wid, cid) = {
            let old = service_with_ids(dir.path(), 15000);
            let mut rows = codex::parse(&file, &old.ctx.projects.now).unwrap();
            assert_eq!(rows.messages.len(), 2);
            for (row, anchor) in rows.messages.iter_mut().zip(anchors) {
                row.external_id = anchor.into();
            }
            let mut state = ImportState::default();
            let mut sink = NativeImportSink::new(&old.ctx);
            let out = materialize(&mut state, &[rows], &mut sink, &old.ctx.projects.now).unwrap();
            assert_eq!(out.messages_imported, 2);
            old.store.save(&state).unwrap();
            let record = state.conversations.values().next().unwrap();
            (record.workspace_id.clone(), record.conversation_id.clone())
        };
        for step in 0..3 {
            if step == 1 {
                let more = response("user", ASK);
                std::fs::write(&file, format!("{text}{more}\n")).unwrap();
            }
            let new = service_with_ids(dir.path(), 16000 + 100 * step);
            let pending = usize::from(step == 1);
            let origin = new.provenance(&wid, &cid, true).unwrap().unwrap();
            assert!(origin.tracking);
            assert_eq!(origin.pending_upstream_message_count, pending);
            assert_eq!(new.sync(&wid, &cid).unwrap().messages_imported, pending);
            let run = new.run(Some("codex"), "manual").unwrap().remove(0);
            assert_eq!(run.error, None);
            assert_eq!(run.messages_imported, 0);
            let expected = if step == 0 {
                vec![ASK, "Blue"]
            } else {
                vec![ASK, "Blue", ASK]
            };
            let actual = imported(&new);
            assert_eq!(actual.len(), 1);
            assert_eq!(actual[0].1, expected);
        }
    }
}

#[test]
fn codex_same_words_in_distinct_legacy_exchanges_are_not_twins() {
    let other = json!({"type":"event_msg","payload":{"type":"user_message","message":ASK}});
    let answer = json!({"type":"event_msg","payload":{"type":"agent_message","message":"Blue"}});
    let lines = vec![
        session(),
        response("user", ASK),
        response("assistant", "Blue"),
        other,
        answer,
    ];
    check(
        "mixed",
        lines.clone(),
        &[],
        ASK,
        &[ASK, "Blue", ASK, "Blue"],
    );
    check(
        "mixed resumed",
        lines,
        &[2, 3, 4],
        ASK,
        &[ASK, "Blue", ASK, "Blue"],
    );
}

#[test]
fn codex_quote_immediately_after_developer_is_still_the_question() {
    let quote = "# AGENTS.md instructions for /lab\nWhat does this heading mean?";
    let mut lines = with_context(quote);
    lines.truncate(4);
    check(
        "only question after developer",
        lines.clone(),
        &[],
        "# AGENTS.md instructions for /lab What does this heading mean?",
        &[quote],
    );
    lines.push(response("assistant", "It names the project."));
    check(
        "question before answer",
        lines,
        &[4],
        "# AGENTS.md instructions for /lab What does this heading mean?",
        &[quote, "It names the project."],
    );
}

#[test]
fn codex_same_words_after_a_reply_in_the_same_turn_are_a_new_exchange() {
    let lines = vec![
        session(),
        json!({"type":"turn_context","payload":{"turn_id":"lab"}}),
        response("user", ASK),
        response("assistant", "Blue"),
        completed("userMessage", ASK),
        completed("agentMessage", "Blue"),
    ];
    check(
        "one turn",
        lines.clone(),
        &[],
        ASK,
        &[ASK, "Blue", ASK, "Blue"],
    );
    check(
        "one turn resumed",
        lines,
        &[3, 4, 5],
        ASK,
        &[ASK, "Blue", ASK, "Blue"],
    );
}

#[test]
fn codex_two_paired_questions_in_one_turn_keep_the_answer_between_them() {
    let mut lines = vec![
        session(),
        json!({"type":"turn_context","payload":{"turn_id":"lab"}}),
    ];
    for text in ["Blue", "Green"] {
        lines.extend([
            response("user", ASK),
            completed("userMessage", ASK),
            completed("agentMessage", text),
            response("assistant", text),
        ]);
    }
    let expected = [ASK, "Blue", ASK, "Green"];
    check("two pairs", lines.clone(), &[], ASK, &expected);
    check("two pairs resumed", lines, &[3, 5, 7, 9], ASK, &expected);
}
