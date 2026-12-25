//! What is kept of an ended run answers exactly as a read of its events would.
//! Every answer is compared as text with one worked out with no memory at all.
use super::*;
use crate::{
    journal_compaction::CompactionOptions,
    runtime::{
        accepted_material::input_digest,
        operations::append_tool,
        plan_stores::{
            handoff_history::{read, HistoryIdentity},
            handoff_sources::RunLog,
            handoff_steer::SteerReceipts,
            handoff_window::WindowSources,
        },
    },
    AgentResult, JournalConfig,
};
use codevalanche_agent_control::steer::{body_hash, intent_key};
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    path::{Path, PathBuf},
    sync::Barrier,
};

const WS: &str = "ws_1";
const ROOT: &str = "local:/work/app";
const USER: &str = "local-user";
const TENANT: &str = "local-dev";
const NOW: &str = "2026-12-20T10:00:00.000Z";

fn owned_folder() -> tempfile::TempDir {
    let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned temporary directory");
    tempfile::tempdir_in(base).unwrap()
}
fn row(role: &str, run: &str, conversation: &str) -> Value {
    json!({"id":format!("desktop-run-{role}:{run}"),"conversationId":conversation,"role":role,"title":"","body":format!("Answer of {run}"),
        "createdAt":"2026-10-29T10:00:00.000Z","runId":run,
        "runtimeProvenance":{"v":1,"kind":"codevalanche_desktop_agent_run","runId":run,"role":role}})
}
fn rows(runs: &[&str], conversation: &str) -> Vec<Value> {
    runs.iter().flat_map(|run| [row("user", run, conversation), row("assistant", run, conversation)]).collect()
}

/// One question to the reader; the fields a test changes.
#[derive(Clone)]
struct Ask {
    workspace: &'static str,
    conversation: &'static str,
    actor: &'static str,
    tenant: &'static str,
    user: &'static str,
    root: &'static str,
    harness: &'static str,
    connection: &'static str,
    model: &'static str,
    verified: bool,
}
const ASK: Ask = Ask {
    workspace: WS,
    conversation: "conv_1",
    actor: USER,
    tenant: TENANT,
    user: USER,
    root: ROOT,
    harness: "codex",
    connection: "conn_codex",
    model: "codex:gpt-5",
    verified: true,
};
fn answer(ask: &Ask, sources: &dyn HandoffSources, steer: Option<&dyn SteerReceipts>) -> AgentResult<String> {
    let identity = HistoryIdentity {
        workspace_id: ask.workspace.into(),
        conversation_id: ask.conversation.into(),
        workspace_root_ref: ask.root.into(),
        actor_id: ask.actor.into(),
        current_run_id: None,
        tenant_id: ask.tenant.into(),
        user_id: ask.user.into(),
    };
    let destination = json!({"harnessId":ask.harness,"connectionId":ask.connection,"driverId":"codex"});
    let input = HistoryInputs {
        identity: &identity,
        destination: &destination,
        selected_model_id: ask.model,
        verify_manifest: &|_| ask.verified,
        steer,
        window: &WindowSources::default(),
    };
    read(&input, sources).map(|history| history.map_or_else(|| "null".into(), |history| history.to_string()))
}

/// Hand-built journals; `memory: None` is the reader as it was before.
struct Fake {
    memory: Option<HandoffFacts>,
    epoch: u64,
    clean: bool,
    /// What the journal says a run's event count is, when not what it reads.
    counted: Option<u64>,
    rows: Vec<Value>,
    runs: HashMap<String, Vec<Value>>,
    root: PathBuf,
    reads: Cell<usize>,
}
impl Fake {
    fn new(runs: Vec<(&str, Vec<Value>)>) -> Self {
        let names = runs.iter().map(|(run, _)| *run).collect::<Vec<_>>();
        Self {
            memory: Some(HandoffFacts::default()),
            epoch: 0,
            clean: true,
            counted: None,
            rows: rows(&names, "conv_1"),
            runs: runs.iter().map(|(run, events)| ((*run).to_owned(), events.clone())).collect(),
            root: PathBuf::from("/nonexistent-journal-root"),
            reads: Cell::new(0),
        }
    }
    fn used(&self) -> HandoffFactsUse {
        self.memory.as_ref().unwrap().in_use().unwrap()
    }
    /// The answer, how many runs it read, and that no memory answers the same.
    fn ask_with(&self, ask: &Ask, steer: Option<&dyn SteerReceipts>) -> (String, usize) {
        let before = self.reads.get();
        let given = answer(ask, self, steer).unwrap();
        let reads = self.reads.get() - before;
        let bare = Self { memory: None, rows: self.rows.clone(), runs: self.runs.clone(), root: self.root.clone(), reads: Cell::new(0), ..*self };
        assert_eq!(given, answer(ask, &bare, steer).unwrap());
        (given, reads)
    }
    fn ask(&self, ask: &Ask) -> (String, usize) {
        self.ask_with(ask, None)
    }
}
impl HandoffSources for Fake {
    fn conversation(&self) -> AgentResult<Option<Value>> {
        Ok(Some(json!({"id":"conv_1"})))
    }
    fn messages(&self) -> AgentResult<Vec<Value>> {
        Ok(self.rows.clone())
    }
    fn run_log(&self, run_id: &str) -> AgentResult<RunLog> {
        self.reads.set(self.reads.get() + 1);
        Ok(match self.runs.get(run_id) {
            None => RunLog::Missing,
            Some(_) if !self.clean => RunLog::Unverified { has_events: true },
            Some(events) => RunLog::Clean(events.clone()),
        })
    }
    fn journal_root(&self) -> Option<PathBuf> {
        Some(self.root.clone())
    }
    fn handoff_facts(&self) -> Option<&HandoffFacts> {
        self.memory.as_ref()
    }
    fn run_version(&self, run_id: &str) -> Option<RunVersion> {
        let events = self.runs.get(run_id).filter(|_| self.clean)?.len() as u64;
        Some(RunVersion { events: self.counted.unwrap_or(events), epoch: self.epoch })
    }
}

