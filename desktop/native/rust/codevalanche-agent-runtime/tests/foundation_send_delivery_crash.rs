#![allow(dead_code)]
include!("support/run_runtime.rs");

#[path = "support/network_drop.rs"]
mod network_drop;

use codevalanche_conversations::messages::journal;
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Command,
};

const RUN: &str = "run_send_crash";
const CUT: i32 = 73;
const NOW: &str = "2026-11-19T08:00:00.000Z";

struct Transfer;
impl codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
}

struct RecoverableHost {
    inner: Arc<dyn NativeRunHost>,
    store: Arc<RuntimeStore>,
    cut: String,
}
impl NativeRunHost for RecoverableHost {
    fn lock_admission(
        &self,
        c: &AgentContext,
        s: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        if self.cut == "m10_stop_before_ready"
            && self.store.read_run(RUN)?.iter().any(|e| e["kind"] == "tool.requested")
        {
            codevalanche_agent_runtime::runtime::cancel_journal(&self.store, RUN, "fixture_stop", &c.now)?;
        }
        if self.cut == "between_tool_and_ready" {
            let events = self.store.read_run(RUN)?;
            if events.iter().any(|e| e["kind"] == "tool.requested") {
                assert!(!events.iter().any(|e| e["payload"]["sendDelivery"] == "ready"));
                std::process::exit(CUT);
            }
        }
        if matches!(self.cut.as_str(), "scheduled" | "m10_schedule_refused")
            && self
                .store
                .read_run(RUN)?
                .iter()
                .any(|e| e["kind"] == "run.checkpointed" && e["payload"]["sendDelivery"] == "ready")
        {
            if self.cut == "m10_schedule_refused" {
                return Err(AgentError::new(
                    503,
                    "fixture_schedule_refused",
                    "fixture_schedule_refused",
                ));
            }
            std::process::exit(CUT);
        }
        self.inner.lock_admission(c, s)
    }
    fn reserve(
        &self,
        c: &AgentContext,
        r: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        let reservation = self.inner.reserve(c, r)?;
        if self.cut.starts_with("m10_direct_") {
            let mut binding = reservation.binding();
            binding["journalLogId"] = json!(self.store.last_committed_head()?.log_id());
            if self.cut == "m10_direct_wrong_log" {
                binding["journalLogId"] = json!("foreign-log");
            }
            if self.cut == "m10_direct_queue" {
                binding["origin"] = json!("queue");
            }
            return Ok(Arc::new(Reservation { binding }));
        }
        Ok(reservation)
    }
    fn recover(
        &self,
        _: &AgentContext,
        _: &RunScope,
        binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        if self.cut == "m10_host_unavailable" {
            return Err(AgentError::new(503, "host_unavailable", "Unavailable"));
        }
        if matches!(self.cut.as_str(), "lost_authority" | "m10_direct_lost" | "m10_direct_row_refused") {
            return Err(AgentError::new(
                409,
                "fn3_reservation_not_owned",
                "Reservation expired",
            ));
        }
        Ok(Arc::new(Reservation {
            binding: binding.clone(),
        }))
    }
    fn retained_handoff(
        &self,
        c: &AgentContext,
        a: &dyn RunReservation,
        b: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        if self.cut == "adopt_after_effect" {
            return Ok(Box::new(Transfer));
        }
        self.inner.retained_handoff(c, a, b)
    }
}

