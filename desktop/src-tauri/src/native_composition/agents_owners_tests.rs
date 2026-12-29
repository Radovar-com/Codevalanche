//! FN-3's production owners over synthetic FN-1/FN-4 profiles and a fresh
//! run journal: no provider, CLI or real account is touched.
use super::*;
use codevalanche_agent_runtime::{
    runtime::RunQueue,
    workspace::ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunStatus},
    JournalConfig, RuntimeStore,
};
use std::collections::BTreeMap;

#[path = "agents_worker_cwd_tests.rs"]
mod worker_cwd;
#[path = "missions_lookup_tests.rs"]
mod missions_lookup;
#[path = "missions_f3d_tests.rs"]
mod missions_f3d;
#[cfg(windows)]
#[path = "agents_owners_f7_reconnect_r3_tests.rs"]
mod f7_reconnect_r3;

struct Fixture {
    _temp: tempfile::TempDir,
    ctx: AgentContext,
    workspace: String,
    manifest: Value,
}
impl Fixture {
    fn new() -> Self {
        let base = std::env::var_os("FN3_TEST_ROOT").map(PathBuf::from).unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.fn3-tools/test-profiles")
        });
        std::fs::create_dir_all(&base).unwrap();
        let temp = tempfile::tempdir_in(base.canonicalize().unwrap()).unwrap();
        let projects = ProjectsContext {
            storage_root: temp.path().join("workspaces"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: None,
        };
        for dir in [&projects.storage_root, &projects.profile_dir, &projects.home_dir] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let made = registry::handle(&projects, "POST", None, &BTreeMap::new(), &json!({"name":"Owner fixture"})).unwrap();
        let manifest = made["workspace"].clone();
        let workspace = manifest["id"].as_str().unwrap().to_owned();
        let ctx = AgentContext { projects, request_id: "req_fixture".into(), now: "2026-10-29T10:00:00.000Z".into() };
        Self { _temp: temp, ctx, workspace, manifest }
    }
    fn metadata_root(&self) -> PathBuf {
        self.ctx.projects.metadata_root(&self.manifest).unwrap()
    }
    fn write_deletions(&self, raw: &[u8]) {
        let creator = self.metadata_root().join(".creator");
        std::fs::create_dir_all(&creator).unwrap();
        std::fs::write(creator.join("archive-deletions.json"), raw).unwrap();
    }
}

#[test]
fn run_scopes_bind_the_registered_root_and_refuse_purged_conversations() {
    let fixture = Fixture::new();
    let scope = Fn4RunConversations.read_scope(&fixture.ctx, &fixture.workspace, Some("  thread-a  "), Some("key")).unwrap();
    assert_eq!(scope.tenant_id, "local-dev");
    assert_eq!(scope.actor_id, "local-user");
    assert_eq!(scope.conversation_id, "thread-a");
    assert_eq!(scope.workspace()["rootRef"], format!("local:{}", fixture.manifest["rootDir"].as_str().unwrap()));
    // No conversation is no chat: the retired General ("default") is never named.
    let unnamed = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, None, None).unwrap();
    assert_eq!(unnamed.conversation_id, "");
    // Another user's session does not reach the workspace.
    let mut other = fixture.ctx.clone();
    other.projects.owner_id = "someone-else".into();
    assert!(Fn4RunConversations.read_scope(&other, &fixture.workspace, Some("thread-a"), None).is_err());
    // A purged conversation takes no new run; reading its old runs stays
    // the runtime's own tombstone check.
    fixture.write_deletions(br#"[{"conversationId":"thread-a","projectId":"p","deletedAt":"2026-10-29T09:00:00.000Z","runIds":[]}]"#);
    let refused = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some("thread-a"), None).err().unwrap();
    assert_eq!(refused.status, 404);
    assert!(Fn4RunConversations.read_scope(&fixture.ctx, &fixture.workspace, Some("thread-a"), None).is_ok());
}

