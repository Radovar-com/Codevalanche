//! Bug 7 (5 Dec 2026, 1.1.78.2): one oversized evidence frame (five Annotate
//! pictures replayed by Claude Code) was refused by the journal and failed the
//! run. The store now fits every harness's oversized evidence before the writer.
use super::*;

fn open_store() -> (tempfile::TempDir, std::sync::Arc<RuntimeStore>) {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned temporary directory");
    let tmp = tempfile::tempdir_in(base).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: tmp.path().join("journal"),
        owner_id: "evidence-fit-fixture".into(),
        external_key: None,
        created_at: "2026-12-05T10:33:37.000Z".into(),
    })
    .unwrap();
    (tmp, store)
}

/// `run.started`, then the external agent's tool, as a harness run begins.
fn start(store: &RuntimeStore, run: &str, now: &str) -> Value {
    store.append(run, "run.started", &json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}), now).unwrap();
    let tool = json!({"toolCallId":"agent","capabilityId":"external_agent.run","providerId":"external-agent"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"five annotations","selectedModelId":"synthetic"});
    request["cancelPolicy"] = json!("reversible");
    store.append(run, "tool.requested", &request, now).unwrap();
    store.append(run, "tool.started", &tool, now).unwrap();
    tool
}

fn semantic(harness: &str, raw: Value) -> String {
    json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":harness,"eventType":"tool/output","raw":raw}).to_string()
}

#[test]
fn a_three_mib_frame_from_every_harness_is_recorded_fitted_and_the_run_continues() {
    let (_tmp, store) = open_store();
    let now = "2026-12-05T10:33:40.000Z";
    let output = format!("FIRST LINE\n{}\nLAST LINE", "src/a.tsx:12: \"calc\" ăîș\n".repeat(3 * 1024 * 1024 / 24));
    let picture = "A".repeat(3 * 1024 * 1024);
    let mut frames: Vec<(String, String)> = vec![(
        "claude".into(),
        json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":"aici nu trebuie caps"},
            {"type":"image","source":{"type":"base64","media_type":"image/png","data":picture}}]}})
        .to_string(),
    )];
    frames.push(("codex".into(), semantic("codex", json!({"item":{"type":"commandExecution","command":"rg","aggregatedOutput":output}}))));
    for harness in ["opencode", "pi", "zcode", "acp", "muse", "gemini", "deepseek"] {
        frames.push((harness.into(), semantic(harness, json!({"type":"tool_result","output":output}))));
    }
    for (i, (harness, content)) in frames.iter().enumerate() {
        let run = format!("run_fit{i}");
        let mut payload = start(&store, &run, now);
        payload["kind"] = json!("stream_json");
        payload["content"] = json!(content);
        store
            .append(&run, "evidence.added", &payload, now)
            .unwrap_or_else(|e| panic!("{harness}: an oversized frame must not fail the run: {}", e.code));
        let after = store.append(&run, "run.checkpointed", &json!({"continued":true}), now).unwrap();
        assert_eq!(after["seq"], 5, "{harness}: the run goes on after the fitted frame");
        let events = store.read_run(&run).unwrap();
        let recorded = events.iter().find(|e| e["kind"] == "evidence.added").expect("recorded");
        let text = recorded["payload"]["content"].as_str().unwrap();
        assert!(text.len() < 1024 * 1024, "{harness}: fitted under the journal limit");
        let frame: Value = serde_json::from_str(text).unwrap_or_else(|_| panic!("{harness}: still a JSON frame"));
        if harness == "claude" {
            assert_eq!(frame["message"]["content"][0]["text"], "aici nu trebuie caps");
            assert!(frame["message"]["content"][1]["source"]["data"].as_str().unwrap().starts_with("[picture left out of the record"));
        } else {
            assert_eq!(frame["harnessId"], harness.as_str());
            assert!(text.contains("FIRST LINE") && text.contains("LAST LINE") && text.contains("left out of the record"), "{harness}");
        }
    }
}

#[test]
fn a_frame_the_journal_already_takes_is_recorded_byte_for_byte() {
    let (_tmp, store) = open_store();
    let now = "2026-12-05T10:33:40.000Z";
    let tool = start(&store, "run_keep", now);
    // A small frame, and a Codex answer of 1.5 MiB the journal accepts (its 2 MiB answer rule).
    let small = semantic("pi", json!({"type":"tool_result","output":"x".repeat(200_000)}));
    let answer = json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":"item/completed",
        "raw":{"item":{"type":"agentMessage","text":"y".repeat(1_500_000)}}}).to_string();
    for content in [small, answer] {
        let mut payload = tool.clone();
        payload["kind"] = json!("stream_json");
        payload["content"] = json!(content);
        store.append("run_keep", "evidence.added", &payload, now).unwrap();
        let events = store.read_run("run_keep").unwrap();
        assert_eq!(events.last().unwrap()["payload"]["content"], payload["content"]);
    }
}
