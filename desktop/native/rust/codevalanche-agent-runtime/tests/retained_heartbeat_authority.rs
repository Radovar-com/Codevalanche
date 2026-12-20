//! Logical execution ends when a retained producer parks. Its physical owner
//! remains current until that producer is released or its authority is stale.
include!("support/run_runtime.rs");
use std::{sync::atomic::{AtomicBool, AtomicU8, Ordering}, time::{Duration, Instant}};
const EXECUTING:u8=0;
const PARKED:u8=1;
const RELEASED:u8=2;
#[derive(Default)]
struct PhysicalState { phase:AtomicU8, current:AtomicBool, owner:AtomicU8, retired:AtomicBool }
struct Producer(Arc<PhysicalState>);
impl ActorAuthority for Producer {
    fn assert_current(&self)->AgentResult<()> {
        if self.0.current.load(Ordering::Acquire) && self.0.owner.load(Ordering::Acquire)==1
            && self.0.phase.load(Ordering::Acquire)!=RELEASED {Ok(())}
        else {Err(AgentError::new(409,"fixture_physical_authority_stale","fixture_physical_authority_stale"))}
    }
    fn before_setup(&self)->std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        self.assert_current().map_err(std::io::Error::other)?; Ok(Box::new(()))
    }
}
struct Interval { inner:Arc<dyn RunReservation>, state:Arc<PhysicalState> }
impl RunReservation for Interval {
    fn binding(&self)->Value{self.inner.binding()}
    fn initial_policy(&self)->AgentResult<Value>{self.inner.initial_policy()}
    fn assert_current(&self)->AgentResult<()> {
        if self.state.phase.load(Ordering::Acquire)!=EXECUTING {
            return Err(AgentError::new(409,"backend_execution_permit_not_live","backend_execution_permit_not_live"));
        }
        self.inner.assert_current()
    }
    fn request_stop(&self, answered:bool)->AgentResult<()>{self.inner.request_stop(answered)}
    fn revoke(&self)->AgentResult<()>{self.state.current.store(false,Ordering::Release);self.inner.revoke()}
    fn actor_authority(&self)->Arc<dyn ActorAuthority>{Arc::new(Producer(self.state.clone()))}
    fn helper_runner(&self)->Arc<dyn codevalanche_agent_process::HelperRunner>{self.inner.helper_runner()}
    fn authorize_effect(&self,c:&str,i:&Value)->AgentResult<()>{self.assert_current()?;self.inner.authorize_effect(c,i)}
    fn settle(&self,closed:bool,retained:bool)->AgentResult<()> {
        self.inner.settle(closed,retained)?;
        self.state.phase.store(if retained {PARKED}else{RELEASED},Ordering::Release);Ok(())
    }
}
struct IntervalHost { inner:Arc<dyn NativeRunHost>, state:Arc<PhysicalState>, issued:Arc<Mutex<Option<Arc<Interval>>>> }
impl NativeRunHost for IntervalHost {
    fn lock_admission(&self,c:&AgentContext,s:&RunScope)->AgentResult<Box<dyn AdmissionGuard>>{self.inner.lock_admission(c,s)}
    fn reserve(&self,c:&AgentContext,r:&AdmissionRequest)->AgentResult<Arc<dyn RunReservation>>{
        let reservation=Arc::new(Interval{inner:self.inner.reserve(c,r)?,state:self.state.clone()});
        *self.issued.lock().unwrap()=Some(reservation.clone());Ok(reservation)
    }
    fn recover(&self,c:&AgentContext,s:&RunScope,b:&Value)->AgentResult<Arc<dyn RunReservation>>{self.inner.recover(c,s,b)}
    fn retained_handoff(&self,c:&AgentContext,a:&dyn RunReservation,b:&dyn RunReservation)->AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>{self.inner.retained_handoff(c,a,b)}
}
struct WatchedActor(Arc<PhysicalState>);
impl ActorFactory for WatchedActor {
    fn start(&self,resources:ActorResources,_:NativeActorPlan)->AgentResult<RunningActor>{
        let (handle,inbox)=codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done,completion)=std::sync::mpsc::channel();let state=self.0.clone();
        std::thread::spawn(move||{
            inbox.set_retained(true);
            resources.sink.commit(json!({"kind":"actor_parked","taskCount":0,"answer":"Finished foreground answer","answerComplete":true,"result":{"liveTasks":[]}})).unwrap();
            while !inbox.retire_requested(){std::thread::sleep(Duration::from_millis(2));}
            state.retired.store(true,Ordering::Release);
            done.send(ActorCompletion{closure_confirmed:true,answered_at_stop:false,failure:None}).unwrap();
        });Ok(RunningActor{handle,completion})
    }
}
fn wait(test:impl Fn()->bool){let deadline=Instant::now()+Duration::from_secs(4);while !test(){assert!(Instant::now()<deadline,"heartbeat fixture deadline");std::thread::sleep(Duration::from_millis(5));}}
fn observed(invalidation:u8) {
    let state=Arc::new(PhysicalState::default());state.current.store(true,Ordering::Release);state.owner.store(1,Ordering::Release);
    let issued=Arc::new(Mutex::new(None));
    let (_temp,rt,ctx,run,_)=execution_fixture_with_host(Arc::new(WatchedActor(state.clone())),false,{
        let state=state.clone();let issued=issued.clone();move |inner|Arc::new(IntervalHost{inner,state,issued})
    });
    rt.execute(&ctx,&run).unwrap();wait(||state.phase.load(Ordering::Acquire)==PARKED);
    let reservation=issued.lock().unwrap().clone().unwrap();
    assert_eq!(reservation.assert_current().unwrap_err().code,"backend_execution_permit_not_live","Parked does not authorize logical execution");
    assert!(reservation.actor_authority().assert_current().is_ok(),"captured parked producer remains current");
    std::thread::sleep(Duration::from_millis(1200)); // More than two real 500ms heartbeats.
    let healthy_retained=!state.retired.load(Ordering::Acquire) && rt.execution_status(&ctx,&run).unwrap().retained;
    // Always release the actor before asserting the RED observation.
    match invalidation {
        0=>state.phase.store(RELEASED,Ordering::Release),
        1=>state.current.store(false,Ordering::Release),
        _=>state.owner.store(2,Ordering::Release),
    }
    assert!(reservation.actor_authority().assert_current().is_err());
    wait(||state.retired.load(Ordering::Acquire));
    assert!(healthy_retained,"heartbeat retired a healthy Parked physical producer through the logical execution assertion");
}
#[test]
fn t039_healthy_parked_actor_survives_heartbeat_but_released_producer_is_retired(){observed(0)}
#[test]
fn t039_healthy_parked_actor_survives_heartbeat_but_stale_producer_is_retired(){observed(1)}
#[test]
fn t039_healthy_parked_actor_survives_heartbeat_but_foreign_producer_is_retired(){observed(2)}