/// n10 V1: the run list's one open of a workspace for many conversations
/// answers each conversation exactly as `read_scope` does, and refuses all of
/// them for a session the workspace does not admit.
#[test]
fn n10_v1_read_scopes_match_read_scope_for_each_conversation() {
    let fixture = Fixture::new();
    let asked = [Some("  thread-a  "), None, Some("thread-b"), Some("thread-a")];
    let many = Fn4RunConversations.read_scopes(&fixture.ctx, &fixture.workspace, &asked);
    assert_eq!(many.len(), asked.len());
    for (conversation, scope) in asked.iter().zip(many) {
        let one = Fn4RunConversations.read_scope(&fixture.ctx, &fixture.workspace, *conversation, None).unwrap();
        let scope = scope.unwrap();
        assert_eq!(
            (&scope.tenant_id, &scope.actor_id, &scope.workspace_id, &scope.workspace_root, &scope.conversation_id),
            (&one.tenant_id, &one.actor_id, &one.workspace_id, &one.workspace_root, &one.conversation_id),
            "{conversation:?}"
        );
    }
    let mut other = fixture.ctx.clone();
    other.projects.owner_id = "someone-else".into();
    let refused = Fn4RunConversations.read_scopes(&other, &fixture.workspace, &asked);
    let single = Fn4RunConversations.read_scope(&other, &fixture.workspace, Some("thread-a"), None).err().unwrap();
    assert!(refused.iter().all(|answer| answer.as_ref().err().is_some_and(|e| e.status == single.status && e.code == single.code)));
}

#[test]
fn transcript_writes_land_as_canonical_fn4_rows_once() {
    let fixture = Fixture::new();
    let conversation = Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some(&conversation), None).unwrap();
    let user = TranscriptWrite {
        scope: scope.clone(),
        run_id: "run_fixture".into(),
        message_id: "desktop-run-user:run_fixture".into(),
        role: "user".into(),
        text: "Fix the build".into(),
        created_at: "2026-10-29T10:00:01.000Z".into(),
        metadata: json!({"title":"Prompt","modelId":"opaque/model"}),
    };
    let answer = TranscriptWrite {
        message_id: "desktop-run-assistant:run_fixture".into(),
        role: "assistant".into(),
        text: "Done.".into(),
        created_at: "2026-10-29T10:00:09.000Z".into(),
        // The run kernel's own vocabulary, as the runtime passes it.
        metadata: json!({"modelId":"opaque/model","status":"finished"}),
        ..user.clone()
    };
    for write in [&user, &answer, &user, &answer] {
        Fn4RunConversations.persist(&fixture.ctx, write).unwrap();
    }
    let rows = messages::list(&store(&fixture.ctx), &fixture.workspace, &conversation).unwrap();
    assert_eq!(rows.len(), 2, "a repeated write is idempotent: {rows:?}");
    let (prompt, reply) = (&rows[0], &rows[1]);
    assert_eq!((prompt.id.as_str(), prompt.title.to_utf8_lossy().as_str()), ("desktop-run-user:run_fixture", "Prompt"));
    assert_eq!((reply.title.to_utf8_lossy().as_str(), reply.run_status.as_deref()), ("opaque/model", None));
    assert!(messages::canonical(prompt) && messages::canonical(reply), "the store stamps run provenance");
    // A purged conversation refuses the write; it never reads as persisted.
    fixture.write_deletions(
        format!(r#"[{{"conversationId":"{conversation}","projectId":"p","deletedAt":"2026-10-29T09:00:00.000Z","runIds":[]}}]"#).as_bytes(),
    );
    assert!(Fn4RunConversations.persist(&fixture.ctx, &user).is_err());
}