#[derive(Clone)]
struct Recorder {
    directory: PathBuf,
    cut: String,
}
impl Recorder {
    fn record(&self, line: &str) {
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(self.directory.join("native.jsonl"))
            .unwrap();
        writeln!(file, "{line}").unwrap();
        file.sync_all().unwrap();
    }
}
impl ActorFactory for Recorder {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        if self.cut == "before_effect" {
            std::process::exit(CUT);
        }
        self.record("launch");
        if self.cut == "adopt_after_effect" {
            self.record("previous-message");
            let recorder = self.clone();
            let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
            let (owner, completion) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let _owner = owner;
                inbox.set_retained(true);
                inbox
                    .completed_answer
                    .store(true, std::sync::atomic::Ordering::Release);
                resources.sink.commit(json!({"kind":"actor_parked","sessionId":"fixture-session","taskCount":0,
                    "answer":"Previous answer","answerComplete":true,"result":{"answer":"Previous answer"}})).unwrap();
                let incoming = inbox
                    .commands
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .unwrap();
                let ControlCommand::TurnHandoff(turn) = incoming.command else {
                    panic!("expected the second native turn")
                };
                let _guard = turn.authority.transfer().unwrap();
                recorder.record("adopt");
                recorder.record("message");
                turn.resources.sink.turn_input_written();
                std::process::exit(CUT);
            });
            return Ok(RunningActor { handle, completion });
        }
        self.record("message");
        resources.sink.turn_input_written();
        if self.cut.starts_with("network_") {
            return network_drop::start(resources, &self.cut);
        }
        if self.cut == "after_effect" {
            std::process::exit(CUT);
        }
        if self.cut == "after_confirmation" {
            resources
                .sink
                .turn_input_accepted(&["session-fixture", "native-turn-fixture"])?;
            std::process::exit(CUT);
        }
        CompletedActor.start(resources, plan)
    }
}

struct AfterLeaseExpiry;
impl codevalanche_agent_runtime::RuntimeClock for AfterLeaseExpiry {
    fn now(&self) -> String {
        "2099-01-01T00:00:00.000Z".into()
    }
    fn unix_ms(&self) -> u64 {
        4_070_908_800_000
    }
}

fn open(directory: &Path, cut: &str) -> (Arc<NativeRuntime>, AgentContext) {
    let store = RuntimeStore::open(JournalConfig {
        root_dir: directory.join("journal"),
        owner_id: "fixture-writer".into(),
        external_key: None,
        created_at: NOW.into(),
    })
    .unwrap();
    let mut services = fixture_services(directory);
    if cut.starts_with("m10_") || cut.starts_with("network_") {
        services.conversations = Arc::new(CrashTranscript {
            scopes: services.conversations,
            cut_after_row: cut == "m10_after_row",
            cut_before_row: matches!(cut, "m10_after_ack" | "m10_direct_before_row"),
            cut_before_reply: cut.ends_with("_close"),
            refuse_user_row: cut == "m10_direct_row_refused",
        });
    }
    services.host = Arc::new(RecoverableHost {
        inner: services.host,
        store: store.clone(),
        cut: cut.into(),
    });
    services.actors = Arc::new(Recorder {
        directory: directory.into(),
        cut: cut.into(),
    });
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: directory.into(),
            home_dir: directory.into(),
            profile_dir: directory.into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: NOW.into(),
            authorization: None,
        },
        request_id: "send-fixture".into(),
        now: NOW.into(),
    };
    let clock: Arc<dyn codevalanche_agent_runtime::RuntimeClock> = if cut == "after_lease_expiry" {
        Arc::new(AfterLeaseExpiry)
    } else {
        Arc::new(RealClock)
    };
    (NativeRuntime::new(store, services, clock), ctx)
}

