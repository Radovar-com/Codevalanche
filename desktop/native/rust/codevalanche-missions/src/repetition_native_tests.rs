use super::work::read_work;
use crate::tools::repetition_tests::{claude_read, native, native_codex};
use serde_json::{json, Value};

fn change(event: &mut Value, mutate: impl FnOnce(&mut Value)) {
    let mut raw: Value =
        serde_json::from_str(event["payload"]["content"].as_str().unwrap()).unwrap();
    mutate(&mut raw);
    *event = native(raw);
}

#[test]
fn repetition_incomplete_or_masked_reads_never_prove_equality() {
    for marker in [
        "[REDACTED]",
        "[codevalanche-provider-session-redacted]",
        "[codevalanche-control-plane-redacted]",
        "[… 512 characters left out of the record …]",
    ] {
        let text = format!("before {marker} after");
        assert!(read_work(&native_codex("t", &text), false).is_none());
        assert!(read_work(&claude_read("t", &text), true).is_none());
    }
    let mut frames = native_codex("t", "output");
    change(&mut frames[3], |v| {
        v["raw"]["item"]["commandActions"][0]["command"] = json!("[REDACTED]")
    });
    assert!(read_work(&frames, false).is_none());
}

#[test]
fn repetition_rejects_mismatched_results_and_incomplete_steps() {
    for case in [
        "id",
        "cwd",
        "failed",
        "truncated",
        "background",
        "wrong_turn",
        "unfinished",
        "mixed",
        "write",
        "retry",
    ] {
        let mut frames = native_codex("t", "output");
        match case {
            "unfinished" => {
                frames.pop();
            }
            "mixed" => frames.extend(claude_read("c", "output")),
            "write" => frames.push(json!({"kind":"tool.stdout","payload":{"chunk":json!({
                "format":"codevalanche.agent_plan.v1","activity":{"kind":"edit","target":"file.rs"}
            }).to_string()}})),
            "retry" => frames.push(native(json!({"type":"system","subtype":"api_retry"}))),
            _ => change(&mut frames[3], |v| {
                let raw = &mut v["raw"];
                match case {
                    "id" => raw["item"]["id"] = json!("other"),
                    "cwd" => raw["item"]["cwd"] = Value::Null,
                    "failed" => raw["item"]["exitCode"] = json!(1),
                    "truncated" => raw["item"]["truncated"] = json!(true),
                    "background" => raw["item"]["isBackground"] = json!(true),
                    "wrong_turn" => raw["turnId"] = json!("other"),
                    _ => unreachable!(),
                }
            }),
        }
        assert!(read_work(&frames, false).is_none(), "{case}");
    }
    let mut frames = claude_read("t", "output");
    change(&mut frames[2], |v| {
        v["message"]["content"][0]["tool_use_id"] = json!("elsewhere")
    });
    assert!(read_work(&frames, true).is_none());
}

#[test]
fn repetition_codex_file_search_and_list_are_commands_only_with_concrete_results() {
    for action in [
        json!({"type":"search","command":"rg 'term' src","query":"term","path":"src"}),
        json!({"type":"listFiles","command":"ls src","path":"src"}),
    ] {
        let mut frames = native_codex("t", "src/lib.rs");
        change(&mut frames[3], |v| {
            let item = &mut v["raw"]["item"];
            item["command"] = action["command"].clone();
            item["commandActions"][0] = action.clone();
        });
        let scan = read_work(&frames, false).expect("a completed native search");
        assert_eq!((scan.commands, scan.reads), (1, 0));
        change(&mut frames[3], |v| {
            v["raw"]["item"]["aggregatedOutput"] = json!("src/main.rs")
        });
        assert!(read_work(&frames, false).unwrap() != scan);
        change(&mut frames[3], |v| {
            v["raw"]["item"]["commandActions"][0]["type"] = json!("unknown")
        });
        assert!(read_work(&frames, false).is_none());
    }
}

/// The Codex adapter shows every command as `run` beside the command itself
/// (projection.rs, `classify_activity`); an edit is still never a repetition.
#[test]
fn repetition_codex_commands_are_judged_with_the_step_shown_beside_them() {
    let bare = read_work(&native_codex("t", "output"), false).unwrap();
    let shown = |kind: &str| {
        let mut frames = native_codex("t", "output");
        frames.insert(3, native(json!({"format":"codevalanche.agent_plan.v1","activity":{"kind":kind,"target":"cat config.txt"}})));
        read_work(&frames, false)
    };
    assert!(shown("run") == Some(bare));
    assert!(shown("edit").is_none());
}

#[test]
fn repetition_claude_stream_envelopes_do_not_hide_a_complete_read() {
    let mut frames = claude_read("t", "output");
    let trace = read_work(&frames, true).unwrap();
    frames.insert(
        1,
        native(json!({"type":"stream_event","event":{"type":"message_start"}})),
    );
    frames.insert(
        3,
        native(json!({"type":"stream_event","event":{"type":"message_stop"}})),
    );
    // Collector emits a trailing answer flush after the final result.
    frames.push(json!({"kind":"tool.stdout","payload":{"chunk":json!({
        "format":"codevalanche.assistant_delta.v1","text":"Blocked."
    }).to_string()}}));
    assert!(read_work(&frames, true).is_some_and(|w| w == trace));
    frames.insert(2, native(json!({"type":"system","subtype":"api_retry"})));
    assert!(read_work(&frames, true).is_none());
}