/// The answer of a finished run that its conversation cannot take is said once
/// in the app's log, with the run and the cause and without the words; a write
/// that lands says nothing. Without the line nobody can tell why a chat lacks it.
#[test]
fn an_answer_that_could_not_be_saved_leaves_a_line_in_the_log() {
    const CHILD: &str = "CODEVALANCHE_SYNTHETIC_UNSAVED_ANSWER_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let name = format!("{}::an_answer_that_could_not_be_saved_leaves_a_line_in_the_log", module_path!().split_once("::").unwrap().1);
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture"]).env(CHILD, "1").output().unwrap();
        let (said, log) = (String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
        assert!(said.contains("running 1 test"), "the child runs this exact test: {said}");
        assert!(result.status.success(), "{said}{log}");
        let lines: Vec<_> = log.lines().filter(|line| line.contains("could not be saved in its conversation")).collect();
        assert_eq!(lines.len(), 1, "one line for the one failed write: {log}");
        assert!(lines[0].starts_with("[codevalanche] The assistant row of run run_lost could not be saved in its conversation: "), "{log}");
        assert!(!lines[0].ends_with(": "), "the cause is named: {log}");
        assert!(!log.contains("PRIVATE WORDS"), "the answer's words stay out of the log: {log}");
        return;
    }
    let fixture = Fixture::new();
    let conversation = Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some(&conversation), None).unwrap();
    let answer = |run: &str| TranscriptWrite {
        scope: scope.clone(),
        run_id: run.into(),
        message_id: format!("desktop-run-assistant:{run}"),
        role: "assistant".into(),
        text: "PRIVATE WORDS".into(),
        created_at: "2026-10-29T10:00:09.000Z".into(),
        metadata: json!({"modelId":"opaque/model","status":"finished"}),
    };
    Fn4RunConversations.persist(&fixture.ctx, &answer("run_saved")).unwrap();
    // The conversation's messages are damaged on disk.
    let ledger = fixture.metadata_root().join(".creator/conversation-messages.json");
    let saved = std::fs::read(&ledger).unwrap();
    std::fs::write(&ledger, b"{ damaged").unwrap();
    assert!(Fn4RunConversations.persist(&fixture.ctx, &answer("run_lost")).is_err());
    assert_eq!(std::fs::read(&ledger).unwrap(), b"{ damaged", "a failed write leaves the file as it was");
    // Repaired, the same write lands: the answer was late, not lost.
    std::fs::write(&ledger, saved).unwrap();
    Fn4RunConversations.persist(&fixture.ctx, &answer("run_lost")).unwrap();
    let rows = messages::list(&store(&fixture.ctx), &fixture.workspace, &conversation).unwrap();
    assert_eq!(rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(), ["desktop-run-assistant:run_saved", "desktop-run-assistant:run_lost"]);
}

