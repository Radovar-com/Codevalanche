// N16 (23 Dec 2026): what an agent had written when the app closed stays in its thread, once,
// also when the app starts the agent again, twice, or restarts in between.
include!("support/run_runtime.rs");
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::runtime::{operations, startup_reconciliation::Options};

const TOOL: &str = "missions_external_run_agent_1";

/// A conversation store that keeps one row per message id, as the app's does.
struct Kept {
    owners: Arc<dyn ConversationOwner>,
    rows: Arc<Mutex<Vec<TranscriptWrite>>>,
}
impl ConversationOwner for Kept {
    fn archive_deletions(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        self.owners.archive_deletions(c, s)
    }
    fn read_scope(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.owners.read_scope(c, w, id, key)
    }
    fn resolve(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.owners.resolve(c, w, id, key)
    }
    fn persist(&self, _: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        self.rows.lock().unwrap().push(w.clone());
        Ok(())
    }
    fn recorded_run_replies(&self, _: &AgentContext, _: &RunScope, ids: &[&str]) -> AgentResult<Vec<bool>> {
        let rows = self.rows.lock().unwrap();
        Ok(ids.iter().map(|id| rows.iter().any(|w| w.role == "assistant" && w.run_id == *id)).collect())
    }
}

/// The app closed and opened: a new runtime over the same journal.
fn reopened(rt: Arc<NativeRuntime>, rows: &Arc<Mutex<Vec<TranscriptWrite>>>) -> Arc<NativeRuntime> {
    support::wait_until(|| Arc::strong_count(&rt) == 1);
    let NativeRuntime { store, mut services, clock, .. } = Arc::try_unwrap(rt).ok().expect("fixture has one runtime owner");
    services.conversations = Arc::new(Kept { owners: services.conversations, rows: rows.clone() });
    let rt = NativeRuntime::new(store, services, clock);
    let now = chrono::DateTime::parse_from_rfc3339("2026-10-28T13:05:00.000Z").unwrap().timestamp_millis();
    rt.run_startup_reconciliation("interactive", &Options { now_ms: Some(now), ..Default::default() });
    rt
}

