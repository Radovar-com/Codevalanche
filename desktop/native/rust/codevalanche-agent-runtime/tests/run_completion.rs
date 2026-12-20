include!("support/run_runtime.rs");

#[test]
fn hosted_observation_shares_only_finished_state_and_rechecks_the_journal() {
    let (_temp, rt, ctx, id, _) = execution_fixture(Arc::new(CompletedActor), false);
    assert!(rt.hosted_run_observation("run_absent").unwrap().is_none());
    let mut pending = rt.hosted_run_observation(&id).unwrap().unwrap();
    // Holding this observation across the worker's writes must not force a
    // copy of the live projection in the writer.
    assert!(Arc::get_mut(&mut pending.state).is_some());
    let initial: Value = rt.hosted_run_view(&id).unwrap().unwrap().state;
    assert_eq!(pending.state.as_ref(), &initial);
    rt.execute(&ctx, &id).unwrap();
    assert!(!wait_settled(&rt, &ctx, &id).running);
    assert_eq!(pending.state.as_ref(), &initial);

    let finished = rt.hosted_run_observation(&id).unwrap().unwrap();
    assert_eq!(finished.state["status"], "finished");
    let owned = rt.hosted_run_view(&id).unwrap().unwrap();
    assert_eq!(finished.state.as_ref(), &owned.state);
    assert_eq!(finished.running, owned.running);
    for _ in 0..4 {
        let next = rt.hosted_run_observation(&id).unwrap().unwrap();
        assert!(Arc::ptr_eq(&finished.state, &next.state));
    }

    rt.store.drain_for_shutdown().unwrap();
    let error = rt.hosted_run_view(&id).unwrap_err();
    let observed = rt.hosted_run_observation(&id).unwrap_err();
    assert_eq!((observed.status, observed.code), (error.status, error.code));
}

struct WakeBarrier {
    inner:Arc<dyn RunQueue>,
    reached:std::sync::mpsc::SyncSender<()>,
    release:Mutex<std::sync::mpsc::Receiver<()>>,
    first:std::sync::atomic::AtomicBool,
}
impl RunQueue for WakeBarrier {
    fn assert_admissible(&self,c:&AgentContext,s:&RunScope,v:&Value)->AgentResult<()>{self.inner.assert_admissible(c,s,v)}
    fn pause(&self,c:&AgentContext,s:&RunScope)->AgentResult<()>{self.inner.pause(c,s)}
    fn wake(&self,s:&RunScope){if !self.first.swap(true,std::sync::atomic::Ordering::SeqCst){let _=self.reached.send(());let _=self.release.lock().unwrap().recv();}self.inner.wake(s)}
}
#[test]
fn foreground_completion_does_not_flicker_between_requested_actions(){
    let (_temp,mut rt,ctx,run,_)=execution_fixture(Arc::new(CompletedActor),false);
    rt.request_tool(&ctx,&run,&json!({"toolCallId":"second","capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Second action","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    let (reached,wait)=std::sync::mpsc::sync_channel(1);let (release,unblock)=std::sync::mpsc::channel();
    let inner=rt.services.queue.clone();Arc::get_mut(&mut rt).unwrap().services.queue=Arc::new(WakeBarrier{inner,reached,release:Mutex::new(unblock),first:std::sync::atomic::AtomicBool::new(false)});
    rt.execute(&ctx,&run).unwrap();wait.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
    let boundary=rt.execution_status(&ctx,&run).unwrap();release.send(()).unwrap();
    assert!(boundary.running,"foreground ownership must span the gap before the next action: {boundary:?}");
    let complete=wait_settled(&rt,&ctx,&run);assert!(complete.publication_error.is_none(),"{complete:?}");
    let state=rt.state(&ctx,&run).unwrap().try_value().unwrap();
    assert!(state["toolCalls"].as_array().unwrap().iter().any(|tool|tool["toolCallId"]=="second"&&tool["status"]=="resolved"),"final state: {state}");
}