#[test]
fn harness_fallback_provenance_survives_the_real_desktop_persist_bridge() {
    use codevalanche_conversations::{projection::{self, HandoffRun, HandoffScope, ProjectionOwner, SourceSnapshot}, Context};
    struct Empty;
    impl ProjectionOwner for Empty {
        fn sources(&self, _: &Context, _: &str, _: &str) -> codevalanche_conversations::Result<SourceSnapshot> {
            Ok(serde_json::from_value(json!({"activity":{"entries":[]},"agentLoops":{"runs":[]},"assistantHistory":{"turns":[]},"readiness":null,"canonicalEvidence":{"state":"missing"}})).unwrap())
        }
        fn handoff_run(&self, _: &HandoffScope<'_>) -> codevalanche_conversations::Result<HandoffRun> { unreachable!() }
    }
    let fixture = Fixture::new();
    let conversation = Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some(&conversation), None).unwrap();
    for (run, role, custom_id, metadata) in [
        ("fallback", "user", None, json!({"title":"Harness turn","promptOrigin":"harness_turn","promptBodyKind":"harness_turn_fallback"})),
        ("genuine", "user", None, json!({"title":"Harness turn","promptOrigin":"harness_turn"})),
        ("owner", "user", None, json!({"title":"Prompt","promptBodyKind":"harness_turn_fallback"})),
        ("quote", "assistant", None, json!({"promptOrigin":"harness_turn","promptBodyKind":"harness_turn_fallback"})),
        ("future", "user", None, json!({"title":"Harness turn","promptOrigin":"harness_turn","promptBodyKind":"future-format"})),
        ("custom", "user", Some("custom-owner-row"), json!({"title":"Harness turn","promptOrigin":"harness_turn","promptBodyKind":"harness_turn_fallback"})),
    ] {
        let write = TranscriptWrite { scope: scope.clone(), run_id: run.into(), message_id: custom_id.map(str::to_owned).unwrap_or_else(|| format!("desktop-run-{role}:{run}")), role: role.into(),
            text: "Started by Claude Code".into(), created_at: "2026-11-13T01:00:00.000Z".into(), metadata };
        Fn4RunConversations.persist(&fixture.ctx, &write).unwrap();
        Fn4RunConversations.persist(&fixture.ctx, &write).unwrap();
    }
    let client: messages::Message = serde_json::from_value(json!({"id":"desktop-run-user:client","conversationId":conversation,"role":"user","title":"Harness turn","body":"Started by Claude Code",
        "createdAt":"2026-11-13T01:00:00.000Z","runId":"client","promptOrigin":"harness_turn","promptBodyKind":"harness_turn_fallback"})).unwrap();
    messages::append(&store(&fixture.ctx), &fixture.workspace, &conversation, &[client], messages::AppendAuthority::Client).unwrap();
    let reopened = Context::new(fixture.ctx.projects.clone());
    let rows = messages::list(&reopened, &fixture.workspace, &conversation).unwrap();
    assert_eq!(rows.len(), 7, "repeated desktop writes are idempotent");
    for row in &rows {
        assert_eq!(row.body, "Started by Claude Code", "metadata never rewrites actual words");
        let marker = row.extra.get("promptBodyKind").and_then(Value::as_str);
        assert_eq!(marker, (row.run_id.as_deref() == Some("fallback")).then_some("harness_turn_fallback"), "{}", row.id);
    }
    let report = serde_json::to_value(projection::report(&reopened, &fixture.workspace, &conversation, &projection::ReportOptions::default(), &Empty).unwrap()).unwrap();
    let entries = report["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 7);
    for entry in entries {
        assert_eq!(entry["body"], "Started by Claude Code");
        if entry["id"] == "message:desktop-run-user:fallback" {
            assert_eq!(entry["promptBodyKind"], "harness_turn_fallback");
            assert_eq!(entry["promptOrigin"], "harness_turn");
        } else {
            assert!(entry.get("promptBodyKind").is_none(), "{entry}");
        }
    }
}

#[test]
fn a_first_prompt_gets_a_new_conversation_idempotent_per_key() {
    let fixture = Fixture::new();
    let keyed = Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, Some("run-start:key-1")).unwrap();
    assert!(keyed.starts_with("cwc_idem_"), "{keyed}");
    assert_eq!(Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, Some("run-start:key-1")).unwrap(), keyed);
    let fresh = Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, None).unwrap();
    assert!(fresh.starts_with("cwc_") && fresh != keyed);
    let row = codevalanche_conversations::conversations::get(&store(&fixture.ctx), &fixture.workspace, &keyed).unwrap().unwrap();
    assert_eq!((row["title"].as_str(), row["titleSource"].as_str()), (Some("New conversation"), Some("default")));
    // The queue's id rule.
    use workspace_ports::ConversationOwner as _;
    let owner = Fn4RunConversations;
    assert_eq!(owner.canonical_id(&fixture.ctx.projects, &fixture.manifest, "  c1 ", true).unwrap(), "c1");
    assert!(owner.canonical_id(&fixture.ctx.projects, &fixture.manifest, "  ", false).is_err());
    assert!(owner.canonical_id(&fixture.ctx.projects, &fixture.manifest, &"x".repeat(97), false).is_err());
}

struct Claimant;
struct Guard;
impl QueueAdmissionGuard for Guard {}
impl QueueRunOwner for Claimant {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        Ok(Box::new(Guard))
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(QueueRunStatus::Unknown)
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn wake(&self, _: &Scope<'_>) {}
}
fn enqueue(fixture: &Fixture, conversation: &str) -> Value {
    let before = queue::read(&fixture.ctx.projects, &fixture.manifest, conversation).unwrap();
    let payload = json!({"id":"prompt-1","conversationId":conversation,"body":"hello","createdAt":fixture.ctx.projects.now,
        "attachments":[],"modelId":"opaque/model","reasoningEffort":null,"mode":"write",
        "modelChoice":{"connectionId":"conn","driverId":"gemini","modelId":"opaque/model","harnessId":"gemini-cli"}});
    let intent = json!({"kind":"enqueue","conversationId":conversation,"expectedGeneration":before["queueGeneration"],
        "expectedSequence":before["sequence"],"idempotencyKey":"enqueue-1","priority":"back","payload":payload});
    queue::apply(&fixture.ctx.projects, &fixture.manifest, conversation, &intent, &Claimant).unwrap()["snapshot"].clone()
}

/// The queued start as `StartVerifier` runs it: the prompt reaches the conversation while the
/// queue's own file still lists the row as claimed, and only then does the queue name the run.
struct Starting<'a>(&'a Fixture, TranscriptWrite);
impl QueueRunOwner for Starting<'_> {
    fn admission_guard<'a>(&'a self, scope: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        Claimant.admission_guard(scope)
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(QueueRunStatus::Unknown)
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, row: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        assert!(row["delivery"]["serverRunId"].is_null(), "the row names no run yet");
        Fn4RunConversations.persist(&self.0.ctx, &self.1).unwrap();
        Ok(true)
    }
    fn wake(&self, _: &Scope<'_>) {}
}