#[test]
fn repetition_partial_messages_require_the_same_completed_read_id() {
    let start = |id: &str, name: &str| {
        native(
            json!({"type":"stream_event","event":{"type":"content_block_start",
            "content_block":{"type":"tool_use","id":id,"name":name,"input":{}}}}),
        )
    };
    let mut frames = claude_read("id", "output");
    let complete = read_work(&frames, true).unwrap();
    frames.insert(1, start("id", "Read"));
    frames.insert(
        4,
        native(
            json!({"type":"stream_event","event":{"type":"content_block_start",
        "content_block":{"type":"text","text":""}}}),
        ),
    );
    assert!(read_work(&frames, true).is_some_and(|work| work == complete));
    for (id, name) in [("id", "TaskOutput"), ("id", "Edit"), ("other", "Read")] {
        frames[1] = start(id, name);
        assert!(read_work(&frames, true).is_none());
    }
    frames[1] = start("id", "Read");
    frames.insert(2, start("unresolved", "Read"));
    assert!(read_work(&frames, true).is_none());
}

#[test]
fn repetition_parallel_reads_bind_outputs_to_calls_without_hashing_volatile_ids() {
    for codex in [true, false] {
        let pair = |id: &str, swap: bool| {
            let first = format!("{id}-1");
            let second = format!("{id}-2");
            let mut rows = if codex {
                native_codex(id, "output one")
            } else {
                claude_read(&first, "output one")
            };
            let at = if codex { 2 } else { 1 };
            let mut start = rows[at].clone();
            let mut end = rows[at + 1].clone();
            if codex {
                change(&mut start, |v| v["raw"]["item"]["id"] = json!(second));
                change(&mut end, |v| {
                    let item = &mut v["raw"]["item"];
                    item["id"] = json!(second);
                    item["aggregatedOutput"] = json!("output two");
                    item["commandActions"][0]["path"] = json!("other.txt");
                    item["commandActions"][0]["command"] = json!("cat other.txt");
                    item["command"] = json!("cat other.txt");
                });
            } else {
                change(&mut start, |v| {
                    let block = &mut v["message"]["content"][0];
                    block["id"] = json!(second);
                    block["input"]["file_path"] = json!("/example/other.txt");
                });
                change(&mut end, |v| {
                    let block = &mut v["message"]["content"][0];
                    block["tool_use_id"] = json!(second);
                    block["content"] = json!("output two");
                });
            }
            rows.insert(at + 1, start);
            rows.insert(at + 2, end);
            if swap {
                rows.swap(at, at + 1);
            }
            rows
        };
        let rows = pair("t", false);
        let work = read_work(&rows, true).expect("two completed parallel reads");
        assert_eq!((work.commands, work.reads), (if codex { 2 } else { 0 }, 2));
        assert!(read_work(&pair("u", false), true).is_some_and(|w| w == work));
        assert!(read_work(&pair("u", true), true).is_none_or(|w| w != work));
        let mut missing = rows.clone();
        missing.remove(missing.len() - 2);
        assert!(read_work(&missing, true).is_none());
        let mut duplicate = rows.clone();
        duplicate.insert(duplicate.len() - 1, duplicate[duplicate.len() - 2].clone());
        assert!(read_work(&duplicate, true).is_none());
    }
}

#[test]
fn repetition_idle_ledger_does_not_replace_a_missing_native_turn() {
    let rows = native_codex("t", "output");
    assert!(read_work(&rows[3..4], true).is_none());
    let mut duplicated = rows.clone();
    duplicated.splice(4..4, rows[2..4].iter().cloned());
    assert!(read_work(&duplicated, false).is_none());
    let rows = claude_read("c", "output");
    let mut duplicated = rows.clone();
    duplicated.splice(3..3, rows[1..3].iter().cloned());
    assert!(read_work(&duplicated, true).is_none());
}

#[test]
fn repetition_codex_echo_must_be_the_same_single_text_before_work() {
    let rows = |text: &str| {
        let mut rows = native_codex("t", "result");
        // Copy both frames before insertion shifts the completed event.
        let mut echo = rows[2..4].to_vec();
        for item in &mut echo {
            change(item, |v| v["raw"]["item"] = json!({
                "type":"userMessage","id":"echo","content":[{"type":"text","text":text}]
            }));
        }
        rows.splice(2..2, echo);
        rows
    };
    let all = rows("original");
    let work = read_work(&all, false).unwrap();
    assert!(read_work(&rows("changed"), false).is_some_and(|other| other != work));
    assert!(read_work(&rows("[REDACTED]"), false).is_none());
    let mut unmatched = all.clone();
    unmatched.remove(3);
    assert!(read_work(&unmatched, false).is_none());
    let mut later = all.clone();
    later.splice(6..6,all[2..4].iter().cloned());
    assert!(read_work(&later, false).is_none());
    let mut changed = all;
    change(&mut changed[3], |v| v["raw"]["item"]["content"][0]["text"] = json!("edited"));
    assert!(read_work(&changed, false).is_none());
}

#[test]
fn repetition_broken_or_foreign_stream_data_never_proves_identity() {
    for data in [json!("tail of a partial line"), json!(null), json!("[]"), json!("{}\ntruncated")] {
        let mut rows = native_codex("t", "result");
        let mut extra = rows[2].clone();
        extra["payload"]["content"] = data;
        rows.insert(3, extra);
        assert!(read_work(&rows, false).is_none());
    }
}