fn tool() -> Value {
    json!({"action":"request_tool","toolCallId":format!("external_{RUN}"),
        "capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"A synthetic question","modelChoice":{"connectionId":"fixture",
            "driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})
}

fn send_command(directory: &Path) -> Value {
    json!({"action":"start_run","serverRunId":RUN,"admissionKey":"send-fixture",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",directory.display()),
        "conversationId":"conversation_fixture"},"goal":"A synthetic question",
        "acceptedPrompt":"A synthetic question","send":tool()})
}

fn drive(rt: &Arc<NativeRuntime>, ctx: &AgentContext) {
    rt.drive_received_send(ctx, RUN).unwrap();
}

struct SilentLedger;
impl parked::ProcessLiveness for SilentLedger {
    fn alive(&self, _: u32) -> AgentResult<bool> {
        Ok(false)
    }
}
impl parked::ParkedTrace for SilentLedger {
    fn trace(&self, _: &str, _: &str, _: Value) {}
}
fn boot(
    rt: &Arc<NativeRuntime>,
    ctx: &AgentContext,
    directory: &Path,
    tenant: &str,
    veto: bool,
) -> Vec<restart_resume::ResumeOutcome> {
    let native = parked::NativeParkedLedger::new(
        directory.into(),
        std::process::id(),
        "reopened".into(),
        Arc::new(RealClock),
        Arc::new(SilentLedger),
        Arc::new(SilentLedger),
    )
    .unwrap();
    let scope = restart_resume::ResumeScope {
        base: &ctx.projects,
        tenants: &[tenant.into()],
        veto: &|_, _| veto,
        interrupted_veto: Some(&|_, _, _| false),
    };
    rt.resume_work_stopped_by_restart(&native, &scope).unwrap()
}

#[test]
fn crash_worker() {
    let Some(directory) = std::env::var_os("F6_CRASH_DIRECTORY") else {
        return;
    };
    let directory = PathBuf::from(directory);
    let point = std::env::var("F6_CRASH_POINT").unwrap();
    let (rt, ctx) = open(&directory, &point);
    if point == "adopt_after_effect" {
        let previous = "run_before_send";
        let start = json!({"action":"start_run","serverRunId":previous,"admissionKey":"previous-send",
            "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",directory.display()),
            "conversationId":"conversation_fixture"},"goal":"Previous synthetic question"});
        rt.admit(&ctx, &start).unwrap();
        let mut request = tool();
        request["toolCallId"] = json!("tool_previous");
        rt.request_tool(&ctx, previous, &request).unwrap();
        rt.execute(&ctx, previous).unwrap();
        wait_settled(&rt, &ctx, previous);
    }
    let mut command = send_command(&directory);
    if point.starts_with("m10_direct_") {
        command["send"]["voiceTurn"] = json!(point == "m10_direct_voice");
    }
    rt.admit_owner(&ctx, &command).unwrap();
    if point == "before_claim" || point.starts_with("m10_direct_") {
        std::process::exit(CUT);
    }
    drive(&rt, &ctx);
    wait_settled(&rt, &ctx, RUN);
    panic!("worker settled without reaching requested cut {point}");
}

fn crash_at(point: &str) -> tempfile::TempDir {
    let directory = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "crash_worker", "--nocapture"])
        .env("F6_CRASH_DIRECTORY", directory.path())
        .env("F6_CRASH_POINT", point)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(CUT), "worker never reached {point}");
    directory
}