fn event(run: &str, seq: u64, kind: &str, payload: Value) -> Value {
    json!({"v":1,"runId":run,"seq":seq,"ts":format!("2026-10-29T10:00:{seq:02}.000Z"),"kind":kind,"payloadV":1,"payload":payload})
}
fn tool(extra: Value) -> Value {
    let mut payload = json!({"toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent"});
    payload.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    payload
}
fn started(conversation: &str, prompt: &str) -> Value {
    json!({"correlationId":"c","parentRunId":null,"actor":{"id":USER,"kind":"local_user"},
        "workspace":{"id":WS,"rootRef":ROOT,"conversationId":conversation},"goal":prompt,
        "engine":{"modelChoice":{"harnessId":"codex","connectionId":"conn_codex","driverId":"codex","modelId":"gpt-5"}},
        "permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null,"retryOfRunId":null})
}
/// A finished Codex run that reported its window; `evidence` came during it.
fn ended(run: &str, conversation: &str, input: Value, evidence: &[String]) -> Vec<Value> {
    let output = json!({
        "codex":{"format":"codevalanche.codex_cli.run_telemetry.v1","threadId":"thr_1","contextWindow":{"threadId":"thr_1","status":"exact",
            "source":"thread_token_usage_last","selectedModelId":"codex:gpt-5","connectionId":"conn_codex","modelContextWindowTokens":123_456,"activeContextTokens":1_000}},
        "diffArtifact":{"content":"diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n"}
    });
    let mut kinds =
        vec![("run.started", started(conversation, "Fix it")), ("tool.requested", tool(json!({"input":input,"cancelPolicy":"boundary_only"})))];
    kinds.extend(evidence.iter().map(|content| ("evidence.added", tool(json!({"kind":"artifact","content":content})))));
    kinds.push(("tool.resolved", tool(json!({"output":output}))));
    kinds.push(("run.finished", json!({"reason":"completed"})));
    kinds.into_iter().zip(1..).map(|((kind, payload), seq)| event(run, seq, kind, payload)).collect()
}
fn plain(run: &str) -> Vec<Value> {
    let prompt = format!("Prompt of {run}");
    ended(run, "conv_1", json!({"displayPrompt":prompt,"prompt":prompt}), &[])
}

/// Red without the memory: the second Send read both runs again.
#[test]
fn the_second_read_reads_no_ended_run_and_answers_the_same() {
    let source = Fake::new(vec![("run_1", plain("run_1")), ("run_2", plain("run_2"))]);
    let first = source.ask(&ASK);
    assert_eq!(first.1, 2);
    let history = serde_json::from_str::<Value>(&first.0).unwrap();
    assert_eq!(history["messages"].as_array().unwrap().len(), 4);
    assert_eq!(history["messages"][1]["changedPaths"], json!(["src/a.ts"]));
    assert_eq!(history["nativeWindows"].as_array().unwrap().len(), 2, "the window facts are under test too");
    for _ in 0..2 {
        assert_eq!(source.ask(&ASK), (first.0.clone(), 0));
    }
    assert_eq!(source.used().answered, 4);
}

#[test]
fn a_run_still_going_is_read_each_time_until_it_ends() {
    let whole = plain("run_1");
    let mut source = Fake::new(vec![("run_0", plain("run_0")), ("run_1", whole[..2].to_vec())]);
    assert_eq!(source.ask(&ASK).1, 2);
    assert_eq!(source.ask(&ASK).1, 1, "only the run still going");
    assert_eq!(source.used().runs, 1);
    source.runs.insert("run_1".into(), whole);
    assert_eq!(source.ask(&ASK).1, 1);
    assert_eq!(source.ask(&ASK).1, 0);
}

/// Facts are kept and answered only under the event count they were read at.
#[test]
fn a_run_with_another_event_count_is_read_again() {
    let whole = plain("run_1");
    let mut source = Fake::new(vec![("run_1", whole.clone())]);
    // The journal names another count than the events just read: not kept.
    source.counted = Some(whole.len() as u64 + 1);
    assert_eq!(source.ask(&ASK).1, 1);
    assert_eq!(source.used().runs, 0);
    source.counted = None;
    let first = source.ask(&ASK).0;
    assert_eq!(source.ask(&ASK), (first.clone(), 0));
    let evidence = ["one more".to_owned()];
    let longer = ended("run_1", "conv_1", json!({"prompt":"Another prompt"}), &evidence);
    assert_eq!(longer.len(), whole.len() + 1);
    source.runs.insert("run_1".into(), longer);
    let (changed, reads) = source.ask(&ASK);
    assert_ne!(changed, first);
    assert_eq!(reads, 1);
    assert_eq!(source.ask(&ASK), (changed, 0));
}

/// The same run asked about under another name is another question.
#[test]
fn another_identity_never_gets_the_first_ones_facts() {
    let source = Fake::new(vec![("run_1", plain("run_1"))]);
    let mine = source.ask(&ASK).0;
    let others = [
        Ask { actor: "someone-else", ..ASK },
        Ask { tenant: "another-tenant", ..ASK },
        Ask { user: "someone-else", ..ASK },
        Ask { root: "local:/other", ..ASK },
        Ask { workspace: "ws_2", ..ASK },
    ];
    for other in &others {
        assert_eq!(source.ask(other).1, 1);
    }
    assert_ne!(source.ask(&others[0]).0, mine);
    assert_eq!(source.ask(&ASK), (mine, 0));
}

/// A stale row can name another conversation's run. That run stays out, and
/// its own conversation still gets it.
#[test]
fn two_conversations_with_the_same_run_id_keep_their_own_answers() {
    let mut source = Fake::new(vec![("run_1", plain("run_1"))]);
    let owner = source.ask(&ASK).0;
    source.rows = rows(&["run_1"], "conv_2");
    let other = Ask { conversation: "conv_2", ..ASK };
    for _ in 0..2 {
        let (stranger, reads) = source.ask(&other);
        assert_eq!(serde_json::from_str::<Value>(&stranger).unwrap()["messages"], json!([]));
        assert_eq!(reads, 1);
    }
    source.rows = rows(&["run_1"], "conv_1");
    assert_eq!(source.ask(&ASK), (owner, 0));
}

/// A window answer holds for the model and the route it was asked for.
#[test]
fn another_model_or_route_gets_its_own_window() {
    let source = Fake::new(vec![("run_1", plain("run_1"))]);
    let window = |text: &str| serde_json::from_str::<Value>(text).unwrap()["nativeWindows"].clone();
    let first = source.ask(&ASK).0;
    assert_eq!(window(&first)[0]["windowTokens"], 123_456);
    let other_model = Ask { model: "codex:gpt-6.2-sol", ..ASK };
    let (switched, reads) = source.ask(&other_model);
    assert_eq!((window(&switched)[0]["windowTokens"].clone(), reads), (Value::Null, 1));
    // Back and forth costs nothing more.
    assert_eq!(source.ask(&ASK), (first, 0));
    assert_eq!(source.ask(&other_model), (switched, 0));
    // No window of this run is asked for on another route.
    for route in [Ask { connection: "conn_other", ..ASK }, Ask { harness: "claude-code", ..ASK }] {
        let (elsewhere, reads) = source.ask(&route);
        assert_eq!((window(&elsewhere), reads), (json!([]), 0));
    }
    // Many models: never more than the bound, still the right answers.
    for model in ["codex:a", "codex:b", "codex:c", "codex:d", "codex:e", "codex:gpt-5"] {
        source.ask(&Ask { model, ..ASK });
    }
    let kept = source.memory.as_ref().unwrap().kept.lock().unwrap();
    assert!(kept.runs.values().all(|entry| entry.facts.windows.len() <= MAX_WINDOWS));
}

struct Receipt(Value);
impl SteerReceipts for Receipt {
    fn list_accepted(&self, _scope: &Value, _after: Option<&str>) -> AgentResult<(Vec<Value>, Option<String>)> {
        Ok((vec![self.0.clone()], None))
    }
}

/// The proof of a steered message is collected only once the receipts exist:
/// what was kept before they did must not answer after.
#[test]
fn the_steer_folder_appearing_reads_the_run_again() {
    let folder = owned_folder();
    let scope = json!({"tenantId":TENANT,"userId":USER,"workspaceId":WS,"conversationId":"conv_1","runId":"run_1","intentId":"i1"});
    let receipt = json!({"format":"codevalanche.steer_receipt.v1","scope":scope,"key":intent_key(&scope),"bodySha256":body_hash("go left"),
        "message":"go left","materials":[],"phase":"accepted","native":{"harnessId":"codex","acceptedAt":"2026-10-29T10:00:01.000Z"}});
    let proven = "c".repeat(64);
    let frame = json!({"format":STEER_DELIVERED_FORMAT,"source":"codex_cli","runId":"run_1","messageId":"i1",
        "provenance":{"scope":scope,"intentKey":receipt["key"],"bodySha256":receipt["bodySha256"],"nativeSessionKey":proven}});
    let evidence = ["a long answer of the run".to_owned(), frame.to_string(), json!({"format":"another"}).to_string()];
    let mut source = Fake::new(vec![("run_1", ended("run_1", "conv_1", json!({"prompt":"Fix it"}), &evidence))]);
    source.root = folder.path().to_owned();
    let receipts = Receipt(receipt);
    let without = source.ask_with(&ASK, Some(&receipts)).0;
    assert!(!without.contains("go left"));
    std::fs::create_dir(folder.path().join("steer-receipts-v1")).unwrap();
    let (with, reads) = source.ask_with(&ASK, Some(&receipts));
    assert_eq!(reads, 1);
    let steered = serde_json::from_str::<Value>(&with).unwrap()["messages"][2].clone();
    assert_eq!((steered["body"].as_str(), steered["nativeSessionKey"].as_str()), (Some("go left"), Some(proven.as_str())));
    assert_eq!(source.ask_with(&ASK, Some(&receipts)), (with, 0));
    // Only the proof is kept of the run's artifacts.
    let kept = source.memory.as_ref().unwrap().kept.lock().unwrap();
    assert!(kept.runs.values().any(|entry| entry.facts.meta.native_steer_evidence == [frame.to_string()]));
    assert!(kept.runs.values().all(|entry| entry.facts.meta.native_steer_evidence.len() <= 1));
}

/// A message the agent gave back unread is in the queue, not in what the agent
/// was told, and it stays so when the run answers from memory.
#[test]
fn a_message_given_back_unread_stays_out_when_nothing_is_read_again() {
    let folder = owned_folder();
    std::fs::create_dir(folder.path().join("steer-receipts-v1")).unwrap();
    let scope = json!({"tenantId":TENANT,"userId":USER,"workspaceId":WS,"conversationId":"conv_1","runId":"run_1","intentId":"i1"});
    let receipts = Receipt(json!({"format":"codevalanche.steer_receipt.v1","scope":scope,"key":intent_key(&scope),"bodySha256":body_hash("go left"),
        "message":"go left","materials":[],"phase":"accepted","native":{"harnessId":"codex","acceptedAt":"2026-10-29T10:00:01.000Z"}}));
    let frame = json!({"format":STEER_WITHDRAWN_FORMAT,"runId":"run_1","messageId":"i1"}).to_string();
    let mut source = Fake::new(vec![("run_1", ended("run_1", "conv_1", json!({"prompt":"Fix it"}), &[frame]))]);
    source.root = folder.path().to_owned();
    let (first, reads) = source.ask_with(&ASK, Some(&receipts));
    assert_eq!((first.contains("go left"), reads), (false, 1));
    assert_eq!(source.ask_with(&ASK, Some(&receipts)), (first, 0));
}

/// A run whose one attachment was delivered, as the journal records it.
fn with_attachment(run: &str) -> Vec<Value> {
    let input = json!({"prompt":"Look","attachmentBatchId":"b1","attachmentIds":["a1"]});
    let sha = |text: &str| format!("{:x}", Sha256::digest(text));
    let scope = json!({"tenantId":TENANT,"userId":USER,"workspaceId":WS,"conversationId":"conv_1","runId":run,"messageId":"tool_1",
        "batchId":"b1","driverId":"codex","modelId":"gpt-5","connectionId":"conn_codex","harnessId":"codex","harnessConnectionId":null});
    let mut snapshot = json!({"format":"codevalanche.accepted_attachments.v1","scope":scope,
        "attachments":[{"id":"a1","batchId":"b1","fileName":"x.png","mimeType":"image/png","kind":"image","sizeBytes":3,"sha256":"a".repeat(64)}]});
    snapshot["digest"] = json!(sha(&codevalanche_projects::fs::json_stringify(&snapshot, false)));
    let checkpoint = |phase: &str| {
        json!({"checkpoint":{"format":"codevalanche.attachment_manifest_checkpoint.v1","snapshot":snapshot,"actorId":USER,"workspaceRootRef":ROOT,
            "requestedInputDigest":input_digest(&input),"phase":phase,"deliveryEvidenceDigest":sha("native-ack"),"observedAt":"2026-10-29T10:00:04.000Z"},"proof":"fixture"})
        .to_string()
    };
    ended(run, "conv_1", input.clone(), &[checkpoint("prepared"), "native-ack".into(), checkpoint("delivered")])
}

/// Kept and newly read runs join in the conversation's order, and a proof the
/// journal did not confirm is never kept.
#[test]
fn accepted_materials_are_kept_in_order_and_a_refused_proof_is_asked_again() {
    let asked = json!({"prompt":"Look","attachmentBatchId":"b1","attachmentIds":["a1"]});
    let mut source =
        Fake::new(vec![("run_1", with_attachment("run_1")), ("run_2", ended("run_2", "conv_1", asked, &[])), ("run_3", with_attachment("run_3"))]);
    let refused = Ask { verified: false, ..ASK };
    let first = source.ask(&refused).0;
    assert_eq!(serde_json::from_str::<Value>(&first).unwrap()["materialIssues"][0]["reason"], "attachment_manifest_proof_invalid");
    assert_eq!(source.ask(&refused), (first, 2), "run_2 has no manifest to prove");
    let accepted = source.ask(&ASK).0;
    let history = serde_json::from_str::<Value>(&accepted).unwrap();
    let materials = history["messages"].as_array().unwrap().iter().filter(|message| message["acceptedMaterial"].is_object());
    assert_eq!(materials.map(|message| message["runId"].clone()).collect::<Vec<_>>(), ["run_1", "run_3"]);
    assert_eq!(history["materialIssues"][0]["runId"], "run_2");
    assert_eq!(source.ask(&ASK), (accepted, 0));
    // A new run first, a kept one twice, an unknown one last.
    source.runs.insert("run_0".into(), with_attachment("run_0"));
    source.rows = rows(&["run_0", "run_3", "run_1", "run_3", "run_gone", "run_2"], "conv_1");
    assert_eq!(source.ask(&ASK).1, 2);
    assert_eq!(source.ask(&ASK).1, 1, "the unknown run is looked for each time");
}

#[test]
fn a_journal_that_stops_being_clean_is_never_answered_from_memory() {
    let mut source = Fake::new(vec![("run_1", plain("run_1"))]);
    let clean = source.ask(&ASK).0;
    source.clean = false;
    let (unverified, reads) = source.ask(&ASK);
    assert_eq!(reads, 1);
    assert_eq!(serde_json::from_str::<Value>(&unverified).unwrap()["materialIssues"][0]["reason"], "attachment_history_journal_unverified");
    source.clean = true;
    assert_eq!(source.ask(&ASK), (clean, 0));
    // A rewritten past ends everything kept before it.
    source.epoch += 1;
    assert_eq!(source.ask(&ASK).1, 1);
    assert_eq!(source.ask(&ASK).1, 0);
    assert_eq!(source.used().runs, 1);
}

/// The journal answers another version after the events were read: the past
/// was rewritten meanwhile, so what was found is not kept.
#[test]
fn facts_found_while_the_journal_was_rewritten_are_not_kept() {
    struct Rewritten(Fake, Cell<u64>);
    impl HandoffSources for Rewritten {
        fn conversation(&self) -> AgentResult<Option<Value>> {
            self.0.conversation()
        }
        fn messages(&self) -> AgentResult<Vec<Value>> {
            self.0.messages()
        }
        fn run_log(&self, run_id: &str) -> AgentResult<RunLog> {
            self.1.set(self.1.get() + 1);
            self.0.run_log(run_id)
        }
        fn journal_root(&self) -> Option<PathBuf> {
            self.0.journal_root()
        }
        fn handoff_facts(&self) -> Option<&HandoffFacts> {
            self.0.handoff_facts()
        }
        fn run_version(&self, run_id: &str) -> Option<RunVersion> {
            self.0.run_version(run_id).map(|version| RunVersion { epoch: self.1.get(), ..version })
        }
    }
    let source = Rewritten(Fake::new(vec![("run_1", plain("run_1"))]), Cell::new(0));
    answer(&ASK, &source, None).unwrap();
    assert_eq!(source.0.used().runs, 0);
}

#[test]
fn the_memory_stays_inside_its_bounds() {
    let names = ["run_1", "run_2", "run_3", "run_4"];
    let mut source = Fake::new(names.iter().map(|run| (*run, plain(run))).collect());
    source.memory = Some(HandoffFacts::with_limits(3, MAX_BYTES));
    assert_eq!(source.ask(&ASK).1, 4);
    let used = source.used();
    assert_eq!(used.runs, 3);
    assert!(used.bytes > 0 && used.bytes < 3 * 8 * 1024, "{used:?}");
    // Longer than the bound: the part kept stays, it is not pushed out.
    assert_eq!(source.ask(&ASK).1, 1);
    // Another conversation takes the place of what is unused the longest.
    source.rows = rows(&["run_1", "run_2"], "conv_1");
    assert_eq!(source.ask(&ASK).1, 0);
    source.rows = rows(&["run_4"], "conv_1");
    assert_eq!(source.ask(&ASK).1, 1);
    source.rows = rows(&["run_1", "run_2", "run_4"], "conv_1");
    assert_eq!(source.ask(&ASK).1, 0, "run_3 was the one let go");

    // The bytes bound alone, and a run too large to keep at all.
    let one = used.bytes / 3;
    source.rows = rows(&names, "conv_1");
    source.memory = Some(HandoffFacts::with_limits(MAX_RUNS, one * 5 / 2));
    source.ask(&ASK);
    assert_eq!(source.used().runs, 2);
    assert!(source.used().bytes <= one * 5 / 2);
    let mut large = Fake::new(vec![("run_1", ended("run_1", "conv_1", json!({"prompt":"x".repeat(MAX_RUN_BYTES)}), &[]))]);
    assert_eq!(large.ask(&ASK).1, 1);
    assert_eq!(large.ask(&ASK).1, 1);
    assert_eq!((large.used().runs, large.used().bytes), (0, 0));
    large.memory = Some(HandoffFacts::with_limits(0, 0));
    large.ask(&ASK);
    assert_eq!(large.used().runs, 0);
}

/// The real journal, answered as the shell does.
struct Journal<'a> {
    store: &'a RuntimeStore,
    runs: &'a [&'a str],
    memory: bool,
    reads: Cell<usize>,
    /// The conversation was deleted.
    gone: bool,
    /// Every run is read together with another reader.
    beside: Option<&'a Barrier>,
}
impl<'a> Journal<'a> {
    fn new(store: &'a RuntimeStore, runs: &'a [&'a str], memory: bool) -> Self {
        Self { store, runs, memory, reads: Cell::new(0), gone: false, beside: None }
    }
}
impl HandoffSources for Journal<'_> {
    fn conversation(&self) -> AgentResult<Option<Value>> {
        Ok((!self.gone).then(|| json!({"id":"conv_1"})))
    }
    fn messages(&self) -> AgentResult<Vec<Value>> {
        Ok(rows(self.runs, "conv_1"))
    }
    fn run_log(&self, run_id: &str) -> AgentResult<RunLog> {
        self.reads.set(self.reads.get() + 1);
        if let Some(other) = self.beside {
            other.wait();
        }
        let events = self.store.read_run(run_id)?;
        let truth = self.store.runtime_truth()?;
        let verification = &truth["verification"];
        Ok(if events.is_empty() {
            RunLog::Missing
        } else if verification["verified"] == true && verification["state"] == "clean" {
            RunLog::Clean(events)
        } else {
            RunLog::Unverified { has_events: true }
        })
    }
    fn journal_root(&self) -> Option<PathBuf> {
        Some(self.store.journal_root().to_path_buf())
    }
    fn handoff_facts(&self) -> Option<&HandoffFacts> {
        self.memory.then(|| self.store.handoff_facts())
    }
    fn run_version(&self, run_id: &str) -> Option<RunVersion> {
        self.store.handoff_run_version(run_id)
    }
}
fn ask_journal(store: &RuntimeStore, runs: &[&str]) -> (String, usize) {
    let with = Journal::new(store, runs, true);
    let given = answer(&ASK, &with, None).unwrap();
    let without = Journal::new(store, runs, false);
    assert_eq!(given, answer(&ASK, &without, None).unwrap());
    (given, with.reads.get())
}
fn config(root: &Path) -> JournalConfig {
    JournalConfig { root_dir: root.to_owned(), owner_id: "handoff-facts-fixture".into(), external_key: None, created_at: NOW.into() }
}
/// A run as the app records it: under runtime contract 1 the journal refuses
/// a tool event without its operation envelope, so the runtime's own writer
/// (`operations::append_tool`) puts it on.
fn journal_run(store: &RuntimeStore, run: &str, at: &str) {
    const RUNTIME: &str = "00000000-0000-4000-8000-000000000000";
    let mut start = started("conv_1", "Build");
    start["runtimeContractVersion"] = json!(1);
    let chunk = "compile target: finished module\n".repeat(8192);
    let mut events = vec![
        ("run.started", start),
        ("tool.requested", tool(json!({"input":{"prompt":"Build"},"cancelPolicy":"reversible"}))),
        ("tool.started", tool(json!({}))),
    ];
    events.extend((0..4).map(|_| ("tool.stderr", tool(json!({"chunk":chunk})))));
    events.push(("tool.resolved", tool(json!({"output":{"assistantMessage":"Built"}}))));
    events.push(("run.finished", json!({"summary":"Built"})));
    for (kind, payload) in events {
        if kind.starts_with("tool.") {
            append_tool(store, run, kind, &payload, at, store.owner_id(), RUNTIME).unwrap();
        } else {
            store.append(run, kind, &payload, at).unwrap();
        }
    }
}

