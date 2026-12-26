//! What a Safe Reset asks of the runtime before it deletes anything.
use super::*;

/// Safe Reset deletes the journal under every agent, so it stops them all
/// first: every project, whoever asks, and what they kept running.
#[test]
fn stopping_every_run_leaves_no_agent_in_any_project() {
    for protocol in ["codex","claude"] {
        let f=fixture(protocol);
        let (a,address_a)=start(&f,"workspace_a","conversation_a");
        let (b,address_b)=start(&f,"workspace_b","conversation_b");
        assert!(http(&address_a)&&http(&address_b));
        let mut nobody=f.ctx.clone();
        nobody.projects.tenant_id=String::new();nobody.projects.owner_id=String::new();
        f.rt.stop_every_run(&nobody).unwrap();
        for (run,address) in [(&a,&address_a),(&b,&address_b)] {
            assert!(!http(address),"{protocol}: an agent outlived the stop");
            assert_eq!(f.rt.state(&f.ctx,run).unwrap().try_value().unwrap()["status"],"finished");
            let status=f.rt.execution_status(&f.ctx,run).unwrap();
            assert!(!status.running&&!status.retained,"{protocol}");
        }
        // Nothing runs: answered at once.
        f.rt.stop_every_run(&nobody).unwrap();
    }
}

/// Seen in the built app: Safe Reset was refused with `run_terminal:...:run.failed`
/// when the process of a working agent ended before its stop was written down.
/// Such an agent was stopped, not failed, and its end refuses nothing.
#[test]
fn stopping_every_run_ends_working_agents_as_stopped_and_is_never_refused_by_their_end() {
    for protocol in ["codex","claude"] {
        let f=fixture(protocol);
        for turn in 0..12 {
            let runs=["workspace_a","workspace_b"].map(|workspace| {
                let mut ctx=f.ctx.clone();ctx.request_id=format!("working-{workspace}-{turn}");
                let run=f.rt.admit(&ctx,&json!({"action":"start_run","workspace":{"id":workspace,"rootRef":format!("local:{}",f._root.path().display()),"conversationId":format!("conversation_{turn}")},"goal":"Work"})).unwrap().run_id;
                f.rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Start an owned service","modelChoice":{"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"}}})).unwrap();
                let _=f.release.try_send(true);
                f.rt.execute(&ctx,&run).unwrap();
                native_support::wait_until(||f.rt.state(&ctx,&run).unwrap().try_value().unwrap()["status"]=="waiting_approval");
                run
            });
            let stopped=f.rt.stop_every_run(&f.ctx);
            assert!(stopped.is_ok(),"{protocol}, turn {turn}: {:?}",stopped.err().map(|error|error.code));
            for run in &runs {
                assert_eq!(f.rt.state(&f.ctx,run).unwrap().try_value().unwrap()["status"],"cancelled","{protocol}, turn {turn}");
            }
        }
    }
}

/// A start that passed the door just before it closed is no run yet: the stop
/// waits for it, or it would work on while the reset deletes.
#[test]
fn stopping_every_run_also_ends_a_start_that_was_under_way() {
    let f=fixture("codex");
    let action=json!({"action":"start_run","workspace":{"id":"workspace_a","rootRef":format!("local:{}",f._root.path().display()),"conversationId":"conversation_slow_start"},"goal":"Start an owned service"});
    let (rt,ctx)=(f.rt.clone(),f.ctx.clone());
    let starting=std::thread::spawn(move||rt.admit(&ctx,&action).unwrap().run_id);
    native_support::wait_until(||f._root.path().join("start-under-way").exists());
    let (stopped,stop)=std::sync::mpsc::channel();
    let (rt,ctx)=(f.rt.clone(),f.ctx.clone());
    std::thread::spawn(move||stopped.send(rt.stop_every_run(&ctx).map(drop)));
    assert!(stop.recv_timeout(std::time::Duration::from_millis(700)).is_err(),"the stop ended while a start was under way");
    std::fs::write(f._root.path().join("start-may-go-on"),"").unwrap();
    stop.recv_timeout(std::time::Duration::from_secs(30)).unwrap().unwrap();
    let run=starting.join().unwrap();
    assert_eq!(f.rt.state(&f.ctx,&run).unwrap().try_value().unwrap()["status"],"cancelled");
}
