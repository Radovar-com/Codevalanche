//! A silent, retained process must not rescan the project on each timeout.
//! Run with the same FN3 helper and Node as codex_primary_failure.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_process::SetupGuard;
use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentError, AgentResult,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    mpsc, Arc, Mutex,
};
use std::{path::PathBuf, time::Duration};

struct Guard {
    /// The turn is over and its CLI kept. An open turn asks for the in-memory
    /// revocations too; these tests are about the silence after it.
    parked: AtomicBool,
    late: AtomicBool,
    full: AtomicUsize,
    quiet: AtomicUsize,
    first: mpsc::SyncSender<()>,
    resume: Mutex<mpsc::Receiver<()>>,
    revoked: AtomicBool,
    revoke_on_next_lookup: AtomicBool,
}
impl Guard {
    fn check(&self) -> AgentResult<()> {
        if self.revoked.load(Ordering::Acquire) {
            Err(AgentError::new(409, "withdrawn", "withdrawn"))
        } else {
            Ok(())
        }
    }
}
impl ActorAuthority for Guard {
    fn before_setup(&self) -> std::io::Result<Box<dyn SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.full.fetch_add(1, Ordering::Relaxed);
        self.check()
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        if !self.parked.load(Ordering::Acquire) {
            return Some(self.check());
        }
        let n = self.quiet.fetch_add(1, Ordering::AcqRel);
        if n == 0 || n == 5 {
            self.first.try_send(()).unwrap();
            self.resume
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5))
                .unwrap();
        }
        Some(self.check())
    }
}
struct Model(Arc<dyn ModelReservation>, PathBuf, Arc<Guard>);
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts {
        // A refusal of a syntactically valid command can coincide with a revocation.
        if self.2.revoke_on_next_lookup.swap(false, Ordering::AcqRel) {
            self.2.revoked.store(true, Ordering::Release);
        }
        self.0.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.0.assert_current()
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let mut m = self
            .0
            .launch_material(&[self.1.to_string_lossy().into_owned()])?;
        m.executable = std::env::var_os("FN3_TEST_NODE")
            .expect("set FN3_TEST_NODE")
            .into();
        Ok(m)
    }
}
struct Sink(Arc<Guard>, Arc<AtomicUsize>);
impl ActorEventSink for Sink {
    fn retain_idle_process(&self) -> bool {
        true
    }
    fn commit(&self, e: Value) -> AgentResult<()> {
        if e["kind"] == "retained_frame" && e["frame"]["message"]["id"] == "after-withdrawal" {
            self.0.late.store(true, Ordering::Release);
        }
        if e["kind"] == "actor_parked" {
            self.0.parked.store(true, Ordering::Release);
        }
        if e["kind"] == "native_request" {
            self.1.fetch_add(1, Ordering::AcqRel);
            self.0.revoked.store(true, Ordering::Release);
        }
        Ok(())
    }
    fn result(&self, _: ActorResult) -> AgentResult<()> {
        Ok(())
    }
}
#[test]
fn silent_claude_stays_responsive_and_revalidates_both_commands() {
    check_retained(false);
}
#[test]
fn unsolicited_requests_in_one_write_cannot_share_a_revoked_grant() {
    check_retained(true);
}
fn check_retained(frames: bool) {
    let temp = support::temporary();
    let script = temp.path().join("idle.cjs");
    std::fs::write(&script,r#"
const send=f=>process.stdout.write(JSON.stringify(f)+'\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);
 if(r.type==='user'){
  send({type:'system',subtype:'init',session_id:'fixture'});
  send({type:'assistant',message:{role:'assistant',id:'msg',model:'fixture-model',content:[{type:'text',text:'ok'}]}});
  send({type:'result',subtype:'success',session_id:'fixture',result:'ok',is_error:false,num_turns:1});
  if(r.batch) {
   const fs=require('node:fs');
   const emit=setInterval(()=>{
    if(!fs.existsSync('send'))return;
    clearInterval(emit);
    const data=['first','second'].map(request_id=>JSON.stringify({type:'control_request',request_id,request:{subtype:'can_use_tool',tool_name:'Read',input:{}}}));
    // No trailing LF. This tail must not be replayed as a new message at EOF.
    data.push(JSON.stringify({type:'assistant',message:{role:'assistant',id:'after-withdrawal',model:'fixture-model',content:[{type:'text',text:'late'}]}}));
    process.stdout.write(data.join('\n'));
   },5);
  }
 } else if(r.type==='control_request'){
  require('node:fs').writeFileSync('forwarded','unexpected');
  send({type:'control_response',response:{subtype:'success',request_id:r.request_id,response:{}}});
 }
});
"#).unwrap();
    let (runner, _captured, release) = support::runner();
    release.send(true).unwrap();
    let a = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
    let (first, receive) = mpsc::sync_channel(1);
    let (resume, go) = mpsc::sync_channel(1);
    let grant = Arc::new(Guard {
        parked: false.into(),
        late: false.into(),
        full: 0.into(),
        quiet: 0.into(),
        first,
        resume: Mutex::new(go),
        revoked: false.into(),
        revoke_on_next_lookup: false.into(),
    });
    let choice = a.model.facts().choice.clone();
    let received = Arc::new(AtomicUsize::new(0));
    let resources = ActorResources {
        authority: grant.clone(),
        model: Arc::new(Model(a.model, script, grant.clone())),
        sink: Arc::new(Sink(grant.clone(), received.clone())),
        ..a
    };
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","batch":frames,"message":{"role":"user","content":"test"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    let limit = Duration::from_secs(5);
    receive.recv_timeout(limit).unwrap();
    assert!(actor.handle.is_retained());
    let start = grant.full.load(Ordering::Acquire);
    resume.send(()).unwrap();
    receive.recv_timeout(limit).unwrap();
    assert!(
        grant.full.load(Ordering::Acquire) - start < 5,
        "one full scan per silent wake"
    );
    if frames {
        std::fs::write(temp.path().join("send"), "yes").unwrap();
        resume.send(()).unwrap();
    } else {
        let mut wrong = choice.clone();
        wrong.model_id = "other".into();
        let first = actor
            .handle
            .submit(ControlCommand::Effort {
                picked_choice: wrong,
                effort: Some("high".into()),
            })
            .unwrap();
        let second = actor
            .handle
            .submit(ControlCommand::Effort {
                picked_choice: choice,
                effort: Some("high".into()),
            })
            .unwrap();
        grant.revoke_on_next_lookup.store(true, Ordering::Release);
        resume.send(()).unwrap();
        assert_eq!(first.recv_timeout(limit).unwrap(), ControlReply::NextTurn);
        assert_eq!(
            second.recv_timeout(limit).unwrap(),
            ControlReply::Refused("retained_cli_check_failed".into())
        );
    }
    support::wait_until(|| actor.handle.cli_ended() || !actor.handle.is_alive());
    assert!(actor.handle.cli_ended());
    actor.handle.retire();
    let done = actor.completion.recv_timeout(limit).unwrap();
    assert_eq!(received.load(Ordering::Acquire), usize::from(frames));
    assert!(!grant.late.load(Ordering::Acquire), "replayed revoked input at EOF");
    assert!(done.closure_confirmed);
    assert_eq!(done.failure.as_deref(), Some("withdrawn"));
    assert!(!temp.path().join("forwarded").exists());
}

