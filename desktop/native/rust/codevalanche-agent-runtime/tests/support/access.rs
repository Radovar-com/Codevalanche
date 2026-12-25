//! A run's access that a test can withdraw on disk or in memory, counts how it
//! is checked and holds an actor at a check, and the Node script behind every
//! scripted CLI. Shared by the `open_turn_access*` tests.
#![allow(dead_code)]
use codevalanche_agent_process::SetupGuard;
use codevalanche_agent_runtime::{
    actors::ActorAuthority,
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentError, AgentResult,
};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub const LIMIT: Duration = Duration::from_secs(10);
/// The longest a change made on disk may go unseen while a turn is open.
pub const SEEN_WITHIN: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Check {
    /// `assert_current`: the project, its deletions and the account, from disk.
    Disk,
    /// `idle_revocation`: a Stop, a removed account or a closed grant, in memory.
    Memory,
}

/// Tells the test that a check passed, and holds the actor there until told to go on.
struct Gate {
    at: Check,
    passed: mpsc::SyncSender<()>,
    go: mpsc::Receiver<()>,
}

pub struct Hold {
    stands: mpsc::Receiver<()>,
    resume: mpsc::SyncSender<()>,
}
impl Hold {
    /// The actor stands there now, until the returned sender is used.
    pub fn reached(self) -> mpsc::SyncSender<()> {
        self.stands.recv_timeout(LIMIT).expect("an open turn makes this check");
        self.resume
    }
}

pub struct Access {
    withdrawn_on_disk: PathBuf,
    pub withdrawn: AtomicBool,
    pub account_gone: AtomicBool,
    pub disk: AtomicUsize,
    pub memory: AtomicUsize,
    last_disk: Mutex<Option<Instant>>,
    /// The oldest disk check that a wake went by.
    pub oldest: Mutex<Duration>,
    pub denied: Mutex<Option<(Check, Instant)>>,
    gate: Mutex<Option<Gate>>,
}
impl Access {
    pub fn new(root: &Path) -> Arc<Self> {
        Arc::new(Self {
            withdrawn_on_disk: root.join("withdrawn"),
            withdrawn: AtomicBool::new(false),
            account_gone: AtomicBool::new(false),
            disk: AtomicUsize::new(0),
            memory: AtomicUsize::new(0),
            last_disk: Mutex::default(),
            oldest: Mutex::default(),
            denied: Mutex::default(),
            gate: Mutex::default(),
        })
    }
    fn check(&self, kind: Check) -> AgentResult<()> {
        let now = Instant::now();
        match kind {
            Check::Disk => {
                self.disk.fetch_add(1, Ordering::AcqRel);
                *self.last_disk.lock().unwrap() = Some(now);
            }
            Check::Memory => {
                self.memory.fetch_add(1, Ordering::AcqRel);
                let age = now - self.last_disk.lock().unwrap().expect("a disk check comes first");
                let mut oldest = self.oldest.lock().unwrap();
                *oldest = age.max(*oldest);
            }
        }
        let code = if self.withdrawn.load(Ordering::Acquire) {
            "withdrawn_in_memory"
        } else if kind == Check::Disk && self.withdrawn_on_disk.exists() {
            "withdrawn_on_disk"
        } else {
            let gate = self.gate.lock().unwrap().take_if(|gate| gate.at == kind);
            if let Some(gate) = gate {
                gate.passed.send(()).unwrap();
                gate.go.recv_timeout(LIMIT).unwrap();
            }
            return Ok(());
        };
        self.denied.lock().unwrap().get_or_insert((kind, Instant::now()));
        Err(AgentError::new(409, code, code))
    }
    /// What the model's own check says about the account behind it.
    fn account(&self, kind: Check) -> AgentResult<()> {
        if !self.account_gone.load(Ordering::Acquire) {
            return Ok(());
        }
        self.denied.lock().unwrap().get_or_insert((kind, Instant::now()));
        Err(AgentError::new(409, "account_gone", "account_gone"))
    }
    pub fn checks(&self) -> usize {
        self.disk.load(Ordering::Acquire) + self.memory.load(Ordering::Acquire)
    }
    /// The actor will stand right after its next passed check of this kind.
    pub fn gate(&self, at: Check) -> Hold {
        let (passed, stands) = mpsc::sync_channel(1);
        let (resume, go) = mpsc::sync_channel(1);
        *self.gate.lock().unwrap() = Some(Gate { at, passed, go });
        Hold { stands, resume }
    }
    pub fn hold_after(&self, at: Check) -> mpsc::SyncSender<()> {
        self.gate(at).reached()
    }
}
impl ActorAuthority for Access {
    fn before_setup(&self) -> std::io::Result<Box<dyn SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.check(Check::Disk)
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        Some(self.check(Check::Memory))
    }
}

/// A scripted CLI: a Node script in place of the agent, under that access.
pub struct Script(pub Arc<dyn ModelReservation>, pub PathBuf, pub Arc<Access>);
impl ModelReservation for Script {
    fn facts(&self) -> &ModelFacts {
        self.0.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.2.account(Check::Disk)
    }
    fn idle_revocation(&self) -> Option<AgentResult<()>> {
        Some(self.2.account(Check::Memory))
    }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.0.launch_material(&[self.1.to_string_lossy().into_owned()])?;
        material.executable = std::env::var_os("FN3_TEST_NODE").expect("set FN3_TEST_NODE").into();
        Ok(material)
    }
}

/// The PC may pause a thread for longer than these tests leave room for: a turn
/// that is slower than its limit is slower every time, a pause is not.
pub fn once_in_three(mut attempt: impl FnMut() -> bool) -> bool {
    (0..3).any(|_| attempt())
}

/// Every scripted CLI writes an answer until the test ends the turn. `silent`: the
/// turn is open and says nothing. `ask`: its approval requests, a beat after a
/// piece of the answer with `word-first`. `command` (Claude): a shell command runs.
/// Forty beats after either, `sent` is written: by then the frames wait in the
/// relay, and whatever the actor sent before has arrived.
pub const ANSWER: &str = r#"
const fs=require('node:fs');
let write=frames=>process.stdout.write(frames.map(frame=>JSON.stringify(frame)+'\n').join(''));
const send=frame=>write([frame]);
// Claude names its session by a UUID; anything else belongs to no session.
const session_id='11111111-1111-4111-8111-111111111111';
const command=[
 {type:'assistant',session_id,message:{id:'c',role:'assistant',model:'fixture-model',content:[{type:'tool_use',id:'shell',name:'Bash',input:{command:'npm test'}}]}},
 {type:'system',subtype:'task_started',session_id,task_type:'local_bash',tool_use_id:'shell',task_id:'task'}];
let settled=0;
function answer(piece,...requests){
 let pieces=0,asked=false,worded=false,beats=0;
 setInterval(()=>{
  if(!asked&&(fs.existsSync('ask')||fs.existsSync('command'))){
   if(!worded&&fs.existsSync('word-first')){worded=true;send(piece('word '));return;}
   asked=true;
   write(fs.existsSync('command')?command:requests);
  }
  if(asked&&++beats===40)fs.writeFileSync('sent','');
  if(fs.existsSync('settle')&&++settled===40)fs.writeFileSync('settled','');
  if(fs.existsSync('silent')){if(!pieces++)fs.writeFileSync('answering','');return;}
  send(piece('word '));
  if(++pieces===10)fs.writeFileSync('answering','');
 },5);
}
"#;
