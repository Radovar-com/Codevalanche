//! Operational handle/pipe storage for a native-owned operation. Authorization
//! and lifetime records remain in UpdateAuthority's existing activity mutex.
use std::io::{Read, Write};
use std::sync::{Arc, Mutex, OnceLock, atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering}, mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender, TryRecvError}};
use std::time::{Duration, Instant};
use crate::platform::process_tree::{ContainedChild, ContainedPipedChild, ContainmentReceipt, ContainmentVerificationError};
use serde::{Serialize,Deserialize};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use base64::Engine;

#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub(crate) struct NativeSpawnRequest {
    pub generation:String,pub operation_id:String,pub permit_nonce:String,pub run_id:String,pub request_sha256:String,
    #[serde(default,skip_serializing_if="Option::is_none")]pub agent_turn_custody:Option<super::agent_turn_custody::CustodyRef>,#[serde(default,skip_serializing_if="Option::is_none")]pub agent_turn_owner_pid:Option<u32>,
    pub attempt_id:uuid::Uuid,pub executable:String,pub args:Vec<String>,pub cwd:String,pub env:std::collections::BTreeMap<String,String>,
    /// The run's root, where its turn custody lives, when the CLI works in a
    /// Missions agent checkout under it (`cwd`); absent, the root is `cwd`.
    #[serde(default,skip_serializing_if="Option::is_none")]pub custody_root:Option<String>,
}
/// `waitMs` (absent = 0: answer at once, as before) is honoured only on the
/// output lane, and never beyond [`OUTPUT_WAIT_MAX_MS`].
#[derive(Clone,Serialize,Deserialize)]
#[serde(tag="kind",deny_unknown_fields,rename_all="camelCase",rename_all_fields="camelCase")]
pub(crate) enum NativeIoCommand {Poll{#[serde(default)] wait_ms:u64},Write{data_base64:String},CloseInput}
/// Which retained-response cell orders a request. `shared` (the default, and
/// every request of a sidecar that predates the output lane) carries polls,
/// writes and close in one sequence, exactly as before. `output` carries only
/// polls, in a sequence of their own, so a poll that waits never holds the
/// cell a write or a close needs.
#[derive(Clone,Copy,Default,PartialEq,Eq,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub(crate) enum NativeIoLane {#[default] Shared,Output}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub(crate) struct NativeIoRequest {
    pub generation:String,pub operation_id:String,pub permit_nonce:String,pub process_identity:uuid::Uuid,
    pub sequence:u64,pub command:NativeIoCommand,#[serde(default)] pub lane:NativeIoLane,
}
#[derive(Clone,Serialize,Deserialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub(crate) struct NativeCancelRequest {
    pub generation:String,pub target_generation:String,pub operation_id:String,pub permit_nonce:String,
    pub process_identity:Option<uuid::Uuid>,pub cancel_operation:bool,
}
#[derive(Default)]
struct IoReplay {last:Option<(u64,String,Value)>}

/// How often the root-exit watcher looks, and how long a poll that sees the
/// exit waits (sleeping) for the watcher's stop before it answers (S40-02).
const ROOT_EXIT_WATCH:Duration=Duration::from_millis(10);
const ROOT_EXIT_SETTLE:Duration=Duration::from_millis(150);
const SUSPENDED:u8=0;
const RESUMED:u8=1;
const EMPTY:u8=2;
const CHUNK_BYTES:usize=3_072;
/// A shared-lane poll answers at most two chunks, exactly as before.
const SHARED_POLL_CHUNKS:usize=2;
/// An output-lane poll answers up to 16 chunks but never more than 9 KiB of
/// output: at most ~13 KiB of JSON once base64'd, under the 16 KiB response
/// cap of the sidecar's control client (codevalancheDesktopBackendLifecycleClient.ts).
pub(crate) const OUTPUT_POLL_CHUNKS:usize=16;
pub(crate) const OUTPUT_POLL_BYTES:usize=3*CHUNK_BYTES;
/// The longest an output-lane poll waits for its first chunk. Advertised to
/// the sidecar in the spawn answer (`outputWaitMaxMs`); a sidecar that never
/// read it never sends `lane` or `waitMs`, and is answered as before.
pub(crate) const OUTPUT_WAIT_MAX_MS:u64=250;
/// A wait is cut into slices; between two, an exit, a Stop, a cancel or the
/// owned job going empty ends it, so none of them waits longer than a slice.
const OUTPUT_WAIT_SLICE:Duration=Duration::from_millis(25);
/// Output polls that may wait at the same time, across every owned process.
/// The shell's control lane admits 8 requests at once and refuses the ninth
/// (`lifecycle_concurrency`, proxy/mod.rs): waits never hold more than half of
/// it, so a write, a Stop or a run mutation always finds a free permit. A poll
/// beyond this bound is answered at once, as before.
pub(crate) const OUTPUT_WAITERS_MAX:usize=4;
const _:()=assert!(OUTPUT_WAITERS_MAX*2<=crate::proxy::LIFECYCLE_CONCURRENCY,"waiting polls may hold at most half the control lane");