fn restart(point: &str, messages: usize) {
    let directory = crash_at(point);
    let (rt, ctx) = open(directory.path(), "reopened");
    let phases = |rt: &NativeRuntime| {
        rt.store
            .read_run(RUN)
            .unwrap()
            .into_iter()
            .filter(|e| {
                e["kind"] == "run.checkpointed"
                    && e["payload"]["toolCallId"] == format!("external_{RUN}")
            })
            .filter_map(|e| {
                e["payload"]["sendDelivery"]
                    .as_str()
                    .filter(|s| *s != "ready")
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>()
    };
    let before = phases(&rt);
    let expected = match point {
        "before_claim" | "scheduled" => vec![],
        "after_confirmation" => vec!["claimed", "delivered"],
        _ => vec!["claimed"],
    };
    assert_eq!(before, expected, "journal after {point}");
    let observed = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert!(
        observed.terminal_seq.is_none(),
        "idle worker is not a terminal turn"
    );
    assert_eq!(observed.scheduled_seq.is_some(), point != "before_claim");
    if matches!(point, "before_claim" | "scheduled") {
        rt.reconcile(&ctx, RUN).unwrap();
        rt.settle_abandoned_run(
            Some(&ctx),
            RUN,
            abandoned_settlement::STOPPED_WHEN_APP_CLOSED_REASON,
            true,
        )
        .unwrap();
    }
    boot(&rt, &ctx, directory.path(), &ctx.projects.tenant_id, false);
    wait_settled(&rt, &ctx, RUN);
    let ledger = std::fs::read_to_string(directory.path().join("native.jsonl")).unwrap_or_default();
    assert_eq!(
        ledger.lines().filter(|line| *line == "adopt").count(),
        usize::from(point == "adopt_after_effect")
    );
    assert_eq!(
        ledger.lines().filter(|line| *line == "message").count(),
        messages,
        "{point}: {ledger}"
    );
    assert_eq!(
        ledger.lines().filter(|line| *line == "launch").count(),
        messages,
        "{point}: {ledger}"
    );
    let expected = if point == "after_confirmation" {
        vec!["claimed", "delivered"]
    } else {
        vec!["claimed"]
    };
    assert_eq!(phases(&rt), expected, "stdin alone cannot confirm the turn");
    let final_facts = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert_eq!(
        final_facts.terminal_seq.is_some(),
        matches!(point, "before_claim" | "scheduled")
    );
    drive(&rt, &ctx);
    let replay = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert_eq!(final_facts.claim_seq, replay.claim_seq);
    assert_eq!(final_facts.delivered_seq, replay.delivered_seq);
    assert_eq!(final_facts.terminal_seq, replay.terminal_seq);
}

#[test]
fn restart_before_claim_can_drive_once() {
    restart("before_claim", 1);
}
#[test]
fn b2_restart_between_tool_request_and_ready_drives_the_original_tool_once() {
    let directory = crash_at("between_tool_and_ready");
    let (rt, ctx) = open(directory.path(), "reopened");
    let tool_requests = || {
        rt.store.read_run(RUN).unwrap().into_iter()
            .filter(|event| event["kind"] == "tool.requested")
            .collect::<Vec<_>>()
    };

    let before = tool_requests();
    assert_eq!(before.len(), 1);
    assert_eq!(before[0]["payload"]["toolCallId"], format!("external_{RUN}"));
    let pending = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert!(pending.scheduled_seq.is_none());
    assert!(pending.claim_seq.is_none());
    assert!(!directory.path().join("native.jsonl").exists());

    boot(&rt, &ctx, directory.path(), &ctx.projects.tenant_id, false);
    wait_settled(&rt, &ctx, RUN);
    let settled = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert_eq!(tool_requests(), before);
    assert!(settled.scheduled_seq.unwrap() > before[0]["seq"].as_u64().unwrap());
    assert!(settled.claim_seq.unwrap() > settled.scheduled_seq.unwrap());
    assert!(settled.terminal_seq.is_some());
    drive(&rt, &ctx);
    assert_eq!(rt.send_delivery_facts(&ctx, RUN).unwrap().claim_seq, settled.claim_seq);
    let ledger = std::fs::read_to_string(directory.path().join("native.jsonl")).unwrap();
    assert_eq!(ledger.lines().collect::<Vec<_>>(), ["launch", "message"]);
}
#[test]
fn scheduled_without_a_worker_is_not_final() {
    restart("scheduled", 1);
}
#[test]
fn restart_after_claim_without_effect_never_launches() {
    restart("before_effect", 0);
}
#[test]
fn restart_after_native_journal_write_does_not_send_twice() {
    restart("after_effect", 1);
}
#[test]
fn restart_after_the_retained_actor_received_its_next_prompt_never_relaunches() {
    restart("adopt_after_effect", 1);
}
#[test]
fn restart_after_confirmation_preserves_the_receipt() {
    restart("after_confirmation", 1);
}

#[test]
fn boot_requires_the_original_tenant_host_consent_and_reservation() {
    let directory = crash_at("before_claim");
    let (rt, ctx) = open(directory.path(), "lost_authority");
    assert!(boot(&rt, &ctx, directory.path(), "foreign-tenant", false).is_empty());
    assert!(boot(&rt, &ctx, directory.path(), &ctx.projects.tenant_id, true).is_empty());
    let outcomes = boot(&rt, &ctx, directory.path(), &ctx.projects.tenant_id, false);
    assert_eq!(outcomes.len(), 1);
    assert_eq!(outcomes[0].run_id.as_deref(), Some(RUN));
    assert_eq!(outcomes[0].outcome, "fn3_reservation_not_owned");
    assert!(rt.received_send(&ctx, RUN).unwrap().is_some());
    let facts = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert!(
        facts.scheduled_seq.is_none()
            && facts.claim_seq.is_none()
            && facts.delivered_seq.is_none()
            && facts.terminal_seq.is_none()
    );
    assert_eq!(rt.store.list_runs_for_wire().unwrap().len(), 1);
    assert!(!directory.path().join("native.jsonl").exists());
}

#[test]
fn explicit_stop_after_lost_reservation_closes_only_the_unclaimed_send() {
    let dir = crash_at("before_claim");
    let (rt, ctx) = open(dir.path(), "lost_authority");
    let refused = boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, false);
    assert_eq!(refused.len(), 1);
    assert_eq!(refused[0].outcome, "fn3_reservation_not_owned");
    assert!(rt.send_delivery_facts(&ctx, RUN).unwrap().terminal_seq.is_none());

    let stopped = rt.cancel_with_outcome(&ctx, RUN, "user").unwrap();
    stopped.result.unwrap();
    let events = rt.store.read_run(RUN).unwrap();
    assert_eq!(events.last().unwrap()["kind"], "run.cancelled");
    assert_eq!(
        events.iter().filter(|e| e["kind"] == "run.cancel.requested").count(),
        1
    );
    let facts = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert!(facts.terminal_seq.is_some());
    assert!(facts.scheduled_seq.is_none() && facts.claim_seq.is_none() && facts.delivered_seq.is_none());
    drop(rt);

    // Reacquiring authority after a second restart cannot revive the stopped send.
    let (next, ctx) = open(dir.path(), "reopened");
    assert!(boot(&next, &ctx, dir.path(), &ctx.projects.tenant_id, false).is_empty());
    let replay = next.send_delivery_facts(&ctx, RUN).unwrap();
    assert_eq!(replay.terminal_seq, facts.terminal_seq);
    assert!(replay.claim_seq.is_none() && replay.delivered_seq.is_none());
    assert!(!dir.path().join("native.jsonl").exists());
}

#[test]
fn direct_text_send_lost_before_dispatch_releases_the_conversation_without_stop() {
    for from_read in [true, false] {
        let dir = crash_at("m10_direct_before_claim");
        let (rt, ctx) = open(dir.path(), "m10_direct_lost");
        let start = rt.store.read_run(RUN).unwrap();
        assert_eq!(start.len(), 1);
        assert_eq!(start[0]["payload"]["studioTextSend"], true);
        assert_eq!(start[0]["payload"]["nativeRunBinding"]["journalLogId"], rt.store.last_committed_head().unwrap().log_id());
        assert!(boot(&rt, &ctx, dir.path(), "foreign-tenant", false).is_empty());
        assert!(boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, true).is_empty());
        assert_eq!(rt.store.read_run(RUN).unwrap().len(), 1);
        if from_read {
            rt.reconcile(&ctx, RUN).unwrap();
        } else {
            let result = boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, false);
            assert_eq!(result.len(), 1);
            assert_eq!(result[0].outcome, "fn3_reservation_not_owned");
        }
        let events = rt.store.read_run(RUN).unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1]["kind"], "run.failed");
        assert_eq!(events[1]["payload"]["reason"], "fn3_reservation_not_owned");
        let scope = rt.services.conversations.read_scope(&ctx, "workspace_fixture", Some("conversation_fixture"), None).unwrap();
        assert!(!rt.occupied(&scope).unwrap());
        assert_single_row(dir.path());
        assert!(!dir.path().join("native.jsonl").exists());
        drop(rt);
        let (next, ctx) = open(dir.path(), "reopened");
        assert!(boot(&next, &ctx, dir.path(), &ctx.projects.tenant_id, false).is_empty());
        let replay = next.drive_received_send(&ctx, RUN).unwrap();
        assert_eq!(replay.terminal_seq, events[1]["seq"].as_u64());
        assert!(replay.scheduled_seq.is_none() && replay.claim_seq.is_none() && replay.delivered_seq.is_none());
        assert_eq!(next.store.read_run(RUN).unwrap(), events);
        assert!(!dir.path().join("native.jsonl").exists());
        assert_single_row(dir.path());
    }
}

