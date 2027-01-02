//! Whether a finished turn only answered in words.
use super::recovery::AGENT_PLAN;
use super::transitions::text;
use super::*;
use crate::kernel::EventKind;
use codevalanche_codex_adapter::SUBAGENT_THREAD_EVENT;

/// True only on proof from the turn's own journal: Claude or Codex sent an
/// answer, and nothing else it reported could have touched a file. Anything
/// unknown, cut short or unreadable counts as work.
pub(crate) fn only_answered(events: &[Value]) -> bool {
    let mut answered = false;
    in_words(events, &mut answered) && answered
}

/// Whether a turn still running has done more than speak.
pub(crate) fn has_worked(events: &[Value]) -> bool {
    !in_words(events, &mut false)
}

/// Whether the turn ran a command that may have changed files. No tool names
/// those files, so without a snapshot nothing else says they cannot be undone.
pub(crate) fn ran_command(events: &[Value]) -> bool {
    crate::steps::fold_run_steps(events).is_ok_and(|steps| {
        steps["steps"].as_array().into_iter().flatten()
            .any(|step| step["kind"] == "command" && !only_reads(text(&step["label"])))
    })
}

/// Whether the turn, or an agent it started, wrote a file or ran a command that may have.
pub(crate) fn may_have_changed_files(events: &[Value]) -> bool {
    use crate::steps::{fold_run_steps, fold_subagent_summaries, fold_subagent_transcript};
    let changed = |fold: &Value| {
        let steps = fold["steps"].as_array().map_or(&[][..], Vec::as_slice);
        // Of a very long turn only the newest steps are kept: the others count as work.
        fold["totalStepCount"].as_u64().is_some_and(|all| all > steps.len() as u64)
            || steps.iter().any(|step| match text(&step["kind"]) {
                "file_edit" => step["status"] != "failed",
                "command" => !only_reads(text(&step["label"])),
                _ => false,
            })
    };
    fold_run_steps(events).is_ok_and(|run| changed(&run))
        || fold_subagent_summaries(events).is_ok_and(|children| children.iter().any(|child| {
            fold_subagent_transcript(events, text(&child["childId"])).is_ok_and(|own| own.is_some_and(|own| changed(&own["steps"])))
        }))
}

/// True only when everything the turn did is on record and all of it only looked:
/// a shared folder is then nothing to tell the person about. A tool whose work is
/// not known (a connector's, a new one), a record cut short, a turn or a helper with
/// nothing on record and work left running count as a change.
pub(crate) fn changed_nothing(events: &[Value]) -> bool {
    use crate::steps::{fold_run_steps, fold_subagent_summaries, fold_subagent_transcript};
    let looked = |fold: &Value| {
        let steps = fold["steps"].as_array().map_or(&[][..], Vec::as_slice);
        fold["totalStepCount"].as_u64().is_none_or(|all| all <= steps.len() as u64)
            && !steps.is_empty()
            && steps.iter().all(|step| match text(&step["kind"]) {
                "file_read" | "search" | "web" | "question" | "approval" | "subagent" => true,
                "file_edit" => step["status"] == "failed",
                "command" => only_reads(text(&step["label"])),
                _ => false,
            })
    };
    let left_running = events.iter().any(|event| {
        let payload = &event["payload"];
        payload["kind"] == "harness_background"
            && !serde_json::from_str::<Value>(text(&payload["content"])).is_ok_and(|background| background["taskCount"] == 0)
    });
    !left_running && fold_run_steps(events).is_ok_and(|run| {
        let helpers = run["steps"].as_array().into_iter().flatten().filter(|step| step["kind"] == "subagent").count();
        looked(&run) && fold_subagent_summaries(events).is_ok_and(|children| children.len() >= helpers && children.iter().all(|child| {
            fold_subagent_transcript(events, text(&child["childId"])).is_ok_and(|own| own.is_some_and(|own| looked(&own["steps"])))
        }))
    })
}