fn payloads(ctx: &AgentContext, run: &str) -> (Value, Value) {
    (json!({"action":"start_run","admissionKey":format!("missions:{run}"),"serverRunId":run,
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}", ctx.projects.storage_root.display()),"conversationId":"conversation_agent"},
        "goal":"Do part 1.","acceptedPrompt":"Do part 1."}),
    json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolCallId":format!("missions_external_{run}"),
        "toolInput":{"prompt":"Do part 1.","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}}))
}

#[test]
fn an_agents_partial_words_stay_in_its_thread_once_whatever_starts_after() {
    let (_temp, rt, ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
    // The agent's run as Missions starts one, cut while it was writing.
    let (start, tool) = payloads(&ctx, "run_agent_1");
    let run = rt.admit(&ctx, &start).unwrap().run_id;
    rt.request_tool(&ctx, &run, &tool).unwrap();
    let requested = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let ids = json!({"toolCallId":TOOL,"capabilityId":"external_agent.run","providerId":"external-agent"});
    let write = |kind: &str, payload: &Value| operations::append_tool(&rt.store, &run, kind, payload, "2026-10-28T13:00:01.000Z",
        requested["operation"]["ownerId"].as_str().unwrap(), requested["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
    write("tool.started", &ids);
    for text in ["I changed the header, ", "now the "] {
        let mut chunk = ids.clone();
        chunk["chunk"] = json!(format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","text":text})));
        write("tool.stdout", &chunk);
    }

    let rows = Arc::new(Mutex::new(vec![]));
    let rt = reopened(rt, &rows);
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "interrupted", "{state}");
    let kept = |rt: &NativeRuntime| rt.state(&ctx, &run).unwrap().try_value().unwrap()["toolCalls"][0]["output"]["assistantMessage"].clone();
    assert_eq!(kept(&rt), "I changed the header, now the ", "the interrupted turn holds what it had written");

    // The app starts it again, then closes and starts it once more.
    let mut rt = rt;
    for next in ["run_agent_2", "run_agent_3"] {
        let (start, tool) = payloads(&ctx, next);
        rt.start_hosted_run(&ctx, &start, &tool).unwrap();
        wait_settled(&rt, &ctx, next);
        let saved: Vec<TranscriptWrite> = rows.lock().unwrap().iter().filter(|w| w.role == "assistant" && w.run_id == run).cloned().collect();
        assert_eq!(saved.len(), 1, "after {next}: once, under its own turn");
        assert_eq!((saved[0].text.as_str(), saved[0].message_id.as_str()), ("I changed the header, now the ", "desktop-run-assistant:run_agent_1"));
        assert_eq!(saved[0].metadata["status"], "interrupted");
        assert_eq!(json!(saved[0].created_at), state["recovery"]["interruptedAt"], "it stays above what came after");
        rt = reopened(rt, &rows);
        assert_eq!(kept(&rt), "I changed the header, now the ", "a restart does not add it again");
    }
}

/// 25 Dec 2026: the app killed in the writes that end an agent's turn. Before the run's own end, the run stood as
/// running, with nobody working on it, for up to 48 hours; before the stored result, a whole answer read as cut.
#[test]
fn an_agents_whole_answer_ends_its_run_after_the_app_is_killed_in_its_last_writes() {
    for (exit, stored, quota, expected) in [
        (Some(0), true, false, "finished"), (Some(0), false, false, "finished"),
        (None, true, false, "running"), (Some(0), true, true, "running"),
        (Some(1), false, false, "interrupted"), (None, false, false, "interrupted"),
    ] {
        let (_temp, rt, ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
        let (start, tool) = payloads(&ctx, "run_agent_1");
        let run = rt.admit(&ctx, &start).unwrap().run_id;
        rt.request_tool(&ctx, &run, &tool).unwrap();
        let requested = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
        let mut payload = json!({"toolCallId":TOOL,"capabilityId":"external_agent.run","providerId":"external-agent"});
        let write = |kind: &str, payload: &Value| operations::append_tool(&rt.store, &run, kind, payload, "2026-10-28T13:00:01.000Z",
            requested["operation"]["ownerId"].as_str().unwrap(), requested["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
        write("tool.started", &payload);
        payload["chunk"] = json!(format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","text":"The whole answer."})));
        write("tool.stdout", &payload);
        payload.as_object_mut().unwrap().remove("chunk");
        if let Some(code) = exit {
            payload["exitCode"] = json!(code);
            write("tool.exited", &payload);
            payload.as_object_mut().unwrap().remove("exitCode");
        }
        payload["output"] = json!({"worktreePath":ctx.projects.storage_root,"exitCode":0,"evidenceCount":0,"assistantMessage":"The whole answer.",
            "diffArtifact":{"artifactId":"diff_external_agent","format":"unified_diff","content":"","unavailable":true}});
        if quota {
            payload["output"]["codevalancheSubscriptionQuota"] = json!({"format":"codevalanche-agent-subscription-quota/v1"});
        }
        if stored {
            write("tool.resolved", &payload);
        }
        let rows = Arc::new(Mutex::new(vec![]));
        let mut rt = reopened(rt, &rows);
        for _ in 0..2 {
            let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
            assert_eq!(state["status"], expected, "exit {exit:?}, stored {stored}, quota {quota}: {state}");
            let ends = rt.store.read_run(&run).unwrap().iter().filter(|e| e["kind"] == "run.finished").count();
            assert_eq!(ends, usize::from(expected == "finished"));
            rt = reopened(rt, &rows);
        }
        if expected == "finished" {
            rt.recover_finished_run_replies_at_startup(&ctx, None);
            let saved: Vec<String> = rows.lock().unwrap().iter().filter(|w| w.role == "assistant" && w.run_id == run).map(|w| w.text.clone()).collect();
            assert_eq!(saved, ["The whole answer."]);
        }
    }
}

/// 25 Dec 2026: the app killed one write earlier, in `tool.exited` itself. The agent's own end of its turn and
/// "nothing left running" are in the journal, so the answer is whole; without either, the turn stays interrupted.
#[test]
fn an_agents_whole_answer_ends_its_run_when_the_app_is_killed_before_its_exit_is_written() {
    let ok = json!({"type":"result","subtype":"success","is_error":false,"result":"The whole answer."});
    let error = json!({"type":"result","subtype":"error","is_error":true,"result":"Usage limit reached."});
    for (native_end, left_running, words_after, expected) in [
        (Some(&ok), Some(0), false, "finished"),
        (Some(&ok), Some(1), false, "interrupted"), (Some(&ok), None, false, "interrupted"),
        (Some(&ok), Some(0), true, "interrupted"),
        (Some(&error), Some(0), false, "interrupted"), (None, Some(0), false, "interrupted"),
    ] {
        let (_temp, rt, ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
        let (start, tool) = payloads(&ctx, "run_agent_1");
        let run = rt.admit(&ctx, &start).unwrap().run_id;
        rt.request_tool(&ctx, &run, &tool).unwrap();
        let requested = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
        let ids = json!({"toolCallId":TOOL,"capabilityId":"external_agent.run","providerId":"external-agent"});
        let write = |kind: &str, fields: Value| {
            let mut payload = ids.clone();
            payload.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            if kind == "evidence.added" {
                return rt.store.append(&run, kind, &payload, "2026-10-28T13:00:01.000Z").unwrap();
            }
            operations::append_tool(&rt.store, &run, kind, &payload, "2026-10-28T13:00:01.000Z",
                requested["operation"]["ownerId"].as_str().unwrap(), requested["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap()
        };
        let words = |text: &str| json!({"chunk":format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","text":text}))});
        write("tool.started", json!({}));
        write("tool.stdout", words("The whole answer."));
        if let Some(end) = native_end {
            write("evidence.added", json!({"kind":"stream_json","content":end.to_string()}));
        }
        if let Some(count) = left_running {
            write("evidence.added", json!({"kind":"harness_background","content":json!({"taskCount":count}).to_string()}));
        }
        if words_after {
            write("tool.stdout", words(" And now"));
        }
        let rows = Arc::new(Mutex::new(vec![]));
        let mut rt = reopened(rt, &rows);
        for _ in 0..2 {
            let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
            assert_eq!(state["status"], expected, "end {native_end:?}, left {left_running:?}, after {words_after}: {state}");
            let kinds: Vec<String> = rt.store.read_run(&run).unwrap().iter().map(|e| e["kind"].as_str().unwrap().to_owned())
                .filter(|kind| matches!(kind.as_str(), "tool.exited" | "tool.resolved" | "run.finished")).collect();
            assert_eq!(kinds, if expected == "finished" { vec!["tool.exited", "tool.resolved", "run.finished"] } else { vec![] });
            rt = reopened(rt, &rows);
        }
        if expected == "finished" {
            rt.recover_finished_run_replies_at_startup(&ctx, None);
            let saved: Vec<String> = rows.lock().unwrap().iter().filter(|w| w.role == "assistant" && w.run_id == run).map(|w| w.text.clone()).collect();
            assert_eq!(saved, ["The whole answer."]);
        }
    }
}