#[test]
fn the_prompt_of_a_queued_message_names_its_row_and_never_takes_over_the_same_words() {
    let fixture = Fixture::new();
    let conversation = Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some(&conversation), None).unwrap();
    // "hello" went into the turn before, by a Steer: a message of its own, saved without a run id.
    let steered = TranscriptWrite { scope: scope.clone(), run_id: "run_before".into(), message_id: "desktop-run-steer:run_before:m1".into(), role: "user".into(),
        text: "hello".into(), created_at: "2026-10-29T09:59:00.000Z".into(), metadata: json!({"title":"Prompt"}) };
    Fn4RunConversations.persist(&fixture.ctx, &steered).unwrap();
    let listed = enqueue(&fixture, &conversation);
    let row = listed["rows"][0]["rowId"].clone();
    let intent = |kind: &str, at: &Value, run: Option<&str>| {
        let mut intent = json!({"kind":kind,"conversationId":conversation,"expectedGeneration":at["queueGeneration"],"expectedSequence":at["sequence"],
            "idempotencyKey":format!("{kind}-1"),"rowId":row,"claimId":"claim-a","claimantId":"client-a"});
        if let Some(run) = run {
            intent["serverRunId"] = json!(run);
            intent["serverRunKind"] = json!("desktop_agent");
        }
        intent
    };
    let claimed = queue::apply(&fixture.ctx.projects, &fixture.manifest, &conversation, &intent("claim", &listed, None), &Claimant).unwrap()["snapshot"].clone();
    let prompt = TranscriptWrite { run_id: "run_next".into(), message_id: "desktop-run-user:run_next".into(), created_at: "2026-10-29T10:00:02.000Z".into(),
        metadata: json!({"title":"Prompt","queueRowId":row}), ..steered.clone() };
    let started = queue::apply(&fixture.ctx.projects, &fixture.manifest, &conversation, &intent("start_claim", &claimed, Some("run_next")), &Starting(&fixture, prompt)).unwrap();
    assert_eq!(started["snapshot"]["claims"][0]["delivery"]["serverRunId"], "run_next");
    // Only the runtime's own prompt may name a row.
    let client: messages::Message = serde_json::from_value(json!({"id":"mine","conversationId":conversation,"role":"user","title":"Prompt","body":"hello",
        "createdAt":"2026-10-29T10:00:03.000Z","runId":"run_other","queueRowId":row})).unwrap();
    messages::append(&store(&fixture.ctx), &fixture.workspace, &conversation, &[client], messages::AppendAuthority::Client).unwrap();
    let rows = messages::list(&store(&fixture.ctx), &fixture.workspace, &conversation).unwrap();
    let named: Vec<_> = rows.iter().map(|m| (m.id.as_str(), m.extra.get("queueRowId").cloned())).collect();
    assert_eq!(named, [("desktop-run-steer:run_before:m1", None), ("desktop-run-user:run_next", Some(row)), ("mine", None)]);
}