fn rewrite_the_past(store: &RuntimeStore) {
    let passed = store
        .compact_journal(CompactionOptions {
            now_ms: Some(chrono::DateTime::parse_from_rfc3339(NOW).unwrap().timestamp_millis()),
            force: true,
            free_bytes: Some(Arc::new(|_: &Path| Some(1u64 << 40))),
            ..CompactionOptions::default()
        })
        .unwrap();
    assert_eq!(passed.outcome, "committed", "{}", passed.reason);
}
fn verify(store: &Arc<RuntimeStore>) {
    let (settled, verified) = std::sync::mpsc::channel();
    store.on_background_verification_settled(move |clean| settled.send(clean).unwrap());
    store.start_background_verification().unwrap();
    assert!(verified.recv_timeout(std::time::Duration::from_secs(10)).expect("fixture verification did not finish"));
}

/// The archive pass changes an ended run's events in place: its facts are
/// worked out again from what the journal reads now.
#[test]
fn an_archive_pass_of_the_real_journal_reads_the_runs_again() {
    let folder = owned_folder();
    let root = folder.path().join("journal");
    let runs = ["run_old", "run_recent"];
    let store = RuntimeStore::open(config(&root)).unwrap();
    journal_run(&store, runs[0], "2026-12-01T10:00:00.000Z");
    journal_run(&store, runs[1], "2026-12-19T10:00:00.000Z");
    assert_eq!(ask_journal(&store, &runs).1, 2);
    assert_eq!(ask_journal(&store, &runs).1, 0);
    store.drain_for_shutdown().unwrap();
    drop(store);

    // The memory ends with its store.
    let store = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(ask_journal(&store, &runs).1, 2);
    let before = store.read_run(runs[0]).unwrap();
    rewrite_the_past(&store);
    assert_ne!(store.read_run(runs[0]).unwrap(), before);
    assert_eq!(ask_journal(&store, &runs).1, 2);
    assert_eq!(ask_journal(&store, &runs).1, 0);
    // The expiry of archived details rewrites the past the same way.
    store.refresh_state_snapshot();
    assert_eq!(ask_journal(&store, &runs).1, 2);
}