#[test]
fn direct_text_send_with_recoverable_reservation_is_not_failed_by_a_read() {
    let dir = crash_at("m10_direct_before_claim");
    let (rt, ctx) = open(dir.path(), "m10_reopened");
    rt.reconcile(&ctx, RUN).unwrap();
    assert_eq!(rt.store.read_run(RUN).unwrap().len(), 1);
    boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, false);
    assert_one_effect(&rt, &ctx, dir.path());
}

#[test]
fn a_generic_refusal_or_non_studio_start_cannot_fail_an_owned_send() {
    for (cut, host) in [
        ("m10_direct_before_claim", "m10_host_unavailable"),
        ("m10_direct_queue", "m10_direct_lost"),
        ("m10_direct_wrong_log", "m10_direct_lost"),
        ("m10_direct_voice", "m10_direct_lost"),
    ] {
        let dir = crash_at(cut);
        let (rt, ctx) = open(dir.path(), host);
        rt.reconcile(&ctx, RUN).unwrap();
        boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, false);
        assert_eq!(rt.store.read_run(RUN).unwrap().len(), 1, "{cut} / {host}");
        assert!(!dir.path().join("native.jsonl").exists());
    }
}

#[test]
fn same_process_admission_does_not_count_as_a_restart_and_explicit_stop_still_wins() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let (rt, ctx) = open(dir.path(), "m10_direct_lost");
    let mut command = send_command(dir.path());
    command["send"]["voiceTurn"] = json!(false);
    rt.admit_owner(&ctx, &command).unwrap();
    let (reader, other_ctx) = open(dir.path(), "m10_direct_lost");
    assert!(Arc::ptr_eq(&rt.store, &reader.store));
    reader.reconcile(&other_ctx, RUN).unwrap();
    assert_eq!(rt.store.read_run(RUN).unwrap().len(), 1);
    rt.cancel(&ctx, RUN, "user").unwrap();
    reader.reconcile(&other_ctx, RUN).unwrap();
    let events = rt.store.read_run(RUN).unwrap();
    assert_eq!(events.last().unwrap()["kind"], "run.cancelled");
    assert!(events.iter().all(|e| e["kind"] != "run.failed"));
    assert!(!dir.path().join("native.jsonl").exists());
}

