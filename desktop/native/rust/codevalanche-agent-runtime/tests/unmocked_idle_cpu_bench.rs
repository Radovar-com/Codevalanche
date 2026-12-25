//! Unmocked multi-provider idle CPU & NTFS-call benchmark (3x Claude + 1x Codex + 1x ACP).
//! Unlike mocked labs where `ModelReservation::assert_current()` is `Ok(())`,
//! this exercises real NTFS file reads on BOTH `ActorAuthority::assert_current()`
//! AND `ModelReservation::assert_current()`, plus a live `BridgeHost` listener
//! and real `codevalanche-agent-process-host.exe` children.
//!
//! Run with:
//! `cargo test -p codevalanche-agent-runtime --test unmocked_idle_cpu_bench -- --ignored --nocapture`
#[path = "support/actors.rs"]
mod support;

use codevalanche_agent_process::SetupGuard;
use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

struct DiskAuthority {
    manifest: PathBuf,
    deletions: PathBuf,
    full_calls: AtomicUsize,
    idle_calls: AtomicUsize,
    revoked: AtomicBool,
}
impl ActorAuthority for DiskAuthority {
    fn before_setup(&self) -> std::io::Result<Box<dyn SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.full_calls.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            return Err(AgentError::new(409, "revoked", "revoked"));
        }
        // Mirror SessionRunGrant::assert_current() -> manifest + archive-deletions.json reads
        let _ = std::fs::read(&self.manifest);
        let _ = std::fs::read(&self.deletions);
        Ok(())
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        self.idle_calls.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            Some(Err(AgentError::new(409, "revoked", "revoked")))
        } else {
            Some(Ok(()))
        }
    }
}

struct DiskModel {
    inner: Arc<dyn ModelReservation>,
    script: PathBuf,
    secret_epoch: PathBuf,
    credentials: PathBuf,
    full_calls: AtomicUsize,
    idle_calls: AtomicUsize,
    revoked: AtomicBool,
}
impl ModelReservation for DiskModel {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.full_calls.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            return Err(AgentError::new(409, "model_revoked", "model_revoked"));
        }
        // Mirror Fn2Reservation::assert_current() NTFS checks:
        // secret_authority_current() + account_binding.change() + executable/home metadata
        let _ = std::fs::read(&self.secret_epoch);
        let _ = std::fs::metadata(&self.credentials);
        let _ = std::fs::read(&self.credentials);
        let _ = std::fs::metadata(&self.script);
        Ok(())
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        self.idle_calls.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            Some(Err(AgentError::new(409, "model_revoked", "model_revoked")))
        } else {
            Some(Ok(()))
        }
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let mut m = self
            .inner
            .launch_material(&[self.script.to_string_lossy().into_owned()])?;
        m.executable = std::env::var_os("FN3_TEST_NODE")
            .expect("set FN3_TEST_NODE")
            .into();
        Ok(m)
    }
}

struct RetainingSink;
impl ActorEventSink for RetainingSink {
    fn retain_idle_process(&self) -> bool {
        true
    }
    fn commit(&self, _: Value) -> AgentResult<()> {
        Ok(())
    }
    fn result(&self, _: ActorResult) -> AgentResult<()> {
        Ok(())
    }
}

#[cfg(windows)]
fn process_cpu_100ns() -> (u64, u64) {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    let mut create = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut exit = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut kernel = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut user = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    unsafe {
        GetProcessTimes(GetCurrentProcess(), &mut create, &mut exit, &mut kernel, &mut user);
    }
    let to_u64 = |ft: FILETIME| ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
    (to_u64(kernel), to_u64(user))
}

#[cfg(not(windows))]
fn process_cpu_100ns() -> (u64, u64) {
    (0, 0)
}

