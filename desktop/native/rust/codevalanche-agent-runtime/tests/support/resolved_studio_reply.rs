//! Durable Studio Send interrupted after the external result and before the
//! terminal journal write. Nothing in this fixture starts the agent.
use super::*;
use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
use codevalanche_agent_runtime::RuntimeClock;
use std::sync::atomic::{AtomicUsize, Ordering};

const RUN: &str = "run_closed_after_result";
const PROMPT: &str = "Synthetic question before restart";

#[derive(Clone, Copy)]
enum ResultAtClose {
    EmptyDiff,
    KeptProcess,
    UnreviewedEdit,
    NoWords,
    ExitOnly,
    /// Killed inside the write of the result: it was rolled back, the agent's words and its end stayed.
    RolledBack,
}

fn journal_prefix(
    runtime: &NativeRuntime, ctx: &AgentContext, root: &std::path::Path,
    wid: &str, cid: &str, result: ResultAtClose,
) -> Vec<Value> {
    let now = ctx.now.as_str();
    let tool = format!("external_{RUN}");
    let command = json!({"action":"start_run","serverRunId":RUN,"admissionKey":"resolved-restart-key",
        "workspace":{"id":wid,"rootRef":format!("local:{}",root.display()),"conversationId":cid},
        "goal":PROMPT,"acceptedPrompt":PROMPT,"engine":{"selectedModelId":"fixture-model"},
        "send":{"action":"request_tool","voiceTurn":false,
            "toolCallId":tool,"capabilityId":"external_agent.run","providerId":"external-agent",
            "toolInput":{"prompt":PROMPT,"modelChoice":{"connectionId":"fixture","driverId":"opaque",
                "modelId":"fixture-model","harnessId":"claude-code"}}}});
    runtime.admit_owner(ctx, &command).unwrap();
    runtime.request_tool(ctx, RUN, &runtime.received_send(ctx, RUN).unwrap().unwrap()).unwrap();
    let requested = runtime.store.read_run(RUN).unwrap().pop().unwrap();
    let instance = requested["payload"]["operation"]["runtimeInstanceId"].as_str().unwrap();
    for checkpoint in [json!({"sendDelivery":"ready","toolCallId":tool}),
        json!({"sendDelivery":"claimed","toolCallId":tool,"messageUuid":"11111111-1111-4111-8111-111111111111"})] {
        runtime.store.append(RUN, "run.checkpointed", &checkpoint, now).unwrap();
    }
    let append = |kind, payload: &Value| codevalanche_agent_runtime::runtime::operations::append_tool(
        &runtime.store, RUN, kind, payload, now, runtime.store.owner_id(), instance).unwrap();
    let mut payload = json!({"toolCallId":tool,"capabilityId":"external_agent.run","providerId":"external-agent"});
    append("tool.started", &payload);
    append("tool.provider_entered", &payload);
    if matches!(result, ResultAtClose::RolledBack) {
        let mut words = payload.clone();
        words["chunk"] = json!(format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","text":FINAL_REPLY})));
        append("tool.stdout", &words);
    }
    let mut exit = payload.clone();
    exit["exitCode"] = json!(0);
    append("tool.exited", &exit);
    payload["output"] = json!({"assistantMessage":FINAL_REPLY,"exitCode":0,"worktreePath":root,"evidenceCount":0,
        "diffArtifact":{"artifactId":"fixture-empty","format":"unified_diff","content":"","omittedCreatedPaths":[]}});
    match result {
        ResultAtClose::ExitOnly | ResultAtClose::RolledBack => return runtime.store.read_run_full(RUN).unwrap(),
        ResultAtClose::NoWords => payload["output"]["assistantMessage"] = json!("  "),
        ResultAtClose::KeptProcess => payload["output"]["diffArtifact"] = json!({
            "artifactId":"diff_external_agent","format":"unified_diff","content":"","unavailable":true
        }),
        ResultAtClose::UnreviewedEdit => payload["output"]["diffArtifact"]["content"] =
            json!("--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-a\n+b\n"),
        ResultAtClose::EmptyDiff => {}
    }
    append("tool.resolved", &payload);
    let prefix = runtime.store.read_run_full(RUN).unwrap();
    assert_eq!(prefix[0]["payload"]["studioTextSend"], true);
    assert_eq!(prefix.last().unwrap()["kind"], "tool.resolved");
    prefix
}

struct Reopened(chrono::DateTime<chrono::Utc>);
impl RuntimeClock for Reopened {
    fn now(&self) -> String { self.0.to_rfc3339_opts(chrono::SecondsFormat::Millis, true) }
    fn unix_ms(&self) -> u64 { self.0.timestamp_millis() as u64 }
}

struct Restart {
    root: std::path::PathBuf,
    tmp: tempfile::TempDir,
    transcript: Context,
    ctx: AgentContext,
    clock: Arc<dyn RuntimeClock>,
    wid: String,
    cid: String,
    calls: Arc<AtomicUsize>,
}

impl Restart {
    fn new() -> Self {
        let now = RealClock.now();
        let (tmp, projects, made) = reply_workspace(&now);
        let wid = made["workspace"]["id"].as_str().unwrap().to_owned();
        let root = std::path::PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
        let ctx = AgentContext { projects: projects.clone(), request_id: "resolved-restart".into(), now };
        let transcript = Context::new(projects);
        let cid = conversations::create(&transcript, &wid, &json!({"title":"Interrupted"})).unwrap()["id"].as_str().unwrap().to_owned();
        Self { root, tmp, transcript, ctx, clock: Arc::new(RealClock), wid, cid, calls: Default::default() }
    }

    fn open(&self) -> Arc<NativeRuntime> {
        self.open_as("fixture-owner")
    }

    fn open_as(&self, owner: &str) -> Arc<NativeRuntime> {
        let config = JournalConfig { root_dir: self.tmp.path().join("journal"), owner_id: owner.into(),
            external_key: None, created_at: self.clock.now() };
        let mut services = fixture_services(&self.root);
        services.actors = Arc::new(ExactReplyActor(self.calls.clone(), false));
        services.conversations = Arc::new(Conversations { root: self.root.clone() });
        NativeRuntime::new(RuntimeStore::open(config).unwrap(), services, self.clock.clone())
    }

    fn interrupt(&mut self, result: ResultAtClose) -> Vec<Value> {
        let runtime = self.open();
        let prefix = journal_prefix(&runtime, &self.ctx, &self.root, &self.wid, &self.cid, result);
        let before = self.rows();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].role, "user");
        assert_eq!(before[0].body.to_utf8_lossy(), PROMPT);
        drop(runtime);
        self.clock = Arc::new(Reopened(chrono::Utc::now() + chrono::Duration::seconds(31)));
        self.ctx.now = self.clock.now();
        self.ctx.projects.now = self.ctx.now.clone();
        prefix
    }

    fn rows(&self) -> Vec<messages::Message> {
        messages::list(&self.transcript, &self.wid, &self.cid).unwrap()
    }

    fn read_messages(&self, rt: &Arc<NativeRuntime>) {
        let mut bound = Context::new(self.ctx.projects.clone());
        bound.projects.authorization = Some(Arc::new(codevalanche_projects::context::OwnerUnboundAuthorization));
        let runtime = rt.clone();
        let evidence = fn4_run_evidence::ActorRunEvidence::new(bound.clone(), Arc::new(move || Ok(runtime.clone())));
        messages::RuntimeMessageEvidence::recover_finished_replies_on_startup(&evidence, &bound);
    }

    fn assert_unchanged(&self, rt: &NativeRuntime, prefix: &[Value]) {
        assert_eq!(rt.store.read_run_full(RUN).unwrap(), prefix);
        let rows = self.rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].role, "user");
        assert_eq!(self.calls.load(Ordering::SeqCst), 0);
    }

    fn assert_recovered(&self, rt: &Arc<NativeRuntime>, prefix: &[Value], prompt: &messages::Message) {
        let rows = self.rows();
        assert_eq!(rows.len(), 2, "first transcript read must recover the durable answer exactly once");
        assert_eq!(&rows[0], prompt);
        assert_eq!(rows[1].role, "assistant");
        assert_eq!(rows[1].id, format!("desktop-run-assistant:{RUN}"));
        assert_eq!(rows[1].body.to_utf8_lossy(), FINAL_REPLY);
        assert_eq!(running_after_restart(rt, &self.ctx)["runs"], json!([]));
        assert_eq!(self.rows(), rows);
        let journal = rt.store.read_run_full(RUN).unwrap();
        assert!(journal.starts_with(prefix));
        assert!(journal.iter().all(|event| event["kind"] != "run.finished"));
        assert_eq!(journal.iter().filter(|event| event["kind"] == "run.cancelled").count(), 1);
        assert_eq!(journal.iter().filter(|event| event["kind"] == "tool.resolved").count(), 1);
        assert_eq!(self.calls.load(Ordering::SeqCst), 0);
    }
}