struct CountingAuthority {
    full: AtomicUsize,
    idle: AtomicUsize,
    revoked: AtomicBool,
}
impl ActorAuthority for CountingAuthority {
    fn before_setup(&self) -> std::io::Result<Box<dyn SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.full.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            Err(AgentError::new(409, "authority_revoked", "authority_revoked"))
        } else {
            Ok(())
        }
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        self.idle.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            Some(Err(AgentError::new(409, "authority_revoked", "authority_revoked")))
        } else {
            Some(Ok(()))
        }
    }
}

struct CountingModel {
    inner: Arc<dyn ModelReservation>,
    script: PathBuf,
    full: AtomicUsize,
    idle: AtomicUsize,
    revoked: AtomicBool,
}
impl ModelReservation for CountingModel {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.full.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            Err(AgentError::new(409, "model_revoked_in_memory", "model_revoked_in_memory"))
        } else {
            Ok(())
        }
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        self.idle.fetch_add(1, Ordering::AcqRel);
        if self.revoked.load(Ordering::Acquire) {
            Some(Err(AgentError::new(409, "model_revoked_in_memory", "model_revoked_in_memory")))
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

fn assert_silent_throttles_both_and_catches_in_memory_revocation(
    provider: &str,
    actor: RunningActor,
    auth: &Arc<CountingAuthority>,
    model: &Arc<CountingModel>,
) {
    support::wait_until(|| actor.handle.is_retained());
    // Let the first quiet tick settle before measuring a 700ms silent window.
    std::thread::sleep(Duration::from_millis(80));
    let auth_before = auth.full.load(Ordering::Acquire);
    let model_before = model.full.load(Ordering::Acquire);
    let idle_before = model.idle.load(Ordering::Acquire);
    std::thread::sleep(Duration::from_millis(700));
    let auth_delta = auth.full.load(Ordering::Acquire) - auth_before;
    let model_delta = model.full.load(Ordering::Acquire) - model_before;
    let idle_delta = model.idle.load(Ordering::Acquire) - idle_before;
    assert_eq!(
        auth_delta, 0,
        "{provider}: silent idle must not run full authority.assert_current() within REFRESH window"
    );
    assert_eq!(
        model_delta, 0,
        "{provider}: silent idle must not run full model.assert_current() within REFRESH window"
    );
    assert!(
        idle_delta >= 5,
        "{provider}: silent idle must still check in-memory model.idle_revocation() (saw {idle_delta})"
    );
    // Flipping in-memory model revocation must be caught immediately (< 500ms,
    // far below the 2.5s disk safety-net refresh).
    let revoked_at = std::time::Instant::now();
    model.revoked.store(true, Ordering::Release);
    support::wait_until(|| actor.handle.cli_ended() || !actor.handle.is_alive());
    assert!(
        revoked_at.elapsed() < Duration::from_secs(2),
        "{provider}: in-memory model revocation took {:?}",
        revoked_at.elapsed()
    );
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(done.closure_confirmed, "{provider}: closure not confirmed");
    assert_eq!(done.failure.as_deref(), Some("model_revoked_in_memory"));
}

#[test]
fn silent_claude_throttles_both_authority_and_model_and_catches_in_memory_revocation() {
    let temp = support::temporary();
    let script = temp.path().join("claude_quiet.cjs");
    std::fs::write(&script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const r = JSON.parse(line);
  if (r.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'claude-quiet' });
    send({ type: 'assistant', message: { role: 'assistant', id: 'm1', model: 'fixture-model', content: [{ type: 'text', text: 'ok' }] } });
    send({ type: 'result', subtype: 'success', session_id: 'claude-quiet', result: 'ok', is_error: false, num_turns: 1 });
  }
});
"#).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let base = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
    let auth = Arc::new(CountingAuthority { full: 0.into(), idle: 0.into(), revoked: false.into() });
    let model = Arc::new(CountingModel { inner: base.model, script, full: 0.into(), idle: 0.into(), revoked: false.into() });
    let resources = ActorResources { authority: auth.clone(), model: model.clone(), sink: Arc::new(RetainingSink), ..base };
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
    assert_silent_throttles_both_and_catches_in_memory_revocation("claude", actor, &auth, &model);
}