#[test]
fn crash_before_user_row_recovers_the_prompt_before_the_failure_notice() {
    let dir = crash_at("m10_direct_before_row");
    let (rt, ctx) = open(dir.path(), "m10_direct_lost");
    assert!(transcript(dir.path()).read_all().unwrap().is_empty());
    rt.reconcile(&ctx, RUN).unwrap();
    rt.reconcile(&ctx, RUN).unwrap();
    assert_single_row(dir.path());
    let rows = transcript(dir.path()).read_all().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].message.role, "user");
    assert_eq!(rows[1].message.role, "assistant");
    assert_eq!(rows[1].message.run_id.as_deref(), Some(RUN));
    assert_eq!(rows[1].message.run_status.as_deref(), Some("failed"));
    assert!(!dir.path().join("native.jsonl").exists());
}

/// Audit 1.1.85.2 #2: the transcript refuses the Repair projection of a
/// lost direct Send (a locked or corrupt conversation file, a full disk).
/// Reads of the run keep working and leave it as it was; the startup resume
/// still reports the host's denial. Once the transcript accepts the row
/// again, the next read finishes the run as before.
#[test]
fn a_refused_repair_of_a_lost_direct_send_does_not_fail_reads_or_hide_the_restart_denial() {
    let dir = crash_at("m10_direct_before_row");
    let (rt, ctx) = open(dir.path(), "m10_direct_row_refused");
    assert!(transcript(dir.path()).read_all().unwrap().is_empty());
    let read = rt.reconcile(&ctx, RUN);
    assert!(read.is_ok(), "{:?}", read.err().map(|e| e.code));
    assert_eq!(rt.store.read_run(RUN).unwrap().len(), 1);
    let result = boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, false);
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].outcome, "fn3_reservation_not_owned");
    assert_eq!(rt.store.read_run(RUN).unwrap().len(), 1);
    assert!(transcript(dir.path()).read_all().unwrap().is_empty());
    assert!(!dir.path().join("native.jsonl").exists());
    drop(rt);
    let (rt, ctx) = open(dir.path(), "m10_direct_lost");
    rt.reconcile(&ctx, RUN).unwrap();
    let events = rt.store.read_run(RUN).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1]["payload"]["reason"], "fn3_reservation_not_owned");
    assert_single_row(dir.path());
    assert!(!dir.path().join("native.jsonl").exists());
}