pub(super) fn messages_first() {
    let mut f = Restart::new();
    let prefix = f.interrupt(ResultAtClose::EmptyDiff);
    let prompt = f.rows().remove(0);
    for _ in 0..2 {
        let rt = f.open();
        f.read_messages(&rt);
        f.assert_recovered(&rt, &prefix, &prompt);
    }
    messages::remove_runs(&f.transcript, &f.wid, &f.cid, &[RUN.to_owned()]).unwrap();
    f.read_messages(&f.open());
    assert!(f.rows().iter().all(|row| row.run_id.as_deref() != Some(RUN)));
    assert_eq!(f.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn running_first_stops_a_kept_turn_without_declaring_its_unavailable_diff_successful() {
    let mut f = Restart::new();
    let prefix = f.interrupt(ResultAtClose::KeptProcess);
    let prompt = f.rows().remove(0);
    let rt = f.open();
    assert_eq!(running_after_restart(&rt, &f.ctx)["runs"], json!([]));
    f.assert_recovered(&rt, &prefix, &prompt);
}

/// 25 Dec 2026 (5 of 5 on the installed app): killed while the result was being stored, a whole answer was read as a
/// run cut in the middle, with "The last run stopped when Codevalanche closed." over it.
#[test]
fn a_whole_answer_whose_result_was_rolled_back_is_kept_and_its_run_is_not_left_interrupted() {
    let mut f = Restart::new();
    let prefix = f.interrupt(ResultAtClose::RolledBack);
    let prompt = f.rows().remove(0);
    for _ in 0..2 {
        let rt = f.open();
        assert_eq!(running_after_restart(&rt, &f.ctx)["runs"], json!([]));
        f.assert_recovered(&rt, &prefix, &prompt);
    }
}

#[test]
fn a_live_worker_blocks_repair_only_until_release_in_the_same_runtime() {
    let mut f = Restart::new();
    let prefix = f.interrupt(ResultAtClose::EmptyDiff);
    let prompt = f.rows().remove(0);
    let rt = f.open();
    let workers = WorkerLeases::current(rt.store.journal_root()).unwrap();
    let lease = workers.claim(RUN, rt.store.owner_id(), "fixture_runtime", &f.ctx.now).unwrap();
    assert!(rt.run_worker_active(RUN));
    f.read_messages(&rt);
    f.assert_unchanged(&rt, &prefix);
    assert_eq!(workers.release(&lease).unwrap(), "released");
    assert!(!rt.run_worker_active(RUN));
    f.read_messages(&rt);
    f.assert_recovered(&rt, &prefix, &prompt);
}

#[test]
fn another_journal_writer_must_wait_for_expiry_before_recovering_the_answer() {
    let mut f = Restart::new();
    let prefix = f.interrupt(ResultAtClose::KeptProcess);
    let prompt = f.rows().remove(0);
    let late = f.clock.clone();
    f.clock = Arc::new(RealClock);
    let waiting = f.open_as("fixture-next");
    f.read_messages(&waiting);
    f.assert_unchanged(&waiting, &prefix);
    drop(waiting);
    f.clock = late;
    let rt = f.open_as("fixture-next");
    f.read_messages(&rt);
    f.assert_recovered(&rt, &prefix, &prompt);
    let log = rt.store.read_run_full(RUN).unwrap();
    assert_eq!(log.iter().filter(|e| e["kind"] == "lease.takeover").count(), 1);
    assert!(log.iter().any(|e| e["kind"] == "run.cancel.requested"
        && e["payload"]["reason"] == "stopped_when_codevalanche_closed"));
}

#[test]
fn an_unknown_worker_cannot_be_treated_as_gone() {
    let mut f = Restart::new();
    let prefix = f.interrupt(ResultAtClose::KeptProcess);
    let rt = f.open();
    let workers = WorkerLeases::current(rt.store.journal_root()).unwrap();
    let path = workers.path(RUN).unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, b"{}").unwrap();
    assert_eq!(workers.liveness(RUN, &f.ctx.now).unwrap(), "unknown");
    f.read_messages(&rt);
    f.assert_unchanged(&rt, &prefix);
}

#[test]
fn the_wrong_owner_cannot_settle_or_project_the_result() {
    let mut f = Restart::new();
    let prefix = f.interrupt(ResultAtClose::EmptyDiff);
    let rt = f.open();
    f.ctx.projects.owner_id = "fixture-other-owner".into();
    f.read_messages(&rt);
    f.assert_unchanged(&rt, &prefix);
}

#[test]
fn a_pending_edit_empty_answer_or_exit_alone_is_not_a_recoverable_reply() {
    for case in [ResultAtClose::UnreviewedEdit, ResultAtClose::NoWords, ResultAtClose::ExitOnly] {
        let mut f = Restart::new();
        let prefix = f.interrupt(case);
        let rt = f.open();
        f.read_messages(&rt);
        f.assert_unchanged(&rt, &prefix);
    }
}