#[test]
fn silent_codex_throttles_both_authority_and_model_and_catches_in_memory_revocation() {
    let temp = support::temporary();
    let script = temp.path().join("codex_quiet.cjs");
    std::fs::write(&script, r#"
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
    send({ id: r.id, result: { thread: { id: 'thr_quiet' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' } });
  } else if (r.method === 'turn/start') {
    send({ id: r.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr_quiet', turnId: 'turn_1', itemId: 'i1', delta: 'ok' } });
    send({ method: 'item/completed', params: { threadId: 'thr_quiet', turnId: 'turn_1', item: { id: 'i1', type: 'agentMessage', text: 'ok' } } });
    send({ method: 'turn/completed', params: { threadId: 'thr_quiet', turn: { id: 'turn_1', status: 'completed' } } });
  }
});
"#).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let base = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
    let auth = Arc::new(CountingAuthority { full: 0.into(), idle: 0.into(), revoked: false.into() });
    let model = Arc::new(CountingModel { inner: base.model, script, full: 0.into(), idle: 0.into(), revoked: false.into() });
    let resources = ActorResources { authority: auth.clone(), model: model.clone(), sink: Arc::new(RetainingSink), ..base };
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
    assert_silent_throttles_both_and_catches_in_memory_revocation("codex", actor, &auth, &model);
}

#[test]
fn silent_acp_throttles_both_authority_and_model_and_catches_in_memory_revocation() {
    let temp = support::temporary();
    let script = temp.path().join("acp_quiet.cjs");
    std::fs::write(&script, r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (r.method === 'initialize') {
    send({ jsonrpc: '2.0', id: r.id, result: { protocolVersion: 1 } });
  } else if (r.method === 'session/new') {
    send({ jsonrpc: '2.0', id: r.id, result: { sessionId: 'acp_quiet' } });
  } else if (r.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp_quiet', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    send({ jsonrpc: '2.0', id: r.id, result: { stopReason: 'end_turn' } });
  }
});
"#).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let base = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
    let auth = Arc::new(CountingAuthority { full: 0.into(), idle: 0.into(), revoked: false.into() });
    let model = Arc::new(CountingModel { inner: base.model, script, full: 0.into(), idle: 0.into(), revoked: false.into() });
    let resources = ActorResources { authority: auth.clone(), model: model.clone(), sink: Arc::new(RetainingSink), ..base };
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
    assert_silent_throttles_both_and_catches_in_memory_revocation("acp", actor, &auth, &model);
}
