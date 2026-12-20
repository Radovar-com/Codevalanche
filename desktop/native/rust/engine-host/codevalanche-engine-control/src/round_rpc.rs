//! Transport custody only. RuntimeSupervisor owns the lease and all model admission.
//!
//! V4-02: a claim may name its owner process (`ownerPid`). The engine pins the
//! owner as (pid, OS creation time), so a reused pid is a different owner. When
//! that exact process is provably gone, its claims become tombstones: the
//! runtime guard is dropped, the acquisition ID can never revive, and a stale
//! owner's tokenless release cannot touch a claim of another owner. Liveness
//! that cannot be decided counts as alive (never a false release). Tombstones
//! are bounded, oldest evicted first; a replay is refused while its tombstone
//! is retained (acquisition IDs are fresh random values per run).
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use serde_json::{json, Value};
use crate::{AppState, runtime::RuntimeRefusal};

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Reply {
    token: String,
    binding: Value,
    model_id: String,
    artifact_sha256: String,
    loaded_generation: u64,
}
impl Reply {
    fn document(&self, id: &str) -> Value {
        json!({"ok":true,"acquisitionId":id,"leaseToken":self.token,"instanceBinding":self.binding,
            "modelId":self.model_id,"artifactSha256":self.artifact_sha256})
    }
}
/// Owner process identity: the pid plus the OS creation time of that pid.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Owner { pub(crate) pid: u32, pub(crate) started: u64 }
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Liveness { Alive, Gone, Unknown }
/// Retained terminal IDs: memory stays O(cap) for an engine that lives forever.
pub(crate) const TOMBSTONE_CAP: usize = 4096;
pub(crate) enum Begin { New, Existing(Reply) }
enum Claim<G> { Pending, Active { guard: G, reply: Reply }, Terminal }
struct Record<G> { scope: Option<String>, owner: Option<Owner>, claim: Claim<G> }
pub(crate) struct Registry<G> { records: HashMap<String,Record<G>>, tombstones: VecDeque<String>, tombstone_cap: usize }
impl<G> Default for Registry<G> {
    fn default() -> Self { Self::with_tombstone_cap(TOMBSTONE_CAP) }
}
impl<G> Registry<G> {
    pub(crate) fn with_tombstone_cap(cap: usize) -> Self {
        Self { records:HashMap::new(), tombstones:VecDeque::new(), tombstone_cap:cap.max(1) }
    }
    pub(crate) fn begin(&mut self, id: &str, scope: &str, owner: Option<Owner>) -> Result<Begin,RuntimeRefusal> {
        if let Some(record) = self.records.get(id) {
            if matches!(record.claim,Claim::Terminal) { return Err(cancelled()); }
            if record.scope.as_deref() != Some(scope) { return Err(refusal(409,"round_acquisition_conflict","This acquisition ID already belongs to a different model or instance.")); }
            if record.owner != owner { return Err(refusal(409,"round_acquisition_conflict","This acquisition ID already belongs to a different owner process.")); }
            return match &record.claim {
                Claim::Pending => Err(refusal(429,"round_acquisition_pending","The acquisition is still in progress; retry the same acquisition ID or release it to cancel.")),
                Claim::Active {reply,..} => Ok(Begin::Existing(reply.clone())),
                Claim::Terminal => unreachable!(),
            };
        }
        self.records.insert(id.into(),Record {scope:Some(scope.into()),owner,claim:Claim::Pending});
        Ok(Begin::New)
    }
    pub(crate) fn publish(&mut self, id:&str, scope:&str, guard:G, reply:Reply) -> Result<Reply,(RuntimeRefusal,G)> {
        let Some(record)=self.records.get_mut(id) else { return Err((cancelled(),guard)); };
        if record.scope.as_deref()!=Some(scope) || !matches!(record.claim,Claim::Pending) {
            return Err((cancelled(),guard)); // Caller drops the rejected guard outside the transport mutex.
        }
        record.claim=Claim::Active {guard,reply:reply.clone()};
        Ok(reply)
    }
    /// A matching token always authorizes. Without one, only the recorded owner
    /// may cancel (a legacy claim that named no owner keeps the old rule).
    pub(crate) fn release(&mut self,id:&str,token:Option<&str>,caller:Option<Owner>) -> Result<Option<G>,RuntimeRefusal> {
        if let Some(record)=self.records.get(id) {
            let proven=match &record.claim {
                Claim::Active {reply,..}=>{
                    if token.is_some_and(|token|token!=reply.token) { return Err(refusal(403,"round_lease_token_mismatch","The lease token does not belong to this acquisition.")); }
                    token.is_some()
                }
                _=>false,
            };
            if !matches!(record.claim,Claim::Terminal) && !proven && record.owner.is_some() && record.owner!=caller {
                return Err(refusal(403,"round_owner_mismatch","This acquisition belongs to a different owner process."));
            }
        }
        Ok(self.terminate(id))
    }
    /// Distinct owners that still hold a pending or active claim.
    pub(crate) fn live_owners(&self) -> Vec<Owner> {
        let mut owners=Vec::new();
        for record in self.records.values() {
            if let (Some(owner),false)=(record.owner,matches!(record.claim,Claim::Terminal)) {
                if !owners.contains(&owner) { owners.push(owner); }
            }
        }
        owners
    }
    /// Tombstone every non-terminal claim of exactly this owner; guards are
    /// returned so the caller drops them outside the transport mutex.
    pub(crate) fn reclaim_owner(&mut self, owner:Owner) -> Vec<G> {
        let ids:Vec<String>=self.records.iter()
            .filter(|(_,record)|record.owner==Some(owner)&&!matches!(record.claim,Claim::Terminal))
            .map(|(id,_)|id.clone()).collect();
        ids.iter().filter_map(|id|self.terminate(id)).collect()
    }
    #[cfg(test)]
    pub(crate) fn tombstone_count(&self) -> usize {
        self.records.values().filter(|record|matches!(record.claim,Claim::Terminal)).count()
    }
    fn terminate(&mut self,id:&str) -> Option<G> {
        let record=self.records.entry(id.into()).or_insert_with(||Record {scope:None,owner:None,claim:Claim::Pending});
        if matches!(record.claim,Claim::Terminal) { return None; }
        record.scope=None; // Terminal IDs cannot revive; retain no old binding/model payload.
        record.owner=None;
        let guard=match std::mem::replace(&mut record.claim,Claim::Terminal) {
            Claim::Active {guard,..}=>Some(guard), _=>None,
        };
        self.tombstones.push_back(id.into());
        while self.tombstones.len()>self.tombstone_cap {
            let Some(oldest)=self.tombstones.pop_front() else { break };
            if self.records.get(&oldest).is_some_and(|record|matches!(record.claim,Claim::Terminal)) { self.records.remove(&oldest); }
        }
        guard
    }
}