pub(crate) struct OutputWaitSlots {held:AtomicUsize,max:usize}
struct OutputWaitSlot(Arc<OutputWaitSlots>);
impl Drop for OutputWaitSlot {fn drop(&mut self){self.0.held.fetch_sub(1,Ordering::AcqRel);}}
impl OutputWaitSlots {
    pub(crate) fn new(max:usize)->Arc<Self>{Arc::new(Self{held:AtomicUsize::new(0),max})}
    /// The one pool of this shell process, shared by every owned child.
    fn shared()->Arc<Self>{static SHARED:OnceLock<Arc<OutputWaitSlots>>=OnceLock::new();SHARED.get_or_init(||Self::new(OUTPUT_WAITERS_MAX)).clone()}
    fn take(self:&Arc<Self>)->Option<OutputWaitSlot>{
        self.held.fetch_update(Ordering::AcqRel,Ordering::Acquire,|held|(held<self.max).then_some(held+1)).ok().map(|_|OutputWaitSlot(self.clone()))
    }
}

pub(crate) enum ProcessOutput { Stdout(Vec<u8>), Stderr(Vec<u8>), Closed(bool), Failed }
impl ProcessOutput {
    fn len(&self)->usize {match self {Self::Stdout(bytes)|Self::Stderr(bytes)=>bytes.len(),Self::Closed(_)|Self::Failed=>0}}
    fn encode(self)->Value {match self {
        Self::Stdout(bytes)=>json!({"stream":"stdout","data":base64::engine::general_purpose::STANDARD.encode(bytes)}),
        Self::Stderr(bytes)=>json!({"stream":"stderr","data":base64::engine::general_purpose::STANDARD.encode(bytes)}),
        Self::Closed(stderr)=>json!({"stream":if stderr{"stderr"}else{"stdout"},"closed":true}),
        Self::Failed=>json!({"error":"backend_process_output_failed"}),
    }}
}
/// One poll answer. `waitExpired` exists only on the output lane: true when
/// the shell waited the whole window and nothing changed.
fn poll_reply(chunks:Vec<ProcessOutput>,exit_code:Option<u32>,contained:bool,output_complete:bool,input_failed:bool,wait_expired:Option<bool>)->Value{
    let chunks=chunks.into_iter().map(ProcessOutput::encode).collect::<Vec<_>>();
    let mut reply=json!({"ok":true,"chunks":chunks,"exitCode":exit_code,"contained":contained,"outputComplete":output_complete,"inputFailed":input_failed});
    if let Some(expired)=wait_expired{reply["waitExpired"]=json!(expired);}
    reply
}

pub(crate) struct BackendOwnedProcess {
    identity: uuid::Uuid,
    child: Mutex<ContainedChild>,
    state: AtomicU8,
    started:AtomicBool,
    cancellation: Arc<AtomicBool>,
    local_stop:AtomicBool,
    input: Mutex<Option<SyncSender<Vec<u8>>>>,
    output: Mutex<Receiver<ProcessOutput>>,
    io_failed: Arc<AtomicBool>,
    stdout_delivered:AtomicBool,stderr_delivered:AtomicBool,
    retired_output_discarded: AtomicBool,
    io_replay:Mutex<IoReplay>,
    output_replay:Mutex<IoReplay>,
    output_wait_slots:Arc<OutputWaitSlots>,
}