/// A command made only of programs that look at files, with nothing sent to one.
fn only_reads(command: &str) -> bool {
    const LOOKS: [&str; 16] = ["cat", "cd", "dir", "get-childitem", "get-content", "grep", "head", "ls", "pwd", "rg", "select-string", "stat", "tail", "type", "wc", "which"];
    const GIT_LOOKS: [&str; 5] = ["diff", "log", "rev-parse", "show", "status"];
    !command.contains(['>', '`', '$', '\n', '…']) && command.split(['&', '|', ';']).filter(|part| !part.trim().is_empty()).all(|part| {
        let mut words = part.split_whitespace();
        let program = words.next().unwrap_or_default().to_lowercase();
        LOOKS.contains(&program.as_str())
            || (program == "git" && words.next().is_some_and(|verb| GIT_LOOKS.contains(&verb)) && !part.contains("--output"))
            || (program == "sed" && prints_lines(words.clone()))
            || (program == "find" && !words.any(|word| ["-exec", "-ok", "-delete", "-fprint", "-fls"].iter().any(|act| word.contains(act))))
    })
}

/// `sed -n '1,200p' file`, the way Codex reads a file: line numbers and nothing else.
fn prints_lines<'a>(mut words: impl Iterator<Item = &'a str>) -> bool {
    words.next() == Some("-n")
        && words.next().and_then(|script| script.trim_matches(['\'', '"']).strip_suffix('p'))
            .is_some_and(|lines| !lines.is_empty() && lines.chars().all(|c| c.is_ascii_digit() || c == ','))
        && words.all(|word| !word.starts_with('-'))
}

fn in_words(events: &[Value], answered: &mut bool) -> bool {
    for event in events {
        let payload = &event["payload"];
        let quiet = match EventKind::of(event) {
            Some(EventKind::ToolRequested) => {
                payload["capabilityId"] == "external_agent.run" && payload["providerId"] == "external-agent"
            }
            Some(EventKind::ApprovalRequested | EventKind::ExternalDiffDecisionRequested) => false,
            Some(EventKind::ToolStdout) => text(&payload["chunk"]).lines().all(idle_plan),
            Some(EventKind::EvidenceAdded) => match text(&payload["kind"]) {
                "stream_json" => serde_json::from_str::<Value>(text(&payload["content"]))
                    .is_ok_and(|frame| words_only(&frame, answered)),
                // Work the agent left running can still write after its answer.
                "harness_background" => serde_json::from_str::<Value>(text(&payload["content"]))
                    .is_ok_and(|background| background["taskCount"] == 0),
                _ => true,
            },
            _ => true,
        };
        if !quiet {
            return false;
        }
    }
    true
}

/// A plan line whose current activity is not a tool.
fn idle_plan(line: &str) -> bool {
    if !line.contains(AGENT_PLAN) {
        return true;
    }
    serde_json::from_str::<Value>(line).is_ok_and(|plan| {
        plan["activity"].is_null() || matches!(text(&plan["activity"]["kind"]), "thinking" | "compact")
    })
}