/// Reclaim the claims of owners that are provably gone. Probing happens with no
/// transport lock held; Unknown is never treated as gone.
pub(crate) fn reclaim_dead_owners<G>(registry:&Mutex<Registry<G>>, probe:impl Fn(Owner)->Liveness) -> usize {
    let owners=registry.lock().expect("round RPC lock").live_owners();
    let mut reclaimed=0;
    for owner in owners {
        if probe(owner)!=Liveness::Gone { continue; }
        let guards=registry.lock().expect("round RPC lock").reclaim_owner(owner);
        reclaimed+=guards.len();
        drop(guards); // Runtime guards release outside the transport mutex.
    }
    reclaimed
}
/// Liveness of an exact owner identity. A different creation time means the pid
/// was reused by another process: the original owner is gone.
pub(crate) fn owner_liveness(owner:Owner) -> Liveness {
    match process_started(owner.pid) {
        ProcessProbe::Running(started) if started==owner.started => Liveness::Alive,
        ProcessProbe::Running(_)|ProcessProbe::Gone => Liveness::Gone,
        ProcessProbe::Unknown => Liveness::Unknown,
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProcessProbe { Running(u64), Gone, Unknown }
#[path = "platform/process_identity.rs"]
mod process_identity;
pub(crate) use process_identity::process_started;

/// `ownerPid` is optional (legacy clients). An undecidable owner is recorded as
/// none, keeping the pre-V4-02 rule; a provably absent one is refused.
fn request_owner(body:&Value, probe:impl Fn(u32)->ProcessProbe) -> Result<Option<Owner>,RuntimeRefusal> {
    let Some(raw)=body.get("ownerPid") else { return Ok(None) };
    let pid=raw.as_u64().filter(|pid|*pid>0&&*pid<=u32::MAX as u64)
        .ok_or_else(||refusal(400,"round_owner_invalid","ownerPid must be the positive process id of the requesting process."))? as u32;
    match probe(pid) {
        ProcessProbe::Running(started)=>Ok(Some(Owner {pid,started})),
        ProcessProbe::Gone=>Err(refusal(409,"round_owner_gone","The named owner process is not running.")),
        ProcessProbe::Unknown=>Ok(None),
    }
}

fn refusal(http_status:u16,code:&'static str,message:&str)->RuntimeRefusal {
    RuntimeRefusal {http_status,code,message:message.into()}
}
fn cancelled()->RuntimeRefusal { refusal(409,"round_acquisition_terminal","This acquisition was released, cancelled or failed. A new run needs a new acquisition ID.") }
fn acquisition_id(body:&Value)->Result<&str,RuntimeRefusal> {
    let id=body["acquisitionId"].as_str().unwrap_or("");
    let hex=|byte:u8|byte.is_ascii_digit()||(b'a'..=b'f').contains(&byte);
    let valid=match id.len() {
        32|64=>id.bytes().all(hex),
        36=>id.bytes().enumerate().all(|(i,b)|if [8,13,18,23].contains(&i) {b==b'-'} else {hex(b)}),
        _=>false,
    };
    if valid {Ok(id)} else {Err(refusal(400,"round_acquisition_id_invalid","acquisitionId must be a fresh random UUID or 32/64 lowercase hex characters for this run."))}
}
fn respond(request:tiny_http::Request,result:Result<Value,RuntimeRefusal>) {
    match result {
        Ok(document)=>crate::respond_json(request,200,&document),
        Err(error)=>crate::respond_json_error(request,error.http_status,error.code,
            &json!({"ok":false,"code":error.code,"error":error.message})),
    }
}
pub(crate) fn handle_release(mut request:tiny_http::Request,state:&Arc<AppState>) {
    let body=crate::read_json_body(&mut request);
    let result=(|| {
        let id=acquisition_id(&body)?;
        let token=match body.get("leaseToken") {
            None=>None,
            Some(Value::String(token)) if !token.is_empty()=>Some(token.as_str()),
            _=>return Err(refusal(400,"round_lease_token_invalid","leaseToken must be a nonempty string when supplied.")),
        };
        // A release from an exited owner cannot arrive; a gone pid only means "no owner".
        let caller=match request_owner(&body,process_started) {
            Err(error) if error.code=="round_owner_gone"=>None,
            other=>other?,
        };
        let guard=state.round_claims.lock().expect("round RPC lock").release(id,token,caller)?;
        drop(guard); // No transport mutex is held while the runtime guard releases.
        Ok(json!({"ok":true,"acquisitionId":id,"released":true}))
    })();
    respond(request,result)
}
pub(crate) fn handle_acquire(mut request:tiny_http::Request,state:&Arc<AppState>) {
    let body=crate::read_json_body(&mut request);
    let result=acquire(&body,state);
    respond(request,result)
}
fn acquire(body:&Value,state:&Arc<AppState>)->Result<Value,RuntimeRefusal> {
    let id=acquisition_id(body)?;
    let owner=request_owner(body,process_started)?;
    // Claims of a dead owner process stop blocking stop/switch before a new admission.
    reclaim_dead_owners(&state.round_claims,owner_liveness);
    let tag=body["model"].as_str().unwrap_or("");
    let entry=crate::resolve_startable_entry(state,tag)
        .filter(|entry|entry.tag==tag)
        .ok_or_else(||refusal(404,"codevalanche_managed_model_unknown","Choose the exact installed local model tag."))?;
    let binding=body.get("instanceBinding").filter(|value|value.is_object())
        .ok_or_else(||refusal(400,"local_engine_instance_binding_invalid","instanceBinding must be the observed runtime binding object."))?;
    let header=binding.to_string();
    crate::instance_binding::parse(&header).map_err(|code|refusal(400,code,"The observed instance binding is invalid."))?;
    let scope=json!({"modelId":entry.model_id,"artifactSha256":entry.sha256,"instanceBinding":binding}).to_string();
    let begun=state.round_claims.lock().expect("round RPC lock").begin(id,&scope,owner)?;
    if let Begin::Existing(reply)=begun {
        let snapshot=state.runtime.snapshot(state.identity.generation);
        if snapshot["modelReady"]==json!(true) && snapshot["tag"].as_str()==Some(tag)
            && snapshot["modelGeneration"].as_u64()==Some(reply.loaded_generation) {
            return Ok(reply.document(id));
        }
        let guard=state.round_claims.lock().expect("round RPC lock").release(id,None,owner)?;
        drop(guard);
        return Err(refusal(409,"local_engine_instance_changed","The acquired instance was stopped or replaced; this token cannot revive it."));
    }
    // Never hold the transport mutex across runtime admission, reload or a drain.
    let admitted=(|| {
        let token=crate::random_token().map_err(|_|refusal(503,"round_lease_entropy_unavailable","A secure lease token could not be created."))?;
        let guard=state.runtime.round_lease_bound(&entry,&state.config.model_store_root,&state.config.engine_root,state.identity.generation,&header)?;
        let generation=observed_round_generation(
            ||state.runtime.snapshot(state.identity.generation),||guard.is_valid(),tag)?;
        Ok((guard,Reply {token,binding:binding.clone(),model_id:entry.model_id.clone(),artifact_sha256:entry.sha256.clone(),loaded_generation:generation}))
    })();
    let (guard,reply)=match admitted {
        Ok(admitted)=>admitted,
        Err(error)=>{
            let guard=state.round_claims.lock().expect("round RPC lock").release(id,None,owner)?;
            drop(guard);
            return Err(error);
        }
    };
    let published=state.round_claims.lock().expect("round RPC lock").publish(id,&scope,guard,reply);
    let reply=match published {Ok(reply)=>reply,Err((error,guard))=>{drop(guard);return Err(error);}};
    Ok(reply.document(id))
}

/// Validate the observed instance after admission, without any transport lock.
fn observed_round_generation(
    snapshot:impl FnOnce()->Value,lease_is_valid:impl FnOnce()->bool,tag:&str,
)->Result<u64,RuntimeRefusal> {
    let snapshot=snapshot();
    // Stop/reload may have produced a newer ready snapshot while invalidating
    // the admitted guard. The old claim cannot borrow that new generation.
    if !lease_is_valid() {
        return Err(refusal(409,"local_engine_instance_changed","The admitted round claim was invalidated before publication."));
    }
    snapshot["modelGeneration"].as_u64().filter(|generation|*generation>0)
        .filter(|_|snapshot["modelReady"]==json!(true)&&snapshot["tag"].as_str()==Some(tag))
        .ok_or_else(||refusal(409,"local_engine_instance_changed","The model was stopped while its round was being acquired."))
}

#[cfg(test)]
#[path="round_rpc_tests.rs"]
mod tests;

#[path="round_request_authority.rs"]
pub(crate) mod request_authority;