/// The desktop opens its journal before it is verified: until then, and once
/// it closes, no run has a version and nothing kept may answer.
#[test]
fn only_a_verified_open_journal_vouches_for_a_run() {
    let folder = owned_folder();
    let root = folder.path().join("journal");
    let store = RuntimeStore::open(config(&root)).unwrap();
    journal_run(&store, "run_1", NOW);
    store.append("run_going", "run.started", &started("conv_1", "Go"), NOW).unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);

    let store = RuntimeStore::open_for_desktop(config(&root)).unwrap();
    assert_eq!(store.handoff_run_version("run_1"), None);
    verify(&store);
    assert!(store.handoff_run_version("run_1").is_some());
    assert_eq!(store.handoff_run_version("run_unknown"), None);
    let runs = ["run_1", "run_going"];
    assert_eq!(ask_journal(&store, &runs).1, 2);
    assert_eq!(ask_journal(&store, &runs).1, 1, "only the run still going");

    store.drain_for_shutdown().unwrap();
    assert_eq!(store.handoff_run_version("run_1"), None);
    let asked = |memory| answer(&ASK, &Journal::new(&store, &runs, memory), None).map_err(|error| error.code);
    assert_eq!(asked(true), asked(false));
}

/// Red before the rewrite emptied the memory: a deleted chat's prompt stayed
/// in it until somebody read a history again.
#[test]
fn a_deleted_conversation_leaves_nothing_in_memory() {
    let folder = owned_folder();
    let store = RuntimeStore::open(config(&folder.path().join("journal"))).unwrap();
    journal_run(&store, "run_1", NOW);
    let (kept, _) = ask_journal(&store, &["run_1"]);
    assert!(kept.contains("\"Build\""));
    let memory = store.handoff_facts();
    assert_eq!(memory.in_use().unwrap().runs, 1);
    // A read that began before the deletion holds the old version and facts.
    let version = store.handoff_run_version("run_1").unwrap();
    let (key, late) = {
        let kept = memory.kept.lock().unwrap();
        let (key, entry) = kept.runs.iter().next().unwrap();
        (key.clone(), entry.facts.clone())
    };

    assert_eq!(store.forget_conversation(WS, "conv_1").unwrap(), 1);
    let deleted = Journal { gone: true, ..Journal::new(&store, &["run_1"], true) };
    assert_eq!((answer(&ASK, &deleted, None).unwrap().as_str(), deleted.reads.get()), ("null", 0));
    rewrite_the_past(&store);
    // No other read of any history in between.
    let used = memory.in_use().unwrap();
    assert_eq!((used.runs, used.bytes), (0, 0));

    let destination = json!({"harnessId":"codex","connectionId":"conn_codex","driverId":"codex"});
    assert!(memory.find(&key, version, 9, &destination, ASK.model).is_none());
    let facts = RunFacts { meta: late.meta.clone(), windows: Vec::new(), records: Vec::new(), issues: Vec::new() };
    memory.keep(key, version, 9, facts);
    assert_eq!(memory.in_use().unwrap().runs, 0, "the late read put the deleted words back");
    // Not even a stale row brings the words back.
    assert!(!ask_journal(&store, &["run_1"]).0.contains("\"Build\""));
}

