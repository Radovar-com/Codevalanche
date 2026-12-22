//! Interrupt the client only after the engine has committed its last POST.
//! The real TLS response cannot reach the client before that interruption.
use super::*;
use codevalanche_remote_pc::{PendingCommand, PcWriteFailure};
use tokio::sync::Notify;

#[derive(Default)]
pub(super) struct HoldReply {
    pub(super) recorded: Notify,
    pub(super) release: Notify,
}

async fn lose_reply(kind: CommandKind) {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, _) = paired(a.path(), b.path(), &engine, None).await;
    let mut request = run_request(a.path());
    request.prompt = "synthetic prompt never copied to the client profile".into();
    if kind == CommandKind::Stop {
        assert_eq!(client.start_run(&pc, &request, &new_command_id()).await.unwrap().run_id(), Some(RUN));
    }

    let id = new_command_id();
    let hold = Arc::new(HoldReply::default());
    *engine.hold_reply.lock().unwrap() = Some(hold.clone());
    let issue = |client: Arc<RemotePcs>| {
        let (pc, id, request) = (pc.clone(), id.clone(), request.clone());
        async move {
            match kind {
                CommandKind::Send => client.start_run(&pc, &request, &id).await,
                CommandKind::Stop => client.stop_run(&pc, RUN, &id).await,
                _ => unreachable!(),
            }
        }
    };
    tokio::select! {
        _ = hold.recorded.notified() => {}
        _ = tokio::time::sleep(Duration::from_secs(10)) => panic!("missing engine receipt"),
        result = issue(Arc::new(client)) => panic!("reply reached the client: {result:?}"),
    }
    // The pending future and the last RemotePcs reference are now gone.
    hold.release.notify_one();
    host.stop().await;
    let posts = engine.posts.lock().unwrap().len();
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1);
    assert_eq!(engine.cancels.load(Ordering::SeqCst), usize::from(kind == CommandKind::Stop));
    engine.receipts.lock().unwrap().clear();

    let client = Arc::new(reopen(b.path()));
    let expected = vec![PendingCommand { command_id: id.clone(), kind }];
    eprintln!("{kind:?}: {posts} POSTs recorded, {} unresolved commands after restart", client.pending_commands(&pc).len());
    assert_eq!(client.pending_commands(&pc), expected, "a lost answer was mistaken for a settled command");
    let list = std::fs::read_to_string(b.path().join("remote-pcs/pcs.json")).unwrap();
    for private in [request.prompt.as_str(), RUN, "conv_1", "echo-model", "workspaceRoot"] {
        assert!(!list.contains(private), "unexpected payload in the client record");
    }

    restart_local(&host).await;
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Connected { route: PcRoute::Home });
    assert_eq!(client.resend(&pc, &id).await, Err(PcWriteFailure::Unsent));
    assert_eq!(issue(client.clone()).await, Err(PcWriteFailure::Unsent));
    assert_eq!(client.pending_commands(&pc), expected);
    assert_eq!(engine.posts.lock().unwrap().len(), posts, "even an explicit retry must not guess after a crash");
    assert_eq!(engine.runs_created.load(Ordering::SeqCst), 1);
    assert_eq!(engine.cancels.load(Ordering::SeqCst), usize::from(kind == CommandKind::Stop));
    if kind == CommandKind::Stop {
        let mut follow = RunFollow::new(RUN);
        follow_until(&client, &pc, &mut follow, "confirmed cancellation", |f| f.ended.is_some()).await;
        assert_eq!(follow.ended, Some(RunEnd::Cancelled));
    }
    client.drop_pending(&id);
    drop(client);
    assert!(reopen(b.path()).pending_commands(&pc).is_empty());
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_after_send_commit_before_reply() {
    lose_reply(CommandKind::Send).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_after_stop_commit_before_reply() {
    lose_reply(CommandKind::Stop).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_unresolved_markers_are_scoped_to_the_original_pairing() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, device) = paired(a.path(), b.path(), &engine, None).await;
    host.stop().await;
    let send = new_command_id();
    assert_eq!(client.start_run(&pc, &run_request(a.path()), &send).await, Err(PcWriteFailure::Unsent));
    client.rename(&pc, "Synthetic").unwrap();
    drop(client);
    let client = reopen(b.path());
    assert_eq!(client.pending_commands(&pc).len(), 1);
    restart_local(&host).await;
    assert_eq!(host.revoke_device(Some(&json!(device))).await["ok"], true);
    assert_eq!(client.check(&pc).await.unwrap().state, PcPresence::Revoked);
    drop(client);
    let client = reopen(b.path());
    assert!(client.pending_commands(&pc).is_empty());
    let replacement = client.connect_with_key(&pairing_key(&host).await).await.unwrap();
    assert_eq!(replacement.id, pc);
    assert!(matches!(replacement.state, PcPresence::WaitingForApproval { .. }));
    assert!(client.resend(&pc, &send).await.is_err());
    assert!(engine.posts.lock().unwrap().is_empty());
    host.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_no_write_without_a_readable_command_record() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let engine = Arc::new(FakeEngine::default());
    let (host, client, pc, _) = paired(a.path(), b.path(), &engine, None).await;
    let list = b.path().join("remote-pcs/pcs.json");
    std::fs::write(&list, b"{").unwrap();
    let send = client.start_run(&pc, &run_request(a.path()), &new_command_id()).await;
    assert_eq!(send, Err(PcWriteFailure::Store(codevalanche_remote_pc::store::PcStoreFailure::Malformed)));
    assert_eq!(std::fs::read(&list).unwrap(), b"{");
    assert!(engine.posts.lock().unwrap().is_empty());
    host.stop().await;
}