#[test]
fn a_direct_start_contends_with_the_conversations_queue_claim() {
    let fixture = Fixture::new();
    let scope = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some("default"), None).unwrap();
    let direct = json!({"workspace":{"id":fixture.workspace}});
    PromptQueueRunQueue.assert_admissible(&fixture.ctx, &scope, &direct).unwrap();
    let queued = enqueue(&fixture, "default");
    PromptQueueRunQueue.assert_admissible(&fixture.ctx, &scope, &direct).expect("a pending row is no claim");
    let claim = json!({"kind":"claim","conversationId":"default","expectedGeneration":queued["queueGeneration"],
        "expectedSequence":queued["sequence"],"idempotencyKey":"claim-1","rowId":queued["rows"][0]["rowId"],
        "claimId":"claim-a","claimantId":"client-a"});
    queue::apply(&fixture.ctx.projects, &fixture.manifest, "default", &claim, &Claimant).unwrap();
    let refused = PromptQueueRunQueue.assert_admissible(&fixture.ctx, &scope, &direct).err().unwrap();
    assert_eq!((refused.status, refused.message.as_str()), (409, QUEUE_CLAIM_ACTIVE));
    // The queued start presents its claim; the binding verifies it.
    let with_claim = json!({"workspace":{"id":fixture.workspace,"queueClaim":{"claimId":"claim-a"}}});
    PromptQueueRunQueue.assert_admissible(&fixture.ctx, &scope, &with_claim).unwrap();
}

#[test]
fn stop_pauses_the_queue_once_with_the_incumbents_intent() {
    let fixture = Fixture::new();
    let scope = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some("thread-q"), None).unwrap();
    let queued = enqueue(&fixture, "thread-q");
    PromptQueueRunQueue.pause(&fixture.ctx, &scope).unwrap();
    let paused = queue::read(&fixture.ctx.projects, &fixture.manifest, "thread-q").unwrap();
    assert_eq!(paused["dispatchPaused"], true);
    assert_eq!(paused["sequence"], queued["sequence"].as_u64().unwrap() + 1);
    // Already paused: nothing more is written.
    PromptQueueRunQueue.pause(&fixture.ctx, &scope).unwrap();
    assert_eq!(queue::read(&fixture.ctx.projects, &fixture.manifest, "thread-q").unwrap()["sequence"], paused["sequence"]);
}

#[test]
fn steer_receipts_take_the_held_journals_own_key_only() {
    let fixture = Fixture::new();
    let root = fixture.ctx.projects.profile_dir.join("journal");
    assert!(journal_receipts(&root).is_none(), "no journal, no key");
    let store = RuntimeStore::open(JournalConfig {
        root_dir: root.clone(),
        owner_id: "fixture-native-owner".into(),
        external_key: None,
        created_at: "2026-10-29T10:00:00.000Z".into(),
    })
    .unwrap();
    assert!(journal_receipts(&root).is_some(), "the signed journal's key");
    drop(store);
    // A key that does not match the manifest's key id is refused.
    let key = root.join("events.audit.key");
    let original = std::fs::read(&key).unwrap();
    std::fs::write(&key, b"0123456789abcdef0123456789abcdef-other\n").unwrap();
    assert!(journal_receipts(&root).is_none());
    std::fs::write(&key, original).unwrap();
    assert!(journal_receipts(&root).is_some());
}

#[test]
fn live_owners_fill_the_slots_these_owners_back() {
    let fixture = Fixture::new();
    let mut values = BTreeMap::new();
    values.insert(
        "CODEVALANCHE_AGENT_EVENT_LOG_ROOT".to_owned(),
        fixture.ctx.projects.profile_dir.join("agent-events").display().to_string(),
    );
    let missing = super::super::agents::live_owners(&values).missing();
    for filled in ["journal", "conversations", "queue", "actors", "receipts", "materials", "workspace.conversations", "host", "artifacts"] {
        assert!(!missing.contains(&filled), "{filled} is live: {missing:?}");
    }
    assert!(!missing.contains(&"artifacts") && missing.contains(&"ai"), "{missing:?}");
}

#[test]
fn image_modality_follows_the_incumbents_driver_table() {
    // (driver, model, sees images) from `codevalancheComputerUseModelSeesImages`.
    for (driver, model, expected) in [
        ("anthropic-cli", "claude-sonnet-4-5", true),
        (" Codex ", "", true),
        ("codex", "gpt-5-codex", true),
        ("openai", "gpt-3.5-turbo", false),
        ("openai", "text-embedding-3", false),
        ("openai", "gpt-oss-120b", false),
        ("gemini", "anything", true),
        ("grok", "grok-4", true),
        ("grok", "grok-4-code", false),
        ("meta", "llama-4-scout", true),
        ("meta", "llama-3.1", false),
        ("zai", "glm-4.5v", true),
        ("zai", "glm-4.6", false),
        ("moonshot", "kimi-vl-a3b", true),
        ("lmstudio", "qwen2.5-vl-7b", true),
        ("lmstudio", "qwen2.5-7b", false),
        ("openai-compatible-local", "llava:13b", true),
        ("deepseek", "deepseek-vl", false),
        ("creator-local", "qwen2.5-vl", false),
        ("unknown-driver", "vision", false),
    ] {
        assert_eq!(model_sees_images(driver, model), expected, "{driver} {model}");
    }
}