/// Agreed behaviour (23 Dec 2026): bytes damaged under a running app are
/// noticed by the first read that reaches the files. Until then a kept run
/// answers, as its events held in memory did; from then on the store is
/// unavailable and the memory is silent.
#[test]
fn a_damaged_journal_silences_the_memory_once_a_read_meets_the_damage() {
    let folder = owned_folder();
    let root = folder.path().join("journal");
    let store = RuntimeStore::open(config(&root)).unwrap();
    // More than the 20 newest histories a read holds, so the first stays on disk.
    let names = (0..25).map(|i| format!("run_{i}")).collect::<Vec<_>>();
    for run in &names {
        store.append(run, "run.started", &started("conv_1", &format!("Goal of {run}.")), NOW).unwrap();
        store.append(run, "run.finished", &json!({"summary":"Done"}), NOW).unwrap();
    }
    store.drain_for_shutdown().unwrap();
    drop(store);
    let store = RuntimeStore::open_for_desktop(config(&root)).unwrap();
    verify(&store);
    let runs = ["run_24"];
    let (kept, reads) = ask_journal(&store, &runs);
    assert_eq!(reads, 1);

    let file = root.join("events.jsonl");
    let text = std::fs::read_to_string(&file).unwrap();
    let damaged = text.replace("Goal of run_24.", "Gaol of run_24.");
    assert_ne!(damaged, text);
    std::fs::write(&file, damaged).unwrap();
    assert_eq!(ask_journal(&store, &runs), (kept, 0));

    assert!(store.read_run("run_0").is_err(), "this read reaches the files");
    assert_eq!(store.handoff_run_version("run_24"), None);
    let answered = store.handoff_facts().in_use().unwrap().answered;
    let asked = |memory| answer(&ASK, &Journal::new(&store, &runs, memory), None).map_err(|error| error.code);
    assert!(asked(true).is_err());
    assert_eq!(asked(true), asked(false));
    assert_eq!(store.handoff_facts().in_use().unwrap().answered, answered);
}

