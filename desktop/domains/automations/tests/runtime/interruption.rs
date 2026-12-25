use super::*;

#[path = "checkpoint.rs"]
mod checkpoint;

#[path = "changes.rs"]
mod changes;

const SLOT: i64 = NOW + 60_000;
const BASE: &str = "/api/codevalanche-desktop/automations";

fn scheduled(d: &AutomationDomain, c: &AdmittedContext, w: &Workspace) -> String {
    let mut draft = body(w);
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    draft["retryPolicy"] = json!({"strategy":"fixed","maxAttempts":3,"baseDelayMs":1000});
    let created = d.handle(req(c, "POST", BASE, draft, NOW));
    assert_eq!(created.status, 200, "{}", created.body);
    format!(
        "{BASE}/{}",
        created.body["automation"]["id"].as_str().unwrap()
    )
}

fn reopen(p: &std::path::Path, w: &Workspace, agent: &Arc<Agent>) -> AutomationDomain {
    AutomationDomain::open(
        p.join("profile"),
        Arc::new(Projects(w.clone())),
        agent.clone(),
        Arc::new(Beat::default()),
    )
    .unwrap()
}

#[test]
fn explicit_stop_does_not_retry_late_failure_even_after_restart() {
    for delay in [2, 61_000] {
        let (p, d, agent, _, c, w) = fixture();
        let path = scheduled(&d, &c, &w);
        d.tick(&c, SLOT).unwrap();
        let first = agent.starts.lock().unwrap()[0].clone();
        let cancel = d.handle(req(
            &c,
            "POST",
            &format!("{path}/cancel"),
            json!({"workspaceRoot":w.root,"runId":first.lease.run_id}),
            SLOT + 1,
        ));
        assert_eq!(cancel.status, 200);
        drop(d);
        terminal(&agent, &first, CompletionOutcomeV1::Failed);
        let d = reopen(&p, &w, &agent);
        d.poll(&c, SLOT + delay).unwrap();
        d.tick(&c, SLOT + delay + 2_000).unwrap();
        assert_eq!(
            agent.starts.lock().unwrap().len(),
            1,
            "stop at delay {delay}"
        );
        assert!(d.custody_snapshot().unwrap().active.is_none());
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn canceled_terminal_while_asleep_is_not_rewritten_as_retryable_failure() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    let first = agent.starts.lock().unwrap()[0].clone();
    drop(d);
    terminal(&agent, &first, CompletionOutcomeV1::Canceled);
    let d = reopen(&p, &w, &agent);
    d.poll(&c, SLOT + 70_000).unwrap();
    d.tick(&c, SLOT + 72_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    let rows = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["outcome"], "canceled");
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn a_run_closed_by_the_restart_keeps_that_reason_in_its_history() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    let first = agent.starts.lock().unwrap()[0].clone();
    terminal(&agent, &first, CompletionOutcomeV1::Canceled);
    agent.terminals.lock().unwrap()[0].run_metadata.insert("interruptedByRestart".into(), json!(true));
    d.poll(&c, SLOT + 5_000).unwrap();
    let rows = WorkspaceStore::open(&w).unwrap().lock().unwrap().runs().unwrap();
    assert_eq!(rows[0]["outcome"], "canceled");
    assert_eq!(rows[0]["interruptedByRestart"], true);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn process_gone_after_admission_is_no_proof_of_failure() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    drop(d);
    *agent.absent.lock().unwrap() = true;
    let d = reopen(&p, &w, &agent);
    d.poll(&c, SLOT + 70_000).unwrap();
    assert!(d.custody_snapshot().unwrap().active.is_none());
    d.tick(&c, SLOT + 72_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    let rows = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["interruptedByRestart"], true);
    assert!(rows[0].get("retryScheduledFor").is_none());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

fn toggle(
    d: &AutomationDomain,
    c: &AdmittedContext,
    w: &Workspace,
    path: &str,
    enabled: bool,
    at: i64,
    tool: bool,
) {
    if tool {
        d.tool_set_automation_enabled(
            w,
            &json!({"automationId":path.rsplit('/').next().unwrap(),"enabled":enabled}),
            true,
            at,
        )
        .unwrap();
    } else {
        let r = d.handle(req(
            c,
            "PATCH",
            path,
            json!({"workspaceRoot":w.root,"enabled":enabled}),
            at,
        ));
        assert_eq!(r.status, 200, "{}", r.body);
    }
}

#[test]
fn pause_between_beats_never_owes_a_paused_slot() {
    for tool in [false, true] {
        let (p, d, agent, _, c, w) = fixture();
        let path = scheduled(&d, &c, &w);
        toggle(&d, &c, &w, &path, false, SLOT - 1, tool);
        toggle(&d, &c, &w, &path, true, SLOT + 1, tool);
        drop(d);
        let d = reopen(&p, &w, &agent);
        d.tick(&c, SLOT + 2).unwrap();
        assert!(agent.starts.lock().unwrap().is_empty());
        d.tick(&c, SLOT + 3_600_000).unwrap();
        assert_eq!(agent.starts.lock().unwrap().len(), 1);
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn pause_ends_before_next_slot_even_if_first_tick_is_late() {
    for tool in [true, false] {
        let (p, d, agent, _, c, w) = fixture();
        let path = scheduled(&d, &c, &w);
        toggle(&d, &c, &w, &path, false, SLOT - 10, tool);
        d.tick(&c, SLOT - 9).unwrap();
        toggle(&d, &c, &w, &path, true, SLOT - 1, tool);
        drop(d);
        let d = reopen(&p, &w, &agent);
        d.tick(&c, SLOT + 200_000).unwrap();
        assert_eq!(agent.starts.lock().unwrap().len(), 1);
        assert_eq!(
            agent.starts.lock().unwrap()[0].run["scheduledFor"],
            iso(SLOT).unwrap()
        );
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn pause_retires_deferred_work_after_a_collision() {
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    let r = d.handle(req(
        &c,
        "POST",
        &format!("{path}/run"),
        json!({"workspaceRoot":w.root}),
        SLOT - 10,
    ));
    assert_eq!(r.status, 200);
    d.tick(&c, SLOT).unwrap();
    let manual = agent.starts.lock().unwrap()[0].clone();
    terminal(&agent, &manual, CompletionOutcomeV1::Success);
    toggle(&d, &c, &w, &path, false, SLOT + 1, false);
    d.tick(&c, SLOT + 2).unwrap();
    toggle(&d, &c, &w, &path, true, SLOT + 3, false);
    d.tick(&c, SLOT + 4).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

// Stop the actual delivery state machine after its durable claim, before
// the workspace outbox has been drained or the native owner has been called.
fn claim_only(p: &std::path::Path) -> DeliveryLeaseV1 {
    claim_at(p, SLOT)
}

fn claim_at(p: &std::path::Path, at: i64) -> DeliveryLeaseV1 {
    use delivery::*;
    AuthorityStore::open(&p.join("profile/automation-delivery"))
        .unwrap()
        .transact(|s| {
            let p = s.authorities.values().next().unwrap().projection.clone();
            let mut a = AutomationDeliveryAuthority::new(s.clone());
            let AuthorityDecisionV1::Leased(l) =
                a.claim_due(&p.authority_id, &p.fingerprint, "interrupted", at)?
            else {
                panic!("claim")
            };
            *s = a.into_state();
            Ok(l)
        })
        .unwrap()
}

#[test]
fn pre_dispatch_crash_recovers_same_id_and_coalesces_days() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    let lease = claim_only(&p);
    drop(d);
    let now = SLOT + 4 * 86_400_000;
    let d = reopen(&p, &w, &agent);
    d.tick(&c, now).unwrap();
    let starts = agent.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0].lease.delivery_id, lease.delivery_id);
    assert_eq!(starts[0].lease.claim_id, lease.claim_id);
    assert_eq!(starts[0].run["triggerFired"], "catch_up");
    assert_eq!(starts[0].run["scheduledFor"], iso(SLOT).unwrap());
    assert!(starts[0].lease.lease_expires_at_ms > now);
    terminal(&agent, &starts[0], CompletionOutcomeV1::Success);
    drop(d);
    let d = reopen(&p, &w, &agent);
    d.tick(&c, now + 1).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    assert!(d.custody_snapshot().unwrap().active.is_none());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn pre_dispatch_crash_respects_pause_and_stale_skip_even_when_retry_canceled() {
    for skip in [true, false] {
        let (p, d, agent, _, c, w) = fixture();
        let mut draft = body(&w);
        draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
        draft["enabled"] = json!(true);
        draft["retryPolicy"] =
            json!({"strategy":"fixed","maxAttempts":3,"baseDelayMs":1000,"retryCanceled":true});
        if skip {
            draft["misfirePolicy"] = json!("skip");
        }
        let created = d.handle(req(&c, "POST", BASE, draft, NOW));
        let path = format!(
            "{BASE}/{}",
            created.body["automation"]["id"].as_str().unwrap()
        );
        claim_only(&p);
        if !skip {
            toggle(&d, &c, &w, &path, false, SLOT + 1, false);
        }
        drop(d);
        let d = reopen(&p, &w, &agent);
        d.tick(&c, SLOT + 151_000).unwrap();
        assert!(agent.starts.lock().unwrap().is_empty());
        let state = d.custody_snapshot().unwrap();
        assert!(state.active.is_none());
        assert!(state
            .authorities
            .values()
            .all(|r| r.retry_sources.is_empty()));
        let rows = WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap();
        assert_eq!(
            rows[0]["outcome"],
            if skip { "skipped" } else { "canceled" }
        );
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn pre_dispatch_crash_stop_before_poll_cancels_without_waiting_for_expiry() {
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    let lease = claim_only(&p);
    let result = d.handle(req(
        &c,
        "POST",
        &format!("{path}/cancel"),
        json!({"workspaceRoot":w.root,"runId":lease.run_id}),
        SLOT + 1,
    ));
    assert_eq!(result.status, 200);
    drop(d);
    let d = reopen(&p, &w, &agent);
    d.poll(&c, SLOT + 2).unwrap();
    assert!(d.custody_snapshot().unwrap().active.is_none());
    assert!(agent.starts.lock().unwrap().is_empty());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn disconnected_native_turn_keeps_its_error_without_automatic_effect_replay() {
    for code in [
        "claude_cli_connection_lost: transport unavailable",
        "automation_hosted_run_unsettled:interrupted",
        "opencode_event_stream_disconnected",
        "provider_timeout",
    ] {
        let (p, d, agent, _, c, w) = fixture();
        scheduled(&d, &c, &w);
        d.tick(&c, SLOT).unwrap();
        let first = agent.starts.lock().unwrap()[0].clone();
        terminal(&agent, &first, CompletionOutcomeV1::Failed);
        agent.terminals.lock().unwrap()[0]
            .run_metadata
            .insert("error".into(), json!(code));
        d.poll(&c, SLOT + 1).unwrap();
        drop(d);
        let d = reopen(&p, &w, &agent);
        d.tick(&c, SLOT + 5_000).unwrap();
        assert_eq!(agent.starts.lock().unwrap().len(), 1, "{code}");
        let rows = WorkspaceStore::open(&w)
            .unwrap()
            .lock()
            .unwrap()
            .runs()
            .unwrap();
        assert_eq!(rows[0]["error"], code);
        assert!(rows[0].get("retryScheduledFor").is_none());
        d.tick(&c, SLOT + 3_600_000).unwrap();
        let starts = agent.starts.lock().unwrap().clone();
        assert_eq!(starts.len(), 2);
        assert_eq!(
            starts[1].run["scheduledFor"],
            iso(SLOT + 3_600_000).unwrap()
        );
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn disconnected_durable_receipt_replayed_without_resending_the_request() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    let mut row = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap()
        .remove(0);
    row["outcome"] = json!("failed");
    row["finishedAt"] = json!(iso(SLOT + 2).unwrap());
    row["effectProofId"] = json!("native-run:fixture:interrupted");
    row["error"] = json!("automation_hosted_run_unsettled:interrupted");
    WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .write("native-success-evidence.json", &[row])
        .unwrap();
    drop(d);
    let d = reopen(&p, &w, &agent);
    d.poll(&c, SLOT + 120_000).unwrap();
    d.tick(&c, SLOT + 125_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    assert!(d.custody_snapshot().unwrap().active.is_none());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn disconnected_before_admission_confirmed_failure_retains_retry_policy() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    let first = agent.starts.lock().unwrap()[0].clone();
    terminal(&agent, &first, CompletionOutcomeV1::Failed);
    agent.terminals.lock().unwrap()[0].run_metadata.insert(
        "error".into(),
        json!("connection_new_run_unavailable: provider_timeout"),
    );
    d.poll(&c, SLOT + 1).unwrap();
    d.tick(&c, SLOT + 1000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    d.tick(&c, SLOT + 1001).unwrap();
    let starts = agent.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 2);
    assert_eq!(
        starts[1].lease.root_occurrence_id,
        first.lease.root_occurrence_id
    );
    assert_eq!(starts[1].lease.identity.attempt(), 2);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

fn wait_for(path: &std::path::Path) {
    let end = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while !path.exists() {
        assert!(std::time::Instant::now() < end, "worker barrier timed out");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[test]
fn process_worker() {
    let Ok(fixture_id) = std::env::var("AUTOMATION_SYNTHETIC_RACE_ID") else {
        return;
    };
    let id = uuid::Uuid::parse_str(&fixture_id).unwrap();
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(id.to_string());
    let (w, c) = fixture_identity(&p);
    let agent = Arc::new(Agent::default());
    *agent.crash_after_effect.lock().unwrap() = Some(p.clone());
    *agent.absent.lock().unwrap() = true;
    let domain = reopen(&p, &w, &agent);
    std::fs::write(p.join(format!("ready-{}", std::process::id())), b"").unwrap();
    wait_for(&p.join("go"));
    let tick = domain.tick(&c, SLOT).unwrap();
    assert_eq!(tick["automationErrors"], json!([]));
}

#[test]
fn process_pair_releases_locks_without_replaying_a_lost_ack() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    drop(d);
    let spawn = || {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "interruption::process_worker", "--nocapture"])
            .env("AUTOMATION_SYNTHETIC_RACE_ID", p.file_name().unwrap())
            .spawn()
            .unwrap()
    };
    let mut children = [spawn(), spawn()];
    for child in &children {
        wait_for(&p.join(format!("ready-{}", child.id())));
    }
    std::fs::write(p.join("go"), b"").unwrap();
    let mut codes = children
        .each_mut()
        .map(|child| child.wait().unwrap().code().unwrap());
    codes.sort();
    assert_eq!(codes, [0, 73]);
    let effects: Vec<_> = std::fs::read_dir(&p)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("effect-"))
        .map(|e| std::fs::read_to_string(e.path()).unwrap())
        .collect();
    let d = reopen(&p, &w, &agent);
    let active = d.custody_snapshot().unwrap().active.unwrap();
    assert_eq!(effects, vec![active.delivery_id]);
    // No answer from the worker means no new admission, even after expiry.
    assert!(d.poll(&c, SLOT + 70_000).is_err());
    *agent.absent.lock().unwrap() = true;
    d.tick(&c, SLOT + 71_000).unwrap();
    d.tick(&c, SLOT + 80_000).unwrap();
    assert!(d.custody_snapshot().unwrap().active.is_none());
    assert!(agent.starts.lock().unwrap().is_empty());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn daily_schedule_reopens_at_both_helsinki_transitions_without_a_second_effect() {
    for (before, slot) in [
        ("2026-03-28T15:00:00Z", "2026-03-29T01:00:00Z"),
        ("2026-10-24T15:00:00Z", "2026-10-25T00:30:00Z"),
    ] {
        let (p, d, agent, _, c, w) = fixture();
        let mut draft = body(&w);
        draft["trigger"] = json!({"type":"schedule","preset":"daily","time":"03:30"});
        draft["enabled"] = json!(true);
        assert_eq!(
            d.handle(req(&c, "POST", BASE, draft, millis(before).unwrap()))
                .status,
            200
        );
        drop(d);
        let at = millis(slot).unwrap();
        let d = reopen(&p, &w, &agent);
        d.tick(&c, at - 1).unwrap();
        assert!(agent.starts.lock().unwrap().is_empty());
        d.tick(&c, at).unwrap();
        let request = agent.starts.lock().unwrap()[0].clone();
        assert_eq!(request.lease.identity.scheduled_for_ms(), Some(at));
        terminal(&agent, &request, CompletionOutcomeV1::Success);
        drop(d);
        let d = reopen(&p, &w, &agent);
        d.tick(&c, at + 3_600_000).unwrap();
        assert_eq!(agent.starts.lock().unwrap().len(), 1);
        assert!(d.custody_snapshot().unwrap().active.is_none());
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn unchanged_beats_leave_the_durable_authority_file_untouched() {
    use std::time::{Duration, Instant, SystemTime};
    let (p, d, agent, _, c, w) = fixture();
    for i in 0..12 {
        let mut draft = body(&w);
        draft["name"] = json!(format!("Idle {i}"));
        draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
        draft["enabled"] = json!(true);
        assert_eq!(d.handle(req(&c, "POST", BASE, draft, NOW)).status, 200);
    }
    let path = p.join("profile/automation-delivery/authority-v1.json");
    d.tick(&c, NOW + 1).unwrap();
    let before = std::fs::read(&path).unwrap();
    let marker = SystemTime::UNIX_EPOCH + Duration::from_secs(1_500_000_000);
    let mut rewrites = 0;
    let start = Instant::now();
    for _ in 0..3 {
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(marker)
            .unwrap();
        let tick = d.tick(&c, NOW + 1).unwrap();
        assert_eq!(tick["automationsConsidered"], 12);
        assert_eq!(tick["automationErrors"], json!([]));
        assert_eq!(std::fs::read(&path).unwrap(), before);
        rewrites += usize::from(std::fs::metadata(&path).unwrap().modified().unwrap() != marker);
    }
    eprintln!(
        "36 idle checks in {:?}, beats rewriting identical state: {rewrites}/3",
        start.elapsed()
    );
    assert_eq!(rewrites, 0);
    d.tick(&c, SLOT).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    assert_ne!(std::fs::read(&path).unwrap(), before);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn pause_before_recovery_then_resume_does_not_revive_an_old_claim() {
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    claim_only(&p);
    toggle(&d, &c, &w, &path, false, SLOT + 1, false);
    drop(d);
    let d = reopen(&p, &w, &agent);
    toggle(&d, &c, &w, &path, true, SLOT + 1000, true);
    d.tick(&c, SLOT + 2000).unwrap();
    assert!(agent.starts.lock().unwrap().is_empty());
    assert!(d.custody_snapshot().unwrap().active.is_none());
    d.tick(&c, SLOT + 3_600_000).unwrap();
    let starts = agent.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 1);
    assert_eq!(
        starts[0].run["scheduledFor"],
        iso(SLOT + 3_600_000).unwrap()
    );
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn predicted_slot_is_the_first_actual_occurrence_across_transitions() {
    let (p, d, _, _, c, mut w) = fixture();
    scheduled(&d, &c, &w);
    let mut definition = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .definitions()
        .unwrap()
        .remove(0);
    let mut cases = Vec::new();
    for (tz, change) in [
        ("Europe/Helsinki", "2026-03-29T01:00:00Z"),
        ("Europe/Helsinki", "2026-10-25T01:00:00Z"),
        ("America/New_York", "2026-11-01T06:00:00Z"),
        ("Australia/Lord_Howe", "2026-04-04T15:00:00Z"),
        ("Australia/Lord_Howe", "2026-10-03T15:30:00Z"),
        ("Asia/Kathmandu", "2028-02-29T00:00:00Z"),
    ] {
        for preset in ["daily", "weekdays", "weekly", "hourly"] {
            for at in ["01:30", "02:15", "03:30", "00:00"] {
                definition.trigger = json!({"type":"schedule","preset":preset,"time":at});
                if preset == "weekly" {
                    definition.trigger["weekday"] = json!(7);
                }
                for delta in [
                    -86_400_000,
                    -3_600_001,
                    -1,
                    0,
                    1,
                    1_799_999,
                    1_800_000,
                    3_600_000,
                ] {
                    cases.push((definition.clone(), tz, millis(change).unwrap() + delta));
                }
            }
        }
    }
    let start = std::time::Instant::now();
    let predictions: Vec<_> = cases
        .iter()
        .map(|(a, tz, now)| {
            w.time_zone = (*tz).into();
            next_run(a, &w, *now).unwrap().unwrap()
        })
        .collect();
    eprintln!("{} next slots in {:?}", predictions.len(), start.elapsed());
    for ((a, tz, now), slot) in cases.into_iter().zip(predictions) {
        let spec = schedule_spec(&a.trigger).unwrap().unwrap();
        assert!(slot > now);
        assert_eq!(
            delivery::latest_due_occurrence(&spec, tz, now, slot - 1).unwrap(),
            None,
            "{tz} {now}"
        );
        assert_eq!(
            delivery::latest_due_occurrence(&spec, tz, now, slot).unwrap(),
            Some(slot),
            "{tz} {now}"
        );
    }
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn legacy_queue_after_expiry_cannot_resend_an_interrupted_effect() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    drop(d);
    // Reconstruct the retry issued by the previous version's expiry policy.
    let store = delivery::AuthorityStore::open(&p.join("profile/automation-delivery")).unwrap();
    store
        .transact_authority(|a| a.reconcile_expired(SLOT + 70_000))
        .unwrap();
    assert_eq!(
        store
            .read()
            .unwrap()
            .authorities
            .values()
            .next()
            .unwrap()
            .retry_sources
            .len(),
        1
    );
    let d = reopen(&p, &w, &agent);
    d.tick(&c, SLOT + 72_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    assert!(d
        .custody_snapshot()
        .unwrap()
        .authorities
        .values()
        .all(|r| r.retry_sources.is_empty()));
    let rows = WorkspaceStore::open(&w)
        .unwrap()
        .lock()
        .unwrap()
        .runs()
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["interruptedByRestart"], true);
    assert!(rows[0].get("retryScheduledFor").is_none());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn legacy_queue_requires_the_previous_attempts_proof_not_just_the_root() {
    for unsafe_retry in [true, false] {
        let (p, d, agent, _, c, w) = fixture();
        scheduled(&d, &c, &w);
        for at in [SLOT, SLOT + 2000] {
            d.tick(&c, at).unwrap();
            let current = agent.starts.lock().unwrap().last().unwrap().clone();
            terminal(&agent, &current, CompletionOutcomeV1::Failed);
            d.poll(&c, at + 1).unwrap();
        }
        let starts = agent.starts.lock().unwrap().clone();
        assert_eq!(starts.len(), 2);
        drop(d);
        if unsafe_retry {
            let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
            for name in ["native-success-evidence.json", "runs.json"] {
                let mut rows: Vec<Value> = g.read(name).unwrap();
                let child = rows
                    .iter_mut()
                    .find(|r| r["runId"] == starts[1].lease.run_id)
                    .unwrap();
                child["error"] = json!("claude_cli_connection_lost");
                g.write(name, &rows).unwrap();
            }
        }
        let d = reopen(&p, &w, &agent);
        d.tick(&c, SLOT + 4000).unwrap();
        assert_eq!(
            agent.starts.lock().unwrap().len(),
            if unsafe_retry { 2 } else { 3 }
        );
        assert!(d
            .custody_snapshot()
            .unwrap()
            .authorities
            .values()
            .all(|r| r.retry_sources.is_empty()));
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn manual_retry_of_an_automatic_attempt_consumes_its_pending_successor() {
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    for at in [SLOT, SLOT + 2000] {
        d.tick(&c, at).unwrap();
        let current = agent.starts.lock().unwrap().last().unwrap().clone();
        terminal(&agent, &current, CompletionOutcomeV1::Failed);
        d.poll(&c, at + 1).unwrap();
    }
    let previous = agent.starts.lock().unwrap()[1].clone();
    assert_eq!(previous.lease.identity.attempt(), 2);
    let response = d.handle(req(
        &c,
        "POST",
        &format!("{path}/retry"),
        json!({"workspaceRoot":w.root,"runId":previous.lease.run_id}),
        SLOT + 2_002,
    ));
    assert_eq!(response.status, 200, "{}", response.body);
    let manual = agent.starts.lock().unwrap()[2].clone();
    assert_eq!(manual.run["retryOfRunId"], previous.lease.run_id);
    assert_eq!(manual.run["attempt"], 3);
    terminal(&agent, &manual, CompletionOutcomeV1::Success);
    drop(d);
    let d = reopen(&p, &w, &agent);
    d.poll(&c, SLOT + 2_003).unwrap();
    d.tick(&c, SLOT + 4_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 3);
    assert!(d.custody_snapshot().unwrap().active.is_none());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn pending_retry_after_restart_shows_the_actual_attempt_and_due_time() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    for at in [SLOT, SLOT + 2000] {
        d.tick(&c, at).unwrap();
        let current = agent.starts.lock().unwrap().last().unwrap().clone();
        terminal(&agent, &current, CompletionOutcomeV1::Failed);
        d.poll(&c, at + 1).unwrap();
    }
    drop(d);
    let d = reopen(&p, &w, &agent);
    let item = a39_item(&d, &c, &w, SLOT + 2002);
    assert_eq!(item["pendingRetry"]["attempt"], 3);
    assert_eq!(item["pendingRetry"]["at"], iso(SLOT + 3001).unwrap());
    assert_eq!(item["retryAttemptsExhausted"], false);
    d.tick(&c, SLOT + 3001).unwrap();
    assert!(a39_item(&d, &c, &w, SLOT + 3002)["pendingRetry"].is_null());
    let last = agent.starts.lock().unwrap().last().unwrap().clone();
    terminal(&agent, &last, CompletionOutcomeV1::Failed);
    d.poll(&c, SLOT + 3003).unwrap();
    let item = a39_item(&d, &c, &w, SLOT + 3004);
    assert!(item["pendingRetry"].is_null());
    assert_eq!(item["retryAttemptsExhausted"], true);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn expired_retry_with_trimmed_history_does_not_block_every_workspace() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    let first = agent.starts.lock().unwrap()[0].clone();
    terminal(&agent, &first, CompletionOutcomeV1::Failed);
    d.poll(&c, SLOT + 1).unwrap();
    drop(d);
    // Bounded presentation history and a legacy source lacking a receipt.
    let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
    g.write::<Value>("runs.json", &[]).unwrap();
    g.write::<Value>("native-success-evidence.json", &[])
        .unwrap();
    drop(g);
    let d = reopen(&p, &w, &agent);
    let now = SLOT + delivery::RETRY_SOURCE_TTL_MS + 2;
    d.poll(&c, now).unwrap();
    assert!(d.custody_snapshot().unwrap().projections.is_empty());
    d.tick(&c, now).unwrap();
    let starts = agent.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[1].lease.identity.scheduled_for_ms(), Some(now - 2));
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn unchanged_running_observations_renew_custody_without_rewriting_history() {
    use std::time::{Duration, SystemTime};
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    *agent.running.lock().unwrap() = true;
    let path = w.metadata_root.join("automations/runs.json");
    let before = std::fs::read(&path).unwrap();
    let marker = SystemTime::UNIX_EPOCH + Duration::from_secs(1_500_000_000);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(marker)
        .unwrap();
    for at in [20_000, 40_000, 60_000, 80_000] {
        d.poll(&c, SLOT + at).unwrap();
    }
    let lease = d.custody_snapshot().unwrap().active.unwrap();
    assert_eq!(lease.heartbeat_at_ms, SLOT + 80_000);
    assert_eq!(std::fs::read(&path).unwrap(), before);
    assert_eq!(
        std::fs::metadata(&path).unwrap().modified().unwrap(),
        marker
    );
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn idle_full_history_still_detects_legacy_owners_and_a_changed_definition() {
    let (p, d, agent, _, c, w) = fixture();
    let paths: Vec<_> = (0..12).map(|_| scheduled(&d, &c, &w)).collect();
    let id = paths[0].rsplit('/').next().unwrap();
    let rows: Vec<_> = (0..120)
        .map(|n| {
            json!({
                "automationId":id,"runId":format!("old_{n}"),"mode":"local",
                "triggerFired":"manual","startedAt":iso(NOW-n-1).unwrap(),
                "outcome":if n==0 {"running"}else{"success"},
                "summary":"x".repeat(4096),"findings":[],"changedPaths":[]
            })
        })
        .collect();
    let store = WorkspaceStore::open(&w).unwrap();
    store.lock().unwrap().write("runs.json", &rows).unwrap();
    let start = std::time::Instant::now();
    for n in 1..=4 {
        let tick = d.tick(&c, NOW + n).unwrap();
        assert_eq!(tick["automationsConsidered"], 12);
        assert_eq!(tick["automationErrors"].as_array().unwrap().len(), 1);
        assert_eq!(
            tick["automationErrors"][0]["code"],
            "legacy_reconciliation_required"
        );
    }
    eprintln!("48 checks with 120 history entries: {:?}", start.elapsed());
    assert!(agent.starts.lock().unwrap().is_empty());
    let edit = d.handle(req(
        &c,
        "PATCH",
        &paths[1],
        json!({"workspaceRoot":w.root,"instructions":"new prompt"}),
        SLOT - 10,
    ));
    assert_eq!(edit.status, 200);
    d.tick(&c, SLOT - 1).unwrap();
    let id2 = paths[1].rsplit('/').next().unwrap();
    let state = d.custody_snapshot().unwrap();
    let current = state
        .authorities
        .values()
        .find(|r| r.projection.automation_id == id2)
        .unwrap();
    assert_eq!(current.projection.revision, 2);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn overdue_retry_batch_updates_history_and_receipts_once_after_a_week() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    let store = delivery::AuthorityStore::open(&p.join("profile/automation-delivery")).unwrap();
    let mut rows = Vec::new();
    store.transact_authority(|a| {
        let projection=a.state().authorities.values().next().unwrap().projection.clone();
        let id=&projection.authority_id;
        for i in 0..32 {
            let at=NOW+i;
            let l=a.claim_manual(id,&projection.fingerprint,"prior-owner",None,at)?;
            a.complete(id,&l.claim_id,"prior-owner",CompletionOutcomeV1::Failed,at)?;
            rows.push(json!({"runId":l.run_id,"automationId":projection.automation_id,"triggerFired":"manual",
                "outcome":"failed","mode":"local","startedAt":iso(at).unwrap(),"findings":[],"changedPaths":[],
                "nativeAuthority":{"authorityId":id},"nativeDelivery":{"deliveryId":l.delivery_id},
                "retryScheduledFor":iso(at+1000).unwrap(),"retryAttemptsExhausted":false,"summary":format!("old {i}")}));
            while let Some(e)=a.state().projections.first().cloned() {
                a.acknowledge_projection(&e.projection_id,at)?;
            }
        }
        Ok(())
    }).unwrap();
    let ws = WorkspaceStore::open(&w).unwrap();
    ws.lock().unwrap().write("runs.json", &rows).unwrap();
    drop(d);
    let now = NOW + delivery::RETRY_SOURCE_TTL_MS + 40;
    let d = reopen(&p, &w, &agent);
    let start = std::time::Instant::now();
    d.poll(&c, now).unwrap();
    eprintln!(
        "32 overdue notifications under the workspace lock: {:?}",
        start.elapsed()
    );
    assert!(d.custody_snapshot().unwrap().projections.is_empty());
    assert!(agent.starts.lock().unwrap().is_empty());
    drop(d);
    let d = reopen(&p, &w, &agent);
    d.poll(&c, now + 1).unwrap();
    let guard = ws.lock().unwrap();
    let receipts: Vec<Value> = guard.read("native-projections.json").unwrap();
    assert_eq!(receipts.len(), 32);
    let actual = guard.runs().unwrap();
    assert_eq!(actual.len(), 32);
    for row in actual {
        assert!(row.get("retryScheduledFor").is_none());
        assert_eq!(row["retryAttemptsExhausted"], true);
        assert_eq!(row["nativeProjections"].as_array().unwrap().len(), 1);
        assert!(receipts.iter().any(|e| e["runId"] == row["runId"]
            && e["projectionId"] == row["nativeProjections"][0]["projectionId"]));
        assert_eq!(row["outcome"], "failed");
    }
    drop(guard);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn receipt_replay_honors_stop_accepted_after_proof_but_before_history() {
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    let first = agent.starts.lock().unwrap()[0].clone();
    {
        let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
        let mut row = g.runs().unwrap().remove(0);
        row["effectProofId"] = json!("native-failed");
        row["outcome"] = json!("failed");
        row["finishedAt"] = json!(iso(SLOT + 1).unwrap());
        g.write("native-success-evidence.json", &[row]).unwrap();
    }
    drop(d);
    let d = reopen(&p, &w, &agent);
    let cancel = d.handle(req(
        &c,
        "POST",
        &format!("{path}/cancel"),
        json!({"workspaceRoot":w.root,"runId":first.lease.run_id}),
        SLOT + 2,
    ));
    assert_eq!(cancel.status, 200);
    d.poll(&c, SLOT + 3).unwrap();
    d.tick(&c, SLOT + 2000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    let last = a39_item(&d, &c, &w, SLOT + 2001);
    assert_eq!(last["lastRun"]["cancelRequestedAt"], iso(SLOT + 2).unwrap());
    assert!(last["pendingRetry"].is_null());
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn receipt_replay_rejects_mismatched_custody_before_applying_a_stop_decision() {
    for invalid in ["authority", "root", "automation", "proof", "oversized"] {
        let (p, d, agent, _, c, w) = fixture();
        a39_schedule(&d, &c, &w);
        let first = a39_start(&d, &c, &agent, SLOT);
        {
            let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
            let mut row = g.runs().unwrap().remove(0);
            row["effectProofId"] = json!("native-success");
            row["outcome"] = json!("success");
            row["finishedAt"] = json!(iso(SLOT + 1).unwrap());
            row["stopDecision"] = json!({"decision":"stop","reason":"done"});
            match invalid {
                "authority" => row["nativeAuthority"]["authorityId"] = json!("another"),
                "root" => row["nativeRoot"]["rootOccurrenceId"] = json!("a different slot"),
                "automation" => row["automationId"] = json!("other"),
                "oversized" => row["effectProofId"] = json!("x".repeat(257)),
                _ => row["effectProofId"] = json!(""),
            }
            g.write("native-success-evidence.json", &[row]).unwrap();
        }
        drop(d);
        let d = reopen(&p, &w, &agent);
        assert!(d.poll(&c, SLOT + 70_000).is_err(), "{invalid}");
        assert_eq!(
            d.custody_snapshot().unwrap().active.unwrap().delivery_id,
            first.lease.delivery_id
        );
        let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
        assert!(g.definitions().unwrap()[0].enabled);
        assert_eq!(g.runs().unwrap()[0]["outcome"], "running");
        assert_eq!(agent.starts.lock().unwrap().len(), 1);
        drop(g);
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn receipt_replay_never_stores_a_proof_that_cannot_be_acked() {
    let (p, d, agent, _, c, w) = fixture();
    a39_schedule(&d, &c, &w);
    let first = a39_start(&d, &c, &agent, SLOT);
    terminal(&agent, &first, CompletionOutcomeV1::Success);
    agent.terminals.lock().unwrap()[0].effect_proof_id = "x".repeat(257);
    assert!(d.poll(&c, SLOT + 1).is_err());
    let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
    assert_eq!(g.runs().unwrap()[0]["outcome"], "running");
    assert!(g
        .read::<Vec<Value>>("native-success-evidence.json")
        .unwrap()
        .is_empty());
    drop(g);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

#[test]
fn cooldown_computed_after_restart_does_not_erase_due_slot_or_skip_reason() {
    const HOUR: i64 = 3_600_000;
    for (policy, cooldown_ms, skipped) in [
        ("run_once", 60_000, None),
        ("skip", 60_000, Some("misfire_policy")),
        ("run_once", 4 * HOUR, Some("cooldown")),
    ] {
        let (p, d, agent, _, c, w) = fixture();
        let mut draft = body(&w);
        draft["trigger"] = json!({"type":"schedule","preset":"hourly","time":"0:01"});
        draft["enabled"] = json!(true);
        draft["misfirePolicy"] = json!(policy);
        draft["cooldown"] =
            json!({"enabled":true,"afterConsecutiveFailures":1,"cooldownMs":cooldown_ms});
        assert_eq!(d.handle(req(&c, "POST", BASE, draft, NOW)).status, 200);
        d.tick(&c, SLOT).unwrap();
        let first = agent.starts.lock().unwrap()[0].clone();
        terminal(&agent, &first, CompletionOutcomeV1::Failed);
        d.poll(&c, SLOT + 1).unwrap();
        // Close before a scheduler pass can refresh the cooldown from history.
        drop(d);
        let d = reopen(&p, &w, &agent);
        let wake = SLOT + 3 * HOUR + HOUR / 2;
        let tick = d.tick(&c, wake).unwrap();
        let key = if let Some(reason) = skipped {
            assert_eq!(tick["skipped"][0]["skipReason"], reason, "{tick}");
            "skipped"
        } else {
            assert_eq!(tick["fired"].as_array().unwrap().len(), 1, "{tick}");
            "fired"
        };
        assert_eq!(tick[key][0]["scheduledFor"], iso(SLOT + 3 * HOUR).unwrap());
        let again = d.tick(&c, wake + 1).unwrap();
        assert_eq!(again["fired"], json!([]));
        assert_eq!(again["skipped"], json!([]));
        assert_eq!(
            agent.starts.lock().unwrap().len(),
            1 + usize::from(skipped.is_none())
        );
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn retry_claim_interrupted_before_dispatch_resumes_only_the_proved_attempt() {
    for case in ["second", "third", "expired", "ambiguous", "pause", "stop"] {
        let (p, d, agent, _, c, w) = fixture();
        let path = scheduled(&d, &c, &w);
        let attempts = if case == "third" { 2 } else { 1 };
        for n in 0..attempts {
            let at = SLOT + n * 2_000;
            d.tick(&c, at).unwrap();
            let request = agent.starts.lock().unwrap().last().unwrap().clone();
            terminal(&agent, &request, CompletionOutcomeV1::Failed);
            d.poll(&c, at + 1).unwrap();
        }
        let at = SLOT + attempts * 2_000;
        let lease = claim_at(&p, at);
        assert!(matches!(
            lease.identity,
            delivery::DeliveryIdentityV1::Retry { .. }
        ));
        drop(d);
        if case == "ambiguous" {
            let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
            let mut rows: Vec<Value> = g.read("native-success-evidence.json").unwrap();
            rows[0]["error"] = json!("provider_timeout");
            g.write("native-success-evidence.json", &rows).unwrap();
        }
        let d = reopen(&p, &w, &agent);
        if case == "pause" {
            toggle(&d, &c, &w, &path, false, at + 1, false);
            toggle(&d, &c, &w, &path, true, at + 2, false);
        }
        if case == "stop" {
            let response = d.handle(req(
                &c,
                "POST",
                &format!("{path}/cancel"),
                json!({"workspaceRoot":w.root,"runId":lease.run_id}),
                at + 1,
            ));
            assert_eq!(response.status, 200);
        }
        let now = at
            + if case == "expired" {
                delivery::RETRY_SOURCE_TTL_MS
            } else {
                80_000
            };
        d.poll(&c, now).unwrap();
        let count = attempts as usize;
        if matches!(case, "second" | "third") {
            let starts = agent.starts.lock().unwrap().clone();
            assert_eq!(starts.len(), count + 1, "{case}");
            assert_eq!(starts[count].lease.delivery_id, lease.delivery_id);
            assert_eq!(starts[count].run["attempt"], count + 1);
            assert_eq!(starts[count].run["triggerFired"], "retry");
            terminal(&agent, &starts[count], CompletionOutcomeV1::Success);
            drop(d);
            let d = reopen(&p, &w, &agent);
            d.tick(&c, now + 1).unwrap();
            assert_eq!(agent.starts.lock().unwrap().len(), count + 1);
            assert!(d.custody_snapshot().unwrap().active.is_none());
            drop(d);
        } else {
            assert_eq!(agent.starts.lock().unwrap().len(), count, "{case}");
            assert!(d.custody_snapshot().unwrap().active.is_none(), "{case}");
            drop(d);
        }
        std::fs::remove_dir_all(p).unwrap();
    }
}

#[test]
fn hundred_schedules_unchanged_then_one_due_and_one_damaged_cache() {
    let (p, d, agent, _, c, w) = fixture();
    let mut draft = body(&w);
    draft["instructions"] = json!("work".repeat(900));
    draft["enabled"] = json!(true);
    draft["trigger"] = json!({"type":"schedule","preset":"daily","time":"19:30"});
    let mut defs: Vec<_> = (0..100)
        .map(|_| create_definition(&w, &draft, &[], NOW).unwrap())
        .collect();
    defs[76].trigger = json!({"type":"schedule","preset":"hourly","time":"0:01"});
    let store = delivery::AuthorityStore::open(&p.join("profile/automation-delivery")).unwrap();
    let name = format!("native-definitions-{}.json", store.identity());
    let mut cached = vec![];
    store.transact_authority(|a| {
        for def in &defs {
            let captured = capture_definition(def).unwrap();
            let projection = projection(def,&w,&captured,None,false).unwrap();
            cached.push(json!({"nativeStoreId":store.identity(),"authorityId":projection.authority_id,"definitionFingerprint":projection.definition_fingerprint,"definition":captured}));
            a.upsert_authority(projection.clone(),delivery::UpsertModeV1::Disabled,NOW)?;
            a.activate_authority(&projection.authority_id,projection.fingerprint,&[],NOW)?;
        }
        Ok(())
    }).unwrap();
    let workspace = WorkspaceStore::open(&w).unwrap();
    {
        let g = workspace.lock().unwrap();
        g.write_definitions(&defs).unwrap();
        g.write(&name, &cached).unwrap();
    }
    let start = std::time::Instant::now();
    for at in [NOW + 1, NOW + 2] {
        let tick = d.tick(&c, at).unwrap();
        assert_eq!(tick["automationsConsidered"], 100);
        assert_eq!(tick["automationErrors"], json!([]));
        assert!(agent.starts.lock().unwrap().is_empty());
    }
    eprintln!("200 idle checks, 100 definitions: {:?}", start.elapsed());
    cached[75]["definition"]["instructions"] = json!("different");
    workspace.lock().unwrap().write(&name, &cached).unwrap();
    let tick = d.tick(&c, SLOT).unwrap();
    assert_eq!(tick["fired"][0]["automationId"], defs[76].id);
    assert_eq!(tick["automationErrors"].as_array().unwrap().len(), 1);
    assert_eq!(
        tick["automationErrors"][0]["code"],
        "automation_definition_fingerprint_conflict"
    );
    assert_eq!(tick["automationErrors"][0]["automationId"], defs[75].id);
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

/// F04-D8: the owner's own automations wait for the pause too: the slots that
/// passed are one run after it, and "run now" still runs during it.
#[test]
fn f04_the_owners_automation_waits_for_the_pause_and_runs_once_after_it() {
    const HOUR: i64 = 60 * 60_000;
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    d.tick(&c, NOW).unwrap();
    *agent.held.lock().unwrap() = true;
    for hour in 0..4 {
        let beat = d.tick(&c, SLOT + hour * HOUR).unwrap();
        assert_eq!((beat["fired"].clone(), beat["automationErrors"].clone()), (json!([]), json!([])), "{beat}");
    }
    assert!(agent.starts.lock().unwrap().is_empty(), "nothing starts by itself during the pause");

    let now = SLOT + 3 * HOUR + 60_000;
    let asked = d.handle(req(&c, "POST", &format!("{path}/run"), json!({"workspaceRoot":w.root}), now));
    assert_eq!(asked.status, 200, "{}", asked.body);
    let manual = agent.starts.lock().unwrap()[0].clone();
    assert!(manual.lease.identity.scheduled_for_ms().is_none(), "the owner asked for it");
    terminal(&agent, &manual, CompletionOutcomeV1::Success);
    d.poll(&c, now + 1).unwrap();

    *agent.held.lock().unwrap() = false;
    for beat in 0..3 {
        d.tick(&c, now + HOUR / 2 + beat * 1_000).unwrap();
        let last = agent.starts.lock().unwrap().last().unwrap().clone();
        terminal(&agent, &last, CompletionOutcomeV1::Success);
        d.poll(&c, now + HOUR / 2 + beat * 1_000 + 1).unwrap();
    }
    assert_eq!(agent.starts.lock().unwrap().len(), 2, "four missed slots are one run");
    drop(d);
    std::fs::remove_dir_all(p).unwrap();
}

/// A failed run's automatic retry waits too; and a slot the app had claimed but
/// not started when it closed is let go when it opens again on a paused project.
#[test]
fn f04_the_pause_holds_the_owners_retries_and_unstarted_claims() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    d.tick(&c, SLOT).unwrap();
    let first = agent.starts.lock().unwrap()[0].clone();
    terminal(&agent, &first, CompletionOutcomeV1::Failed);
    d.poll(&c, SLOT + 1).unwrap();
    *agent.held.lock().unwrap() = true;
    d.tick(&c, SLOT + 5_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1, "no retry during the pause");
    *agent.held.lock().unwrap() = false;
    d.tick(&c, SLOT + 6_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 2, "the retry comes after it");
    drop(d);
    std::fs::remove_dir_all(p).unwrap();

    for held in [false, true] {
        let (p, d, agent, _, c, w) = fixture();
        scheduled(&d, &c, &w);
        d.tick(&c, SLOT).unwrap();
        drop(d);
        {
            let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
            let mut row = g.runs().unwrap()[0].clone();
            row["admissionState"] = json!("pending");
            row.as_object_mut().unwrap().remove("agentRunId");
            g.upsert_run(row).unwrap();
        }
        *agent.held.lock().unwrap() = held;
        let d = reopen(&p, &w, &agent);
        d.poll(&c, SLOT + 1_000).unwrap();
        assert_eq!(agent.starts.lock().unwrap().len(), if held { 1 } else { 2 }, "held {held}");
        assert_eq!(d.custody_snapshot().unwrap().active.is_none(), held);
        drop(d);
        std::fs::remove_dir_all(p).unwrap();
    }
}
