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