/// Runs that ended at the same moment: the later one of the conversation
/// gives the window, whichever of them came from memory.
#[test]
fn kept_and_newly_read_runs_with_equal_times_keep_the_conversations_order() {
    let windowed = |run: &str, tokens: u64| {
        let mut events = plain(run);
        events[2]["payload"]["output"]["codex"]["contextWindow"]["modelContextWindowTokens"] = json!(tokens);
        events
    };
    let mut source = Fake::new(vec![("run_1", windowed("run_1", 101)), ("run_2", windowed("run_2", 102)), ("run_3", windowed("run_3", 103))]);
    // Only run_2 is kept; then it is asked first, between and last.
    for order in [["run_2", "run_1", "run_3"], ["run_1", "run_2", "run_3"], ["run_3", "run_1", "run_2"]] {
        source.memory = Some(HandoffFacts::default());
        source.rows = rows(&["run_2"], "conv_1");
        source.ask(&ASK);
        source.rows = rows(&order, "conv_1");
        let (text, reads) = source.ask(&ASK);
        assert_eq!(reads, 2);
        let history = serde_json::from_str::<Value>(&text).unwrap();
        let expected = order.map(|run| json!(100 + run[4..].parse::<u64>().unwrap()));
        let windows = history["nativeWindows"].as_array().unwrap();
        assert_eq!(windows.iter().map(|window| window["windowTokens"].clone()).collect::<Vec<_>>(), expected);
        assert!(windows.iter().all(|window| window["observedAt"] == windows[0]["observedAt"]));
        assert_eq!(history["windowTokens"], expected[2]);
        assert_eq!(source.ask(&ASK), (text, 0));
    }
}