#[test]
#[ignore = "CPU benchmark run by hand on an idle machine; idles 10 s and measures process CPU"]
fn unmocked_idle_cpu_five_retained_conversations() {
    let temp = support::temporary();
    let manifest = temp.path().join("manifest.json");
    let deletions = temp.path().join("archive-deletions.json");
    let secret_epoch = temp.path().join("secret-authority.json");
    let credentials = temp.path().join("credentials.json");
    std::fs::write(&manifest, r#"{"id":"ws_bench","tenantId":"t"}"#).unwrap();
    std::fs::write(&deletions, r#"[]"#).unwrap();
    std::fs::write(&secret_epoch, r#"{"version":1,"epoch":"e1"}"#).unwrap();
    std::fs::write(&credentials, r#"{"token":"synthetic"}"#).unwrap();

    let claude_script = temp.path().join("claude_bench.cjs");
    std::fs::write(&claude_script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  if (r.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'claude-bench' });
    send({ type: 'assistant', message: { role: 'assistant', id: 'm1', model: 'fixture-model', content: [{ type: 'text', text: 'ok' }] } });
    send({ type: 'result', subtype: 'success', session_id: 'claude-bench', result: 'ok', is_error: false, num_turns: 1 });
  }
});
"#).unwrap();

    let codex_script = temp.path().join("codex_bench.cjs");
    std::fs::write(&codex_script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (r.method === 'initialize') {
    send({ id: r.id, result: { userAgent: 'codex-fixture' } });
  } else if (r.method === 'account/read') {
    send({ id: r.id, result: { account: { type: 'chatgpt', id: 'acct-a' } } });
  } else if (r.method === 'permissionProfile/list') {
    send({ id: r.id, result: { data: [{ id: ':read-only', description: null, allowed: true }], nextCursor: null } });
  } else if (r.method === 'config/read') {
    send({ id: r.id, result: { config: { approval_policy: 'on-request', approvals_reviewer: 'user' } } });
  } else if (r.method === 'thread/start') {
    send({ id: r.id, result: { thread: { id: 'thr_bench' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' } });
  } else if (r.method === 'turn/start') {
    send({ id: r.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_bench', turnId: 'turn_1', itemId: 'i1', delta: 'ok' } });
    send({ method: 'item/completed', params: { threadId: 'thr_bench', turnId: 'turn_1', item: { id: 'i1', type: 'agentMessage', text: 'ok' } } });
    send({ method: 'turn/completed', params: { threadId: 'thr_bench', turn: { id: 'turn_1', status: 'completed' } } });
  }
});
"#).unwrap();

    let acp_script = temp.path().join("acp_bench.cjs");
    std::fs::write(&acp_script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (r.method === 'initialize') {
    send({ jsonrpc: '2.0', id: r.id, result: { protocolVersion: 1 } });
  } else if (r.method === 'session/new') {
    send({ jsonrpc: '2.0', id: r.id, result: { sessionId: 'acp_bench' } });
  } else if (r.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_bench', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    send({ jsonrpc: '2.0', id: r.id, result: { stopReason: 'end_turn' } });
  }
});
"#).unwrap();

    // Hold a live BridgeHost listener just like production Claude runs do.
    let _bridge = codevalanche_claude_permission_bridge::host::BridgeHost::reserve().unwrap();

    let mut auths = Vec::new();
    let mut models = Vec::new();
    let mut running = Vec::new();

    let make_res = |script: &PathBuf| {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let base = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
        let auth = Arc::new(DiskAuthority {
            manifest: manifest.clone(),
            deletions: deletions.clone(),
            full_calls: 0.into(),
            idle_calls: 0.into(),
            revoked: false.into(),
        });
        let model = Arc::new(DiskModel {
            inner: base.model,
            script: script.clone(),
            secret_epoch: secret_epoch.clone(),
            credentials: credentials.clone(),
            full_calls: 0.into(),
            idle_calls: 0.into(),
            revoked: false.into(),
        });
        let resources = ActorResources {
            authority: auth.clone(),
            model: model.clone(),
            sink: Arc::new(RetainingSink),
            ..base
        };
        (resources, auth, model)
    };

    // 3x Claude + 1x Codex + 1x ACP
    for _ in 0..3 {
        let (resources, auth, model) = make_res(&claude_script);
        let actor = actors::claude::spawn(
            resources,
            actors::claude::ClaudeRun {
                helper: support::helper(),
                launch_options: json!({"model":"fixture-model","streamInput":true}),
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"hi"}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            },
            4,
        );
        auths.push(auth);
        models.push(model);
        running.push(actor);
    }
    {
        let (resources, auth, model) = make_res(&codex_script);
        let actor = actors::codex::spawn(
            resources,
            actors::codex::CodexRun {
                startup: actors::codex::CodexStartup::default(),
                operation: actors::codex::CodexOperation::Turn,
                helper: support::helper(),
                args: vec![],
                initialize: json!({"clientInfo":{"name":"test","version":"1"}}),
                thread: actors::codex::ThreadAction::Start(json!({})),
                turn: json!({"input":[{"type":"text","text":"hi"}]}),
                known_secrets: vec![],
                base_time_ms: 0,
                image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
                plugin: None,
            },
            4,
        );
        auths.push(auth);
        models.push(model);
        running.push(actor);
    }
    {
        let (resources, auth, model) = make_res(&acp_script);
        let actor = actors::acp::spawn(
            resources,
            actors::acp::AcpRun {
                helper: support::helper(),
                args: vec![],
                initialize: json!({"protocolVersion":1}),
                session: json!({"cwd":temp.path().to_string_lossy()}),
                prompt: json!({"prompt":[{"type":"text","text":"hi"}]}),
            },
            4,
        );
        auths.push(auth);
        models.push(model);
        running.push(actor);
    }

    for actor in &running {
        support::wait_until(|| actor.handle.is_retained());
    }
    // Settle into steady idle
    std::thread::sleep(Duration::from_millis(200));

    let auth_before: usize = auths.iter().map(|a| a.full_calls.load(Ordering::Acquire)).sum();
    let model_before: usize = models.iter().map(|m| m.full_calls.load(Ordering::Acquire)).sum();
    let (k0, u0) = process_cpu_100ns();
    let t0 = Instant::now();

    std::thread::sleep(Duration::from_secs(10));

    let elapsed = t0.elapsed();
    let (k1, u1) = process_cpu_100ns();
    let auth_delta: usize = auths.iter().map(|a| a.full_calls.load(Ordering::Acquire)).sum::<usize>() - auth_before;
    let model_delta: usize = models.iter().map(|m| m.full_calls.load(Ordering::Acquire)).sum::<usize>() - model_before;

    let kernel_ms = (k1 - k0) as f64 / 10_000.0;
    let user_ms = (u1 - u0) as f64 / 10_000.0;
    let total_ms = kernel_ms + user_ms;
    let wall_ms = elapsed.as_secs_f64() * 1000.0;
    let core_pct = (total_ms / wall_ms) * 100.0;

    // Measure wake latency on all 3 provider families while parked
    let mut wake_latencies_ms = Vec::new();
    for &idx in &[0usize, 3usize, 4usize] {
        let start = Instant::now();
        let reply = running[idx]
            .handle
            .submit(ControlCommand::Effort {
                picked_choice: codevalanche_agent_runtime::ports::ModelChoice {
                    connection_id: "c".into(),
                    driver_id: "d".into(),
                    model_id: "other".into(),
                    harness_id: "h".into(),
                },
                effort: Some("high".into()),
            })
            .unwrap()
            .recv_timeout(Duration::from_secs(2))
            .unwrap();
        assert_eq!(reply, ControlReply::NextTurn);
        wake_latencies_ms.push(start.elapsed().as_secs_f64() * 1000.0);
    }

    println!(
        "UNMOCKED_IDLE_BENCH_RESULT: wall_ms={:.1} total_cpu_ms={:.1} kernel_ms={:.1} user_ms={:.1} core_pct={:.2}% auth_disk_calls={} ({:.2}/s) model_disk_calls={} ({:.2}/s) wake_ms=[claude={:.2}, codex={:.2}, acp={:.2}]",
        wall_ms,
        total_ms,
        kernel_ms,
        user_ms,
        core_pct,
        auth_delta,
        auth_delta as f64 / elapsed.as_secs_f64(),
        model_delta,
        model_delta as f64 / elapsed.as_secs_f64(),
        wake_latencies_ms[0],
        wake_latencies_ms[1],
        wake_latencies_ms[2],
    );

    for actor in running {
        actor.handle.retire();
        let done = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(done.closure_confirmed);
    }

    // Strict regression guards:
    // 5 parked conversations over 10s at 2.5s safety-net refresh = ~20 calls (<= 30)
    // vs ~3,800 model calls on Astra's fa67fdaa22!
    assert!(
        auth_delta <= 30,
        "too many authority NTFS calls in 10s idle across 5 providers: {auth_delta}"
    );
    assert!(
        model_delta <= 30,
        "too many model NTFS calls in 10s idle across 5 providers: {model_delta}"
    );
    assert!(
        core_pct < 3.0,
        "unmocked 5-provider idle CPU must be < 3.0% of 1 core, got {core_pct:.2}%"
    );
}

/// Control measurement reproducing Astra's `fa67fdaa22` behavior on the exact same
/// 5 parked conversations: `authority` opts into `idle_revocation()`, while `model`
/// does NOT (returning `None`, mirroring `fa67fdaa22` where `model.assert_current()`
/// ran unthrottled at 40-100Hz).
struct UnthrottledDiskModel(Arc<DiskModel>);
impl ModelReservation for UnthrottledDiskModel {
    fn facts(&self) -> &ModelFacts {
        self.0.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.0.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.0.launch_material(args)
    }
}

#[test]
#[ignore = "CPU benchmark run by hand on an idle machine; the unthrottled control for the one above"]
fn unmocked_idle_cpu_control_fa67_model_unthrottled() {
    let temp = support::temporary();
    let manifest = temp.path().join("manifest.json");
    let deletions = temp.path().join("archive-deletions.json");
    let secret_epoch = temp.path().join("secret-authority.json");
    let credentials = temp.path().join("credentials.json");
    std::fs::write(&manifest, r#"{"id":"ws_bench","tenantId":"t"}"#).unwrap();
    std::fs::write(&deletions, r#"[]"#).unwrap();
    std::fs::write(&secret_epoch, r#"{"version":1,"epoch":"e1"}"#).unwrap();
    std::fs::write(&credentials, r#"{"token":"synthetic"}"#).unwrap();

    let claude_script = temp.path().join("claude_ctrl.cjs");
    std::fs::write(&claude_script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  if (r.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'claude-ctrl' });
    send({ type: 'assistant', message: { role: 'assistant', id: 'm1', model: 'fixture-model', content: [{ type: 'text', text: 'ok' }] } });
    send({ type: 'result', subtype: 'success', session_id: 'claude-ctrl', result: 'ok', is_error: false, num_turns: 1 });
  }
});
"#).unwrap();

    let codex_script = temp.path().join("codex_ctrl.cjs");
    std::fs::write(&codex_script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (r.method === 'initialize') {
    send({ id: r.id, result: { userAgent: 'codex-fixture' } });
  } else if (r.method === 'account/read') {
    send({ id: r.id, result: { account: { type: 'chatgpt', id: 'acct-a' } } });
  } else if (r.method === 'permissionProfile/list') {
    send({ id: r.id, result: { data: [{ id: ':read-only', description: null, allowed: true }], nextCursor: null } });
  } else if (r.method === 'config/read') {
    send({ id: r.id, result: { config: { approval_policy: 'on-request', approvals_reviewer: 'user' } } });
  } else if (r.method === 'thread/start') {
    send({ id: r.id, result: { thread: { id: 'thr_ctrl' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' } });
  } else if (r.method === 'turn/start') {
    send({ id: r.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_ctrl', turnId: 'turn_1', itemId: 'i1', delta: 'ok' } });
    send({ method: 'item/completed', params: { threadId: 'thr_ctrl', turnId: 'turn_1', item: { id: 'i1', type: 'agentMessage', text: 'ok' } } });
    send({ method: 'turn/completed', params: { threadId: 'thr_ctrl', turn: { id: 'turn_1', status: 'completed' } } });
  }
});
"#).unwrap();

    let acp_script = temp.path().join("acp_ctrl.cjs");
    std::fs::write(&acp_script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (r.method === 'initialize') {
    send({ jsonrpc: '2.0', id: r.id, result: { protocolVersion: 1 } });
  } else if (r.method === 'session/new') {
    send({ jsonrpc: '2.0', id: r.id, result: { sessionId: 'acp_ctrl' } });
  } else if (r.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_ctrl', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    send({ jsonrpc: '2.0', id: r.id, result: { stopReason: 'end_turn' } });
  }
});
"#).unwrap();

    let mut auths = Vec::new();
    let mut models = Vec::new();
    let mut running = Vec::new();

    let make_res = |script: &PathBuf| {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let base = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
        let auth = Arc::new(DiskAuthority {
            manifest: manifest.clone(),
            deletions: deletions.clone(),
            full_calls: 0.into(),
            idle_calls: 0.into(),
            revoked: false.into(),
        });
        let model = Arc::new(DiskModel {
            inner: base.model,
            script: script.clone(),
            secret_epoch: secret_epoch.clone(),
            credentials: credentials.clone(),
            full_calls: 0.into(),
            idle_calls: 0.into(),
            revoked: false.into(),
        });
        let resources = ActorResources {
            authority: auth.clone(),
            model: Arc::new(UnthrottledDiskModel(model.clone())),
            sink: Arc::new(RetainingSink),
            ..base
        };
        (resources, auth, model)
    };

    for _ in 0..3 {
        let (resources, auth, model) = make_res(&claude_script);
        running.push(actors::claude::spawn(
            resources,
            actors::claude::ClaudeRun {
                helper: support::helper(),
                launch_options: json!({"model":"fixture-model","streamInput":true}),
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"hi"}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            },
            4,
        ));
        auths.push(auth);
        models.push(model);
    }
    {
        let (resources, auth, model) = make_res(&codex_script);
        running.push(actors::codex::spawn(
            resources,
            actors::codex::CodexRun {
                startup: actors::codex::CodexStartup::default(),
                operation: actors::codex::CodexOperation::Turn,
                helper: support::helper(),
                args: vec![],
                initialize: json!({"clientInfo":{"name":"test","version":"1"}}),
                thread: actors::codex::ThreadAction::Start(json!({})),
                turn: json!({"input":[{"type":"text","text":"hi"}]}),
                known_secrets: vec![],
                base_time_ms: 0,
                image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
                plugin: None,
            },
            4,
        ));
        auths.push(auth);
        models.push(model);
    }
    {
        let (resources, auth, model) = make_res(&acp_script);
        running.push(actors::acp::spawn(
            resources,
            actors::acp::AcpRun {
                helper: support::helper(),
                args: vec![],
                initialize: json!({"protocolVersion":1}),
                session: json!({"cwd":temp.path().to_string_lossy()}),
                prompt: json!({"prompt":[{"type":"text","text":"hi"}]}),
            },
            4,
        ));
        auths.push(auth);
        models.push(model);
    }

    for actor in &running {
        support::wait_until(|| actor.handle.is_retained());
    }
    std::thread::sleep(Duration::from_millis(200));

    let auth_before: usize = auths.iter().map(|a| a.full_calls.load(Ordering::Acquire)).sum();
    let model_before: usize = models.iter().map(|m| m.full_calls.load(Ordering::Acquire)).sum();
    let (k0, u0) = process_cpu_100ns();
    let t0 = Instant::now();

    std::thread::sleep(Duration::from_secs(10));

    let elapsed = t0.elapsed();
    let (k1, u1) = process_cpu_100ns();
    let auth_delta: usize = auths.iter().map(|a| a.full_calls.load(Ordering::Acquire)).sum::<usize>() - auth_before;
    let model_delta: usize = models.iter().map(|m| m.full_calls.load(Ordering::Acquire)).sum::<usize>() - model_before;

    let kernel_ms = (k1 - k0) as f64 / 10_000.0;
    let user_ms = (u1 - u0) as f64 / 10_000.0;
    let total_ms = kernel_ms + user_ms;
    let wall_ms = elapsed.as_secs_f64() * 1000.0;
    let core_pct = (total_ms / wall_ms) * 100.0;

    println!(
        "UNMOCKED_FA67_CONTROL_RESULT: wall_ms={:.1} total_cpu_ms={:.1} kernel_ms={:.1} user_ms={:.1} core_pct={:.2}% auth_disk_calls={} ({:.2}/s) model_disk_calls={} ({:.2}/s)",
        wall_ms,
        total_ms,
        kernel_ms,
        user_ms,
        core_pct,
        auth_delta,
        auth_delta as f64 / elapsed.as_secs_f64(),
        model_delta,
        model_delta as f64 / elapsed.as_secs_f64(),
    );

    for actor in running {
        actor.handle.retire();
        let done = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(done.closure_confirmed);
    }
}