#[test]
fn external_image_support_is_bound_to_the_selected_row() {
    use codevalanche_agent_runtime::ports::{BoundUsage, ModelChoice};
    let fixture = Fixture::new();
    for driver in ["lmstudio", "openai-compatible-local"] {
        let mut facts = ModelFacts {
            choice: ModelChoice { driver_id: driver.into(), model_id: "plain".into(),
                harness_id: "claude-code".into(), connection_id: "fixture".into() },
            model: json!({"provider":driver,"source":"live-discovery","seesImages":true,
                "modelChoice":{"driverId":driver,"modelId":"plain","connectionId":"fixture","harnessId":"claude-code"}}),
            bound_usage: BoundUsage::Unknown, account: Value::Null, connection: Value::Null,
            credential_generation: "fixture".into(),
        };
        let supported = |f: &ModelFacts| ModelImageSupport.supports_images(&fixture.ctx, f).unwrap() == ImageSupport::Supported;
        assert!(supported(&facts));
        facts.model["modelChoice"]["modelId"] = json!("elsewhere");
        assert!(!supported(&facts));
        facts.model["modelChoice"]["modelId"] = json!("plain");
        facts.model["source"] = json!("static-snapshot");
        assert!(!supported(&facts));
    }
}

#[test]
fn local_vision_requires_the_installed_adapter() {
    assert!(accepts_image_attachment("creator-local", "muse-glimmer", true));
    assert!(!accepts_image_attachment("creator-local", "qwen-vl", false));
    assert!(!accepts_image_attachment("openai-compatible-local", "unknown", true));
    assert!(accepts_image_attachment("anthropic-cli", "claude", false));
}

/// 23 Dec 2026: a message the agent gave back unread at Stop returns to the queue, so its sent
/// row leaves the conversation; its neighbours and the run's own rows stay.
#[test]
fn a_message_given_back_at_stop_leaves_the_conversation_alone_and_once() {
    let fixture = Fixture::new();
    let conversation = Fn4RunConversations.create(&fixture.ctx, &fixture.workspace, None).unwrap();
    let scope = Fn4RunConversations.resolve(&fixture.ctx, &fixture.workspace, Some(&conversation), None).unwrap();
    let write = |id: &str, at: u32| TranscriptWrite { scope: scope.clone(), run_id: "run_a".into(), message_id: id.into(), role: "user".into(),
        text: "the same words".into(), created_at: format!("2026-10-29T10:00:0{at}.000Z"), metadata: json!({"title":"Prompt"}) };
    for (at, id) in ["desktop-run-user:run_a", "desktop-run-steer:run_a:m1", "desktop-run-steer:run_a:m2"].into_iter().enumerate() {
        Fn4RunConversations.persist(&fixture.ctx, &write(id, at as u32)).unwrap();
    }
    let ids = || messages::list(&store(&fixture.ctx), &fixture.workspace, &conversation).unwrap().into_iter().map(|m| m.id).collect::<Vec<_>>();
    assert_eq!(ids().len(), 3);
    for _ in 0..2 {
        Fn4RunConversations.forget(&fixture.ctx, &scope, "desktop-run-steer:run_a:m1").unwrap();
        assert_eq!(ids(), ["desktop-run-user:run_a", "desktop-run-steer:run_a:m2"]);
    }
    // Only a steered message can be taken back.
    assert!(Fn4RunConversations.forget(&fixture.ctx, &scope, "desktop-run-user:run_a").is_err());
    assert_eq!(ids().len(), 2);
}

#[path = "frozen_archive_tests.rs"]
mod frozen_answers;