/// Both readers miss, read each run side by side and keep it.
#[test]
fn two_reads_at_the_same_time_answer_the_same_and_keep_each_run_once() {
    let folder = owned_folder();
    let store = RuntimeStore::open(config(&folder.path().join("journal"))).unwrap();
    let runs = ["run_1", "run_2"];
    for run in runs {
        journal_run(&store, run, NOW);
    }
    let bare = answer(&ASK, &Journal::new(&store, &runs, false), None).unwrap();
    let both = Barrier::new(2);
    let read = || {
        let source = Journal { beside: Some(&both), ..Journal::new(&store, &runs, true) };
        both.wait();
        (answer(&ASK, &source, None).map_err(|error| error.code), source.reads.get())
    };
    let pair = || {
        std::thread::scope(|scope| {
            let other = scope.spawn(read);
            [read(), other.join().unwrap()]
        })
    };
    assert_eq!(pair(), [(Ok(bare.clone()), 2), (Ok(bare.clone()), 2)]);
    let used = store.handoff_facts().in_use().unwrap();
    assert_eq!((used.runs, used.answered), (2, 0));
    assert_eq!(pair(), [(Ok(bare.clone()), 0), (Ok(bare), 0)]);
    let after = store.handoff_facts().in_use().unwrap();
    assert_eq!((after.runs, after.bytes, after.answered), (2, used.bytes, 4));
}