impl BackendOwnedProcess {
    /// Construct transport before execution. Reader queues apply bounded pipe
    /// backpressure; they do not authorize or schedule any business work.
    pub fn new(piped:ContainedPipedChild,cancellation:Arc<AtomicBool>)->Arc<Self> {Self::with_output_wait_slots(piped,cancellation,OutputWaitSlots::shared())}
    pub(crate) fn with_output_wait_slots(piped:ContainedPipedChild,cancellation:Arc<AtomicBool>,output_wait_slots:Arc<OutputWaitSlots>)->Arc<Self> {
        let identity=piped.child.identity();let (input_sender,input_receiver)=sync_channel::<Vec<u8>>(8);
        let (output_sender,output_receiver)=sync_channel(8);let failed=Arc::new(AtomicBool::new(false));
        let mut stdin=piped.stdin;let writer_failed=failed.clone();
        std::thread::spawn(move || {while let Ok(bytes)=input_receiver.recv(){if stdin.write_all(&bytes).and_then(|_|stdin.flush()).is_err(){writer_failed.store(true,Ordering::Release);break;}}});
        for (mut file,stderr) in [(piped.stdout,false),(piped.stderr,true)] {
            let sender=output_sender.clone();
            std::thread::spawn(move || {let mut bytes=[0;CHUNK_BYTES];loop {match file.read(&mut bytes){
                Ok(0)=>{let _=sender.send(ProcessOutput::Closed(stderr));break;},
                Ok(count)=>{let chunk=bytes[..count].to_vec();if sender.send(if stderr{ProcessOutput::Stderr(chunk)}else{ProcessOutput::Stdout(chunk)}).is_err(){break;}},
                Err(_)=>{let _=sender.send(ProcessOutput::Failed);break;},
            }}});
        }
        Arc::new(Self {identity,child:Mutex::new(piped.child),state:AtomicU8::new(SUSPENDED),started:AtomicBool::new(false),cancellation,local_stop:AtomicBool::new(false),
            input:Mutex::new(Some(input_sender)),output:Mutex::new(output_receiver),io_failed:failed,
            stdout_delivered:AtomicBool::new(false),stderr_delivered:AtomicBool::new(false),retired_output_discarded:AtomicBool::new(false),io_replay:Mutex::new(IoReplay::default()),
            output_replay:Mutex::new(IoReplay::default()),output_wait_slots})
    }
    pub fn identity(&self)->uuid::Uuid {self.identity}
    pub fn is_empty(&self)->bool {self.state.load(Ordering::Acquire)==EMPTY}
    pub fn is_suspended(&self)->bool {self.state.load(Ordering::Acquire)==SUSPENDED}
    pub fn output_complete(&self)->bool {self.stdout_delivered.load(Ordering::Acquire)&&self.stderr_delivered.load(Ordering::Acquire)}
    pub fn physical_settled(&self)->bool {self.is_empty()&&(!self.started.load(Ordering::Acquire)||self.output_complete())}
    pub fn retired_output_discarded(&self) -> bool { self.retired_output_discarded.load(Ordering::Acquire) }
    pub fn drain_retired_output(&self, timeout: Duration) -> Result<(), &'static str> {
        if !self.is_empty() { return Err("backend_recovery_native_process_pending"); }
        let deadline = std::time::Instant::now() + timeout;
        while !self.physical_settled() {
            for chunk in self.read() {
                match chunk {
                    ProcessOutput::Stdout(_) | ProcessOutput::Stderr(_) => self.retired_output_discarded.store(true, Ordering::Release),
                    ProcessOutput::Failed => return Err("backend_recovery_output_failed"),
                    ProcessOutput::Closed(_) => {},
                }
            }
            if self.physical_settled() { return Ok(()); }
            if std::time::Instant::now() >= deadline { return Err("backend_recovery_output_incomplete"); }
            std::thread::sleep(Duration::from_millis(1));
        }
        Ok(())
    }
    pub fn cancel(&self){self.cancellation.store(true,Ordering::Release);}
    pub fn resume(self:&Arc<Self>)->Result<(),String>{
        self.resume_child()?;
        self.watch_root_exit();Ok(())
    }
    fn resume_child(&self)->Result<(),String>{
        let mut child=self.child.lock().map_err(|_|"backend_process_unavailable")?;
        if self.cancellation.load(Ordering::Acquire)||self.local_stop.load(Ordering::Acquire){return Err("backend_process_cancelled".into());}
        self.state.compare_exchange(SUSPENDED,RESUMED,Ordering::AcqRel,Ordering::Acquire).map_err(|_|"backend_process_already_resumed")?;
        child.resume().map_err(|e|e.to_string())?;
        self.started.store(true,Ordering::Release);Ok(())
    }
    /// S40-02: the root's exit ends the owned process (the contract it always
    /// had), but no read does it: this watcher does. It holds only a weak
    /// reference to THIS process (never a pid, which the OS may reuse), acts
    /// only once this handle's own exit code has been read (never on a
    /// timeout), and ends when the process is empty or gone. A stop whose
    /// emptiness is not yet confirmed is tried again.
    fn watch_root_exit(self:&Arc<Self>){
        let owned=Arc::downgrade(self);
        std::thread::spawn(move||loop{
            std::thread::sleep(ROOT_EXIT_WATCH);
            let Some(process)=owned.upgrade() else {break};
            if process.is_empty(){break;}
            let exited=process.child.try_lock().ok().and_then(|child|child.exit_code()).is_some();
            if exited&&process.stop(Duration::from_millis(100)).is_ok(){break;}
        });
    }
    pub fn stop(&self,timeout:Duration)->Result<ContainmentReceipt,ContainmentVerificationError>{
        self.local_stop.store(true,Ordering::Release);
        let receipt=self.child.lock().map_err(|_|ContainmentVerificationError::Unavailable)?.terminate_and_confirm_empty(timeout)?;
        self.state.store(EMPTY,Ordering::Release);
        if let Ok(mut input)=self.input.lock(){input.take();}
        Ok(receipt)
    }
    pub fn never_started_confirmed(&self)->bool{self.child.lock().is_ok_and(|child|child.never_started_confirmed())}
    pub fn pid(&self)->Option<u32>{self.child.lock().ok().map(|child|child.pid)}
    pub fn exit_code(&self)->Option<u32>{self.child.lock().ok().and_then(|child|child.exit_code())}
    pub fn write(&self,bytes:Vec<u8>)->Result<(),&'static str>{
        if bytes.len()>8_192||self.cancellation.load(Ordering::Acquire)||self.local_stop.load(Ordering::Acquire)||self.io_failed.load(Ordering::Acquire){return Err("backend_process_input_refused");}
        self.input.lock().map_err(|_|"backend_process_unavailable")?.as_ref().ok_or("backend_process_input_closed")?.try_send(bytes).map_err(|error|match error {std::sync::mpsc::TrySendError::Full(_)=>"backend_process_input_backpressure",std::sync::mpsc::TrySendError::Disconnected(_)=>"backend_process_input_closed"})
    }
    pub fn close_input(&self){if let Ok(mut input)=self.input.lock(){input.take();}}
    fn delivered(&self,chunk:ProcessOutput)->ProcessOutput{
        if let ProcessOutput::Closed(stderr)=&chunk {if *stderr{self.stderr_delivered.store(true,Ordering::Release)}else{self.stdout_delivered.store(true,Ordering::Release)}}
        chunk
    }
    pub fn read(&self)->Vec<ProcessOutput>{self.read_after(None,SHARED_POLL_CHUNKS,SHARED_POLL_CHUNKS*CHUNK_BYTES)}
    /// `first` was already taken off the queue by a wait and leads, so the
    /// pipes' order is kept. Another chunk is taken only while a whole one
    /// (at most CHUNK_BYTES) still fits `max_bytes`.
    fn read_after(&self,first:Option<ProcessOutput>,max_chunks:usize,max_bytes:usize)->Vec<ProcessOutput>{
        let mut chunks=Vec::new();let mut bytes=0;
        if let Some(chunk)=first{bytes+=chunk.len();chunks.push(self.delivered(chunk));}
        let Ok(receiver)=self.output.lock()else{chunks.push(ProcessOutput::Failed);return chunks};
        while chunks.len()<max_chunks&&bytes+CHUNK_BYTES<=max_bytes{match receiver.try_recv(){
            Ok(chunk)=>{bytes+=chunk.len();chunks.push(self.delivered(chunk))},
            Err(TryRecvError::Empty|TryRecvError::Disconnected)=>break,
        }}
        chunks
    }
    /// An exit, a Stop, a cancel or an empty job each changes what a poll
    /// answers, so each ends a wait. The child lock is only tried: whoever
    /// holds it is resuming or stopping the child, itself such a change.
    fn wait_interrupted(&self)->bool{
        self.cancellation.load(Ordering::Acquire)||self.local_stop.load(Ordering::Acquire)||self.is_empty()
            ||self.child.try_lock().map_or(true,|child|child.exit_code().is_some())
    }
    /// Waits at most `wait` for the first chunk, in slices: it never spins and
    /// never holds the queue across a slice boundary. `true` means the wait
    /// ran to its deadline with nothing to report.
    fn wait_first(&self,wait:Duration)->(Option<ProcessOutput>,bool){
        let deadline=Instant::now()+wait;
        loop {
            if self.wait_interrupted(){return (None,false);}
            let left=deadline.saturating_duration_since(Instant::now());
            if left.is_zero(){return (None,true);}
            let slice=left.min(OUTPUT_WAIT_SLICE);
            let Ok(receiver)=self.output.lock()else{return (None,false)};
            match receiver.recv_timeout(slice){
                Ok(chunk)=>return (Some(chunk),false),
                Err(RecvTimeoutError::Timeout)=>{},
                // Both pipes already delivered EOF: only a change of state is left.
                Err(RecvTimeoutError::Disconnected)=>{drop(receiver);std::thread::sleep(slice);},
            }
        }
    }
    fn poll(&self,lane:NativeIoLane,wait_ms:u64)->Value{
        let output_lane=lane==NativeIoLane::Output;
        let wait=if output_lane{Duration::from_millis(wait_ms.min(OUTPUT_WAIT_MAX_MS))}else{Duration::ZERO};
        let (first,wait_expired)=match (!wait.is_zero()).then(||self.output_wait_slots.take()).flatten(){
            Some(_slot)=>self.wait_first(wait),
            None=>(None,false),
        };
        let code=self.exit_code();
        // S40-02: a read never stops anything. After the root's exit the
        // watcher empties the job; the poll only gives it a moment, sleeping.
        if code.is_some()&&!self.is_empty(){
            let settle=Instant::now()+ROOT_EXIT_SETTLE;
            while !self.is_empty()&&Instant::now()<settle{std::thread::sleep(Duration::from_millis(2));}
        }
        let (max_chunks,max_bytes)=if output_lane{(OUTPUT_POLL_CHUNKS,OUTPUT_POLL_BYTES)}else{(SHARED_POLL_CHUNKS,SHARED_POLL_CHUNKS*CHUNK_BYTES)};
        let chunks=self.read_after(first,max_chunks,max_bytes);
        poll_reply(chunks,code,self.is_empty(),self.output_complete(),self.io_failed.load(Ordering::Acquire),output_lane.then_some(wait_expired))
    }
    /// All OS work here is outside the activity mutex. One retained response
    /// per lane suffices because the Node pipe adapter serializes each lane's
    /// I/O transmissions; the two lanes share no cell, so neither waits on the other.
    pub fn io(&self,request:&NativeIoRequest)->Value {
        let output_lane=request.lane==NativeIoLane::Output;
        if output_lane&&!matches!(request.command,NativeIoCommand::Poll{..}){return json!({"ok":false,"error":"backend_process_lane_invalid"});}
        let Ok(mut replay)=(if output_lane{&self.output_replay}else{&self.io_replay}).lock()else{return json!({"ok":false,"error":"backend_process_unavailable"})};
        let digest=format!("{:x}",Sha256::digest(serde_json::to_vec(request).expect("closed IO DTO")));
        if let Some((sequence,previous,response))=&replay.last {
            if request.sequence==*sequence{return if digest==*previous {response.clone()}else{json!({"ok":false,"error":"backend_process_replay_conflict"})};}
            if sequence.checked_add(1)!=Some(request.sequence){return json!({"ok":false,"error":"backend_process_sequence_invalid"});}
        }else if request.sequence!=0{return json!({"ok":false,"error":"backend_process_sequence_invalid"});}
        let response=match &request.command {
            NativeIoCommand::Write{data_base64}=>match base64::engine::general_purpose::STANDARD.decode(data_base64){
                Ok(bytes)=>match self.write(bytes){Ok(())=>json!({"ok":true}),Err(error)=>json!({"ok":false,"error":error})},
                Err(_)=>json!({"ok":false,"error":"backend_process_input_invalid"}),
            },
            NativeIoCommand::CloseInput=>{self.close_input();json!({"ok":true})},
            NativeIoCommand::Poll{wait_ms}=>self.poll(request.lane,*wait_ms),
        };
        replay.last=Some((request.sequence,digest,response.clone()));response
    }
}

#[cfg(all(test,windows))]
#[path="backend_owned_process_tests.rs"]
mod tests;