fn words_only(frame: &Value, answered: &mut bool) -> bool {
    // Codex frames keep the native event under `raw`; Claude's are the event.
    let event = frame.get("raw").unwrap_or(frame);
    if event["format"] == SUBAGENT_THREAD_EVENT || !event["parent_tool_use_id"].is_null() {
        return false;
    }
    match text(&event["type"]) {
        "item/started" | "item/updated" | "item/completed" => match text(&event["item"]["type"]) {
            "agentMessage" => {
                *answered = true;
                true
            }
            "userMessage" | "reasoning" | "plan" | "contextCompaction" => true,
            _ => false,
        },
        "assistant" => event["message"]["content"].as_array().is_some_and(|blocks| {
            blocks.iter().all(|block| match text(&block["type"]) {
                "text" => {
                    *answered = true;
                    true
                }
                "thinking" | "redacted_thinking" => true,
                _ => false,
            })
        }),
        "user" => event["message"]["content"].as_array().is_none_or(|blocks| {
            blocks.iter().all(|block| matches!(text(&block["type"]), "text" | "image" | "document"))
        }),
        "stream_event" => {
            let block = &event["event"]["content_block"];
            block.is_null() || matches!(text(&block["type"]), "text" | "thinking" | "redacted_thinking")
        }
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, payload: Value) -> Value {
        json!({"kind": kind, "payload": payload})
    }
    fn native(frame: Value) -> Value {
        event("evidence.added", json!({"kind":"stream_json","content":frame.to_string()}))
    }
    fn turn(frames: Vec<Value>) -> Vec<Value> {
        let mut events = vec![event("tool.requested", json!({"capabilityId":"external_agent.run","providerId":"external-agent"}))];
        events.extend(frames);
        events
    }
    fn claude(block: Value) -> Value {
        native(json!({"type":"assistant","parent_tool_use_id":null,"message":{"content":[block]}}))
    }
    fn codex(item: &str) -> Value {
        native(json!({"harnessId":"codex","raw":{"type":"item/completed","item":{"type":item}}}))
    }
    fn plan(activity: Value) -> Value {
        event("tool.stdout", json!({"chunk":json!({"format":AGENT_PLAN,"activity":activity}).to_string()}))
    }

    #[test]
    fn an_answer_in_words_is_proven_for_claude_and_codex() {
        let answer = claude(json!({"type":"text","text":"Hello"}));
        assert!(only_answered(&turn(vec![claude(json!({"type":"thinking"})), plan(json!({"kind":"thinking"})), answer])));
        assert!(only_answered(&turn(vec![codex("userMessage"), codex("reasoning"), codex("agentMessage")])));
    }

    #[test]
    fn anything_that_could_write_or_cannot_be_read_counts_as_work() {
        let answer = || vec![claude(json!({"type":"text","text":"Done"})), codex("agentMessage")];
        for work in [
            claude(json!({"type":"tool_use","name":"Write"})),
            claude(json!({"type":"server_tool_use"})),
            native(json!({"type":"assistant","parent_tool_use_id":"task_1","message":{"content":[{"type":"text"}]}})),
            native(json!({"type":"user","message":{"content":[{"type":"tool_result"}]}})),
            native(json!({"type":"stream_event","event":{"content_block":{"type":"tool_use"}}})),
            native(json!({"format":SUBAGENT_THREAD_EVENT})),
            codex("commandExecution"),
            codex("dynamicToolCall"),
            codex("collabAgentToolCall"),
            plan(json!({"kind":"edit","target":"a.txt"})),
            event("evidence.added", json!({"kind":"stream_json","content":"{\"type\":\"assist"})),
            event("evidence.added", json!({"kind":"harness_background","content":"{\"taskCount\":1}"})),
            event("approval.requested", json!({})),
            event("tool.requested", json!({"capabilityId":"workspace.write"})),
        ] {
            let mut frames = answer();
            frames.push(work.clone());
            assert!(!only_answered(&turn(frames)), "{work}");
        }
        // A turn that has only started, or only spoken, has not worked yet.
        assert!(!has_worked(&turn(vec![])) && !has_worked(&turn(vec![codex("agentMessage")])));
        assert!(has_worked(&turn(vec![codex("fileChange")])));
        // No answer on record proves nothing.
        assert!(!only_answered(&turn(vec![plan(Value::Null)])));
    }

    #[test]
    fn a_command_counts_unless_it_only_looks() {
        for look in ["ls -la", "git status", "git diff --stat | head -5", "cd src && rg needle", "Get-Content a.txt",
            "sed -n '1,200p' a.txt", "sed -n 5p a.txt | head", "find . -name '*.rs' -type f"] {
            assert!(only_reads(look), "{look}");
        }
        for change in ["node change.mjs", "ls > list.txt", "git checkout .", "cat a && rm a", "ls $(rm a)", "git", "git diff --output=a", "python x.py",
            "sed -i s/a/b/ a.txt", "sed -n -i 1,5p a.txt", "sed -n 1,5p -i a.txt", "sed -n '1w b.txt' a.txt", "sed 5p a.txt", "sed -n p a.txt",
            "find . -delete", "find . -name a -exec rm {} +", "find . -fprintf b.txt x"] {
            assert!(!only_reads(change), "{change}");
        }
    }

    #[test]
    fn a_file_counts_as_changed_when_the_agent_or_one_it_started_wrote_it() {
        let write = |parent: Value| native(json!({"type":"assistant","parent_tool_use_id":parent,"message":{"content":[
            {"type":"tool_use","id":"w1","name":"Write","input":{"file_path":"a.txt","content":"a"}}]}}));
        let result = |failed: bool| native(json!({"type":"user","parent_tool_use_id":null,"message":{"content":[
            {"type":"tool_result","tool_use_id":"w1","is_error":failed,"content":"-"}]}}));
        let looked = std::cell::Cell::new(false);
        let changed = |frames: Vec<Value>| {
            let mut events = turn(frames);
            for (seq, event) in events.iter_mut().enumerate() {
                event["runId"] = json!("run_1");
                event["seq"] = json!(seq + 1);
                event["ts"] = json!(format!("2026-12-24T06:{:02}:{:02}.000Z", seq / 60, seq % 60));
                event["payload"]["toolCallId"] = json!("external_1");
            }
            assert!(!(changed_nothing(&events) && may_have_changed_files(&events)));
            looked.set(changed_nothing(&events));
            may_have_changed_files(&events)
        };
        let read = |n: usize| claude(json!({"type":"tool_use","id":format!("r{n}"),"name":"Read","input":{"file_path":format!("{n}.txt")}}));
        assert!(!changed((0..50).map(read).collect()));
        assert!(looked.get(), "a turn that only read files has no shared-folder note");
        assert!(!changed(vec![]) && !looked.get(), "an empty record proves nothing");
        let tool = |name: &str, input: Value| claude(json!({"type":"tool_use","id":"t1","name":name,"input":input}));
        assert!(!changed(vec![tool("Bash", json!({"command":"git status"}))]) && looked.get());
        assert!(!changed(vec![tool("mcp__files__put", json!({}))]) && !looked.get(), "a connector's work is not known");
        assert!(changed(vec![tool("Bash", json!({"command":"npm run build"}))]) && !looked.get());
        assert!(changed(std::iter::once(write(Value::Null)).chain((0..400).map(read)).collect()), "an early write of a long turn");
        let task = claude(json!({"type":"tool_use","id":"task_1","name":"Task","input":{"description":"Write","prompt":"Write a.txt"}}));
        assert!(changed(vec![write(Value::Null)]));
        assert!(changed(vec![write(Value::Null), result(false)]));
        assert!(!changed(vec![write(Value::Null), result(true)]), "a refused write");
        assert!(changed(vec![task.clone(), write(json!("task_1"))]));
        assert!(!changed(vec![task, claude(json!({"type":"text","text":"Done"}))]) && !looked.get(), "a helper with nothing on record");
        let background = |count: usize| event("evidence.added", json!({"kind":"harness_background","content":json!({"taskCount":count}).to_string()}));
        assert!(!changed(vec![read(1), background(0)]) && looked.get());
        assert!(!changed(vec![read(1), background(1)]) && !looked.get(), "work left running can still write");
        assert!(changed(vec![native(codevalanche_codex_adapter::project_semantic("codex", &json!({"type":"item/completed","item":{
            "id":"i1","type":"fileChange","status":"completed","changes":[{"path":"a.txt","kind":{"type":"add"}}]}})))]));
    }
}