/// An old journal whose text is not whole Unicode: such a run is refused at
/// each read, never kept, and does not disturb the kept ones beside it.
#[test]
fn a_run_with_legacy_strings_is_refused_each_time_and_never_kept() {
    let folder = owned_folder();
    let root = folder.path().join("journal");
    let fixture = serde_json::from_str::<Value>(include_str!("../../../../../../../tests/fixtures/fn3-agent-runtime/core-node.json")).unwrap();
    let legacy = &fixture["legacyStrings"];
    let journal = codevalanche_agent_durable_writer::Journal::open(&root, NOW, "fixture-owner").unwrap();
    let anchor = journal.anchor_path().to_owned();
    drop(journal);
    std::fs::create_dir_all(root.join("leases")).unwrap();
    for (folder, files) in [(root.clone(), &legacy["files"]), (root.join("leases"), &legacy["leases"])] {
        for (name, text) in files.as_object().unwrap() {
            std::fs::write(folder.join(name), text.as_str().unwrap()).unwrap();
        }
    }
    std::fs::write(anchor, legacy["anchor"].as_str().unwrap()).unwrap();
    let store = RuntimeStore::open(JournalConfig { owner_id: "fixture-owner".into(), ..config(&root) }).unwrap();
    journal_run(&store, "run_ours", NOW);
    let (ours, reads) = ask_journal(&store, &["run_ours"]);
    assert_eq!(reads, 1);
    for _ in 0..2 {
        for memory in [true, false] {
            let refused = answer(&ASK, &Journal::new(&store, &["run_ours", "run_strings"], memory), None).unwrap_err();
            assert_eq!(refused.code, "event_requires_utf16_wire");
        }
    }
    assert_eq!(store.handoff_facts().in_use().unwrap().runs, 1);
    assert_eq!(ask_journal(&store, &["run_ours"]), (ours, 0));
}