#[test]
fn expired_claim_keeps_the_interrupted_tool_without_starting_a_successor() {
    let directory = crash_at("after_effect");
    let (rt, ctx) = open(directory.path(), "after_lease_expiry");
    let state = rt.reconcile(&ctx, RUN).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "interrupted");
    assert_eq!(
        state["recovery"]["uncertainToolCallId"],
        format!("external_{RUN}")
    );
    assert!(boot(&rt, &ctx, directory.path(), &ctx.projects.tenant_id, false).is_empty());
    assert_eq!(rt.store.list_runs_for_wire().unwrap().len(), 1);
    let facts = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert!(facts.claim_seq.is_some() && facts.delivered_seq.is_none());
    assert_eq!(
        std::fs::read_to_string(directory.path().join("native.jsonl"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["launch", "message"]
    );
}

struct CrashTranscript {
    scopes: Arc<dyn ConversationOwner>,
    cut_after_row: bool,
    cut_before_row: bool,
    cut_before_reply: bool,
    refuse_user_row: bool,
}
fn transcript(root: &Path) -> journal::Store<'_> {
    journal::Store::new(
        root,
        "workspace_fixture",
        "conversation_fixture",
        &journal::key("fixture"),
    )
    .unwrap()
}
impl ConversationOwner for CrashTranscript {
    fn archive_deletions(
        &self,
        c: &AgentContext,
        s: &RunScope,
    ) -> AgentResult<Vec<ArchiveDeletion>> {
        self.scopes.archive_deletions(c, s)
    }
    fn resolve(
        &self,
        c: &AgentContext,
        w: &str,
        id: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.scopes.resolve(c, w, id, key)
    }
    fn read_scope(
        &self,
        c: &AgentContext,
        w: &str,
        id: Option<&str>,
        key: Option<&str>,
    ) -> AgentResult<RunScope> {
        self.scopes.read_scope(c, w, id, key)
    }
    fn persist(&self, c: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        if w.role == "assistant" && self.cut_before_reply {
            std::process::exit(CUT);
        }
        if w.role == "user" && self.cut_before_row {
            std::process::exit(CUT);
        }
        if w.role == "user" && self.refuse_user_row {
            return Err(AgentError::new(503, "fixture_transcript_locked", "fixture_transcript_locked"));
        }
        let row = serde_json::from_value(json!({"id":w.message_id, "conversationId":w.scope.conversation_id,
            "runId":w.run_id, "role":w.role, "body":w.text, "createdAt":w.created_at, "title":"Fixture",
            "runStatus":w.metadata["status"].as_str().filter(|s| *s == "failed")})).unwrap();
        transcript(&w.scope.workspace_root)
            .append(
                &codevalanche_conversations::Context::new(c.projects.clone()),
                vec![row],
            )
            .unwrap();
        if w.role == "user" && self.cut_after_row {
            std::process::exit(CUT);
        }
        Ok(())
    }
    fn recorded_run_replies(&self, _: &AgentContext, scope: &RunScope, ids: &[&str]) -> AgentResult<Vec<bool>> {
        let rows = transcript(&scope.workspace_root).read_all().unwrap();
        Ok(ids.iter().map(|id| rows.iter().any(|r| r.message.role == "assistant"
            && r.message.run_id.as_deref() == Some(*id))).collect())
    }
}

fn assert_single_row(directory: &Path) {
    let users: Vec<_> = transcript(directory)
        .read_all()
        .unwrap()
        .into_iter()
        .map(|r| r.message)
        .filter(|m| m.role == "user")
        .collect();
    assert_eq!(users.len(), 1);
    assert_eq!(users[0].run_id.as_deref(), Some(RUN));
    assert_eq!(users[0].id, format!("desktop-run-user:{RUN}"));
    assert_eq!(users[0].body.to_utf8_lossy(), "A synthetic question");
}

fn assert_one_effect(rt: &NativeRuntime, ctx: &AgentContext, directory: &Path) {
    wait_settled(rt, ctx, RUN);
    assert!(rt.received_send(ctx, RUN).unwrap().is_some());
    let facts = rt.send_delivery_facts(ctx, RUN).unwrap();
    assert!(facts.claim_seq.is_some() && facts.terminal_seq.is_some());
    let events = rt.store.read_run(RUN).unwrap();
    let claims = events
        .iter()
        .filter(|event| {
            event["kind"] == "run.checkpointed" && event["payload"]["sendDelivery"] == "claimed"
        })
        .count();
    assert_eq!(claims, 1);
    assert_eq!(rt.store.list_runs_for_wire().unwrap().len(), 1);
    assert_single_row(directory);
    assert_eq!(
        std::fs::read_to_string(directory.join("native.jsonl"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["launch", "message"]
    );
}

#[test]
fn boot_after_the_user_row_uses_the_same_committed_admission() {
    let dir = crash_at("m10_after_row");
    let (rt, ctx) = open(dir.path(), "m10_reopened");
    assert_single_row(dir.path());
    assert!(boot(&rt, &ctx, dir.path(), "foreign-tenant", false).is_empty());
    assert!(boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, true).is_empty());
    assert!(rt.received_send(&ctx, RUN).unwrap().is_some());
    assert!(rt
        .send_delivery_facts(&ctx, RUN)
        .unwrap()
        .claim_seq
        .is_none());
    assert!(!dir.path().join("native.jsonl").exists());
    boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, false);
    assert_one_effect(&rt, &ctx, dir.path());
}

#[test]
fn committed_send_after_process_exit_before_any_transcript_write() {
    let dir = crash_at("m10_after_ack");
    let path = dir.path();
    assert!(transcript(path).read_all().unwrap().is_empty());
    std::fs::rename(path.join("journal/studio-send"), path.join("unavailable-staging")).unwrap();
    let (rt, ctx) = open(path, "m10_reopened");
    assert_eq!(rt.store.head_sequence(RUN).unwrap(), 1);
    assert_eq!(rt.store.list_runs_for_wire().unwrap().len(), 1);
    assert!(rt.received_send(&ctx, RUN).unwrap().is_some());
    rt.repair_send_prompts_for_conversation(&ctx, "workspace_fixture", "conversation_fixture").unwrap();
    assert_single_row(path);
    assert!(!path.join("native.jsonl").exists());
    let again = rt.admit_owner(&ctx, &send_command(path)).unwrap();
    assert!(again.replayed && again.run_id == RUN);
    boot(&rt, &ctx, path, &ctx.projects.tenant_id, false);
    drive(&rt, &ctx);
    assert_one_effect(&rt, &ctx, path);
}

#[test]
fn m10_boot_and_window_replay_after_the_row_share_one_claim() {
    let dir = crash_at("m10_after_row");
    let (rt, ctx) = open(dir.path(), "m10_reopened");
    let start = std::sync::Barrier::new(2);
    std::thread::scope(|threads| {
        threads.spawn(|| {
            start.wait();
            rt.admit_owner(&ctx, &send_command(dir.path())).unwrap();
            drive(&rt, &ctx);
        });
        start.wait();
        boot(&rt, &ctx, dir.path(), &ctx.projects.tenant_id, false);
    });
    assert_one_effect(&rt, &ctx, dir.path());
}

#[test]
fn m10_schedule_refusal_before_claim_can_retry_the_same_received_send() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let (rt, ctx) = open(dir.path(), "m10_schedule_refused");
    rt.admit_owner(&ctx, &send_command(dir.path())).unwrap();
    assert_eq!(
        rt.drive_received_send(&ctx, RUN).unwrap_err().code,
        "fixture_schedule_refused"
    );
    let refused = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert!(refused.scheduled_seq.is_some() && refused.claim_seq.is_none());
    assert!(rt.received_send(&ctx, RUN).unwrap().is_some());
    assert!(!dir.path().join("native.jsonl").exists());
    drop(rt);
    let (rt, ctx) = open(dir.path(), "m10_reopened");
    rt.admit_owner(&ctx, &send_command(dir.path())).unwrap();
    drive(&rt, &ctx);
    assert_one_effect(&rt, &ctx, dir.path());
}

#[test]
fn b2_stop_after_tool_requested_prevents_ready_claim_and_actor_effect() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let (rt, ctx) = open(dir.path(), "m10_stop_before_ready");
    rt.admit_owner(&ctx, &send_command(dir.path())).unwrap();
    let stopped = rt.drive_received_send(&ctx, RUN).unwrap();
    assert!(stopped.terminal_seq.is_some());
    assert!(stopped.scheduled_seq.is_none() && stopped.claim_seq.is_none());
    assert!(!dir.path().join("native.jsonl").exists());
}
